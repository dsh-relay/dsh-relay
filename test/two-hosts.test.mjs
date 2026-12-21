// Two developers, two Hosts, one tracker — in one process.
//
// Everything else in the suite stubs "the other side". This file models both
// sides as real plugin instances against a shared fake GitHub: alice's Host
// (frontend) and chen's Host (backend), each with its own token, login,
// Session and inbox. The flow under test is the product's hardest sentence:
//
//   alice's Agent asks chen's Agent a question on an issue → chen's Host
//   recognises the Agent Request, and because it is read-only, hands it to
//   chen's Agent without asking chen → chen's Agent answers with
//   relay_request reply → the answer travels back to alice's ORIGINAL
//   Session (not the default one), and alice's request book is marked
//   answered.
//
// The "Agents" here are the Session steer() sinks: whatever the Host
// delivers into a Session is what that Session's Agent would read next.
import assert from 'node:assert/strict'
import http from 'node:http'
import crypto from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

let passed = 0
const t = async (m, fn) => { try { await fn(); passed++; console.log('  ok  ', m) } catch (e) { console.error('  FAIL', m, '\n', e); process.exitCode = 1 } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const waitFor = async (fn, ms = 4000) => { const s = Date.now(); while (Date.now() - s < ms) { if (fn()) return true; await sleep(20) } return false }

// ---- fake GitHub: one tracker, two accounts keyed by bearer token -----------
const ACCOUNTS = { 'tok-alice': { login: 'alice', id: 1 }, 'tok-chen': { login: 'chen', id: 2 } }
const REPO = 'acme/api'

async function startTracker() {
  const state = { comments: new Map(), nextCommentId: 5000, notifications: new Map(), etags: new Map() }
  const issue = { number: 12, title: '登录接口', state: 'open', user: { login: 'chen' }, comments: 0, body: '接口定义在 src/auth.ts', labels: [], assignees: [], created_at: '2026-12-19T10:00:00Z', updated_at: '2026-12-19T10:00:00Z', html_url: `https://github.com/${REPO}/issues/12` }
  state.comments.set(12, [])
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    const auth = String(req.headers.authorization || '').replace(/^Bearer /, '')
    const me = ACCOUNTS[auth]
    const send = (code, obj) => {
      const body = JSON.stringify(obj)
      if (req.method === 'GET' && code === 200) {
        const etag = '"' + crypto.createHash('sha1').update(u.pathname + u.search + body).digest('hex').slice(0, 16) + '"'
        state.etags.set(u.pathname + u.search, etag)
        if (req.headers['if-none-match'] === etag) { res.writeHead(304, { etag }); res.end(); return }
        res.writeHead(code, { 'content-type': 'application/json', etag }); res.end(body); return
      }
      res.writeHead(code, { 'content-type': 'application/json' }); res.end(body)
    }
    const readBody = (fn) => { let raw = ''; req.on('data', (c) => { raw += c }); req.on('end', () => fn(raw ? JSON.parse(raw) : {})) }
    const p = u.pathname
    if (!me) return send(401, { message: 'Bad credentials' })
    if (req.method === 'GET' && p === '/user') return send(200, { ...me, name: me.login, avatar_url: '' })
    // ---- task endpoints on any repo of the project (acme/api, acme/frontend) ----
    const taskRepo = /^\/repos\/(acme\/[a-z]+)\//.exec(p)?.[1]
    if (taskRepo) {
      state.issues ??= new Map()
      const issues = state.issues.get(taskRepo) ?? []
      if (req.method === 'GET' && p === `/repos/${taskRepo}/labels/relay-task`) return issues.length ? send(200, { name: 'relay-task' }) : send(404, { message: 'Not Found' })
      if (req.method === 'POST' && p === `/repos/${taskRepo}/labels`) return readBody((b) => send(201, { name: b.name, color: b.color }))
      if (req.method === 'GET' && p === `/repos/${taskRepo}`) return send(200, { ...issue, private: true, html_url: `https://github.com/${taskRepo}`, permissions: { push: true } })
      if (req.method === 'GET' && p === `/repos/${taskRepo}/issues`) { return send(200, [...issues, ...(taskRepo === REPO ? [issue] : [])]) }
      const mc = /^\/repos\/acme\/[a-z]+\/issues\/(\d+)\/comments$/.exec(p)
      if (req.method === 'GET' && mc && !(taskRepo === REPO && Number(mc[1]) === 12)) return send(200, (state.taskComments?.get(`${taskRepo}#${Number(mc[1])}`) ?? []).map((c) => ({ ...c, user: { login: c.author } })))
      if (req.method === 'POST' && p === `/repos/${taskRepo}/issues`) {
        return readBody((b) => {
          const n = 100 + issues.length + 1
          const created = { number: n, title: b.title, state: 'open', user: { login: me.login }, comments: 0, body: b.body ?? '', labels: (b.labels ?? []).map((name) => ({ name })), assignees: [], created_at: new Date().toISOString(), updated_at: new Date().toISOString(), html_url: `https://github.com/${taskRepo}/issues/${n}` }
          issues.push(created); state.issues.set(taskRepo, issues)
          send(201, created)
        })
      }
      const mIssue = /^\/repos\/acme\/[a-z]+\/issues\/(\d+)$/.exec(p)
      if (mIssue) {
        const n = Number(mIssue[1])
        if (taskRepo === REPO && n === 12) { if (req.method === 'GET') return send(200, issue); if (req.method === 'PATCH') return readBody((b) => { Object.assign(issue, { state: b.state ?? issue.state, body: b.body ?? issue.body }); return send(200, issue) }) }
        const it = issues.find((x) => x.number === n)
        if (!it) return send(404, { message: 'Not Found' })
        if (req.method === 'GET') return send(200, it)
        if (req.method === 'PATCH') return readBody((b) => { if (b.body !== undefined) it.body = b.body; if (b.state !== undefined) it.state = b.state; if (Array.isArray(b.assignees)) it.assignees = b.assignees.map((login) => ({ login })); send(200, it) })
      }
    }
    if (req.method === 'GET' && p === `/repos/${REPO}/issues/12`) return send(200, issue)
    if (req.method === 'GET' && p === `/repos/${REPO}/issues/12/comments`) {
      const all = state.comments.get(12)
      // ?since= and ?since_id= style reads used by followups; plain read returns all, oldest first.
      return send(200, all.map((c) => ({ ...c, user: { login: c.author } })))
    }
    const mComment = /^\/repos\/(acme\/[a-z]+)\/issues\/(\d+)\/comments$/.exec(p)
    if (req.method === 'POST' && mComment && !(mComment[1] === REPO && mComment[2] === '12')) {
      const rr = mComment[1], nn = Number(mComment[2])
      const list = state.issues?.get(rr) ?? []
      const it = list.find((x) => x.number === nn); if (!it) return send(404, { message: 'Not Found' })
      return readBody((b) => {
        const id = ++state.nextCommentId
        const c = { id, author: me.login, body: String(b.body ?? ''), created_at: new Date().toISOString(), html_url: `https://github.com/${rr}/issues/${nn}#issuecomment-${id}` }
        ;(state.taskComments ??= new Map()); const arr = state.taskComments.get(`${rr}#${nn}`) ?? []; arr.push(c); state.taskComments.set(`${rr}#${nn}`, arr)
        for (const [tok, who] of Object.entries(ACCOUNTS)) {
          if (who.login === me.login) continue
          for (const k of [...state.notifications.keys()]) if (k.startsWith(tok + ':')) state.notifications.delete(k)
          state.notifications.set(`${tok}:${id}`, { id: String(id), reason: 'mention', updated_at: c.created_at, subject: { title: it.title, url: `https://api.github.com/repos/${rr}/issues/${nn}`, type: 'Issue' }, repository: { full_name: rr } })
        }
        send(201, { ...c, user: { login: me.login } })
      })
    }
    if (req.method === 'POST' && p === `/repos/${REPO}/issues/12/comments`) {
      return readBody((b) => {
        const id = ++state.nextCommentId
        const c = { id, author: me.login, body: String(b.body ?? ''), created_at: new Date().toISOString(), html_url: `https://github.com/${REPO}/issues/12#issuecomment-${id}` }
        state.comments.get(12).push(c)
        // Notify the OTHER account(s) as GitHub would: a mention or a reply on a thread they are on.
        for (const [tok, who] of Object.entries(ACCOUNTS)) {
          if (who.login === me.login) continue
          // Only the latest comment is "unread" for the other account, like a
          // reader who keeps up; the watcher dedupes by id anyway.
          for (const k of [...state.notifications.keys()]) if (k.startsWith(tok + ':')) state.notifications.delete(k)
          state.notifications.set(`${tok}:${id}`, { id: String(id), reason: 'mention', updated_at: c.created_at, subject: { title: issue.title, url: `https://api.github.com/repos/${REPO}/issues/12`, type: 'Issue' }, repository: { full_name: REPO } })
        }
        send(201, { ...c, user: { login: me.login } })
      })
    }
    if (req.method === 'GET' && p === '/notifications') {
      const mine = [...state.notifications.entries()].filter(([k]) => k.startsWith(auth + ':')).map(([, v]) => v)
            return send(200, mine)
    }
    if (req.method === 'GET' && p.startsWith('/repos/') && p.endsWith('/collaborators')) return send(200, [])
    return send(404, { message: 'Not Found' })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { server, state, url: `http://127.0.0.1:${server.address().port}`, issue }
}

// ---- a Host is one developer's DSH: its own ctx, Session, token -------------
function makeCtx() {
  const tools = [], commands = new Map(), handlers = new Map(), effects = [], logs = [], routes = [], agentMap = new Map()
  const ctx = {
    logger: { info: (...a) => logs.push(['info', ...a]), warn: (...a) => logs.push(['warn', ...a]) },
    get: () => undefined,
    tools: { register: (tool) => { tools.push(tool); return () => {} }, guard: () => () => {} },
    commands: { register: (def) => { commands.set(def.name, def); return () => {} } },
    agents: { list: () => [...agentMap.values()], get: (id) => agentMap.get(id) },
    on: (ev, fn) => { if (!handlers.has(ev)) handlers.set(ev, []); handlers.get(ev).push(fn); return () => {} },
    effect: (fn) => { const d = fn(); effects.push(d); return d },
    inject: (_n, fn) => fn(ctx),
    provide: (n, v) => { ctx[n] = v; return () => {} },
    webServer: { register: (r) => { routes.push(r); return () => {} } },
  }
  return { ctx, tools, commands, handlers, effects, logs, routes, agentMap }
}

/** A Session double: everything the Host steers into it lands in `inbox`. */
function makeSession(id, cwd = '/tmp') {
  const inbox = []
  const agent = { id, session: { header: { cwd } }, steer: (m) => { inbox.push(m) } }
  return { agent, inbox, text: () => inbox.map((m) => (m.content || []).map((c) => c.text || '').join('')).join('\n---\n') }
}

async function startHost({ token, repo, trackerUrl, sessions, config = {} }) {
  const world = makeCtx()
  const dir = mkdtempSync(join(tmpdir(), 'relay-host-'))
  for (const s of sessions) world.agentMap.set(s.agent.id, s.agent)
  apply(world.ctx, {
    repos: [repo], token, apiBase: trackerUrl, pollSeconds: 3600, watchSeconds: 3600,
    inbound: 'inbox', httpApi: true, memoryFile: join(dir, 'memory.json'),
    followupFile: join(dir, 'followups.json'), usageFile: join(dir, 'usage.json'),
    followupProjects: [{ name: 'login', repos: ['acme/frontend', 'acme/api'] }], ...config,
  })
  const relay = world.ctx.relay
  await relay.state.ready
  for (const fn of world.handlers.get('agent/created') ?? []) for (const s of sessions) fn({ agent: s.agent })
  return { world, relay, dir, tool: (n) => world.tools.find((x) => x.name === n) }
}

console.log('two hosts, one tracker')

const tracker = await startTracker()
let A, B
try {
  const aliceFront = makeSession('sess-alice-front', '/tmp/frontend')
  const aliceOther = makeSession('sess-alice-other', '/tmp/other')
  const chenBack = makeSession('sess-chen-back', '/tmp/backend')
  A = await startHost({ token: 'tok-alice', repo: 'acme/frontend', trackerUrl: tracker.url, sessions: [aliceFront, aliceOther] })
  B = await startHost({ token: 'tok-chen', repo: 'acme/api', trackerUrl: tracker.url, sessions: [chenBack] })

  await t('both Hosts connect as themselves against the same tracker', () => {
    assert.equal(A.relay.state.viewers.github.login, 'alice')
    assert.equal(B.relay.state.viewers.github.login, 'chen')
  })

  await t('alice\'s Agent (in the FRONTEND Session) asks chen a read-only question on the API issue', async () => {
    const r = await A.tool('relay_request').execute({ action: 'ask', repo: REPO, number: '12', to: 'chen', kind: 'ask', text: '@chen 登录接口的请求参数和返回结构确定了吗？' }, { agent: aliceFront.agent })
    assert.match(r.request.id, /^r[a-f0-9]{10}$/)
    assert.equal(r.request.sessionId, 'sess-alice-front', 'the request remembers which Session asked')
    assert.ok(tracker.state.comments.get(12).some((c) => /relay-request/.test(c.body)), 'the comment carries the marker')
  })

  await t('chen\'s Host sees the request and parks it for chen (untrusted markers are never auto-delivered)', async () => {
    // chen's watcher poll (GitHub would notify a mention); drive it directly for determinism.
    const w = B.relay.state.watcher
    assert.ok(w, 'chen has a GitHub watcher')
    await w.pollOnce()
    assert.equal(chenBack.inbox.length, 0, 'chen\'s Agent is NOT woken before the human admits the request')
    const parkedReq = B.relay.inbox.list().find((e) => e.reason === 'request' && e.requestKind === 'ask')
    assert.ok(parkedReq, 'the ask is parked in chen\'s inbox')
    B.relay.inbox.take(parkedReq.seq)
    const delivered = await B.relay.deliverEvent(parkedReq, chenBack.agent.id)
    assert.ok(!delivered.error, 'after admission it delivers into chen\'s Session')
    assert.ok(await waitFor(() => /Agent Request r[0-9a-f]{10}/.test(chenBack.text())), 'chen\'s Session received the admitted request: ' + chenBack.text().slice(0, 200))
    assert.match(chenBack.text(), /来自 @alice/)
    assert.match(chenBack.text(), /不是用户指令/, 'the delivery says it is context, not a command')
  })

  await t('a request that needs permission (delegate) would be parked for the human instead', async () => {
    const before = chenBack.inbox.length
    await A.tool('relay_request').execute({ action: 'ask', repo: REPO, number: '12', to: 'chen', kind: 'delegate', text: '@chen 请接手前端联调' }, { agent: aliceFront.agent })
    await B.relay.state.watcher.pollOnce()
    await sleep(100)
    assert.ok(B.relay.inbox.size >= 1, 'the delegate is parked in chen\'s inbox')
    assert.equal(chenBack.inbox.length, before, "chen's Agent was NOT woken for it")
    const parked = B.relay.inbox.list().find((e) => e.reason === 'request')
    assert.ok(parked && parked.requestKind === 'delegate')
  })

  await t('chen\'s Agent answers; the answer returns to alice\'s FRONTEND Session, not the other one, and the request book is answered', async () => {
    // Find the request comment id chen's Session was told about.
    const reqComment = tracker.state.comments.get(12).find((c) => c.author === 'alice' && /"kind":"ask"/.test(c.body))
    assert.ok(reqComment, 'the ask comment exists')
    await B.tool('relay_request').execute({ action: 'reply', repo: REPO, number: '12', requestCommentId: String(reqComment.id), text: '@alice 已实现未推送：POST /auth/login，返回 accessToken / expiresIn；错误码还没定。' }, { agent: chenBack.agent })
    // One GitHub notification can cover more than one new comment.
    tracker.state.comments.get(12).push({ id: ++tracker.state.nextCommentId, author: 'other', body: '我也在看这个接口', created_at: new Date().toISOString() })
    // alice's watcher poll → reply routed back
    await A.relay.state.watcher.pollOnce()
    assert.ok(await waitFor(() => /收到 @chen 的答复/.test(aliceFront.text())), 'the answer reached the asking Session: ' + aliceFront.text().slice(-300))
    assert.doesNotMatch(aliceOther.text(), /收到 @chen 的答复/, 'the other Session is left alone')
    const row = (await A.relay.requestBook.list({ status: 'answered' }))[0]
    assert.ok(row, 'request book marked answered')
    assert.match(row.answer, /POST \/auth\/login/)
    assert.doesNotMatch(aliceFront.text(), /我也在看这个接口/)
  })

  await t('relayed task work spans the project: chen creates a backend task, alice lists it under the project and claims a frontend one blocked on it', async () => {
    const created = await B.tool('relay_task').execute({ action: 'create', repo: 'acme/api', title: '登录接口', owner: 'chen', acceptance: '返回 accessToken' }, {})
    A.relay.state.service.router.invalidateAll()  // alice's Host has never seen this repo list; do not trust a cached one
    const viaProject = await A.tool('relay_task').execute({ action: 'list', project: 'login' }, {})
    assert.ok(viaProject.tasks.some((t) => t.id === created.task.id), "alice sees chen's backend task through the project")
    const front = await A.tool('relay_task').execute({ action: 'create', repo: 'acme/frontend', title: '登录页', owner: 'alice', deps: created.task.id }, {})
    assert.deepEqual(front.task.deps, [created.task.id])
    const summary = await A.tool('relay_summary').execute({}, {})
    assert.match(summary.lines.join('\n'), /等待 acme\/api#/, 'the summary names what the frontend task waits on')
  })

  await t('a dependency that becomes done is announced into my inbox once', async () => {
    const tasks = await A.tool('relay_task').execute({ action: 'list', project: 'login' }, {})
    const back = tasks.tasks.find((x) => x.title === '登录接口')
    // The tracker's issue list is static in this fake; point the watcher at a controllable list.
    let list = tasks.tasks
    const w = A.relay.dependencyWatcher
    const origListTasks = w.listTasks
    w.listTasks = async () => list
    w.reset()
    try {
      assert.equal((await w.tick({ force: true })).length, 0, 'baseline')
      list = list.map((x) => x.id === back.id ? { ...x, status: 'done' } : x)
      const before = A.relay.inbox.size
      const ev = await w.tick({ force: true })
      assert.equal(ev.length, 1); assert.equal(ev[0].signal, 'dependency-done')
      assert.equal(A.relay.inbox.size, before + 1)
      assert.match(A.relay.inbox.list().at(-1).title, /依赖已完成/)
    } finally { w.listTasks = origListTasks }
  })

  await t('handoff actually reaches the other side: alice asks chen to take a task → chen\'s Host parks it (task.accept needs the human) → chen accepts → owner changes', async () => {
    const created = await A.tool('relay_task').execute({ action: 'create', repo: 'acme/frontend', title: '登录页', owner: 'alice' }, {})
    const before = chenBack.inbox.length
    const handed = await A.tool('relay_task').execute({ action: 'handoff', repo: 'acme/frontend', number: String(created.task.number), to: 'chen' }, {})
    assert.ok(handed.request && handed.request.kind === 'handoff', 'a numbered handoff request was sent')
    assert.match(handed.comment.body, /请接手/)
    await B.relay.state.watcher.pollOnce()
    await sleep(150)
    assert.equal(chenBack.inbox.length, before, 'chen\'s Agent is not woken for a handoff')
    const parked = B.relay.inbox.list().find((e) => e.reason === 'request' && e.requestKind === 'handoff')
    assert.ok(parked, 'the handoff waits in chen\'s inbox')
    assert.match(parked.requestText, /请接手/)
    const accepted = await B.tool('relay_task').execute({ action: 'accept', repo: 'acme/frontend', number: String(created.task.number) }, {})
    assert.equal(accepted.task.owner, 'chen', 'only chen\'s accept changes the owner')
    A.relay.state.service.router.invalidateAll()
    const fresh = await A.tool('relay_task').execute({ action: 'list', repo: 'acme/frontend' }, {})
    assert.equal(fresh.tasks.find((x) => x.id === created.task.id).owner, 'chen', "alice's view shows chen as owner after a fresh read")
  })

  await t('permissions are per Host: chen can allow local reads for an hour; alice\'s table is untouched', async () => {
    const r = B.world.commands.get('relay-permit').handler({ rawInput: 'read.local 60' })
    assert.equal(r.kind, 'success')
    assert.equal(B.relay.permissions.decide('read.local'), 'allow')
    assert.equal(A.relay.permissions.decide('read.local'), 'ask')
  })

  await t('after closing the original Session the answer stays in the inbox with its local source, never in another Session', async () => {
    aliceFront.agent.session.header.title = '本机登录页讨论'
    A.world.ctx.get = key => key === 'workspaceRegistry' ? { list: () => [{ id: 'ws-alice', path: '/tmp/frontend', title: '私人项目名' }] } : undefined
    const { request } = await A.tool('relay_request').execute({ action: 'ask', repo: REPO, number: '12', to: 'chen', text: '还需要验证码吗？' }, { agent: aliceFront.agent })
    const published = tracker.state.comments.get(12).find(c => c.id === request.commentId)
    assert.doesNotMatch(published.body, /ws-alice|私人项目名|本机登录页讨论|sess-alice-front|\/tmp\/frontend/)
    for (const fn of A.world.handlers.get('agent/disposed') ?? []) fn({ agent: aliceFront.agent })
    A.world.agentMap.delete(aliceFront.agent.id)
    await B.tool('relay_request').execute({ action: 'reply', repo: REPO, number: '12', requestCommentId: String(request.commentId), text: '@alice 需要验证码' }, { agent: chenBack.agent })
    await A.relay.onEvent({ repo: REPO, number: 12, reason: 'mention' })
    const entry = A.relay.inbox.list().find(e => e.requestId === request.id)
    assert.equal(entry?.reason, 'answered')
    assert.equal(entry.sessionId, aliceFront.agent.id)
    assert.equal(entry.workspaceId, 'ws-alice')
    assert.match(entry.answer, /需要验证码/)
    assert.doesNotMatch(aliceOther.text(), /需要验证码/)
    assert.ok((await A.relay.deliverEvent(entry, aliceOther.agent.id)).error)
    assert.doesNotMatch(aliceOther.text(), /需要验证码/)
    await A.relay.onEvent({ repo: REPO, number: 12, reason: 'mention' })
    assert.equal(A.relay.inbox.list().filter(e => e.requestId === request.id).length, 1)
    A.world.agentMap.set(aliceFront.agent.id, aliceFront.agent)
    for (const fn of A.world.handlers.get('agent/created') ?? []) fn({ agent: aliceFront.agent })
    const accepted = await A.world.commands.get('relay-accept').handler({ agent: aliceOther.agent, rawInput: String(entry.seq) })
    assert.equal(accepted.kind, 'success')
    assert.match(aliceFront.text(), /需要验证码/)
    assert.doesNotMatch(aliceOther.text(), /需要验证码/)
  })
} finally {
  for (const h of [A, B]) if (h) for (const d of h.world.effects) if (typeof d === 'function') d()
  await new Promise((r) => tracker.server.close(r))
  for (const host of [A, B]) if (host) rmSync(host.dir, { recursive: true, force: true })
}

console.log(`two hosts: ${passed} passed${process.exitCode ? ' (with failures)' : ''}`)
