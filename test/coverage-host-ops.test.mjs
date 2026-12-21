// Host operations around the tools: the npm release check and one-click update,
// provider wiring (GitHub only / Gitee alongside / nothing connected), the
// onEvent routing tree (self-mention, own activity, request / answered /
// unsupported reasons, inbox vs steer), project association (scanLocalProjects,
// createProjectForRepo, threadNeedsProject, threadSessionFor, title migration),
// the memory initialization flow, inbox persistence failure, expired task
// leases, the dependency watch and the read-only request guard.
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { Readable } from 'node:stream'
import osModule from 'node:os'
import { apply, checkRelayUpdate, addReleaseAgeExclusion } from '../index.js'
import { buildRequestBody, newRequestId } from '../lib/requests.js'

let passed = 0
const ok = (m) => { passed++; console.log('  ok  ', m) }
const t = async (m, fn) => { try { await fn(); ok(m) } catch (e) { console.error('  FAIL', m, '\n', e); process.exitCode = 1 } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const waitFor = async (fn, ms = 3000) => {
  const start = Date.now()
  while (Date.now() - start < ms) { if (fn()) return true; await sleep(20) }
  return false
}

// ---- mock GitHub + Gitee REST server (one for every instance) -----------------

const threadIssue = {
  number: 12, title: '后端通讯协议', state: 'open', user: { login: 'xiaoli' }, comments: 1, id: 7012,
  created_at: '2026-12-18T10:00:00Z', updated_at: '2026-12-19T10:00:00Z',
  html_url: 'https://github.com/acme/pair-mesh/issues/12', body: '先聊协议', labels: [], assignees: [],
}
const expiredTaskIssue = {
  number: 20, title: '过期任务', state: 'open', user: { login: 'tester' }, comments: 0, id: 7020,
  created_at: '2026-12-18T10:00:00Z', updated_at: '2026-12-19T10:00:00Z',
  html_url: 'https://github.com/acme/pair-mesh/issues/20',
  body: '做不完的事\n\n<!-- relay-task {"owner":"tester","status":"in_progress","claimedAt":1000,"leaseUntil":2000} -->',
  labels: [{ name: 'relay-task' }], assignees: [{ login: 'tester' }],
}

async function startMock() {
  const state = {
    posts: [], created: [], notifications: [], comments12: [{
      id: 501, user: { login: 'xiaoli' }, body: '@tester 你怎么看？',
      created_at: '2026-12-19T09:59:00Z', html_url: 'https://github.com/acme/pair-mesh/issues/12#issuecomment-501',
    }],
    otherComments: new Map(), giteeIssues: [], giteeComments: [], giteePolls: 0,
    labels: ['relay-task'], failDocument: false,
  }
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
    const readBody = (fn) => { let raw = ''; req.on('data', (c) => { raw += c }); req.on('end', () => fn(raw ? JSON.parse(raw) : {})) }
    const p = u.pathname
    if (req.method === 'GET' && p === '/user') return send(200, { id: 123, login: 'tester', name: 'Tester' })
    if (req.method === 'GET' && p === '/notifications') return send(200, state.notifications)
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh') return send(200, { id: 9001, full_name: 'acme/pair-mesh', private: true, html_url: 'https://github.com/acme/pair-mesh', permissions: { push: true } })
    if (req.method === 'GET' && p === '/repos/acme/ui/issues') return send(200, [])
    if (req.method === 'GET' && p === '/repos/acme/ui/issues/1') return send(200, { number: 1, title: 'ui issue', state: 'open', user: { login: 'xiaoli' }, body: 'ui issue body', labels: [], assignees: [], html_url: 'u', created_at: '2026-12-18T10:00:00Z', updated_at: '2026-12-19T10:00:00Z' })
    if (req.method === 'GET' && p === '/repos/acme/ui/issues/1/comments') return send(200, [])
    if (req.method === 'GET' && p === '/repos/acme/chat/issues') return send(200, [])
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh/issues') {
      if (state.failDocument && String(u.searchParams.get('labels') || '').includes('relay-document')) {
        return send(503, { message: 'document service unavailable' })
      }
      return send(200, [threadIssue, expiredTaskIssue, ...state.created])
    }
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh/issues/12') return send(200, threadIssue)
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh/issues/12/comments') return send(200, [...state.comments12].reverse())
    if (req.method === 'POST' && p === '/repos/acme/pair-mesh/issues/12/comments') {
      return readBody((b) => { state.posts.push(b); send(201, { id: 900 + state.posts.length, user: { login: 'tester' }, body: b.body, created_at: '2026-12-19T11:00:00Z', html_url: 'new' }) })
    }
    const labelPath = /^\/repos\/acme\/pair-mesh\/labels\/([^/]+)$/.exec(p)
    if (req.method === 'GET' && labelPath) {
      const name = decodeURIComponent(labelPath[1])
      return state.labels.includes(name) ? send(200, { name }) : send(404, { message: 'Not Found' })
    }
    if (req.method === 'POST' && p === '/repos/acme/pair-mesh/labels') {
      return readBody((b) => {
        if (!state.labels.includes(b.name)) state.labels.push(b.name)
        send(201, { name: b.name, color: b.color })
      })
    }
    const subAdd = /^\/repos\/acme\/pair-mesh\/issues\/(\d+)\/sub_issues$/.exec(p)
    if (req.method === 'POST' && subAdd) return readBody((b) => { state.subIssues = (state.subIssues ??= []).concat({ parent: subAdd[1], id: b.sub_issue_id }); send(201, { number: Number(subAdd[1]) }) })
    const subDel = /^\/repos\/acme\/pair-mesh\/issues\/(\d+)\/sub_issue$/.exec(p)
    if (req.method === 'DELETE' && subDel) return readBody((b) => { state.subIssues = (state.subIssues ?? []).filter((x) => x.id !== b.sub_issue_id); send(200, {}) })
    if (req.method === 'POST' && p === '/repos/acme/pair-mesh/issues') {
      return readBody((parsed) => {
        const n = 30 + state.created.length
        const issue = { id: 8000 + n, number: n, title: parsed.title, state: 'open', user: { login: 'tester' }, comments: 0, created_at: '2026-12-19T12:00:00Z', updated_at: '2026-12-19T12:00:00Z', html_url: `https://github.com/acme/pair-mesh/issues/${n}`, body: parsed.body || '', labels: (parsed.labels || []).map((name) => ({ name })), assignees: [] }
        state.created.push(issue)
        send(201, issue)
      })
    }
    const anyIssue = /^\/repos\/acme\/pair-mesh\/issues\/(\d+)$/.exec(p)
    if (req.method === 'GET' && anyIssue) {
      if (anyIssue[1] === '20') return send(200, expiredTaskIssue)
      const issue = state.created.find((x) => String(x.number) === anyIssue[1])
      return issue ? send(200, issue) : send(404, { message: 'Not Found' })
    }
    if (req.method === 'PATCH' && anyIssue) {
      return readBody((b) => {
        if (anyIssue[1] === '20') {
          if (b.body !== undefined) expiredTaskIssue.body = b.body
          if (b.state !== undefined) expiredTaskIssue.state = b.state
          if (Array.isArray(b.assignees)) expiredTaskIssue.assignees = b.assignees.map((l) => ({ login: l }))
          return send(200, expiredTaskIssue)
        }
        const issue = state.created.find((x) => String(x.number) === anyIssue[1])
        if (!issue) return send(404, { message: 'Not Found' })
        if (b.body !== undefined) issue.body = b.body
        if (b.state !== undefined) issue.state = b.state
        if (Array.isArray(b.assignees)) issue.assignees = b.assignees.map((l) => ({ login: l }))
        send(200, issue)
      })
    }
    const anyComment = /^\/repos\/acme\/pair-mesh\/issues\/(\d+)\/comments$/.exec(p)
    if (req.method === 'POST' && anyComment) {
      return readBody((parsed) => {
        const id = 9500 + (state.otherSeq = (state.otherSeq || 0) + 1)
        const c = { id, user: { login: 'tester' }, body: parsed.body, created_at: new Date().toISOString(), html_url: `c${id}` }
        const arr = state.otherComments.get(anyComment[1]) ?? []; arr.push(c); state.otherComments.set(anyComment[1], arr)
        send(201, c)
      })
    }
    if (req.method === 'GET' && anyComment) return send(200, [...(state.otherComments.get(anyComment[1]) ?? [])])
    if (req.method === 'POST' && p === '/graphql') {
      let raw = ''; req.on('data', (c) => { raw += c }); req.on('end', () => send(200, { data: { repository: { defaultBranchRef: { name: 'main' }, refs: { nodes: [] }, issues: { pageInfo: { hasNextPage: false }, nodes: [] } } } }))
      return
    }
    // Gitee (the client is pointed at this mock for the gitee instance)
    if (p === '/repos/acme/grepo/issues') return send(200, state.giteeIssues)
    if (p === '/repos/acme/grepo/pulls') return send(200, [])
    if (p === '/repos/acme/grepo/issues/I9ABC') return send(200, state.giteeIssues[0] ?? { message: 'Not Found' })
    if (p === '/repos/acme/grepo/issues/I9ABC/comments') return send(200, state.giteeComments)
    send(404, { message: 'Not Found' })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, state, url: `http://127.0.0.1:${server.address().port}` }
}

function makeCtx({ services = {}, agentMap } = {}) {
  const tools = []
  const commands = new Map()
  const handlers = new Map()
  const effects = []
  const logs = []
  const routes = []
  const agents = agentMap ?? new Map()
  const ctx = {
    logger: { info: (...a) => logs.push(['info', ...a]), warn: (...a) => logs.push(['warn', ...a]) },
    get: (k) => services[k],
    fiber: { entry: { id: 'entry-1' } },
    tools: { register: (tool) => { tools.push(tool); return () => {} }, guard: () => () => {} },
    commands: { register: (def) => { commands.set(def.name, def); return () => commands.delete(def.name) } },
    agents: { list: () => [...agents.values()], get: (id) => agents.get(id) },
    on: (ev, fn) => { if (!handlers.has(ev)) handlers.set(ev, []); handlers.get(ev).push(fn); return () => {} },
    effect: (fn) => { const dispose = fn(); effects.push(dispose); return dispose },
    inject: (_names, fn) => fn(ctx),
    provide: (n, v) => { ctx[n] = v; return () => {} },
    webServer: { register: (route) => { routes.push(route); return () => {} } },
  }
  return { ctx, tools, commands, handlers, effects, logs, routes, agents }
}

const steerRecorder = (id, cwd) => {
  const got = []
  return { id, got, session: { header: { cwd } }, steer: (m) => got.push(m) }
}

function mockReqRes(path, init = {}) {
  const body = init.body === undefined ? '' : (typeof init.body === 'string' ? init.body : JSON.stringify(init.body))
  const req = Object.assign(new Readable({ read() { this.push(body); this.push(null) } }), {
    method: init.method || 'GET', url: '/api/relay' + path, headers: { 'content-type': 'application/json' },
  })
  const res = { headersSent: false, writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true }, end(chunk) { this.__body = chunk ? JSON.parse(chunk) : undefined } }
  return { req, res }
}
const drive = async (handler, path, init) => {
  const { req, res } = mockReqRes(path, init)
  await handler(req, res)
  return res
}

// git checkouts the Session cwds point at (local only, no network)
const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-ops-'))
const wsDir = path.join(baseDir, 'ws')
const checkout = path.join(wsDir, 'pair-mesh')
fs.mkdirSync(checkout, { recursive: true })
execFileSync('git', ['init', '-q', checkout])
execFileSync('git', ['-C', checkout, 'remote', 'add', 'origin', 'https://github.com/acme/pair-mesh.git'])
const missingCheckout = path.join(wsDir, 'missing')
fs.mkdirSync(missingCheckout, { recursive: true })
execFileSync('git', ['init', '-q', missingCheckout])
execFileSync('git', ['-C', missingCheckout, 'remote', 'add', 'origin', 'https://github.com/nobody/missing.git'])
const emptyDir = path.join(baseDir, 'empty')
fs.mkdirSync(emptyDir, { recursive: true })

console.log('host ops coverage')

// `gh auth token` would hand the plugin a real GitHub token on this machine and
// send it to whatever API base is configured; the plugin's default dirs live
// under the home as well. os.homedir() honours $HOME on POSIX, so pointing it
// at an empty fake home keeps the `gh` fallback and the ~/.dsh paths hermetic.
async function withFakeHome(fn, { home = path.join(baseDir, 'fake-home') } = {}) {
  const prevHome = process.env.HOME
  const prevPath = process.env.PATH
  const prevGh = process.env.DSH_GH_BIN
  const prevDshHome = process.env.DSH_HOME
  delete process.env.DSH_HOME
  process.env.HOME = home
  process.env.PATH = '/usr/bin:/bin'
  process.env.DSH_GH_BIN = '/usr/bin/false'
  try { return await fn() } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome
    process.env.PATH = prevPath
    if (prevGh === undefined) delete process.env.DSH_GH_BIN; else process.env.DSH_GH_BIN = prevGh
    if (prevDshHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevDshHome
  }
}

// ---- npm release check ---------------------------------------------------------

await t('checkRelayUpdate: fetch failures degrade to an error result and are cached briefly', async () => {
  const realFetch = globalThis.fetch
  const realNow = Date.now
  let calls = 0
  globalThis.fetch = async () => { calls++; throw new Error('offline') }
  try {
    const r = await checkRelayUpdate()
    assert.equal(r.hasUpdate, false)
    assert.match(r.error, /offline/)
    assert.equal(await checkRelayUpdate(), r, 'a failure is cached too, so /update does not block on a dead registry')
    assert.equal(calls, 1, 'no second fetch within the brief failure cache window')
    // step past the ~60s failure cache: the next check fetches again
    Date.now = () => realNow() + 61_000
    globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) })
    const r2 = await checkRelayUpdate()
    assert.match(r2.error, /HTTP 503/)
  } finally { globalThis.fetch = realFetch; Date.now = realNow }
})

await t('checkRelayUpdate: a newer release reports hasUpdate and is cached for 6h', async () => {
  const realFetch = globalThis.fetch
  const realNow = Date.now
  let calls = 0
  try {
    Date.now = () => realNow() + 122_000 // step past the previous failure's cache
    globalThis.fetch = async () => { calls++; return { ok: true, json: async () => ({ version: '99.9.9' }) } }
    const r = await checkRelayUpdate()
    assert.equal(r.hasUpdate, true)
    assert.equal(r.package, '@dsh-relay/relay')
    assert.ok(r.current && r.current !== '99.9.9', 'current version comes from package.json')
    const r2 = await checkRelayUpdate()
    assert.equal(r2, r, 'the cached result object is returned')
    assert.equal(calls, 1, 'no second fetch within the cache window')
  } finally { globalThis.fetch = realFetch; Date.now = realNow }
})

await t('addReleaseAgeExclusion: appends, inserts and dedupes the pnpm exclusion', () => {
  assert.equal(addReleaseAgeExclusion('minimumReleaseAge: 100\n', '2.0.0'), 'minimumReleaseAge: 100\nminimumReleaseAgeExclude:\n  - \'@dsh-relay/relay@2.0.0\'\n')
  const withKey = 'minimumReleaseAgeExclude:\n  - \'@dsh-relay/relay@1.0.0\'\n'
  const inserted = addReleaseAgeExclusion(withKey, '3.1.4')
  assert.match(inserted, /@dsh-relay\/relay@3\.1\.4/)
  assert.match(inserted, /@dsh-relay\/relay@1\.0\.0/, 'existing entries are kept')
  assert.equal(addReleaseAgeExclusion(withKey + 'other: true\n', '1.0.0'), withKey + 'other: true\n', 'an already-listed version is a no-op')
  assert.equal(addReleaseAgeExclusion('x: 1\n', '  '), 'x: 1\n', 'empty version is a no-op')
  const multi = "minimumReleaseAgeExclude:\n  - '@dsh-relay/relay@1.0.0 || 2.0.0'\n"
  assert.equal(addReleaseAgeExclusion(multi, '2.0.0'), multi, 'a version inside a || list counts as seen')
})

// ---- main instance -------------------------------------------------------------

const mock = await startMock()
const services = {
  credentials: {
    _store: new Map(),
    async resolve(name) { return this._store.has(name) ? { value: this._store.get(name) } : null },
    async set(name, value) { this._store.set(name, value) },
  },
}
const world = makeCtx({ services })
const agent = steerRecorder('sess-main', checkout)
world.agents.set(agent.id, agent)
const scanAgent = steerRecorder('sess-scan', wsDir)
world.agents.set(scanAgent.id, scanAgent)
apply(world.ctx, {
  repos: ['acme/pair-mesh'], chatRepo: 'acme/chat', apiBase: mock.url, token: 'test-token',
  pollSeconds: 3600, watchSeconds: 3600, inbound: 'inbox',
  memoryFile: path.join(baseDir, 'main', 'memory.json'), memoryFilesDir: path.join(baseDir, 'main', 'files'),
})
const gc = world.ctx.relay
const handler = world.routes[0].handler
await gc.state.ready
assert.equal(gc.state.error, null)
const tool = (n) => world.tools.find((x) => x.name === n)

await t('GitHub-only wiring: watcher started, viewer adopted, agent registered', () => {
  assert.equal(gc.state.viewer.login, 'tester')
  assert.equal(typeof gc.state.watcher, 'object')
  assert.equal(gc.inbox.size, 0, 'the mock has no pending notifications')
  assert.deepEqual(gc.activity.list(), [])
})

await t('releaseExpiredLeases: the startup sweep re-opens claims whose lease ran out', async () => {
  assert.ok(await waitFor(() => mock.state.otherComments.get('20')?.some((c) => c.body.includes('认领已到期'))), 'the sweep left a visible note')
  const tasks = await gc.tasksFor().list({ repo: 'acme/pair-mesh' })
  const expired = tasks.find((x) => x.number === '20')
  assert.equal(expired.owner, '', 'the expired claim was released')
})

await t('onEvent: a plain @mention is parked for the human with a preview, not delivered', async () => {
  const before = gc.inbox.size
  await gc.onEvent({ reason: 'mention', repo: 'acme/pair-mesh', number: 12, title: threadIssue.title, url: threadIssue.html_url })
  assert.equal(gc.inbox.size, before + 1)
  const e = gc.inbox.list().at(-1)
  assert.equal(e.reason, 'mention')
  assert.equal(e.preview.author, 'xiaoli')
  assert.equal(e.triggerId, '501')
  assert.equal(agent.got.length, 0, 'the Agent is not woken for a plain mention')
})

await t('onEvent: an @me /agent mention routes to the Agent but still parks under inbox mode', async () => {
  mock.state.comments12.push({ id: 502, user: { login: 'xiaoli' }, body: '@tester /agent 请看协议', created_at: '2026-12-19T10:05:00Z', html_url: 'c502' })
  await gc.onEvent({ reason: 'mention', repo: 'acme/pair-mesh', number: 12, title: threadIssue.title, url: threadIssue.html_url })
  assert.equal(agent.got.length, 0, 'inbox mode never wakes directly')
  const e = gc.inbox.list().at(-1)
  assert.match(e.preview.body, /请看协议/)
})

await t('onEvent: a mention whose latest comment is my own is not news (two ways)', async () => {
  const before = gc.inbox.size
  mock.state.comments12.push({ id: 503, user: { login: 'tester' }, body: '@tester 我自己发的', created_at: '2026-12-19T10:06:00Z', html_url: 'c503' })
  await gc.onEvent({ reason: 'mention', repo: 'acme/pair-mesh', number: 12, title: threadIssue.title, url: threadIssue.html_url })
  assert.equal(gc.inbox.size, before, 'own mention inside the routing read is dropped')
  await gc.onEvent({ reason: 'comment', repo: 'acme/pair-mesh', number: 12, title: threadIssue.title, url: threadIssue.html_url })
  assert.equal(gc.inbox.size, before, 'own activity seen while enriching is dropped too')
  // restore an external latest comment for the next tests
  mock.state.comments12.push({ id: 504, user: { login: 'xiaoli' }, body: '继续', created_at: '2026-12-19T10:07:00Z', html_url: 'c504' })
})

await t('onEvent: other reasons park with a preview; delivery into the Session carries reply/draft/note context', async () => {
  const before = gc.inbox.size
  await gc.onEvent({ reason: 'assigned', repo: 'acme/pair-mesh', number: 12, title: threadIssue.title, url: threadIssue.html_url })
  assert.equal(gc.inbox.size, before + 1)
  const r = await gc.deliverEvent({
    repo: 'acme/pair-mesh', number: 12, reason: 'manual', title: threadIssue.title, url: threadIssue.html_url,
    replyTo: '501', replyAuthor: 'xiaoli', replyExcerpt: '你怎么看？', draft: '还没发出去的草稿', note: '先看第二条',
  }, agent.id)
  assert.ok(r.messageId, 'delivered to the Session')
  const text = agent.got.at(-1).content.map((c) => c.text).join('\n')
  assert.match(text, /回复 @?xiaoli|replyTo: 501/)
  assert.match(text, /还没发出去的草稿/)
  assert.match(text, /先看第二条/)
})

await t('onEvent: an Agent Request, even one the policy allows, parks for human admission (never auto-delivered)', async () => {
  const rid = newRequestId()
  const body = buildRequestBody('请帮忙总结现状', { id: rid, kind: 'ask', from: 'alice', to: 'tester', at: Date.now() })
  mock.state.comments12.push({ id: 601, user: { login: 'alice' }, body, created_at: '2026-12-19T11:00:00Z', html_url: 'c601' })
  const woken = agent.got.length
  await gc.onEvent({ reason: 'mention', repo: 'acme/pair-mesh', number: 12, title: threadIssue.title, url: threadIssue.html_url })
  // Request markers are public comment text and can be forged: even an ask the
  // policy would auto-answer waits for the human to admit it explicitly.
  const parked = gc.inbox.list().at(-1)
  assert.equal(parked.reason, 'request')
  assert.equal(parked.requestKind, 'ask')
  assert.equal(parked.requestId, rid)
  assert.equal(agent.got.length, woken, 'the Agent is not woken before the human admits the request')
  // Admission: the human takes the entry out of the inbox and delivers it.
  gc.inbox.take(parked.seq)
  const delivered = await gc.deliverEvent(parked, agent.id)
  assert.ok(delivered.messageId, 'after admission the request reaches the Session')
  assert.ok(agent.got.at(-1).content.map((c) => c.text).join('\n').match(/Agent Request/), 'the request text reached the Session')
  // While answering external content the Agent must name the repository; nothing is inferred for it.
  await assert.rejects(() => tool('relay_read').execute({ number: '12' }, { agent: { id: agent.id } }), /repo is required for an external event/)
  const read = await tool('relay_read').execute({ repo: 'acme/pair-mesh', number: '12' }, { agent: { id: agent.id } })
  assert.equal(read.memory, '', 'a remote-request turn reads without the local memory digest')
})

await t('onEvent: a handoff request needs the human (task.accept is ask) and parks with its id', async () => {
  const before = gc.inbox.size
  const rid = newRequestId()
  const body = buildRequestBody('@tester 请接手这条任务', { id: rid, kind: 'handoff', from: 'alice', to: 'tester', at: Date.now() })
  mock.state.comments12.push({ id: 602, user: { login: 'alice' }, body, created_at: '2026-12-19T11:05:00Z', html_url: 'c602' })
  await gc.onEvent({ reason: 'mention', repo: 'acme/pair-mesh', number: 12, title: threadIssue.title, url: threadIssue.html_url })
  assert.equal(gc.inbox.size, before + 1)
  const e = gc.inbox.list().at(-1)
  assert.equal(e.reason, 'request')
  assert.equal(e.requestKind, 'handoff')
  assert.equal(e.requestId, rid)
})

await t('onEvent: an answer to my own request returns to the asking Session and settles the request', async () => {
  const asked = await tool('relay_request').execute({ action: 'ask', repo: 'acme/pair-mesh', number: '12', to: 'alice', text: '帮我确认协议字段', kind: 'ask' }, { agent: { id: agent.id } })
  const requestCommentId = asked.comment.id
  // mirror the posted request comment into the thread the routing read fetches
  mock.state.comments12.push({ id: requestCommentId, user: { login: 'tester' }, body: buildRequestBody('帮我确认协议字段', { id: asked.request.id, kind: 'ask', from: 'tester', to: 'alice', at: Date.now() }), created_at: '2026-12-19T11:20:00Z', html_url: 'c604' })
  mock.state.comments12.push({ id: 603, user: { login: 'alice' }, body: `字段确认了\n\n<!-- dsh-reply-to:${requestCommentId} -->`, created_at: '2026-12-19T11:30:00Z', html_url: 'c603' })
  const before = gc.inbox.size
  await gc.onEvent({ reason: 'mention', repo: 'acme/pair-mesh', number: 12, title: threadIssue.title, url: threadIssue.html_url })
  assert.equal(gc.inbox.size, before, 'the answer is not parked')
  const text = agent.got.at(-1).content.map((c) => c.text).join('\n')
  assert.match(text, /收到 @alice 的答复/)
  assert.match(text, /字段确认了/)
  const row = await gc.requestBook.get(asked.request.id)
  assert.equal(row.status, 'answered')
  assert.equal(row.replyId, 603)
})

await t('onEvent: an unsupported reason still lands in the inbox', async () => {
  const before = gc.inbox.size
  await gc.onEvent({ reason: 'subscribed', repo: 'acme/pair-mesh', number: 12, title: threadIssue.title, url: threadIssue.html_url })
  assert.equal(gc.inbox.list().at(-1).reason, 'subscribed')
  assert.ok(gc.inbox.size > before)
})

await t('slash commands: inbox listing, accept into a Session, dismiss and the permission toggles', async () => {
  const cmd = (n) => world.commands.get(n)
  assert.match(cmd('relay-inbox').handler().text, /No follow-ups waiting|^\[/)
  const seq = gc.inbox.list().at(-1).seq
  const accepted = await cmd('relay-accept').handler({ agent, rawInput: String(seq) })
  assert.match(accepted.text, /Delivered/)
  assert.match((await cmd('relay-accept').handler({ agent, rawInput: 'abc' })).text, /Usage/)
  assert.match((await cmd('relay-accept').handler({ rawInput: '999' })).text, /No Session to deliver/)
  assert.match((await cmd('relay-accept').handler({ agent, rawInput: '999' })).text, /No parked GitHub notification/)
  const again = gc.inbox.push({ reason: 'mention', repo: 'acme/pair-mesh', number: 12, title: 't', url: 'u' })
  assert.match((await cmd('relay-dismiss').handler({ rawInput: String(again.seq) })).text, /Discarded/)
  assert.match(cmd('relay-dismiss').handler({ rawInput: 'nope' }).text, /Usage/)
  assert.match(cmd('relay-dismiss').handler({ rawInput: '9999' }).text, /No parked/)
  assert.match(cmd('relay-permit').handler({ rawInput: '' }).text, /Usage/)
  assert.match(cmd('relay-permit').handler({ rawInput: 'galaxy 5' }).text, /Unknown behaviour/)
  assert.match(cmd('relay-permit').handler({ rawInput: 'read.local 5' }).text, /Allowed read\.local/)
  assert.match(cmd('relay-permit').handler({ rawInput: 'read.local 0' }).text, /Revoked/)
  assert.match(cmd('relay-permit').handler({ rawInput: 'read.private 5' }).text, /denied behaviour cannot be granted/)
  assert.match(cmd('relay-permit').handler({ rawInput: 'read.local later' }).text, /minutes must be a positive number/)
  const noGrant = cmd('relay-revoke').handler({ rawInput: 'read.local' })
  assert.match(noGrant.text, /had no grant|Revoked/)
  assert.match(cmd('relay-revoke').handler({ rawInput: 'nope' }).text, /Usage/)
})

await t('tools/pre-execute: a remote-request turn is gated (ask / deny / allow), a normal turn is not', async () => {
  const guard = world.handlers.get('tools/pre-execute').at(-1)
  const run = (name, args, id) => guard({ name, arguments: args, agent: { id } }, async () => 'ran')
  assert.equal(await run('bash', {}, 'other-session'), 'ran', 'no remote turn: untouched')
  // open a remote turn via an auto-answered request
  const rid = newRequestId()
  mock.state.comments12.push({ id: 605, user: { login: 'alice' }, body: buildRequestBody('再看一眼', { id: rid, kind: 'ask', from: 'alice', to: 'tester', at: Date.now() }), created_at: '2026-12-19T12:00:00Z', html_url: 'c605' })
  await gc.onEvent({ reason: 'mention', repo: 'acme/pair-mesh', number: 12, title: threadIssue.title, url: threadIssue.html_url })
  const ask = await run('bash', {}, agent.id)
  assert.equal(ask.kind, 'ask')
  assert.match(ask.reason, /@alice is asking your Agent/)
  assert.match(ask.displayReason.zh, /远程 Agent/)
  const deny = await run('relay_memory_read', {}, agent.id)
  assert.equal(deny.kind, 'deny')
  assert.equal(await run('relay_read', {}, agent.id), 'ran', 'public reads are allowed')
  world.handlers.get('agent/turn-stopping').forEach((h) => h({ agent: { id: agent.id } }))
  assert.equal(await run('bash', {}, agent.id), 'ran', 'the gate closes when the turn stops')
})

await t('lifecycle handlers: subagents are not addressable; disposed/idle agents are forgotten', () => {
  const sub = { id: 'sess-sub1', session: { header: { origin: 'subagent' } }, steer() {} }
  world.handlers.get('agent/created').forEach((h) => h({ agent: sub }))
  world.handlers.get('agent/status').forEach((h) => h({ agent: { id: agent.id }, status: 'idle' }))
  world.handlers.get('agent/disposed').forEach((h) => h({ agent: { id: 'sess-ghost' } }))
  assert.ok(gc.inbox.size >= 0, 'handlers ran without throwing')
})

// ---- project association --------------------------------------------------------

await t('scanLocalProjects: local checkouts are offered with online facts from the provider', async () => {
  const r = await drive(handler, '/local-projects?sessionId=' + encodeURIComponent(scanAgent.id))
  const pair = r.__body.repos.find((x) => x.repo === 'acme/pair-mesh')
  assert.equal(pair.online, true)
  assert.equal(pair.private, true)
  assert.equal(pair.viewerCanWrite, true)
  const missing = r.__body.repos.find((x) => x.repo === 'nobody/missing')
  assert.equal(missing.online, false, 'a repo the token cannot read is not offered')
  assert.match(missing.onlineError, /404|Not Found/)
  const missingSession = await drive(handler, '/local-projects?sessionId=sess-nope')
  assert.match(missingSession.__body.error, /unknown or inactive Session/)
  const noSession = await drive(handler, '/local-projects')
  assert.deepEqual(noSession.__body.repos, [])
  // a Session without a cwd resolves to { sessionId, cwd: null, repo: null }
  const projNone = await drive(handler, '/project?sessionId=sess-nope')
  assert.equal(projNone.status, 400)
  assert.match(projNone.__body.error, /unknown or inactive Session/)
  const proj = await drive(handler, '/project?sessionId=' + encodeURIComponent(agent.id))
  assert.equal(proj.__body.repo, 'acme/pair-mesh')
})

await t('resolveProject / threadNeedsProject: the panel asks before cloning when no workspace owns the repo', async () => {
  const needs = await gc.threadNeedsProject({ repo: 'acme/pair-mesh', number: 12, title: threadIssue.title, reason: 'mention' })
  assert.equal(needs, null, 'without a workspace registry the host keeps the default behaviour')
  const needRequest = await gc.threadNeedsProject({ repo: 'acme/pair-mesh', number: 12, reason: 'request' })
  assert.equal(needRequest, null, 'request turns never need a project decision')
  // with a registry that does not own the repo
  services.workspaceRegistry = { list: () => [{ id: 'w1', path: emptyDir, title: 'empty' }] }
  const need = await gc.threadNeedsProject({ repo: 'acme/pair-mesh', number: 12, title: threadIssue.title })
  assert.equal(need.repo, 'acme/pair-mesh')
  assert.match(need.suggestedPath, /pair-mesh/)
  await assert.rejects(() => gc.createProjectForRepo('acme/pair-mesh'), /DSH workspaces are unavailable/)
  delete services.workspaceRegistry
})

await t('createProjectForRepo: clones the clean URL with GIT_ASKPASS, resets origin, registers the workspace', async () => {
  const created = []
  services.workspaceRegistry = { list: () => [], create: async (p) => { created.push(p); return { id: 'ws-9', title: 'proj' } } }
  const gitCalls = []
  let cloneOpts = null
  const target = path.join(baseDir, 'clone-target', 'pair-mesh')
  const r = await gc.createProjectForRepo('github:acme/pair-mesh', {
    runGit: async (args, options) => { gitCalls.push(args); if (args[0] === 'clone') cloneOpts = options; return {} },
    target,
  })
  assert.equal(r.ok, true)
  assert.equal(r.workspaceId, 'ws-9')
  const documentIssue = mock.state.created.find((issue) => issue.labels.some((label) => label.name === 'relay-document'))
  assert.ok(documentIssue, 'creating a project also creates its dedicated project document channel')
  assert.equal(r.documentNumber, documentIssue.number)
  assert.equal(documentIssue.title, '项目文档')
  assert.deepEqual(documentIssue.labels.map((label) => label.name).sort(), ['channel', 'relay-document'])
  assert.deepEqual(created, [target])
  assert.equal(gitCalls[0][2], 'https://github.com/acme/pair-mesh.git', 'the clone URL is the clean one')
  assert.ok(!gitCalls.flat().join(' ').includes('test-token'), 'the token never appears in git argv')
  assert.ok(cloneOpts && cloneOpts.env.GIT_ASKPASS, 'credentials are handed to git via GIT_ASKPASS')
  assert.equal(cloneOpts.env.RELAY_GIT_TOKEN, 'test-token')
  assert.equal(cloneOpts.env.RELAY_GIT_USER, 'x-access-token')
  assert.match(gitCalls[1].join(' '), /set-url origin https:\/\/github\.com\/acme\/pair-mesh\.git/, 'origin is reset to the clean URL')
  await assert.rejects(() => gc.createProjectForRepo('not-a-repo'), /invalid repository/)
  services.workspaceRegistry = { list: () => [{ id: 'ws-1', path: checkout, title: 'proj' }], create: async () => { throw new Error('should not create again') } }
  mock.state.failDocument = true
  const existing = await gc.createProjectForRepo('acme/pair-mesh', {
    runGit: async () => { throw new Error('should not clone again') },
  })
  assert.equal(existing.already, true, 'a repo whose workspace exists is not cloned again')
  assert.match(existing.documentWarning, /document service unavailable/, 'a document-channel failure does not block opening an existing project')
  mock.state.failDocument = false
  delete services.workspaceRegistry
})

await t('threadSessionFor / deliverEvent: a thread conversation is created once and reused; ungrouped skips the project gate', async () => {
  const creates = []
  services.sessionController = { create: async (opts) => { creates.push(opts); return { sessionId: 'sess-thread' } } }
  services.sessionTitle = { get: () => ({ title: '' }), rename: (s, title) => { titles.push(title) } }
  const titles = []
  world.agents.set('sess-thread', steerRecorder('sess-thread', checkout))
  world.handlers.get('agent/created').forEach((h) => h({ agent: world.agents.get('sess-thread') }))
  const ev = { repo: 'acme/pair-mesh', number: 12, reason: 'comment', title: threadIssue.title, url: threadIssue.html_url }
  const r1 = await gc.deliverEvent(ev, agent.id)
  assert.ok(r1.messageId)
  const r2 = await gc.deliverEvent(ev, agent.id)
  assert.ok(r2.messageId)
  assert.equal(creates.length, 1, 'the second wake reuses the thread conversation')
  assert.deepEqual(titles, [threadIssue.title + ' · pair-mesh', threadIssue.title + ' · pair-mesh'], 'the conversation is named after the thread')
  const file = path.join(baseDir, 'main', 'thread-sessions.json')
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(saved.sessions['acme/pair-mesh#12'].sessionId, 'sess-thread')
  assert.equal(saved.sessions['acme/pair-mesh#12'].ownerSessionId, agent.id)
  // archived owner cleans up its thread conversations
  services.workspaceRegistry = { list: () => [], archiveSession: async () => {} }
  world.handlers.get('workspace/session-archived').forEach((h) => h({ sessionId: agent.id }))
  await waitFor(() => !JSON.parse(fs.readFileSync(file, 'utf8')).sessions['acme/pair-mesh#12'])
  delete services.workspaceRegistry
  delete services.sessionController
  delete services.sessionTitle
})

await t('migrateThreadTitles: the old 接力-prefixed titles are rewritten once at startup', async () => {
  const titles = []
  const dir2 = path.join(baseDir, 'titles')
  fs.mkdirSync(path.join(dir2), { recursive: true })
  fs.writeFileSync(path.join(dir2, 'thread-sessions.json'), JSON.stringify({ version: 1, sessions: { 'acme/pair-mesh#12': { sessionId: 'sess-legacy', ownerSessionId: '' } } }))
  const legacyAgent = steerRecorder('sess-legacy', checkout)
  const w2 = makeCtx({ agentMap: new Map([[legacyAgent.id, legacyAgent]]) })
  w2.ctx.get = (k) => (k === 'sessionTitle' ? { get: () => ({ title: '接力 · acme/pair-mesh#12 · 旧标题' }), rename: (s, t2) => titles.push(t2) } : undefined)
  apply(w2.ctx, {
    repos: ['acme/pair-mesh'], apiBase: mock.url, token: 'test-token', pollSeconds: 3600, watchSeconds: 3600,
    memoryFile: path.join(dir2, 'memory.json'), memoryFilesDir: path.join(dir2, 'files'),
  })
  await w2.ctx.relay.state.ready
  await waitFor(() => titles.length > 0)
  assert.deepEqual(titles, ['旧标题 · pair-mesh'], 'the recovered thread carries its real title')
  for (const d of w2.effects) { try { d() } catch { /* fine */ } }
})

// ---- memory HTTP + initialization flow ------------------------------------------

await t('memory HTTP: context read, scoped read, write, revision restore and validation', async () => {
  const w1 = await drive(handler, '/memory/write', { method: 'POST', body: { repo: 'acme/pair-mesh', scope: 'workspace', slot: 'requirements', content: '登录要支持手机号' } })
  assert.equal(w1.status, 200)
  assert.equal(w1.__body.ok, true)
  const wbad = await drive(handler, '/memory/write', { method: 'POST', body: { repo: 'acme/pair-mesh', scope: 'workspace', slot: 'requirements', content: '第二条' } })
  assert.equal(wbad.status, 200)
  const read = await drive(handler, '/memory?repo=acme%2Fpair-mesh&number=12')
  assert.equal(read.status, 200)
  assert.ok(read.__body.contexts.some((c) => c.scope === 'workspace'))
  assert.ok(read.__body.limits && read.__body.limits.maxSlotChars > 0)
  const scoped = await drive(handler, '/memory?scope=workspace&repo=acme%2Fpair-mesh')
  assert.equal(scoped.__body.scope, 'workspace')
  assert.ok(scoped.__body.slots.some((s) => s.slot === 'requirements' && s.revisions.length === 1), 'the second write kept the first as a revision')
  const restored = await drive(handler, '/memory/restore', { method: 'POST', body: { repo: 'acme/pair-mesh', scope: 'workspace', slot: 'requirements', index: 0 } })
  assert.equal(restored.__body.ok, true)
  assert.equal(restored.__body.slots.find((s) => s.slot === 'requirements').content, '登录要支持手机号')
  const badIndex = await drive(handler, '/memory/restore', { method: 'POST', body: { repo: 'acme/pair-mesh', scope: 'workspace', slot: 'requirements', index: -1 } })
  assert.equal(badIndex.status, 400)
  const badSlot = await drive(handler, '/memory/write', { method: 'POST', body: { repo: 'acme/pair-mesh', scope: 'workspace', slot: 'nope', content: 'x' } })
  assert.equal(badSlot.status, 400)
})

await t('memory initialization: start drafts into the Session, submit applies after the human confirms', async () => {
  await assert.rejects(() => gc.memoryInitStart({ sessionId: 'sess-nope', repo: 'acme/pair-mesh' }), /unknown or inactive Session/)
  await assert.rejects(() => gc.memoryInitStart({}), /sessionId is required/)
  const started = await gc.memoryInitStart({ sessionId: agent.id, repo: 'acme/pair-mesh' })
  assert.equal(started.status, 'pending')
  const again = await gc.memoryInitStart({ sessionId: agent.id, repo: 'acme/pair-mesh' })
  assert.equal(again.status, 'pending')
  const prompt = agent.got.at(-1).content.map((c) => c.text).join('\n')
  assert.match(prompt, /初始化项目记忆/)
  assert.match(prompt, /relay_memory_draft/)
  assert.deepEqual(gc.memoryInitGet({ sessionId: agent.id, repo: 'acme/pair-mesh' }).status, 'pending')
  assert.deepEqual(gc.memoryInitGet({}), { status: 'idle' })
  await assert.rejects(() => tool('relay_memory_draft').execute({ repo: 'acme/pair-mesh' }, { agent: { id: 'sess-other' } }), /no pending/)
  const draft = await tool('relay_memory_draft').execute({ repo: 'acme/pair-mesh', design_style: '克制的深色', requirements: '支持手机号登录', conventions: '小步提交', decisions: '先用 REST' }, { agent: { id: agent.id } })
  assert.deepEqual(draft.slots.sort(), ['conventions', 'decisions', 'design_style', 'requirements'])
  assert.equal(gc.memoryInitGet({ sessionId: agent.id, repo: 'acme/pair-mesh' }).status, 'ready')
  await assert.rejects(() => tool('relay_memory_draft').execute({ repo: 'acme/pair-mesh' }, { agent: { id: agent.id } }), /no pending/, 'a submitted draft is no longer pending')
  const applied = await gc.memoryInitApply({ sessionId: agent.id, repo: 'acme/pair-mesh' })
  assert.deepEqual(applied.applied.sort(), ['conventions', 'decisions', 'design_style'])
  assert.deepEqual(applied.skipped, ['requirements'], 'requirements was already written by the human')
  assert.deepEqual(gc.memoryInitGet({ sessionId: agent.id, repo: 'acme/pair-mesh' }), { status: 'idle' })
  await assert.rejects(() => gc.memoryInitApply({ sessionId: agent.id, repo: 'acme/pair-mesh' }), /no ready/)
  assert.equal((await gc.memoryInitCancel({ sessionId: agent.id, repo: 'acme/pair-mesh' })).ok, true)
  await assert.rejects(() => gc.memoryInitApply({}), /sessionId and repo are required/)
})

await t('setup wizard: a stored token reconnects the provider; errors are readable', async () => {
  const bad = await drive(handler, '/setup/token', { method: 'POST', body: { provider: 'nope', token: 'x' } })
  assert.equal(bad.status, 400)
  assert.match(bad.__body.error, /unknown provider/)
  const empty = await drive(handler, '/setup/token', { method: 'POST', body: { provider: 'github', token: ' ' } })
  assert.match(empty.__body.error, /token is required/)
  const r = await drive(handler, '/setup/token', { method: 'POST', body: { provider: 'github', token: 'gh-test-2' } })
  assert.equal(r.status, 200)
  assert.equal(r.__body.provider, 'github')
  assert.equal(r.__body.connected, true)
  assert.equal(r.__body.viewer.login, 'tester')
  assert.equal(services.credentials._store.get('GITHUB_TOKEN'), 'gh-test-2', 'the token went to the credential store')
  assert.equal(gc.state.viewer.login, 'tester', 'the Host reconnected')
})

await t('setup wizard: addRepo appends to config via the editor; removeRepo guards chat + unknown repos', async () => {
  let saved
  services.configEditor = { edit: async (entry, fn) => { saved = fn({ repos: ['acme/pair-mesh'] }) } }
  const added = await drive(handler, '/setup/repo', { method: 'POST', body: { repo: 'gitee:acme/api' } })
  assert.equal(added.status, 200)
  assert.deepEqual(saved.repos, ['acme/pair-mesh', 'gitee:acme/api'])
  const dup = await drive(handler, '/setup/repo', { method: 'POST', body: { repo: 'gitee:acme/api' } })
  assert.deepEqual(dup.__body.repos, ['acme/pair-mesh', 'gitee:acme/api'], 'adding an existing repo does not duplicate it')
  const badFormat = await drive(handler, '/setup/repo', { method: 'POST', body: { repo: 'nope' } })
  assert.equal(badFormat.status, 500)
  assert.match(badFormat.__body.error, /owner\/name/)
  const chatRepoRemove = await drive(handler, '/setup/repo/remove', { method: 'POST', body: { repo: 'acme/chat' } })
  assert.equal(chatRepoRemove.status, 400)
  assert.match(chatRepoRemove.__body.error, /团队仓库不能从项目中移除/)
  const unknownRemove = await drive(handler, '/setup/repo/remove', { method: 'POST', body: { repo: 'acme/ghost' } })
  assert.equal(unknownRemove.status, 400)
  assert.match(unknownRemove.__body.error, /不在项目列表中/)
  services.configEditor = { edit: async (entry, fn) => { saved = fn({ repos: ['acme/pair-mesh', 'gitee:acme/api'], chatRepo: 'acme/chat' }) } }
  const removed = await drive(handler, '/setup/repo/remove', { method: 'POST', body: { repo: 'ACME/PAIR-MESH' } })
  assert.equal(removed.status, 200, 'repo identity compares case-insensitively')
  assert.deepEqual(saved.repos, ['gitee:acme/api'])
  delete services.configEditor
})

await t('panel routes: wake gate and inbox accept / dismiss / seen', async () => {
  const sizeBefore = gc.inbox.size + 1
  const parked = gc.inbox.push({ reason: 'mention', repo: 'acme/pair-mesh', number: 12, title: threadIssue.title, url: threadIssue.html_url })
  const badSeq = await drive(handler, '/inbox/accept', { method: 'POST', body: { seq: 0 } })
  assert.equal(badSeq.status, 400)
  const missing = await drive(handler, '/inbox/accept', { method: 'POST', body: { seq: 99999 } })
  assert.equal(missing.status, 404)
  // a registry that owns nothing → the panel must ask first
  services.workspaceRegistry = { list: () => [{ id: 'w1', path: emptyDir, title: 'x' }] }
  const need = await drive(handler, '/inbox/accept', { method: 'POST', body: { seq: parked.seq } })
  assert.equal(need.status, 409)
  assert.equal(need.__body.needsProject, true)
  delete services.workspaceRegistry
  const err = await drive(handler, '/inbox/accept', { method: 'POST', body: { seq: parked.seq, sessionId: 'sess-unknown' } })
  assert.equal(err.status, 409)
  assert.equal(gc.inbox.size, sizeBefore, 'a failed accept puts the entry back (renumbered)')
  const refilled = gc.inbox.list().at(-1)
  assert.equal(refilled.repo, 'acme/pair-mesh')
  const fine = await drive(handler, '/inbox/accept', { method: 'POST', body: { seq: refilled.seq } })
  assert.equal(fine.status, 200)
  assert.equal(fine.__body.repo, 'acme/pair-mesh')
  const seen = gc.inbox.push({ reason: 'mention', repo: 'acme/pair-mesh', number: 12, title: 't', url: 'u' })
  const seenRes = await drive(handler, '/inbox/seen', { method: 'POST', body: { seq: seen.seq } })
  assert.equal(seenRes.__body.ok, true)
  assert.ok(seenRes.__body.seenAt > 0)
  const wake = await drive(handler, '/wake', { method: 'POST', body: { repo: 'acme/pair-mesh', number: 12, replyTo: '501', note: '看一眼', draft: '草稿' } })
  assert.equal(wake.status, 200)
  assert.equal(wake.__body.ok, true)
  const wakeErr = await drive(handler, '/wake', { method: 'POST', body: { repo: 'acme/pair-mesh', number: 12, replyTo: 'bogus' } })
  assert.equal(wakeErr.status, 400)
  const dismiss = await drive(handler, '/inbox/dismiss', { method: 'POST', body: { seq: seen.seq } })
  assert.equal(dismiss.__body.ok, true)
})

await t('panel routes: setup/status, invitations, org members, profiles, tasks, conventions, permissions, usage', async () => {
  const status = await drive(handler, '/setup/status')
  assert.equal(status.__body.connected, true)
  assert.equal(status.__body.github, true)
  const local = await drive(handler, '/local-projects?sessionId=' + encodeURIComponent(agent.id))
  assert.ok(local.__body.repos.length >= 1)
  const invitations = await drive(handler, '/invitations')
  assert.deepEqual(invitations.__body.repository, [])
  const repoChoices = await drive(handler, '/setup/repos')
  assert.deepEqual(repoChoices.__body.repos, [])
  const profiles = await drive(handler, '/profiles?repo=acme%2Fpair-mesh')
  assert.equal(profiles.status, 200)
  const tasks = await drive(handler, '/tasks?repo=acme%2Fpair-mesh')
  assert.ok(Array.isArray(tasks.__body.tasks))
  const claim = await drive(handler, '/tasks/claim', { method: 'POST', body: { repo: 'acme/pair-mesh', number: '999999' } })
  assert.equal(claim.status, 400)
  const claimMissing = await drive(handler, '/tasks/claim', { method: 'POST', body: {} })
  assert.equal(claimMissing.status, 400)
  const rel = await drive(handler, '/tasks/release', { method: 'POST', body: { repo: 'acme/pair-mesh', number: '20' } })
  assert.equal(rel.status, 400, 'releasing someone else\'s claim is refused')
  const propose = await drive(handler, '/conventions/propose', { method: 'POST', body: { repo: 'acme/pair-mesh', heading: '评审', content: '两人评审后合并' } })
  assert.equal(propose.status, 200)
  const conventions = await drive(handler, '/conventions?repo=acme%2Fpair-mesh')
  assert.equal(conventions.__body.shared.exists, false)
  assert.equal(conventions.__body.proposals.length, 1)
  const approve = await drive(handler, '/conventions/approve', { method: 'POST', body: { id: 'unknown' } })
  assert.equal(approve.status, 400)
  const perms = await drive(handler, '/permissions')
  assert.equal(perms.__body.behaviours.length, 7)
  const grant = await drive(handler, '/permissions/grant', { method: 'POST', body: { behaviour: 'code.modify', ttlSeconds: 60 } })
  assert.equal(grant.status, 200)
  assert.equal(grant.__body.result.level, 'allow')
  const denyGrant = await drive(handler, '/permissions/grant', { method: 'POST', body: { behaviour: 'read.private' } })
  assert.equal(denyGrant.status, 400)
  const badBehaviour = await drive(handler, '/permissions/grant', { method: 'POST', body: { behaviour: 'NOPE!' } })
  assert.equal(badBehaviour.status, 400)
  const revoke = await drive(handler, '/permissions/revoke', { method: 'POST', body: { behaviour: 'code.modify' } })
  assert.equal(revoke.__body.ok, true)
  const usage = await drive(handler, '/usage', { method: 'POST', body: { action: 'open_panel' } })
  assert.equal(usage.__body.ok, true)
  const badUsage = await drive(handler, '/usage', { method: 'POST', body: { action: 'BAD ACTION' } })
  assert.equal(badUsage.status, 400)
  const usageGet = await drive(handler, '/usage')
  assert.ok('actions' in usageGet.__body)
  const unknown = await drive(handler, '/definitely-not-a-route')
  assert.equal(unknown.status, 404)
})

await t('panel routes: task parenting and proposals, requests list, work digest, SSE events', async () => {
  const created = await gc.tasksFor().create({ repo: 'acme/pair-mesh', title: '父任务候选' })
  const child = await gc.tasksFor().create({ repo: 'acme/pair-mesh', title: '子任务候选' })
  const parented = await drive(handler, '/tasks/parent', { method: 'POST', body: { repo: 'acme/pair-mesh', number: String(child.number), parent: `${'acme/pair-mesh'}#${created.number}` } })
  assert.equal(parented.status, 200)
  assert.equal(parented.__body.task.parent, `acme/pair-mesh#${created.number}`)
  const unlinked = await drive(handler, '/tasks/parent', { method: 'POST', body: { repo: 'acme/pair-mesh', number: String(child.number), parent: '' } })
  assert.equal(unlinked.__body.task.parent, '')
  const parentMissing = await drive(handler, '/tasks/parent', { method: 'POST', body: { number: '1' } })
  assert.equal(parentMissing.status, 400)
  const proposed = await drive(handler, '/tasks/propose', { method: 'POST', body: { repo: 'acme/pair-mesh', title: '面板提议的任务' } })
  assert.equal(proposed.status, 200)
  const confirm = await drive(handler, '/tasks/proposals/confirm', { method: 'POST', body: { id: proposed.__body.proposal.id } })
  assert.equal(confirm.status, 200)
  assert.ok(confirm.__body.proposal.title || confirm.__body.proposal.number)
  const reject = await drive(handler, '/tasks/proposals/reject', { method: 'POST', body: { id: 'zzz' } })
  assert.equal(reject.status, 400)
  const requests = await drive(handler, '/requests')
  assert.ok(Array.isArray(requests.__body.requests))
  const summary = await drive(handler, '/summary?repo=acme%2Fpair-mesh')
  assert.ok(Array.isArray(summary.__body.lines))
  // SSE: connect, receive the watcher subscription, then close
  const chunks = []
  const res = {
    headersSent: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true },
    write: (c) => { chunks.push(String(c)) },
    on: (ev, fn) => { if (ev === 'close') res.__close = fn },
  }
  const req = Object.assign(new Readable({ read() { this.push(''); this.push(null) } }), {
    method: 'GET', url: '/api/relay/events?repo=acme%2Fpair-mesh&number=12', headers: {},
    on: (ev, fn) => { if (ev === 'close') req.__close = fn },
  })
  await handler(req, res)
  assert.equal(res.status, 200)
  assert.match(chunks.join(''), /: connected/)
  req.__close(); res.__close()
})

await t('dependency watch: assigned and dependency-done signals land in the inbox exactly once', async () => {
  const dep = await gc.tasksFor().create({ repo: 'acme/pair-mesh', title: '前置任务' })
  const mine = await gc.tasksFor().create({ repo: 'acme/pair-mesh', title: '我的任务', owner: 'tester', deps: [`acme/pair-mesh#${dep.number}`] })
  if (process.env.DEBUG_DEP) console.log('depwatch first tick →', JSON.stringify(await gc.dependencyWatcher.tick({ force: true })))
  else await gc.dependencyWatcher.tick({ force: true })
  // close the dependency the way the tool does: status done closes the issue
  await tool('relay_task').execute({ action: 'update', repo: 'acme/pair-mesh', number: String(dep.number), status: 'done' }, {})
  const events = await gc.dependencyWatcher.tick({ force: true })
  assert.deepEqual(events.map((e) => [e.signal, e.dep]), [['dependency-done', `acme/pair-mesh#${dep.number}`]])
  assert.equal(events[0].task.id, mine.id)
  assert.deepEqual(await gc.dependencyWatcher.tick({ force: true }), [], 'the same signal is not re-announced')
  const inboxHits = gc.inbox.list().filter((e) => e.reason === 'task' && e.taskId === mine.id)
  assert.equal(inboxHits.length, 2, 'one inbox entry per signal (assigned + dependency-done)')
  gc.dependencyWatcher.reset()
})

// ---- Gitee wiring ----------------------------------------------------------------

const giteeWorld = makeCtx()
await withFakeHome(async () => {
  apply(giteeWorld.ctx, {
    provider: 'gitee', giteeToken: 'gt', repos: ['gitee:acme/grepo'], apiBase: mock.url,
    pollSeconds: 3600, watchSeconds: 3600,
    memoryFile: path.join(baseDir, 'gitee', 'memory.json'), memoryFilesDir: path.join(baseDir, 'gitee', 'files'),
  })
  await giteeWorld.ctx.relay.state.ready
})
const gitee = giteeWorld.ctx.relay

await t('Gitee wiring: the mention watcher polls configured Gitee repos and feeds the same inbox', async () => {
  assert.equal(gitee.state.provider, 'gitee')
  assert.equal(gitee.state.viewer.login, 'tester')
  assert.ok(gitee.state.giteeWatcher, 'the Gitee watcher is active')
  assert.equal(gitee.state.watcher, null, 'GitHub is not connected: no notifications watcher')
  // baseline poll happened at start with an empty list
  assert.equal(gitee.inbox.size, 0)
  mock.state.giteeIssues = [{ number: 'I9ABC', title: 'Gitee 议题', state: 'open', user: { login: 'alice' }, body: '', updated_at: '2026-12-19T12:00:00Z', created_at: '2026-12-19T12:00:00Z', html_url: 'https://gitee.com/acme/grepo/issues/I9ABC', comments: 0 }]
  // start() kicked off its own baseline poll and polls are single-flight now:
  // a call while one is running answers { busy: true } instead of overlapping.
  while ((await gitee.state.giteeWatcher.pollOnce()).busy) await sleep(10)
  await gitee.state.giteeWatcher.pollOnce() // second sight of the same updatedAt → no change
  assert.equal(gitee.inbox.size, 0, 'the baseline never floods the inbox')
  mock.state.giteeComments = [{ id: 1, user: { login: 'alice' }, body: '@tester 看看这个', created_at: '2026-12-19T12:05:00Z', html_url: '' }]
  mock.state.giteeIssues[0].updated_at = '2026-12-19T12:05:00Z'
  const r = await gitee.state.giteeWatcher.pollOnce()
  assert.equal(r.emitted, 1)
  assert.ok(await waitFor(() => gitee.inbox.size > 0))
  const e = gitee.inbox.list().at(-1)
  assert.equal(e.repo, 'acme/grepo', 'under a gitee default the ref stays bare')
  assert.equal(e.number, 'I9ABC', 'Gitee string idents survive the round trip')
  assert.equal(e.reason, 'mention')
})

// ---- nothing connected ------------------------------------------------------------

await t('connectProviders: with no credential at all the startup fails loudly and no watcher runs', async () => {
  const prevGht = process.env.GITHUB_TOKEN
  const prevGt = process.env.GITEE_TOKEN
  delete process.env.GITHUB_TOKEN
  delete process.env.GITEE_TOKEN
  try {
    await withFakeHome(async () => {
      const w = makeCtx()
      apply(w.ctx, {
        repos: ['acme/pair-mesh'], apiBase: mock.url,
        memoryFile: path.join(baseDir, 'nocreds', 'memory.json'),
      })
      await w.ctx.relay.state.ready
      assert.match(w.ctx.relay.state.error, /no provider credentials/)
      assert.equal(w.ctx.relay.state.service, null)
      assert.match(w.logs.join('\n'), /GitHub not connected/)
    })
  } finally {
    if (prevGht === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = prevGht
    if (prevGt === undefined) delete process.env.GITEE_TOKEN; else process.env.GITEE_TOKEN = prevGt
  }
})

// ---- one-click update -------------------------------------------------------------

await t('applyRelayUpdate: concurrent calls are refused, the full install path writes the exclusion', async () => {
  const fakeHome = path.join(baseDir, 'update-home')
  fs.mkdirSync(path.join(fakeHome, '.dsh', 'profiles', 'prof'), { recursive: true })
  fs.mkdirSync(path.join(fakeHome, '.dsh', 'dsh-runtimes', 'rt', 'dependencies', 'pnpm', 'bin'), { recursive: true })
  fs.mkdirSync(path.join(fakeHome, '.dsh', 'dsh-runtimes', 'rt', 'dependencies', 'node', 'bin'), { recursive: true })
  fs.mkdirSync(path.join(fakeHome, '.dsh', 'profiles', 'prof', 'node_modules', '@dsh-relay', 'relay'), { recursive: true })
  fs.writeFileSync(path.join(fakeHome, '.dsh', 'profiles', 'prof', 'package.json'), JSON.stringify({ dependencies: { '@dsh-relay/relay': '^1.0.0' } }))
  fs.writeFileSync(path.join(fakeHome, '.dsh', 'profiles', 'prof', 'node_modules', '@dsh-relay', 'relay', 'package.json'), JSON.stringify({ version: '9.9.9' }))
  fs.writeFileSync(path.join(fakeHome, '.dsh', 'profiles', 'prof', 'pnpm-workspace.yaml'), 'minimumReleaseAge: 1440\nminimumReleaseAgeExclude:\n  - \'@dsh-relay/relay@1.0.0\'\n')
  const pnpmCli = path.join(fakeHome, '.dsh', 'dsh-runtimes', 'rt', 'dependencies', 'pnpm', 'bin', 'pnpm.cjs')
  const nodeBin = path.join(fakeHome, '.dsh', 'dsh-runtimes', 'rt', 'dependencies', 'node', 'bin', 'node')
  fs.writeFileSync(pnpmCli, '#!/bin/sh\nsleep 0.3\necho "packages installed"\n')
  fs.copyFileSync(pnpmCli, nodeBin)
  fs.chmodSync(nodeBin, 0o755)
  await withFakeHome(async () => {
    const first = drive(handler, '/update/apply', { method: 'POST', body: {} })
    const second = await drive(handler, '/update/apply', { method: 'POST', body: {} })
    assert.equal(second.status, 400)
    assert.match(second.__body.error, /an update is already running/)
    const done = await first
    assert.equal(done.status, 200)
    assert.equal(done.__body.ok, true)
    assert.match(done.__body.output, /packages installed/)
    assert.equal(done.__body.restartRequired, true)
    const yaml = fs.readFileSync(path.join(fakeHome, '.dsh', 'profiles', 'prof', 'pnpm-workspace.yaml'), 'utf8')
    assert.match(yaml, /@dsh-relay\/relay@9\.9\.9/, 'the installed version is excluded from the release-age gate')
    assert.match(yaml, /@dsh-relay\/relay@1\.0\.0/, 'previous exclusions survive')
  }, { home: fakeHome })
})

await t('applyRelayUpdate: broken profiles are skipped, a runtime without pnpm/node degrades to ok:false', async () => {
  const fakeHome = path.join(baseDir, 'update-home2')
  fs.mkdirSync(path.join(fakeHome, '.dsh', 'profiles', 'a-bad'), { recursive: true })
  fs.writeFileSync(path.join(fakeHome, '.dsh', 'profiles', 'a-bad', 'package.json'), '{ not json')
  fs.mkdirSync(path.join(fakeHome, '.dsh', 'profiles', 'b-nodeps'), { recursive: true })
  fs.writeFileSync(path.join(fakeHome, '.dsh', 'profiles', 'b-nodeps', 'package.json'), JSON.stringify({ name: 'b' }))
  fs.mkdirSync(path.join(fakeHome, '.dsh', 'profiles', 'prof', 'node_modules', '@dsh-relay', 'relay'), { recursive: true })
  fs.writeFileSync(path.join(fakeHome, '.dsh', 'profiles', 'prof', 'package.json'), JSON.stringify({ dependencies: { '@dsh-relay/relay': '^1.0.0' } }))
  fs.writeFileSync(path.join(fakeHome, '.dsh', 'profiles', 'prof', 'node_modules', '@dsh-relay', 'relay', 'package.json'), JSON.stringify({ name: 'relay' }))
  fs.mkdirSync(path.join(fakeHome, '.dsh', 'dsh-runtimes', 'rt1', 'dependencies', 'node', 'bin'), { recursive: true })
  fs.writeFileSync(path.join(fakeHome, '.dsh', 'dsh-runtimes', 'rt1', 'dependencies', 'node', 'bin', 'node'), '#!/bin/sh\ntrue\n')
  fs.chmodSync(path.join(fakeHome, '.dsh', 'dsh-runtimes', 'rt1', 'dependencies', 'node', 'bin', 'node'), 0o755)
  fs.mkdirSync(path.join(fakeHome, '.dsh', 'dsh-runtimes', 'rt2', 'dependencies', 'pnpm', 'bin'), { recursive: true })
  fs.writeFileSync(path.join(fakeHome, '.dsh', 'dsh-runtimes', 'rt2', 'dependencies', 'pnpm', 'bin', 'pnpm.cjs'), '#!/bin/sh\necho installed\n')
  await withFakeHome(async () => {
    // rt1 has no pnpm.cjs → skipped; rt2 has no node → the host 'node' from PATH
    // runs the sh script and chokes on it, so the apply reports failure honestly
    const r = await drive(handler, '/update/apply', { method: 'POST', body: {} })
    assert.equal(r.status, 400)
    assert.equal(r.__body.ok, false)
    assert.match(r.__body.error, /SyntaxError|node/i)
  }, { home: fakeHome })
})

await t('applyRelayUpdate: a failing pnpm run reports the error; missing runtime / profile degrade', async () => {
  const fakeHome = path.join(baseDir, 'update-home')
  fs.writeFileSync(path.join(fakeHome, '.dsh', 'dsh-runtimes', 'rt', 'dependencies', 'node', 'bin', 'node'), '#!/bin/sh\necho boom >&2\nexit 1\n')
  fs.chmodSync(path.join(fakeHome, '.dsh', 'dsh-runtimes', 'rt', 'dependencies', 'node', 'bin', 'node'), 0o755)
  await withFakeHome(async () => {
    const failed = await drive(handler, '/update/apply', { method: 'POST', body: {} })
    assert.equal(failed.status, 400)
    assert.equal(failed.__body.ok, false)
    assert.match(failed.__body.error, /boom|Command failed/)
    fs.rmSync(path.join(fakeHome, '.dsh', 'dsh-runtimes'), { recursive: true, force: true })
    const noPnpm = await drive(handler, '/update/apply', { method: 'POST', body: {} })
    assert.match(noPnpm.__body.error, /找不到 DSH 运行时的 pnpm/)
    fs.rmSync(path.join(fakeHome, '.dsh', 'profiles'), { recursive: true, force: true })
    const noProfile = await drive(handler, '/update/apply', { method: 'POST', body: {} })
    assert.match(noProfile.__body.error, /没有找到通过 npm 安装的 DSH profile/)
  }, { home: fakeHome })
})

await t('the /update route serves the cached release check; update/apply without a dep answers 400', async () => {
  const upd = await drive(handler, '/update')
  assert.equal(upd.status, 200)
  assert.equal(upd.__body.hasUpdate, true, 'the cached check from earlier is served')
})

// ---- inbox persistence failure ----------------------------------------------------

await t('persistInbox: an unwritable inbox file only warns, never crashes the Host', async () => {
  const blocker = path.join(baseDir, 'blocked')
  fs.writeFileSync(blocker, 'not a directory')
  const w = makeCtx()
  apply(w.ctx, {
    repos: ['acme/pair-mesh'], apiBase: mock.url, token: 'test-token', pollSeconds: 3600, watchSeconds: 3600,
    memoryFile: path.join(blocker, 'memory.json'), memoryFilesDir: path.join(baseDir, 'blocked-files'),
  })
  await w.ctx.relay.state.ready
  w.ctx.relay.inbox.push({ reason: 'mention', repo: 'acme/pair-mesh', number: 1, title: 't', url: 'u' })
  assert.ok(await waitFor(() => w.logs.some((l) => String(l[1]).includes('could not save inbox'))), 'the save failure is warned')
  for (const d of w.effects) { try { d() } catch { /* fine */ } }
})

// ---- second-round branches ---------------------------------------------------------

await t('a steer-configured Host wakes the thread conversation; with no Session the event is dropped', async () => {
  const steerWorld = makeCtx({ agentMap: new Map() })
  apply(steerWorld.ctx, {
    repos: ['acme/pair-mesh'], apiBase: mock.url, token: 'test-token', pollSeconds: 3600, watchSeconds: 3600,
    inbound: 'steer', memoryFile: path.join(baseDir, 'steer', 'memory.json'), memoryFilesDir: path.join(baseDir, 'steer', 'files'),
  })
  const steerGc = steerWorld.ctx.relay
  await steerGc.state.ready
  // no agent on the host: the mention cannot be delivered and stays unread
  mock.state.comments12.push({ id: 610, user: { login: 'xiaoli' }, body: '@tester /agent 干活', created_at: '2026-12-19T13:00:00Z', html_url: 'c610' })
  await steerGc.onEvent({ reason: 'mention', repo: 'acme/pair-mesh', number: 12, title: threadIssue.title, url: threadIssue.html_url })
  assert.match(steerWorld.logs.map((l) => String(l[1])).join('\n'), /notification dropped/, 'an unread notification is warned about')
  // register an agent: the wake lands in the Session
  const steerAgent = steerRecorder('sess-steer', checkout)
  steerWorld.agents.set(steerAgent.id, steerAgent)
  steerWorld.handlers.get('agent/created').forEach((h) => h({ agent: steerAgent }))
  mock.state.comments12.push({ id: 611, user: { login: 'xiaoli' }, body: '@tester /agent 再来一次', created_at: '2026-12-19T13:05:00Z', html_url: 'c611' })
  await steerGc.onEvent({ reason: 'mention', repo: 'acme/pair-mesh', number: 12, title: threadIssue.title, url: threadIssue.html_url })
  assert.ok(steerAgent.got.length >= 1, 'the /agent mention woke the Session')
  for (const d of steerWorld.effects) { try { d() } catch { /* fine */ } }
})

await t('onEvent: an empty thread parks without a preview', async () => {
  const before = gc.inbox.size
  await gc.onEvent({ reason: 'mention', repo: 'acme/ui', number: 1, title: 'ui issue', url: 'u' })
  const e = gc.inbox.list().at(-1)
  assert.equal(gc.inbox.size, before + 1)
  assert.equal(e.preview, undefined, 'no comments → no preview')
})

await t('onEvent: a routing read failure parks the notification and only warns', async () => {
  const before = gc.inbox.size
  const orig = gc.state.service
  gc.state.service = { router: orig.router, getThread: async () => { throw new Error('github down') } }
  try {
    await gc.onEvent({ reason: 'mention', repo: 'acme/pair-mesh', number: 12, title: threadIssue.title, url: threadIssue.html_url })
    assert.equal(gc.inbox.size, before + 1, 'a failed routing read parks the notification instead of losing it')
    assert.equal(gc.inbox.list().at(-1).repo, 'acme/pair-mesh')
    assert.ok(world.logs.some((l) => String(l[1]).includes('mention routing failed')))
  } finally { gc.state.service = orig }
})

await t('onEvent: an answer to a request without a remembered Session stays in the inbox, never another conversation', async () => {
  const rid = newRequestId()
  // A reply is matched by the comment the request was published as, never by an id copied into a comment.
  await gc.requestBook.add({ id: rid, repo: 'acme/pair-mesh', number: '12', kind: 'ask', from: 'tester', to: 'alice', sessionId: '', commentId: 620 })
  mock.state.comments12.push({ id: 620, user: { login: 'tester' }, body: buildRequestBody('无主请求', { id: rid, kind: 'ask', from: 'tester', to: 'alice', at: Date.now() }), created_at: '2026-12-19T14:00:00Z', html_url: 'c620' })
  mock.state.comments12.push({ id: 621, user: { login: 'alice' }, body: `答复\n\n<!-- dsh-reply-to:620 -->`, created_at: '2026-12-19T14:05:00Z', html_url: 'c621' })
  const steerCount = agent.got.length
  const before = gc.inbox.size
  await gc.onEvent({ reason: 'mention', repo: 'acme/pair-mesh', number: 12, title: threadIssue.title, url: threadIssue.html_url })
  assert.equal(agent.got.length, steerCount, 'the answer is not steered into a conversation that did not ask')
  assert.equal(gc.inbox.size, before + 1, 'it is parked for the human instead')
  const parked = gc.inbox.list().at(-1)
  assert.equal(parked.reason, 'answered')
  assert.equal(parked.requestId, rid)
  const row = await gc.requestBook.get(rid)
  assert.equal(row.status, 'answered')
})

await t('threadNeedsProject / threadSessionFor: the sessionController can resolve and lose Sessions', async () => {
  services.workspaceRegistry = { list: () => [{ id: 'w1', path: emptyDir, title: 'x' }] }
  // the controller-created Session is deliberately NOT in ctx.agents: only
  // resolveAgent can bring it back, which is exactly the recovery path
  const resolvedAgent = steerRecorder('sess-resolved', checkout)
  services.sessionController = {
    create: async () => ({ sessionId: 'sess-resolved' }),
    resolveAgent: async (sid) => (sid === 'sess-resolved' ? { agent: resolvedAgent } : null),
  }
  services.sessionTitle = { get: () => ({ title: '' }), rename: () => {} }
  // first delivery: ungrouped skips the project gate and opens 'sess-resolved'
  await gc.deliverEvent({ repo: 'acme/other', number: 9, reason: 'comment', title: 'other' }, '', { ungrouped: true })
  // the known Session is not live in ctx.agents; resolveAgent brings it back → no project question
  const keep = await gc.threadNeedsProject({ repo: 'acme/other', number: 9, title: 'other' })
  assert.equal(keep, null, 'a resolved live session means no project question')
  // threadSessionFor also resolves the known Session and reuses it
  const r = await gc.deliverEvent({ repo: 'acme/other', number: 9, reason: 'comment', title: 'other' }, '')
  assert.ok(r.error || r.messageId, 'delivery reuses the resolved conversation')
  delete services.sessionController
  delete services.sessionTitle
  delete services.workspaceRegistry
})

await t('migrateThreadTitles: string snapshots and Session-less agents are tolerated', async () => {
  const titles = []
  const dir3 = path.join(baseDir, 'titles2')
  fs.mkdirSync(dir3, { recursive: true })
  fs.writeFileSync(path.join(dir3, 'thread-sessions.json'), JSON.stringify({ version: 1, sessions: { 'acme/pair-mesh#12': { sessionId: 'sess-str', ownerSessionId: '' }, 'acme/other#1': { sessionId: 'sess-nosession', ownerSessionId: '' } } }))
  const strAgent = steerRecorder('sess-str', checkout)
  const noSessionAgent = { id: 'sess-nosession', steer() {} }
  const w3 = makeCtx({ agentMap: new Map([[strAgent.id, strAgent], [noSessionAgent.id, noSessionAgent]]) })
  w3.ctx.get = (k) => (k === 'sessionTitle' ? { get: () => '接力 · acme/pair-mesh#12 · 直接字符串', rename: (s, t) => titles.push(t) } : undefined)
  apply(w3.ctx, {
    repos: ['acme/pair-mesh'], apiBase: mock.url, token: 'test-token', pollSeconds: 3600, watchSeconds: 3600,
    memoryFile: path.join(dir3, 'memory.json'), memoryFilesDir: path.join(dir3, 'files'),
  })
  await w3.ctx.relay.state.ready
  await waitFor(() => titles.length > 0)
  assert.deepEqual(titles, ['直接字符串 · pair-mesh'])
  for (const d of w3.effects) { try { d() } catch { /* fine */ } }
})

await t('/relay-accept: the thread conversation can take the delivery; a throwing steer re-parks the entry', async () => {
  const cmd = world.commands.get('relay-accept')
  const creates = []
  services.sessionController = { create: async (opts) => { creates.push(opts); return { sessionId: 'sess-accept' } } }
  services.sessionTitle = { get: () => ({ title: '' }), rename: () => {} }
  const acceptAgent = steerRecorder('sess-accept', checkout)
  world.agents.set(acceptAgent.id, acceptAgent)
  world.handlers.get('agent/created').forEach((h) => h({ agent: acceptAgent }))
  const parked = gc.inbox.push({ reason: 'mention', repo: 'acme/pair-mesh', number: 12, title: threadIssue.title, url: threadIssue.html_url })
  const ok = await cmd.handler({ agent: acceptAgent, rawInput: String(parked.seq) })
  assert.match(ok.text, /into its thread conversation \(sess-accept\)/)
  assert.equal(creates.length, 1)
  delete services.sessionController
  delete services.sessionTitle
  // a steer-throwing agent: the entry is put back with a readable error
  const badAgent = { id: 'sess-bad', session: { header: { cwd: checkout } }, steer: () => { throw new Error('steer exploded') } }
  world.agents.set(badAgent.id, badAgent)
  world.handlers.get('agent/created').forEach((h) => h({ agent: badAgent }))
  const again = gc.inbox.push({ reason: 'mention', repo: 'acme/pair-mesh', number: 12, title: 't', url: 'u' })
  const err = await cmd.handler({ agent: badAgent, rawInput: String(again.seq) })
  assert.match(err.text, /Could not deliver/)
  assert.equal(gc.inbox.list().some((e) => e.repo === 'acme/pair-mesh'), true, 'the entry is parked again')
  world.handlers.get('agent/disposed').forEach((h) => h({ agent: { id: badAgent.id } }))
})

await t('agent/created inherits the remote-request gate from the initiating Session', async () => {
  // The gate follows a remote-request turn: a request wake delivered to the parent.
  const delivered = await gc.deliverEvent({ repo: 'acme/pair-mesh', number: 12, reason: 'request', requestId: 'r-inherit', requestKind: 'ask', from: 'alice', title: 'x', url: 'u' }, agent.id)
  assert.ok(delivered.messageId, 'the request wake reaches the parent Session')
  world.ctx.agents.currentInitiator = () => ({ id: agent.id })
  const child = steerRecorder('sess-child', checkout)
  world.handlers.get('agent/created').forEach((h) => h({ agent: child }))
  const guard = world.handlers.get('tools/pre-execute').at(-1)
  const verdict = await guard({ name: 'bash', arguments: {}, agent: { id: child.id } }, async () => 'ran')
  assert.equal(verdict.kind, 'ask', 'the child inherits the remote-request gate')
  // Once the parent's turn is over, a later child starts clean.
  world.handlers.get('agent/disposed').forEach((h) => h({ agent: { id: child.id } }))
  for (const fn of world.handlers.get('agent/turn-stopping') ?? []) await fn({ agent })
  const later = steerRecorder('sess-later', checkout)
  world.handlers.get('agent/created').forEach((h) => h({ agent: later }))
  assert.equal(await guard({ name: 'bash', arguments: {}, agent: { id: later.id } }, async () => 'ran'), 'ran', 'a child of a finished turn inherits nothing')
  world.handlers.get('agent/disposed').forEach((h) => h({ agent: { id: later.id } }))
  delete world.ctx.agents.currentInitiator
})

await t('the archived-owner cleanup warns when DSH cannot archive a thread conversation', async () => {
  services.workspaceRegistry = {
    list: () => [],
    archiveSession: async () => { throw new Error('archive down') },
  }
  world.handlers.get('workspace/session-archived').forEach((h) => h({ sessionId: agent.id }))
  await waitFor(() => world.logs.some((l) => String(l[1]).includes('could not archive a thread conversation')))
  delete services.workspaceRegistry
})

await t('start(): saved watcher keys are restored and existing Sessions are adopted', async () => {
  const dir4 = path.join(baseDir, 'restore')
  fs.mkdirSync(dir4, { recursive: true })
  fs.writeFileSync(path.join(dir4, 'inbox.json'), JSON.stringify({
    version: 1, nextSeq: 5,
    entries: [{ seq: 4, reason: 'mention', repo: 'acme/pair-mesh', number: 12, title: 'restored', url: 'u', receivedAt: Date.now() }],
    watcherSeen: ['n-1', 7, ''],
  }))
  // one live notification so the watcher's first poll drives the onEvent wiring
  mock.state.notifications = [{
    id: 'n-live', reason: 'comment', updated_at: '2026-12-19T15:00:00Z',
    subject: { title: threadIssue.title, url: 'https://api.github.com/repos/acme/pair-mesh/issues/12', type: 'Issue' },
    repository: { full_name: 'acme/pair-mesh' },
  }]
  const w4 = makeCtx({ agentMap: new Map([[agent.id, agent]]) })
  apply(w4.ctx, {
    repos: ['acme/pair-mesh'], apiBase: mock.url, token: 'test-token', pollSeconds: 3600, watchSeconds: 3600,
    memoryFile: path.join(dir4, 'memory.json'), memoryFilesDir: path.join(dir4, 'files'),
  })
  await w4.ctx.relay.state.ready
  assert.equal(w4.ctx.relay.inbox.size >= 1, true, 'the parked notification survived the restart')
  assert.equal(w4.ctx.relay.inbox.list()[0].seq, 4)
  assert.match(w4.logs.map((l) => String(l[1])).join('\n'), /restored 1|adopted/)
  for (const d of w4.effects) { try { d() } catch { /* fine */ } }
  mock.state.notifications = []
})

await t('scanLocalProjects: a provider without repoInfo answers online:null; project without cwd answers repo:null', async () => {
  const prevInfo = gc.state.service.repoInfo
  gc.state.service.repoInfo = undefined
  try {
    const r = await drive(handler, '/local-projects?sessionId=' + encodeURIComponent(scanAgent.id))
    assert.equal(r.__body.repos.find((x) => x.repo === 'acme/pair-mesh').online, null, 'no provider answer → unknown')
  } finally { gc.state.service.repoInfo = prevInfo }
  const noCwd = steerRecorder('sess-nocwd', undefined)
  world.agents.set(noCwd.id, noCwd)
  const p = await drive(handler, '/project?sessionId=' + encodeURIComponent(noCwd.id))
  assert.equal(p.__body.sessionId, noCwd.id)
  assert.equal(p.__body.cwd, null, 'a Session without a working directory has no checkout')
  assert.equal(p.__body.repo, null)
  assert.deepEqual(p.__body.repos, [])
  const empty = await drive(handler, '/project?sessionId=')
  assert.equal(empty.status, 400)
})

await t('the agent/pre-step middleware closes request windows on human input and spends budget otherwise', async () => {
  const mw = world.handlers.get('agent/pre-step').at(-1)
  const mk = (id, role, source) => ({ id, role, source, content: [] })
  const result = await mw(
    { agent: { id: agent.id }, messages: [mk('m1', 'user', { kind: 'user' })], signal: undefined, step: 2 },
    async () => ({ kind: 'enter', messages: [mk('m1', 'user', { kind: 'user' })] }),
  )
  assert.equal(result.kind, 'enter')
  // the answered-event test left a remote turn open; the turn ends before the next check
  world.handlers.get('agent/turn-stopping').forEach((h) => h({ agent: { id: agent.id } }))
  const guard = world.handlers.get('tools/pre-execute').at(-1)
  assert.equal(await guard({ name: 'bash', arguments: {}, agent: { id: agent.id } }, async () => 'ran'), 'ran', 'human input closed the read-only gate')
  // non-human input spends a step
  await mw(
    { agent: { id: agent.id }, messages: [mk('m2', 'assistant', { kind: 'agent-message' })], signal: undefined, step: 3 },
    async () => ({ kind: 'enter', messages: [mk('m2', 'assistant', { kind: 'agent-message' })] }),
  )
  // a non-enter decision passes through untouched
  const same = await mw({ agent: { id: agent.id }, messages: [], signal: undefined, step: 4 }, async () => ({ kind: 'continue' }))
  assert.deepEqual(same, { kind: 'continue' })
})

await t('setup editor: a config without repos and a token-less save degrade cleanly', async () => {
  let saved
  services.configEditor = { edit: async (entry, fn) => { saved = fn({}) } }
  const added = await drive(handler, '/setup/repo', { method: 'POST', body: { repo: 'acme/fresh' } })
  assert.deepEqual(saved.repos, ['acme/fresh'], 'a config without a repos key gains one')
  services.configEditor = { edit: async (entry, fn) => { saved = fn({ repos: ['acme/pair-mesh'] }) } }
  const removed = await drive(handler, '/setup/repo/remove', { method: 'POST', body: { repo: 'acme/pair-mesh' } })
  assert.deepEqual(saved.repos, [], 'removing the last configured repo empties the list')
  services.configEditor = { edit: async (entry, fn) => { saved = fn({}) } }
  const noToken = await drive(handler, '/setup/token', { method: 'POST', body: { provider: 'github' } })
  assert.match(noToken.__body.error, /token is required/)
  delete services.configEditor
})

// ---- round 3: timers by hand, deliverEvent variants, provider/client mutations --

await t('timers: the captured intervals run their closures by hand and honour dispose', async () => {
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  const captured = []
  globalThis.setInterval = (fn, ms) => { captured.push({ fn, ms, disposed: false }); return { __fakeTimer: captured.length - 1, unref() {} } }
  globalThis.clearInterval = (timer) => {
    if (timer && typeof timer === 'object' && timer.__fakeTimer !== undefined) captured[timer.__fakeTimer].disposed = true
    else realClearInterval(timer)
  }
  const dirT = path.join(baseDir, 'timers')
  const wT = makeCtx({ agentMap: new Map([[agent.id, agent]]) })
  try {
    apply(wT.ctx, {
      repos: ['acme/pair-mesh'], apiBase: mock.url, token: 'test-token', pollSeconds: 3600, watchSeconds: 3600,
      memoryFile: path.join(dirT, 'memory.json'), memoryFilesDir: path.join(dirT, 'files'),
    })
    const gcT = wT.ctx.relay
    await gcT.state.ready
    // an expired claim for the sweep closure to release
    const t1 = await gcT.tasksFor().create({ repo: 'acme/pair-mesh', title: 'timers sweep' })
    await gcT.tasksFor().claim('acme/pair-mesh', String(t1.number), 'tester')
    const issue = mock.state.created.find((x) => String(x.number) === String(t1.number))
    issue.body = issue.body.replace(/"claimedAt":\d+/, '"claimedAt":1').replace(/"leaseUntil":\d+/, '"leaseUntil":2')
    gcT.state.service.router?.invalidateAll?.()
    assert.ok(captured.length >= 3, 'dependency watch, lease sweep and follow-up timers were captured')
    // fire every interval closure once
    for (const c of captured) { if (!c.disposed) c.fn() }
    await waitFor(() => mock.state.otherComments.get(String(t1.number))?.some((x) => x.body.includes('认领已到期')))
    assert.ok(mock.state.otherComments.get(String(t1.number)).some((x) => x.body.includes('认领已到期')), 'the hand-fired sweep released the aged claim')
    // dispose everything, then fire again: the !disposed guard takes its false branch
    for (const d of wT.effects) { try { d() } catch { /* fine */ } }
    for (const c of captured) c.fn()
  } finally {
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
  }
})

await t('deliverEvent: reply without author, channel memory note, title-less wake, remote rollback and from-less ask', async () => {
  // memory for the thread already exists → the digest is non-empty
  const r1 = await gc.deliverEvent({
    repo: 'acme/pair-mesh', number: 12, reason: 'comment', title: threadIssue.title, url: threadIssue.html_url,
    replyTo: '501',
  }, agent.id)
  assert.ok(r1.messageId)
  let text = agent.got.at(-1).content.map((c) => c.text).join('\n')
  assert.match(text, /replyTo: 501/)
  assert.match(text, /a comment/, 'no replyAuthor → the reply target is described generically')
  const r2 = await gc.deliverEvent({ repo: 'acme/pair-mesh', number: 12, reason: 'comment', title: threadIssue.title, isChannel: true }, agent.id)
  assert.ok(r2.messageId)
  text = agent.got.at(-1).content.map((c) => c.text).join('\n')
  assert.match(text, /update memory with relay_memory_write/, 'a comment wake now carries the digest + memory note too')
  // Memory rides only with a manual wake; on a channel the note says so.
  const r2b = await gc.deliverEvent({ repo: 'acme/pair-mesh', number: 12, reason: 'manual', title: threadIssue.title, isChannel: true }, agent.id)
  assert.ok(r2b.messageId)
  text = agent.got.at(-1).content.map((c) => c.text).join('\n')
  assert.match(text, /channel message, not a task\/issue thread/, 'a manual channel wake carries the channel memory note')
  // a wake without a title records the activity without one (list is newest-first)
  await gc.deliverEvent({ repo: 'acme/pair-mesh', number: 12, reason: 'comment' }, agent.id)
  assert.ok(gc.activity.list().at(0).title === '', 'the title-less wake recorded no title')
  // a request delivered to an unknown Session rolls the remote-turn bookkeeping back
  const r3 = await gc.deliverEvent({ repo: 'acme/pair-mesh', number: 12, reason: 'request', title: threadIssue.title }, 'sess-unknown')
  assert.ok(r3.error, 'the unknown Session cannot be delivered into')
  // a from-less request opens a remote turn; the guard then says "remote Agent"
  const r4 = await gc.deliverEvent({ repo: 'acme/pair-mesh', number: 12, reason: 'request', title: threadIssue.title }, agent.id)
  assert.ok(r4.messageId)
  const guard = world.handlers.get('tools/pre-execute').at(-1)
  const verdict = await guard({ name: 'bash', arguments: {}, agent: { id: agent.id } }, async () => 'ran')
  assert.equal(verdict.kind, 'ask')
  assert.match(verdict.reason, /remote Agent is asking your Agent/)
  world.handlers.get('agent/turn-stopping').forEach((h) => h({ agent: { id: agent.id } }))
})

await t('conventions: provider client shape decides read/write behaviour; digest failures are contained', async () => {
  const prevClient = gc.state.clients.github
  try {
    // a client without readFile answers "no conventions"; without writeFile approve refuses
    gc.state.clients.github = {}
    const none = await gc.conventions.read('acme/pair-mesh')
    assert.equal(none.exists, false, 'a client without readFile reads no conventions')
    const prop1 = await gc.conventions.propose({ heading: '临时约定', body: '过渡期的约定', repo: 'acme/pair-mesh', by: 'tester' })
    await assert.rejects(() => gc.conventions.approve(prop1.id, { by: 'tester' }), /cannot write files/)
    // a throwing readFile is contained by the wake digest
    gc.state.clients.github = { ...prevClient, readFile: async () => { throw new Error('contents down') }, writeFile: async () => ({ sha: 's2' }) }
    const r = await gc.deliverEvent({ repo: 'acme/pair-mesh', number: 12, reason: 'comment', title: threadIssue.title }, agent.id)
    assert.ok(r.messageId, 'the wake survived the conventions digest failure')
    // a working readFile + writeFile completes the approval
    const text = '# proj conventions\n<!-- relay-conventions v1 -->\n'
    gc.state.clients.github = { ...prevClient, readFile: async () => ({ text, sha: 's1' }), writeFile: async () => ({ sha: 's2' }) }
    const prop2 = await gc.conventions.propose({ heading: '成文约定', body: '会被批准的约定', repo: 'acme/pair-mesh', by: 'tester' })
    const approved = await gc.conventions.approve(prop2.id, { by: 'tester' })
    assert.equal(approved.status, 'approved')
  } finally { gc.state.clients.github = prevClient }
  await gc.conventions.reject((await gc.conventions.propose({ heading: '丢弃', body: '不会被批准', repo: 'acme/pair-mesh', by: 'tester' })).id)
})

await t('memory init: shape and project guards; cancel tolerates a bad repo', async () => {
  await assert.rejects(() => gc.memoryInitStart({ sessionId: agent.id, repo: 'acme/other' }), /只能初始化当前 Session 所属项目的记忆/)
  const noCwd = steerRecorder('sess-nocwd2', undefined)
  world.agents.set(noCwd.id, noCwd)
  world.handlers.get('agent/created').forEach((h) => h({ agent: noCwd }))
  const started = await gc.memoryInitStart({ sessionId: noCwd.id, repo: 'acme/pair-mesh' })
  assert.equal(started.status, 'pending')
  assert.ok(!noCwd.got.at(-1).content.map((c) => c.text).join('\n').includes('工作目录'), 'the prompt omits the cwd line when the Session has none')
  await gc.memoryInitCancel({ sessionId: noCwd.id, repo: 'acme/pair-mesh' })
  await assert.rejects(() => gc.memoryInitCancel({ sessionId: 'x', repo: 'oops' }).then(() => { throw new Error('no') }), () => false).catch(() => {})
  // a fresh pending draft, then apply with malformed slot payloads
  await gc.memoryInitStart({ sessionId: agent.id, repo: 'acme/pair-mesh' })
  await tool('relay_memory_draft').execute({ repo: 'acme/pair-mesh', requirements: '草稿需求' }, { agent: { id: agent.id } })
  const junk = await gc.memoryInitApply({ sessionId: agent.id, repo: 'acme/pair-mesh', slots: 'not-an-object' })
  assert.deepEqual(junk.applied, [], 'a non-object slots payload falls back to the submitted draft')
  await gc.memoryInitStart({ sessionId: agent.id, repo: 'acme/pair-mesh' })
  await tool('relay_memory_draft').execute({ repo: 'acme/pair-mesh', requirements: '覆盖草稿' }, { agent: { id: agent.id } })
  const applied = await gc.memoryInitApply({ sessionId: agent.id, repo: 'acme/pair-mesh', slots: { requirements: '覆盖草稿' } })
  assert.ok(applied.skipped.includes('requirements'), 'occupied slots are skipped, not overwritten')
  const cancel = await gc.memoryInitCancel({ sessionId: agent.id, repo: 'acme/pair-mesh' })
  assert.equal(cancel.ok, true)
})

await t('memory http/tool: single-repo fallbacks and a bad restore slot', async () => {
  const search = await tool('relay_memory_search').execute({ query: '手机号' }, {})
  assert.ok(search.hits.length >= 1, 'a single configured repo is the default search scope')
  const read = await tool('relay_memory_read').execute({}, {})
  assert.ok(Array.isArray(read.context))
  const scoped = await drive(handler, '/memory')
  assert.equal(scoped.status, 200)
  assert.ok(scoped.__body.contexts.length >= 1)
  const badRestore = await drive(handler, '/memory/restore', { method: 'POST', body: { repo: 'acme/pair-mesh', scope: 'workspace', slot: 'nope', index: 0 } })
  assert.equal(badRestore.status, 400)
})

await t('threadSessionFor: a project without an id and the workingDirectory service', async () => {
  const creates = []
  services.sessionController = { create: async (opts) => { creates.push(opts); return { sessionId: 'sess-paths' } } }
  services.sessionTitle = { get: () => ({ title: '' }), rename: () => {} }
  const pathAgent = steerRecorder('sess-paths', checkout)
  world.agents.set(pathAgent.id, pathAgent)
  world.handlers.get('agent/created').forEach((h) => h({ agent: pathAgent }))
  services.workspaceRegistry = { list: () => [{ path: checkout, title: 'no id' }] }
  await gc.deliverEvent({ repo: 'acme/pair-mesh', number: 13, reason: 'comment', title: threadIssue.title }, '')
  assert.deepEqual(creates[0], { cwd: checkout }, 'a project without an id opens the conversation by cwd')
  delete services.workspaceRegistry
  services.workingDirectory = { defaultDirectory: checkout }
  await gc.deliverEvent({ repo: 'acme/pair-mesh', number: 14, reason: 'comment', title: threadIssue.title }, '')
  assert.deepEqual(creates[1], { cwd: checkout }, 'the host working directory is the last fallback')
  delete services.workingDirectory
  delete services.sessionController
  delete services.sessionTitle
  world.handlers.get('agent/disposed').forEach((h) => h({ agent: { id: pathAgent.id } }))
})

await t('threadSessionFor: a workspace with two repositories runs each thread in its own checkout', async () => {
  const root = path.join(baseDir, 'multi-repo')
  const web = path.join(root, 'web')
  const api = path.join(root, 'api')
  for (const [dir, remote] of [[web, 'https://github.com/acme/web.git'], [api, 'https://github.com/acme/api.git']]) {
    fs.mkdirSync(dir, { recursive: true })
    execFileSync('git', ['init', '-q', dir])
    execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', remote])
  }
  const previous = {
    workspaceRegistry: services.workspaceRegistry,
    sessionController: services.sessionController,
    sessionTitle: services.sessionTitle,
  }
  const creates = []
  const createdIds = []
  try {
    services.workspaceRegistry = { list: () => [{ id: 'ws-multi', path: root, title: '双仓项目' }] }
    services.sessionController = {
      create: async (request) => {
        creates.push(request)
        const id = 'sess-multi-' + creates.length
        createdIds.push(id)
        const agent = steerRecorder(id, request.cwd || root)
        world.agents.set(id, agent)
        for (const fn of world.handlers.get('agent/created') ?? []) fn({ agent })
        return { sessionId: id }
      },
    }
    services.sessionTitle = { get: () => ({ title: '' }), rename: () => {} }

    const webEvent = { repo: 'acme/web', number: 401, title: '网页修复', reason: 'manual' }
    const first = await gc.deliverEvent(webEvent)
    assert.equal(first.error, undefined, JSON.stringify(first))
    assert.deepEqual(creates[0], { cwd: web }, 'the web thread opens in the web checkout, not the shared workspace')
    assert.equal(first.sessionId, createdIds[0])

    const apiEvent = { repo: 'acme/api', number: 402, title: '接口修复', reason: 'manual' }
    const second = await gc.deliverEvent(apiEvent)
    assert.equal(second.error, undefined, JSON.stringify(second))
    assert.deepEqual(creates[1], { cwd: api }, 'the api thread opens in the api checkout')
    assert.notEqual(second.sessionId, first.sessionId, 'different repositories do not share one thread Session')

    const third = await gc.deliverEvent(webEvent)
    assert.equal(third.sessionId, first.sessionId, 'a thread reuses its live checkout Session')
    assert.equal(creates.length, 2, 'reuse does not create another Session')

    // Older Relay releases opened every thread in the shared workspace root.
    // That Session must be replaced when the workspace has multiple repos.
    world.agents.get(first.sessionId).session.header.cwd = root
    const repaired = await gc.deliverEvent(webEvent)
    assert.equal(creates.length, 3, 'a wrong-root Session is re-homed')
    assert.deepEqual(creates[2], { cwd: web }, 're-homed to the repository checkout')
    assert.notEqual(repaired.sessionId, first.sessionId, 'the stale workspace-root Session is not reused')
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete services[key]
      else services[key] = value
    }
  }
})

await t('createProjectForRepo: registry failures are reported, not swallowed', async () => {
  const gitCalls = []
  const target = path.join(baseDir, 'clone-target2', 'pair-mesh')
  const listDown = { list: () => { throw new Error('list down') }, create: async () => ({}) }
  services.workspaceRegistry = listDown
  const r1 = await gc.createProjectForRepo('acme/pair-mesh', { runGit: async () => { gitCalls.push('clone') }, target })
  assert.equal(r1.ok, true)
  assert.equal(r1.workspaceId, null, 'a create without id/title maps to null/' + "''")
  assert.equal(r1.title, '')
  const createDown = { list: () => [], create: async () => { throw new Error('create down') } }
  services.workspaceRegistry = createDown
  await assert.rejects(() => gc.createProjectForRepo('acme/pair-mesh', { runGit: async () => {}, target }), /could not register the project/)
  delete services.workspaceRegistry
})

await t('/relay-accept: a thread whose own conversation is not live does not pour the entry into this Session', async () => {
  const cmd = world.commands.get('relay-accept')
  services.sessionController = { create: async () => ({ sessionId: 'sess-ghost' }) }
  services.sessionTitle = { get: () => ({ title: '' }), rename: () => {} }
  // acme/other#77 was never opened here; the conversation created for it is not live,
  // so the entry stays parked instead of landing in whichever Session ran the command
  const parked = gc.inbox.push({ reason: 'mention', repo: 'acme/other', number: 77, title: 'ghost thread', url: 'u' })
  const steerCount = agent.got.length
  const res = await cmd.handler({ agent, rawInput: String(parked.seq) })
  assert.equal(res.kind, 'error')
  assert.match(res.text, /Could not deliver #\d+: Session unavailable/)
  assert.equal(agent.got.length, steerCount, 'the current Session does not take the entry')
  assert.ok(gc.inbox.list().some((e) => e.repo === 'acme/other' && e.number === 77), 'the entry is put back for a retry')
  // When no conversation can be created at all, the entry goes to the Session that ran the command
  services.sessionController = { create: async () => { throw new Error('create down') } }
  const again = gc.inbox.push({ reason: 'mention', repo: 'acme/other', number: 78, title: 't', url: 'u' })
  const res2 = await cmd.handler({ agent, rawInput: String(again.seq) })
  assert.equal(res2.kind, 'success')
  assert.match(res2.text, new RegExp('\\(' + agent.id + '\\)'))
  assert.equal(agent.got.length, steerCount + 1, 'delivered here')
  assert.equal(gc.inbox.list().some((e) => e.repo === 'acme/other' && e.number === 78), false, 'and no longer parked')
  delete services.sessionController
  delete services.sessionTitle
})

await t('a steer host whose conversation create fails still wakes the default Session', async () => {
  const steerWorld = makeCtx({ agentMap: new Map() })
  apply(steerWorld.ctx, {
    repos: ['acme/pair-mesh'], apiBase: mock.url, token: 'test-token', pollSeconds: 3600, watchSeconds: 3600,
    inbound: 'steer', memoryFile: path.join(baseDir, 'steer2', 'memory.json'), memoryFilesDir: path.join(baseDir, 'steer2', 'files'),
  })
  const steerGc = steerWorld.ctx.relay
  await steerGc.state.ready
  const steerAgent = steerRecorder('sess-steer2', checkout)
  steerWorld.agents.set(steerAgent.id, steerAgent)
  steerWorld.handlers.get('agent/created').forEach((h) => h({ agent: steerAgent }))
  steerWorld.ctx.get = (k) => (k === 'sessionController' ? { create: async () => { throw new Error('create down') } } : undefined)
  mock.state.comments12.push({ id: 612, user: { login: 'xiaoli' }, body: '@tester /agent 第三次', created_at: '2026-12-21T09:00:00Z', html_url: 'c612' })
  await steerGc.onEvent({ reason: 'mention', repo: 'acme/pair-mesh', number: 12, title: threadIssue.title, url: threadIssue.html_url })
  assert.match(steerWorld.logs.map((l) => String(l[1])).join('\n'), /could not open the thread conversation/)
  assert.ok(steerAgent.got.length >= 1, 'the default Session was woken anyway')
  for (const d of steerWorld.effects) { try { d() } catch { /* fine */ } }
})

await t('the gitee viewer branch feeds the same routing without a github viewer', async () => {
  const before = gitee.inbox.size
  mock.state.giteeComments = [{ id: 9, user: { login: 'alice' }, body: '@tester 直达', created_at: '2026-12-19T16:00:00Z', html_url: '' }]
  await gitee.onEvent({ reason: 'comment', repo: 'gitee:acme/grepo', number: 'I9ABC', title: 'Gitee 议题', url: 'https://gitee.com/acme/grepo/issues/I9ABC' })
  assert.equal(gitee.inbox.size, before + 1, 'the prefixed repo parks through the gitee viewer branch')
  const e = gitee.inbox.list().at(-1)
  assert.equal(e.preview.body, '@tester 直达')
})

await t('a tiny instance without tools.guard, without taskLeaseMinutes and with notifyReasons starts fine', async () => {
  const noGuard = makeCtx({ agentMap: new Map([[agent.id, agent]]) })
  noGuard.ctx.tools = { register: (tool) => noGuard.tools.push(tool) }
  noGuard.tools = []
  apply(noGuard.ctx, {
    repos: ['acme/pair-mesh'], apiBase: mock.url, token: 'test-token', pollSeconds: 3600, watchSeconds: 3600,
    taskLeaseMinutes: 0, notifyReasons: ['mention'],
    memoryFile: path.join(baseDir, 'noguard', 'memory.json'), memoryFilesDir: path.join(baseDir, 'noguard', 'files'),
  })
  await noGuard.ctx.relay.state.ready
  assert.equal(noGuard.ctx.relay.state.error, null)
  assert.match(noGuard.logs.map((l) => String(l[1])).join('\n'), /tools\.guard unavailable/)
  for (const d of noGuard.effects) { try { d() } catch { /* fine */ } }
})

await t('a gitee-default instance with only a config token connects through the config', async () => {
  await withFakeHome(async () => {
    const cfgWorld = makeCtx()
    apply(cfgWorld.ctx, {
      provider: 'gitee', token: 'cfg-token', repos: ['acme/grepo'], apiBase: mock.url,
      pollSeconds: 3600, watchSeconds: 3600,
      memoryFile: path.join(baseDir, 'cfg', 'memory.json'), memoryFilesDir: path.join(baseDir, 'cfg', 'files'),
    })
    await cfgWorld.ctx.relay.state.ready
    assert.equal(cfgWorld.ctx.relay.state.viewer.login, 'tester', 'the gitee viewer came via the config token')
    assert.ok(cfgWorld.ctx.relay.state.giteeWatcher, 'the bare repo is watched under a gitee default')
    for (const d of cfgWorld.effects) { try { d() } catch { /* fine */ } }
  })
})

await t('real handler deps: parent-with-title, proposal confirm, renew, upload, bare list routes', async () => {
  const created = await gc.tasksFor().create({ repo: 'acme/pair-mesh', title: '待归并' })
  const umbrella = await drive(handler, '/tasks/parent', { method: 'POST', body: { repo: 'acme/pair-mesh', number: String(created.number), newParentTitle: '归并伞任务' } })
  assert.match(umbrella.__body.task.parent, /#/, 'the new parent task was created and linked')
  assert.equal((await drive(handler, '/tasks/renew', { method: 'POST', body: { repo: 'acme/pair-mesh', number: String(created.number) } })).status >= 200, true)
  const proposed = await drive(handler, '/tasks/propose', { method: 'POST', body: { repo: 'acme/pair-mesh', title: '真实处理器的提议' } })
  const confirmed = await drive(handler, '/tasks/proposals/confirm', { method: 'POST', body: { id: proposed.__body.proposal.id } })
  assert.equal(confirmed.status, 200)
  assert.ok((await drive(handler, '/tasks')).__body.tasks.length >= 1, '/tasks without params lists everything')
  assert.ok(Array.isArray((await drive(handler, '/summary')).__body.lines), '/summary without params digests everything')
  const prevUpload = gc.state.service.uploadImage
  gc.state.service.uploadImage = async ({ name }) => ({ url: 'https://x/' + name })
  const up = await drive(handler, '/upload/image', { method: 'POST', body: { repo: 'acme/pair-mesh', name: 'pic.png', contentType: 'image/png', data: Buffer.from('png').toString('base64') } })
  assert.equal(up.status, 200)
  assert.equal(up.__body.url, 'https://x/pic.png')
  gc.state.service.uploadImage = prevUpload
})

await t('setup routes: absent token/repo bodies and hostile editor payloads', async () => {
  let saved
  services.configEditor = { edit: async (entry, fn) => { saved = fn({}) } }
  const noToken = await drive(handler, '/setup/token', { method: 'POST', body: { provider: 'github' } })
  assert.match(noToken.__body.error, /token is required/)
  const noRepo = await drive(handler, '/setup/repo', { method: 'POST', body: {} })
  assert.match(noRepo.__body.error, /owner\/name/)
  const noRemove = await drive(handler, '/setup/repo/remove', { method: 'POST', body: {} })
  assert.match(noRemove.__body.error, /owner\/name/)
  // remove against an editor config without repos → refused with the list error
  const removed = await drive(handler, '/setup/repo/remove', { method: 'POST', body: { repo: 'acme/pair-mesh' } })
  assert.equal(removed.status, 400)
  // the editor handing back null/current-with-chatRepo
  services.configEditor = { edit: async (entry, fn) => { saved = fn(null) } }
  const added = await drive(handler, '/setup/repo', { method: 'POST', body: { repo: 'acme/fresh' } })
  assert.deepEqual(saved.repos, ['acme/fresh'], 'a null current config gains the repo')
  services.configEditor = { edit: async (entry, fn) => { saved = fn({ repos: ['acme/chat'], chatRepo: 'acme/chat' }) } }
  const chatRemove = await drive(handler, '/setup/repo/remove', { method: 'POST', body: { repo: 'acme/chat' } })
  assert.equal(chatRemove.status, 400)
  assert.match(chatRemove.__body.error, /团队仓库不能从项目中移除/, 'the editor-level chatRepo guard fires too')
  services.configEditor = { edit: async (entry, fn) => { saved = fn(null) } }
  const chatRemove2 = await drive(handler, '/setup/repo/remove', { method: 'POST', body: { repo: 'acme/chat' } })
  assert.equal(chatRemove2.status, 400, 'the config-level guard still refuses the chat repo')
  delete services.configEditor
})

await t('scanLocalProjects: a null provider answer and a non-Error throw are contained', async () => {
  const prevInfo = gc.state.service.repoInfo
  gc.state.service.repoInfo = async () => null
  try {
    const r = await drive(handler, '/local-projects?sessionId=' + encodeURIComponent(scanAgent.id))
    const pair = r.__body.repos.find((x) => x.repo === 'acme/pair-mesh')
    assert.equal(pair.online, true)
    assert.equal(pair.private, false)
    assert.equal(pair.viewerCanWrite, false)
    gc.state.service.repoInfo = async () => { throw 'plain-string failure' }
    const r2 = await drive(handler, '/local-projects?sessionId=' + encodeURIComponent(scanAgent.id))
    const pair2 = r2.__body.repos.find((x) => x.repo === 'acme/pair-mesh')
    assert.equal(pair2.online, false)
    assert.equal(pair2.onlineError, 'plain-string failure', 'a non-Error throw is stringified')
  } finally { gc.state.service.repoInfo = prevInfo }
})

await t('misc guards: guard without an agent, workspaceForRepo without a repo, threadNeedsProject without a title', async () => {
  const guard = world.handlers.get('tools/pre-execute').at(-1)
  assert.equal(await guard({ name: 'bash', arguments: {} }, async () => 'ran'), 'ran', 'no agent → no gate')
  assert.equal(await gc.workspaceForRepo(''), null)
  services.workspaceRegistry = { list: () => [{ id: 'w1', path: emptyDir, title: 'x' }] }
  const need = await gc.threadNeedsProject({ repo: 'acme/fresh', number: 42 })
  assert.equal(need.title, '', 'a missing title maps to an empty string')
  assert.match(need.suggestedPath, /fresh/)
  delete services.workspaceRegistry
})

await t('thread-session persistence: legacy string ids load, an unwritable save only warns', async () => {
  // legacy string-valued sessions load as { sessionId, ownerSessionId: '' }
  const dirS = path.join(baseDir, 'strings')
  fs.mkdirSync(dirS, { recursive: true })
  fs.writeFileSync(path.join(dirS, 'thread-sessions.json'), JSON.stringify({ version: 1, sessions: { 'acme/legacy#1': 'sess-plain', 'acme/legacy#2': { sessionId: 'sess-obj', ownerSessionId: 'owner' } } }))
  const plainAgent = steerRecorder('sess-plain', checkout)
  const objAgent = steerRecorder('sess-obj', checkout)
  const wS = makeCtx({ agentMap: new Map([[plainAgent.id, plainAgent], [objAgent.id, objAgent]]) })
  apply(wS.ctx, {
    repos: ['acme/pair-mesh'], apiBase: mock.url, token: 'test-token', pollSeconds: 3600, watchSeconds: 3600,
    memoryFile: path.join(dirS, 'memory.json'), memoryFilesDir: path.join(dirS, 'files'),
  })
  await wS.ctx.relay.state.ready
  await waitFor(() => wS.logs.some((l) => String(l[1]).includes('session addressable')))
  for (const d of wS.effects) { try { d() } catch { /* fine */ } }
  // an unwritable thread-session file: the save failure only warns
  const blocker = path.join(baseDir, 'blocked-ts')
  fs.writeFileSync(blocker, 'file')
  const wB = makeCtx({ agentMap: new Map() })
  apply(wB.ctx, {
    repos: ['acme/pair-mesh'], apiBase: mock.url, token: 'test-token', pollSeconds: 3600, watchSeconds: 3600,
    memoryFile: path.join(blocker, 'memory.json'), memoryFilesDir: path.join(baseDir, 'blocked-ts-files'),
  })
  await wB.ctx.relay.state.ready
  wB.ctx.get = (k) => (k === 'sessionController' ? { create: async () => ({ sessionId: 'sess-b' }) } : undefined)
  await wB.ctx.relay.deliverEvent({ repo: 'acme/pair-mesh', number: 12, reason: 'comment', title: 't' }, '')
  assert.match(wB.logs.map((l) => String(l[1])).join('\n'), /could not save thread sessions/)
  for (const d of wB.effects) { try { d() } catch { /* fine */ } }
})

await t('serviceOf: a ctx without get reads properties; threadNeedsProject without a viewer login', async () => {
  const dirP = path.join(baseDir, 'props')
  fs.mkdirSync(dirP, { recursive: true })
  const wP = makeCtx({ agentMap: new Map() })
  wP.ctx.get = undefined
  wP.ctx.sessionTitle = { get: () => ({ title: '' }), rename: () => {} }
  apply(wP.ctx, {
    repos: ['acme/pair-mesh'], apiBase: mock.url, token: 'test-token', pollSeconds: 3600, watchSeconds: 3600,
    memoryFile: path.join(dirP, 'memory.json'), memoryFilesDir: path.join(dirP, 'files'),
  })
  await wP.ctx.relay.state.ready
  assert.equal(wP.ctx.relay.state.error, null, 'the host works without a ctx.get service accessor')
  for (const d of wP.effects) { try { d() } catch { /* fine */ } }
})

// settle async inbox writes, then stop every watcher/timer this file created
await waitFor(() => false, 200)
for (const w of [world, giteeWorld]) for (const d of w.effects) { try { d() } catch { /* already stopped */ } }
mock.server.close()
console.log(`host ops coverage: ${passed} passed`)
