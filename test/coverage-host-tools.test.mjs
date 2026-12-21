// Every relay_* tool registered by the Host, driven through apply(ctx, config)
// against a local mock GitHub REST server. Focus: argument errors (missing repo
// when several are configured, blank bodies, bad actions/scopes/slots), the
// "Chat is not connected" gate, and each action's edge paths (task claim /
// renew / release / handoff / accept, request ask / reply / list / close,
// conventions read / propose / list, memory scopes, slots and drafts).
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, checkRelayUpdate, readGhToken, normalizeSpaces, threadSessionTitle, parseLegacyThreadSessionTitle } from '../index.js'

let passed = 0
const ok = (m) => { passed++; console.log('  ok  ', m) }
const t = async (m, fn) => { try { await fn(); ok(m) } catch (e) { console.error('  FAIL', m, '\n', e); process.exitCode = 1 } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const waitFor = async (fn, ms = 2000) => {
  const start = Date.now()
  while (Date.now() - start < ms) { if (fn()) return true; await sleep(20) }
  return false
}

// ---- mock GitHub REST server -------------------------------------------------

const threadIssue = {
  number: 12, title: '后端通讯协议', state: 'open', user: { login: 'xiaoli' }, comments: 1, id: 7012,
  created_at: '2026-12-18T10:00:00Z', updated_at: '2026-12-19T10:00:00Z',
  html_url: 'https://github.com/acme/pair-mesh/issues/12', body: '先聊协议', labels: [], assignees: [],
}
const prIssue = {
  ...threadIssue, number: 3, title: 'PR 标题', pull_request: { url: 'https://api.github.com/repos/acme/pair-mesh/pulls/3' },
}
const profileIssue = {
  number: 30, title: '小王的标签', state: 'open', user: { login: 'xiaowang' }, comments: 0, id: 7030,
  created_at: '2026-12-18T08:00:00Z', updated_at: '2026-12-18T08:00:00Z',
  html_url: 'https://github.com/acme/pair-mesh/issues/30',
  body: '老帖自我介绍\n<!-- relay-profile {"roles":["文档","测试"],"primary":"文档"} -->', labels: [], assignees: [],
}
const channelIssue = {
  number: 11, title: '#入门', state: 'open', user: { login: 'xiaoli' }, comments: 2, id: 7011,
  created_at: '2026-12-18T10:00:00Z', updated_at: '2026-12-19T10:00:00Z',
  html_url: 'https://github.com/acme/chat/issues/11', body: '入门话题', labels: [{ name: 'channel' }], assignees: [],
}

async function startMockGitHub() {
  const state = {
    posts: [], created: [], comments12: [{
      id: 501, user: { login: 'xiaoli' }, body: '@tester 你怎么看？',
      created_at: '2026-12-19T09:59:00Z', html_url: 'https://github.com/acme/pair-mesh/issues/12#issuecomment-501',
    }],
    otherComments: new Map(), listQueries: [], searchQueries: [], labels: [], subIssues: [],
  }
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
    const readBody = (fn) => { let raw = ''; req.on('data', (c) => { raw += c }); req.on('end', () => fn(raw ? JSON.parse(raw) : {})) }
    const p = u.pathname
    const createdIssue = (parsed, n) => ({
      id: 7000 + n, number: n, title: parsed.title, state: 'open', user: { login: 'tester' }, comments: 0,
      created_at: '2026-12-19T12:00:00Z', updated_at: '2026-12-19T12:00:00Z',
      html_url: `https://github.com/acme/pair-mesh/issues/${n}`, body: parsed.body || '',
      labels: (parsed.labels || []).map((name) => ({ name })), assignees: (parsed.assignees || []).map((l) => ({ login: l })),
    })
    if (req.method === 'GET' && p === '/user') return send(200, { id: 123, login: 'tester', name: 'Tester' })
    if (req.method === 'GET' && p === '/notifications') return send(200, [])
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh') return send(200, { id: 9001, full_name: 'acme/pair-mesh', private: true, html_url: 'https://github.com/acme/pair-mesh', permissions: { push: true } })
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh/issues') {
      state.listQueries.push(Object.fromEntries(u.searchParams))
      return send(200, [threadIssue, prIssue, profileIssue, ...state.created])
    }
    if (req.method === 'GET' && p === '/repos/acme/ui/issues') return send(200, [])
    if (req.method === 'GET' && p === '/repos/acme/chat/issues') return send(200, [channelIssue])
    if (req.method === 'GET' && p === '/repos/acme/chat/issues/11') return send(200, channelIssue)
    if (req.method === 'GET' && p === '/repos/acme/chat/issues/11/comments') {
      return send(200, [{ id: 702, user: { login: 'alice' }, body: '我是前端。\n<!-- relay-profile {"roles":["前端"],"primary":"前端","interests":["设计系统"],"availability":"这周 3 小时"} -->', created_at: '2026-12-19T10:00:00Z', html_url: 'u702' }])
    }
    if (req.method === 'GET' && p === '/search/issues') { state.searchQueries.push(Object.fromEntries(u.searchParams)); return send(200, { total_count: 1, items: [channelIssue] }) }
    if (req.method === 'POST' && p === '/graphql') {
      let raw = ''; req.on('data', (c) => { raw += c }); req.on('end', () => send(200, { data: { repository: { defaultBranchRef: { name: 'main' }, refs: { nodes: [] }, issues: { pageInfo: { hasNextPage: false }, nodes: [] } } } }))
      return
    }
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh/issues/12') return send(200, threadIssue)
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh/issues/12/comments') return send(200, [...state.comments12].reverse())
    if (req.method === 'POST' && p === '/repos/acme/pair-mesh/issues/12/comments') {
      return readBody((b) => { state.posts.push(b); send(201, { id: 900 + state.posts.length, user: { login: 'tester' }, body: b.body, created_at: '2026-12-19T11:00:00Z', html_url: 'new' }) })
    }
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh/issues/30') return send(200, profileIssue)
    const labelPath = /^\/repos\/acme\/pair-mesh\/labels\/([^/]+)$/.exec(p)
    if (req.method === 'GET' && labelPath) {
      const name = decodeURIComponent(labelPath[1])
      return state.labels.includes(name) ? send(200, { name }) : send(404, { message: 'Not Found' })
    }
    if (req.method === 'POST' && p === '/repos/acme/pair-mesh/labels') {
      return readBody((b) => {
        if (state.labels.includes(b.name)) return send(422, { message: 'already_exists' })
        state.labels.push(b.name)
        if (b.name === 'relay-task') state.relayTaskLabel = true
        send(201, { name: b.name, color: b.color })
      })
    }
    if (req.method === 'POST' && p === '/repos/acme/pair-mesh/issues') {
      return readBody((parsed) => {
        const n = 13 + state.created.length
        const issue = createdIssue(parsed, n)
        state.created.push(issue)
        send(201, issue)
      })
    }
    const subAdd = /^\/repos\/acme\/pair-mesh\/issues\/(\d+)\/sub_issues$/.exec(p)
    if (req.method === 'POST' && subAdd) return readBody((b) => { state.subIssues.push({ parent: subAdd[1], id: b.sub_issue_id }); send(201, { number: Number(subAdd[1]) }) })
    const subDel = /^\/repos\/acme\/pair-mesh\/issues\/(\d+)\/sub_issue$/.exec(p)
    if (req.method === 'DELETE' && subDel) return readBody((b) => { state.subIssues = state.subIssues.filter((x) => x.id !== b.sub_issue_id); send(200, {}) })
    // Issues created by the task tool: GET / PATCH remember body, state, assignees.
    const anyIssue = /^\/repos\/acme\/pair-mesh\/issues\/(\d+)$/.exec(p)
    if (req.method === 'GET' && anyIssue) {
      const issue = state.created.find((x) => String(x.number) === anyIssue[1])
      return issue ? send(200, issue) : send(404, { message: 'Not Found' })
    }
    if (req.method === 'PATCH' && anyIssue) {
      return readBody((b) => {
        const issue = state.created.find((x) => String(x.number) === anyIssue[1])
        if (!issue) return send(404, { message: 'Not Found' })
        if (b.body !== undefined) issue.body = b.body
        if (b.state !== undefined) issue.state = b.state
        if (b.title !== undefined) issue.title = b.title
        if (Array.isArray(b.assignees)) issue.assignees = b.assignees.map((login) => ({ login }))
        send(200, issue)
      })
    }
    const anyComment = /^\/repos\/acme\/pair-mesh\/issues\/(\d+)\/comments$/.exec(p)
    if (req.method === 'POST' && anyComment) {
      return readBody((parsed) => {
        const id = 7000 + 100 + (state.otherSeq = (state.otherSeq || 0) + 1)
        const c = { id, user: { login: 'tester' }, body: parsed.body, created_at: new Date().toISOString(), html_url: `c${id}` }
        const arr = state.otherComments.get(anyComment[1]) ?? []; arr.push(c); state.otherComments.set(anyComment[1], arr)
        send(201, c)
      })
    }
    if (req.method === 'GET' && anyComment) return send(200, [...(state.otherComments.get(anyComment[1]) ?? [])])
    send(404, { message: 'Not Found' })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, state, url: `http://127.0.0.1:${server.address().port}` }
}

// ---- minimal Cordis-like ctx -------------------------------------------------

function makeCtx() {
  const tools = []
  const commands = new Map()
  const handlers = new Map()
  const effects = []
  const logs = []
  const agentMap = new Map()
  const ctx = {
    logger: { info: (...a) => logs.push(['info', ...a]), warn: (...a) => logs.push(['warn', ...a]) },
    get: () => undefined,
    fiber: undefined,
    tools: { register: (tool) => { tools.push(tool); return () => {} }, guard: () => () => {} },
    commands: { register: (def) => { commands.set(def.name, def); return () => commands.delete(def.name) } },
    agents: { list: () => [...agentMap.values()], get: (id) => agentMap.get(id) },
    on: (ev, fn) => { if (!handlers.has(ev)) handlers.set(ev, []); handlers.get(ev).push(fn); return () => {} },
    effect: (fn) => { const dispose = fn(); effects.push(dispose); return dispose },
    inject: (_names, fn) => fn(ctx),
    provide: (n, v) => { ctx[n] = v; return () => {} },
    webServer: { register: (route) => { routes.push(route); return () => {} } },
  }
  const routes = []
  return { ctx, tools, commands, handlers, effects, logs, routes, agentMap }
}

console.log('host tools coverage')

const mock = await startMockGitHub()
const world = makeCtx()
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-tools-'))
apply(world.ctx, {
  repos: ['acme/pair-mesh', 'acme/ui'], chatRepo: 'acme/chat', channelLabel: 'channel',
  apiBase: mock.url, token: 'test-token', pollSeconds: 3600, watchSeconds: 3600, inbound: 'inbox',
  memoryFile: path.join(dir, 'memory.json'), memoryFilesDir: path.join(dir, 'files'),
  followupFile: path.join(dir, 'followups.json'), usageFile: path.join(dir, 'usage.json'),
  followupProjects: [{ name: '登录系统', repos: ['acme/pair-mesh', 'acme/ui'] }],
})
const gc = world.ctx.relay
await gc.state.ready
assert.equal(gc.state.error, null, 'startup should connect to the mock')
const tool = (n) => world.tools.find((x) => x.name === n)
const exec = {} // no signal, no agent

await t('all relay_* tools are registered', () => {
  assert.deepEqual(world.tools.map((x) => x.name).sort(), ['relay_conventions', 'relay_document', 'relay_explore', 'relay_followup', 'relay_list', 'relay_memory_draft', 'relay_memory_read', 'relay_memory_search', 'relay_memory_write', 'relay_profiles', 'relay_read', 'relay_reply', 'relay_request', 'relay_summary', 'relay_task'])
})

await t('module helpers: update check on an unchanged release, gh token via a fake binary, spaces normalization, card fallbacks', async () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const realFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => { throw 'offline-string' }
    const r1 = await checkRelayUpdate()
    assert.equal(r1.hasUpdate, false)
    assert.equal(r1.error, 'offline-string', 'a non-Error rejection is stringified into the error field')
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ version: pkg.version }) })
    assert.equal(await checkRelayUpdate(), r1, 'a failed check is cached too, so /update does not block on a dead registry')
    // That short failure cache poisons the shared module for this process, so
    // the unchanged-release check runs on a fresh module instance.
    const fresh = await import('../index.js?update-check-fresh')
    const r2 = await fresh.checkRelayUpdate()
    assert.equal(r2.hasUpdate, false, 'the installed version is not newer than itself')
    assert.equal(r2.latest, pkg.version)
    assert.equal(await fresh.checkRelayUpdate(), r2, 'the result is cached')
  } finally { globalThis.fetch = realFetch }

  const fakeGhDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-fakegh-'))
  const fakeGh = path.join(fakeGhDir, 'gh')
  fs.writeFileSync(fakeGh, '#!/bin/sh\necho ghp_fake-token-from-test\n')
  fs.chmodSync(fakeGh, 0o755)
  const prevGhBin = process.env.DSH_GH_BIN
  process.env.DSH_GH_BIN = fakeGh
  try { assert.equal(await readGhToken(), 'ghp_fake-token-from-test') } finally {
    if (prevGhBin === undefined) delete process.env.DSH_GH_BIN; else process.env.DSH_GH_BIN = prevGhBin
  }

  assert.deepEqual(normalizeSpaces('acme/chat', [
    { name: '', orgs: [] },
    { name: 'A', orgs: ['o1', ' o1 ', '', undefined] },
    { name: 'A', orgs: ['o1'] },
  ]), [{ name: 'A', orgs: ['o1'] }], 'empty spaces drop out, orgs are trimmed and deduped, duplicate spaces collapse')

  assert.equal(threadSessionTitle(), '', 'an event without repo/title/number renders an empty title')
  assert.equal(threadSessionTitle({ repo: 'gitee:acme/repo' }), 'repo', 'the provider prefix is stripped and the short name wins')
  assert.equal(parseLegacyThreadSessionTitle('nothing to see'), null)

  for (const tool of world.tools) {
    assert.deepEqual(tool.output.render({}, { a: 1 }), [{ type: 'text', text: JSON.stringify({ a: 1 }) }], `${tool.name} output render`)
  }
})

await t('memoryInitCancel: an empty repo on a multi-repo host is swallowed as a no-op', async () => {
  assert.equal(gc.memoryInitCancel({ sessionId: 'x', repo: '' }).ok, true, 'the resolution failure is contained')
})

await t('relay_list: repo is required when several are configured; explicit repo lists threads', async () => {
  await assert.rejects(() => tool('relay_list').execute({}, exec), (e) => {
    assert.match(e.message, /repo is required/)
    assert.match(e.message, /acme\/pair-mesh, acme\/ui/)
    return true
  })
  const r = await tool('relay_list').execute({ repo: 'acme/pair-mesh' }, exec)
  assert.equal(r.repo, 'acme/pair-mesh')
  assert.ok(r.threads.length >= 3)
  assert.equal(typeof r.threads[0].number, 'string', 'numbers are stringified for the output schema')
  const open = await tool('relay_list').execute({ repo: 'acme/pair-mesh', state: 'open' }, exec)
  assert.equal(open.threads.length, r.threads.length)
  assert.equal(mock.state.listQueries.at(-1).state, 'open')
})

await t('relay_read: returns thread and comments; unknown scope read fails loudly', async () => {
  const r = await tool('relay_read').execute({ repo: 'acme/pair-mesh', number: '12' }, exec)
  assert.equal(r.number, '12')
  assert.equal(r.author, 'xiaoli')
  assert.equal(r.comments[0].author, 'xiaoli')
  assert.equal(typeof r.memory, 'string')
  await assert.rejects(() => tool('relay_memory_read').execute({ scope: 'bogus' }, exec), /unknown memory scope: bogus/)
})

await t('relay_reply: blank and oversized bodies are refused before any upstream call', async () => {
  const before = mock.state.posts.length
  await assert.rejects(() => tool('relay_reply').execute({ repo: 'acme/pair-mesh', number: '12', body: '   ' }, exec), /non-whitespace/)
  await assert.rejects(() => tool('relay_reply').execute({ repo: 'acme/pair-mesh', number: '12', body: 'x'.repeat(60001) }, exec), /too long/)
  assert.equal(mock.state.posts.length, before, 'no upstream request for rejected bodies')
  const r = await tool('relay_reply').execute({ repo: 'acme/pair-mesh', number: '12', body: '工具覆盖的回复' }, exec)
  assert.equal(r.comment.body, '工具覆盖的回复')
  assert.equal(r.comment.agent, true)
  assert.equal(String(r.number), '12')
})

await t('relay_explore: blank query refused; candidates carry their repo; repos list narrows the scan', async () => {
  await assert.rejects(() => tool('relay_explore').execute({ q: '   ' }, exec), /q must contain/)
  const r = await tool('relay_explore').execute({ q: 'bug', repos: 'acme/pair-mesh, acme/ui', limit: 5 }, exec)
  assert.equal(r.query, 'bug')
  assert.deepEqual(r.repos, ['acme/pair-mesh', 'acme/ui'])
  assert.ok(r.threads.every((x) => x.repo && typeof x.number === 'string'))
  assert.ok(mock.state.searchQueries.some((x) => /repo:acme\/pair-mesh/.test(x.q)), 'each repo is scanned with a repo-scoped query')
})

await t('relay_profiles: role and keyword filters; profiles come from the entry channel and legacy issues', async () => {
  await assert.rejects(() => tool('relay_profiles').execute({}, exec), /repo is required/)
  const legacy = await tool('relay_profiles').execute({ repo: 'acme/pair-mesh' }, exec)
  assert.ok(legacy.profiles.some((x) => x.login === 'xiaowang' && x.primary === '文档'))
  const filtered = await tool('relay_profiles').execute({ repo: 'acme/pair-mesh', role: '前端' }, exec)
  assert.deepEqual(filtered.profiles, [], 'xiaowang has no 前端 role')
  const channel = await tool('relay_profiles').execute({ repo: 'acme/chat' }, exec)
  const alice = channel.profiles.find((x) => x.login === 'alice')
  assert.ok(alice, 'entry-channel comment profile is listed')
  assert.deepEqual(alice.interests, ['设计系统'])
  assert.equal(alice.availability, '这周 3 小时')
  const kw = await tool('relay_profiles').execute({ repo: 'acme/chat', q: '设计系统' }, exec)
  assert.deepEqual(kw.profiles.map((x) => x.login), ['alice'])
})

await t('relay_memory_write/read: scopes, slots, slot filters and limits', async () => {
  const w = tool('relay_memory_write')
  const p1 = await w.execute({ scope: 'personal', slot: 'reply_style', content: '简洁中文' }, exec)
  assert.equal(p1.ok, true)
  assert.equal(p1.key, 'personal:github:tester')
  assert.equal(p1.updatedBy, 'agent')
  const wk = await w.execute({ repo: 'acme/pair-mesh', scope: 'workspace', slot: 'decisions', content: '先用 REST' }, exec)
  assert.match(wk.key, /workspace:github:acme\/pair-mesh/)
  await w.execute({ repo: 'acme/pair-mesh', number: '12', scope: 'thread', slot: 'status', content: '在调查协议' }, exec)
  await assert.rejects(() => w.execute({ repo: 'acme/pair-mesh', scope: 'workspace', slot: 'nope', content: 'x' }, exec), /unknown slot/)
  await assert.rejects(() => w.execute({ repo: 'acme/pair-mesh', scope: 'workspace', slot: 'requirements', content: 'x'.repeat(4001) }, exec), /too long/)
  await assert.rejects(() => w.execute({ scope: 'galaxy', slot: 'reply_style', content: 'x' }, exec), /unknown memory scope/)
  await assert.rejects(() => w.execute({ scope: 'workspace', slot: 'requirements', content: 'x' }, exec), /repo is required/)
  // DSH's real argument validation words this as `missing required property "content"`;
  // the stand-in used without DSH says `content is required`. Both must name the field.
  await assert.rejects(() => w.execute({ repo: 'acme/pair-mesh', scope: 'channel', slot: 'purpose' }, exec), /content.*required|required.*content/i)
  const rd = tool('relay_memory_read')
  const all = await rd.execute({ repo: 'acme/pair-mesh', number: '12' }, exec)
  assert.ok(all.context.some((c) => c.scope === 'thread'))
  assert.match(all.digest, /在调查协议/)
  const scoped = await rd.execute({ scope: 'personal', slot: 'reply_style' }, exec)
  assert.equal(scoped.context.length, 1)
  assert.equal(scoped.context[0].slots.length, 1)
  const filtered = await rd.execute({ scope: 'workspace', slot: 'decisions', repo: 'acme/pair-mesh' }, exec)
  assert.deepEqual(filtered.context[0].slots.map((s) => s.slot), ['decisions'])
  const empty = await rd.execute({ scope: 'workspace', slot: 'design_style', repo: 'acme/pair-mesh' }, exec)
  assert.deepEqual(empty.context, [], 'empty slots are not reported')
})

await t('relay_memory_search: blank query refused; hits cover personal and workspace slots', async () => {
  await assert.rejects(() => tool('relay_memory_search').execute({ query: '  ' }, exec), /query is required/)
  const hits = await tool('relay_memory_search').execute({ repo: 'acme/pair-mesh', query: '调查 协议' }, exec)
  assert.ok(hits.hits.some((x) => x.scope === 'thread' && x.slot === 'status'))
  const none = await tool('relay_memory_search').execute({ repo: 'acme/pair-mesh', query: 'zzz-absent-token' }, exec)
  assert.deepEqual(none.hits, [])
})

await t('relay_memory_draft: refuses when no initialization is pending for this Session', async () => {
  await assert.rejects(() => tool('relay_memory_draft').execute({ repo: 'acme/pair-mesh', requirements: 'x' }, { agent: { id: 'sess-nope' } }), /no pending/)
  await assert.rejects(() => tool('relay_memory_draft').execute({ repo: 'acme/pair-mesh', requirements: 'x' }, exec), /no Agent Session for memory draft/)
})

await t('relay_task: create/update/claim/renew/release edge paths against the tracker', async () => {
  await assert.rejects(() => tool('relay_task').execute({ action: 'create' }, exec), /repo is required/)
  await assert.rejects(() => tool('relay_task').execute({ action: 'create', repo: 'acme/pair-mesh' }, exec), /title is required/)
  await assert.rejects(() => tool('relay_task').execute({ action: 'claim', repo: 'acme/pair-mesh' }, exec), /number is required for claim/)
  await assert.rejects(() => tool('relay_task').execute({ action: 'bogus', repo: 'acme/pair-mesh', number: '13' }, exec), /action must be/)

  const created = await tool('relay_task').execute({ action: 'create', repo: 'acme/pair-mesh', title: '实现登录页', owner: 'tester', deps: 'acme/ui#1, acme/ui#1', acceptance: '登录成功' }, exec)
  const n = String(created.task.number)
  assert.equal(created.task.status, 'todo')
  assert.deepEqual(created.task.deps, ['acme/ui#1'], 'duplicate deps are collapsed')
  assert.equal(mock.state.labels.includes('relay-task'), true, 'label ensured on create')

  // child task under issue 12: a real sub-issue link is made via the API
  const child = await tool('relay_task').execute({ action: 'create', repo: 'acme/pair-mesh', title: '子任务', parent: 'acme/pair-mesh#12' }, exec)
  assert.equal(child.task.parent, 'acme/pair-mesh#12')
  assert.equal(mock.state.subIssues.length, 1)

  await assert.rejects(() => tool('relay_task').execute({ action: 'update', repo: 'acme/pair-mesh' }, exec), /number is required for update/)
  const updated = await tool('relay_task').execute({ action: 'update', repo: 'acme/pair-mesh', number: n, deliverable: 'acme/pair-mesh#99' }, exec)
  assert.equal(updated.task.deliverable, 'acme/pair-mesh#99')

  const claim = await tool('relay_task').execute({ action: 'claim', repo: 'acme/pair-mesh', number: n }, exec)
  assert.equal(claim.task.owner, 'tester')
  assert.equal(claim.task.status, 'in_progress')
  assert.ok(claim.task.leaseUntil > Date.now(), 'a live lease was recorded')
  await assert.rejects(() => tool('relay_task').execute({ action: 'claim', repo: 'acme/pair-mesh', number: n, login: 'carol' }, exec), /认领/)
  await assert.rejects(() => tool('relay_task').execute({ action: 'renew', repo: 'acme/pair-mesh', number: n, login: 'carol' }, exec), /只有负责人可以续期/)
  const renewed = await tool('relay_task').execute({ action: 'renew', repo: 'acme/pair-mesh', number: n, login: 'tester' }, exec)
  assert.ok(renewed.task.leaseUntil >= claim.task.leaseUntil)
  await assert.rejects(() => tool('relay_task').execute({ action: 'release', repo: 'acme/pair-mesh', number: n, login: 'carol' }, exec), /只有负责人可以释放/)
  const released = await tool('relay_task').execute({ action: 'release', repo: 'acme/pair-mesh', number: n, login: 'tester' }, exec)
  assert.equal(released.task.owner, '')
  assert.equal(released.task.status, 'todo')
  assert.ok(mock.state.otherComments.get(n)?.some((c) => c.body.includes('已释放认领')), 'release leaves a visible note in the thread')
})

await t('relay_task: handoff asks via a numbered Agent Request; only the target can accept', async () => {
  const created = await tool('relay_task').execute({ action: 'create', repo: 'acme/pair-mesh', title: '迁移脚本' }, exec)
  const n = String(created.task.number)
  await tool('relay_task').execute({ action: 'claim', repo: 'acme/pair-mesh', number: n }, exec)
  await assert.rejects(() => tool('relay_task').execute({ action: 'handoff', repo: 'acme/pair-mesh', number: n }, exec), /handoff target login is required/)
  await assert.rejects(() => tool('relay_task').execute({ action: 'handoff', repo: 'acme/pair-mesh', number: n, to: 'tester' }, exec), /already owns/)
  const hand = await tool('relay_task').execute({ action: 'handoff', repo: 'acme/pair-mesh', number: n, to: 'xiaoli' }, exec)
  const handNoAgent = await tool('relay_task').execute({ action: 'handoff', repo: 'acme/pair-mesh', number: n, to: 'bob' }, exec)
  assert.equal(handNoAgent.request.sessionId, '', 'a handoff without an agent records no asking Session')
  assert.equal(hand.task.handoffTo, 'xiaoli')
  assert.equal(hand.request.status, 'sent')
  assert.match(hand.comment.body, /relay-request/)
  await assert.rejects(() => tool('relay_task').execute({ action: 'accept', repo: 'acme/pair-mesh', number: n, login: 'carol' }, exec), /no handoff/)
  const accepted = await tool('relay_task').execute({ action: 'accept', repo: 'acme/pair-mesh', number: n, login: 'bob' }, exec)
  assert.equal(accepted.task.owner, 'bob', 'the latest handoff target accepts')
  assert.equal(accepted.task.handoffTo, '')
})

await t('relay_task: closing via status done closes the issue; list by project spans its repos', async () => {
  const created = await tool('relay_task').execute({ action: 'create', repo: 'acme/pair-mesh', title: '收尾' }, exec)
  const n = String(created.task.number)
  const done = await tool('relay_task').execute({ action: 'update', repo: 'acme/pair-mesh', number: n, status: 'done' }, exec)
  assert.equal(done.task.status, 'done')
  const issue = mock.state.created.find((x) => String(x.number) === n)
  assert.equal(issue.state, 'closed', 'status done closed the tracker issue')
  const byProject = await tool('relay_task').execute({ action: 'list', project: '登录系统' }, exec)
  assert.ok(byProject.tasks.length >= 1)
  assert.ok(byProject.tasks.every((x) => typeof x.id === 'string'))
})

await t('relay_request: ask records a numbered request; reply threads onto the request comment', async () => {
  await assert.rejects(() => tool('relay_request').execute({ action: 'ask', repo: 'acme/pair-mesh', number: '12' }, exec), /to \(target login\) is required/)
  await assert.rejects(() => tool('relay_request').execute({ action: 'ask', repo: 'acme/pair-mesh', number: '12', to: 'alice', text: '  ' }, exec), /text is required/)
  await assert.rejects(() => tool('relay_request').execute({ action: 'ask', repo: 'acme/pair-mesh', number: '12', to: 'alice' }, exec), /text is required/)
  const agentExec = { agent: { id: 'sess-abc123' } }
  const asked = await tool('relay_request').execute({ action: 'ask', repo: 'acme/pair-mesh', number: '12', to: 'alice', text: '帮我看看协议', kind: 'review' }, agentExec)
  assert.equal(asked.request.from, 'tester')
  assert.equal(asked.request.to, 'alice')
  assert.equal(asked.request.sessionId, 'sess-abc123', 'the asking Session is remembered for the answer')
  assert.ok(asked.comment.body.includes('@alice'), 'the visible text mentions the target so GitHub notifies them')
  assert.match(asked.comment.body, /relay-request/)

  const listed = await tool('relay_request').execute({ action: 'list' }, exec)
  assert.ok(listed.requests.some((x) => x.id === asked.request.id && x.status === 'sent'))

  await assert.rejects(() => tool('relay_request').execute({ action: 'close' }, exec), /id is required/)
  const closed = await tool('relay_request').execute({ action: 'close', id: asked.request.id }, exec)
  assert.equal(closed.request.status, 'closed')

  await assert.rejects(() => tool('relay_request').execute({ action: 'reply', repo: 'acme/pair-mesh', number: '12' }, exec), /requestCommentId is required/)
  await assert.rejects(() => tool('relay_request').execute({ action: 'nope', repo: 'acme/pair-mesh', number: '12' }, exec), /action must be ask, reply, list or close/)
  const postsBefore = mock.state.posts.length
  const replied = await tool('relay_request').execute({ action: 'reply', repo: 'acme/pair-mesh', number: '12', requestCommentId: '501', text: '答复来了' }, exec)
  assert.equal(replied.replyTo, 501)
  assert.match(mock.state.posts[postsBefore].body, /@xiaoli 答复来了/, 'the posted reply mentions the parent author')
  assert.equal(replied.comment.body, '答复来了', 'the returned comment strips the display mention')
})

await t('relay_conventions: read (missing file), propose records a local draft, list returns it', async () => {
  const read = await tool('relay_conventions').execute({ action: 'read', repo: 'acme/pair-mesh' }, exec)
  assert.equal(read.exists, false)
  await assert.rejects(() => tool('relay_conventions').execute({ action: 'propose', repo: 'acme/pair-mesh', heading: '  ', content: '正文' }, exec), /heading must be/)
  await assert.rejects(() => tool('relay_conventions').execute({ action: 'propose', repo: 'acme/pair-mesh', heading: '提交规范', content: '正文 <!-- x -->' }, exec), /HTML comment/)
  const proposed = await tool('relay_conventions').execute({ action: 'propose', repo: 'acme/pair-mesh', heading: '提交规范', content: '用中文写提交说明', source: '#12' }, exec)
  assert.equal(proposed.proposal.status, 'proposed')
  assert.match(proposed.note, /跟进/)
  const dup = await tool('relay_conventions').execute({ action: 'propose', repo: 'acme/pair-mesh', heading: '提交规范', content: '用中文写提交说明' }, exec)
  assert.equal(dup.proposal.id, proposed.proposal.id, 'an identical pending proposal is not duplicated')
  const list = await tool('relay_conventions').execute({ action: 'list', repo: 'acme/pair-mesh' }, exec)
  assert.equal(list.proposals.length, 1)
  await assert.rejects(() => tool('relay_conventions').execute({ action: 'nope', repo: 'acme/pair-mesh' }, exec), /action must be read, propose or list/)
})

await t('relay_summary: lines describe open tasks and requests', async () => {
  const out = await tool('relay_summary').execute({ repo: 'acme/pair-mesh' }, exec)
  assert.ok(Array.isArray(out.lines) && out.lines.length >= 1)
  assert.match(out.lines[0], /任务|没有未完成/)
  const out2 = await tool('relay_summary').execute({}, exec)
  assert.ok(Array.isArray(out2.lines))
})

await t('relay_followup: only add / list pass the action gate', async () => {
  await assert.rejects(() => tool('relay_followup').execute({ action: 'delete' }, exec), /action must be add or list/)
  const r = await tool('relay_followup').execute({ action: 'add', kind: 'remind', repo: 'acme/pair-mesh', title: '自己记一下', at: '2026-12-25T09:00:00+08:00' }, exec)
  assert.equal(r.items.length, 1)
  assert.equal(r.items[0].status, 'waiting', 'a private reminder waits for panel approval')
  const list = await tool('relay_followup').execute({ action: 'list', repo: 'acme/pair-mesh' }, exec)
  assert.ok(list.items.some((x) => x.title === '自己记一下'))
})

await t('relay_document: creates one project text channel, reads it, and refuses stale whole-document writes', async () => {
  const documentTool = tool('relay_document')
  await assert.rejects(
    () => documentTool.execute({ action: 'read', repo: 'acme/pair-mesh' }, exec),
    /project document not found/,
  )
  await assert.rejects(
    () => documentTool.execute({ action: 'delete', repo: 'acme/pair-mesh' }, exec),
    /action must be read or update/,
  )

  const ensured = await gc.state.service.ensureProjectDocument({ repo: 'acme/pair-mesh' })
  assert.equal(ensured.created, true, 'the first ensure creates the dedicated project text channel')
  assert.ok(mock.state.labels.includes('channel') && mock.state.labels.includes('relay-document'), 'both channel and project-document labels are ensured')
  const created = mock.state.created.find((issue) => issue.number === ensured.number)
  assert.equal(created.title, '项目文档')
  assert.deepEqual(created.labels.map((label) => label.name).sort(), ['channel', 'relay-document'])
  assert.match(created.body, /^<!-- relay-channel-doc:v1:/, 'an empty initial document still carries revision metadata')

  const again = await gc.state.service.ensureProjectDocument({ repo: 'acme/pair-mesh' })
  assert.equal(again.created, false, 'ensure is idempotent')
  assert.equal(again.number, ensured.number, 'the same channel is reused')

  const read = await documentTool.execute({ action: 'read', repo: 'acme/pair-mesh' }, exec)
  assert.equal(read.number, String(ensured.number), 'omitting number selects the sole project document')
  assert.equal(read.title, '项目文档')
  assert.equal(read.document.kind, 'project-document')
  assert.equal(read.document.revision, 1)
  assert.equal(read.document.body, '')
  assert.match(read.document.hash, /^[a-f0-9]{64}$/)
  assert.equal(read.document.updatedKind, 'human')

  await assert.rejects(
    () => documentTool.execute({ action: 'update', repo: 'acme/pair-mesh', body: '缺少基版' }, exec),
    /baseRevision/,
  )
  await assert.rejects(
    () => documentTool.execute({ action: 'update', repo: 'acme/pair-mesh', body: '缺少摘要', baseRevision: 1 }, exec),
    /baseHash/,
  )

  const nextBody = '# 项目约定\n\n接口变更先在这里说明。'
  const updated = await documentTool.execute({
    action: 'update', repo: 'acme/pair-mesh', body: nextBody,
    baseRevision: read.document.revision, baseHash: read.document.hash,
    summary: '补上接口变更约定',
  }, exec)
  assert.equal(updated.repo, 'acme/pair-mesh')
  assert.equal(updated.number, String(ensured.number))
  assert.equal(updated.updated, true)
  assert.equal(updated.conflict, false)
  assert.equal(updated.document.revision, 2)
  assert.equal(updated.document.body, nextBody)
  assert.equal(updated.document.updatedKind, 'agent')
  assert.equal(updated.document.updatedBy, 'tester')
  assert.equal(updated.document.history.at(-1).summary, '补上接口变更约定')
  assert.notEqual(updated.document.hash, read.document.hash)

  const unchanged = await documentTool.execute({
    action: 'update', repo: 'acme/pair-mesh', body: nextBody,
    baseRevision: updated.document.revision, baseHash: updated.document.hash,
  }, exec)
  assert.equal(unchanged.updated, false)
  assert.equal(unchanged.unchanged, true)
  assert.equal(unchanged.document.revision, 2, 'writing identical text does not create another revision')

  const stale = await documentTool.execute({
    action: 'update', repo: 'acme/pair-mesh', body: '旧基版试图覆盖',
    baseRevision: read.document.revision, baseHash: read.document.hash,
  }, exec)
  assert.equal(stale.updated, false)
  assert.equal(stale.conflict, true)
  assert.equal(stale.reason, 'stale')
  assert.equal(stale.document.revision, 2)
  assert.equal(stale.document.body, nextBody, 'a stale write returns the current body without overwriting it')

  const changed = await documentTool.execute({
    action: 'update', repo: 'acme/pair-mesh', body: '哈希不符时也不能覆盖',
    baseRevision: updated.document.revision, baseHash: read.document.hash,
  }, exec)
  assert.equal(changed.updated, false)
  assert.equal(changed.conflict, true)
  assert.equal(changed.reason, 'changed')
  assert.equal(changed.document.body, nextBody)

  const tooLarge = await documentTool.execute({
    action: 'update', repo: 'acme/pair-mesh', body: 'x'.repeat(60005),
    baseRevision: updated.document.revision, baseHash: updated.document.hash,
  }, exec)
  assert.equal(tooLarge.updated, false)
  assert.equal(tooLarge.conflict, true)
  assert.equal(tooLarge.reason, 'too-large')
  assert.match(tooLarge.error, /too long/)
  assert.equal(tooLarge.document.revision, 2)
})

// ---- "Chat is not connected" gate --------------------------------------------

const badWorld = makeCtx()
const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-tools-off-'))
apply(badWorld.ctx, {
  repos: ['oops no slash'], apiBase: mock.url, pollSeconds: 3600, watchSeconds: 3600,
  memoryFile: path.join(badDir, 'memory.json'), memoryFilesDir: path.join(badDir, 'files'),
  followupFile: path.join(badDir, 'followups.json'),
})
const badGc = badWorld.ctx.relay
await badGc.state.ready
assert.match(badGc.state.error, /invalid repository/)

const badTool = (n) => badWorld.tools.find((x) => x.name === n)

await t('a failed startup gates every connected tool with a readable error; the digest says it is offline', async () => {
  for (const [name, args] of [
    ['relay_list', {}], ['relay_read', { number: '1' }], ['relay_reply', { number: '1', body: 'x' }],
    ['relay_explore', { q: 'x' }], ['relay_profiles', { repo: 'a/b' }], ['relay_task', { action: 'list' }],
    ['relay_request', { action: 'list' }], ['relay_conventions', { action: 'read', repo: 'a/b' }],
  ]) {
    await assert.rejects(() => badTool(name).execute(args, {}), (e) => {
      assert.match(e.message, /Chat is not connected/)
      assert.match(e.message, /invalid repository/)
      return true
    }, name)
  }
  // The digest is built from what this machine knows; it reports the missing connection in its first line.
  const digest = await badTool('relay_summary').execute({}, {})
  assert.match(digest.lines[0], /未连接到代码托管平台/)
})

await t('local memory tools keep working when the provider startup failed', async () => {
  const r = await badTool('relay_memory_write').execute({ scope: 'personal', slot: 'reply_style', content: '离线也能记' }, {})
  assert.equal(r.ok, true)
  const read = await badTool('relay_memory_read').execute({ scope: 'personal' }, {})
  assert.match(read.digest, /离线也能记/)
})

await t('checkRepos validates every configured repo before anything starts', () => {
  const bad = makeCtx()
  apply(bad.ctx, { repos: ['acme/ok', 'UPPER/'], memoryFile: path.join(badDir, 'm2.json'), followupFile: path.join(badDir, 'f2.json') })
  return bad.ctx.relay.state.ready.then(() => {
    assert.match(bad.ctx.relay.state.error, /invalid repository "UPPER\/"/)
  })
})

await t('every tool renders its call card and honours an abort signal', async () => {
  const signal = new AbortController().signal
  const calls = {
    relay_list: { repo: 'acme/pair-mesh' }, relay_read: { repo: 'acme/pair-mesh', number: '12' }, relay_reply: { repo: 'acme/pair-mesh', number: '12', body: 'x' },
    relay_explore: { q: 'x' }, relay_profiles: { repo: 'acme/pair-mesh', role: '前端' },
    relay_memory_read: { repo: 'acme/pair-mesh', number: '12' },
    relay_memory_write: { repo: 'acme/pair-mesh', scope: 'workspace', slot: 'decisions', content: '卡' },
    relay_memory_search: { repo: 'acme/pair-mesh', query: '协议' },
    relay_task: { action: 'list', repo: 'acme/pair-mesh' },
    relay_request: { action: 'list' },
    relay_conventions: { action: 'read', repo: 'acme/pair-mesh' },
    relay_document: { action: 'read', repo: 'acme/pair-mesh' },
    relay_summary: { repo: 'acme/pair-mesh' },
    relay_followup: { action: 'list', repo: 'acme/pair-mesh' },
  }
  for (const tool of world.tools) {
    if (tool.name === 'relay_memory_draft') continue
    const card = tool.presentCall(calls[tool.name] || {})
    assert.ok(card && typeof card.title === 'string' && Array.isArray(card.content), `${tool.name} presentCall renders a card`)
    // a second card with different arg shapes exercises the other interpolations
    tool.presentCall({ ...calls[tool.name], repo: 'github:acme/other', number: '3', scope: 'workspace', slot: 'goal', q: '关键词', action: 'read' })
    // and an empty-args card exercises every ?? fallback
    tool.presentCall({})
    await tool.execute(calls[tool.name], { signal })
  }
  // the draft tool needs an agent; the abort check fires before its own validation
  const draft = tool('relay_memory_draft')
  assert.ok(draft.presentCall({ repo: 'acme/pair-mesh' }).title)
  const aborted = new AbortController(); aborted.abort()
  await assert.rejects(() => tool('relay_summary').execute({}, { signal: aborted.signal }))
})

await t('argument fallbacks: an empty slot, repo-less conventions, an agent-less ask', async () => {
  await assert.rejects(() => tool('relay_memory_write').execute({ repo: 'acme/pair-mesh', scope: 'workspace', slot: '', content: 'x' }, exec), /slot is required/)
  await assert.rejects(() => tool('relay_conventions').execute({ action: 'read' }, exec), /repo is required/)
  const asked = await tool('relay_request').execute({ action: 'ask', repo: 'acme/pair-mesh', number: '12', to: 'alice', text: '无会话的请求' }, exec)
  assert.equal(asked.request.sessionId, '', 'without an agent there is no asking Session to remember')
  const listed = await tool('relay_request').execute({ action: 'list' }, exec)
  assert.ok(listed.requests.some((x) => x.sessionId === ''))
  await tool('relay_request').execute({ action: 'close', id: asked.request.id }, exec)
  await assert.rejects(() => tool('relay_request').execute({ action: 'ask', repo: 'acme/pair-mesh', number: '12', to: 'alice' }, exec), /text is required/)
})

// settle pending inbox persistence writes, then stop watchers/timers
await waitFor(() => false, 150)
for (const w of [world, badWorld]) for (const d of w.effects) { try { d() } catch { /* already stopped */ } }
mock.server.close()
console.log(`host tools coverage: ${passed} passed`)
