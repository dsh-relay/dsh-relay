// lib/http-api.js is the panel's whole JSON surface. This suite drives the
// handler directly with a recording fake service so every route — its happy
// path, its argument validation and its "dependency missing" 503 — is
// exercised without a network or a real GitHub. The Host-level behaviour of
// each dependency is covered elsewhere (plugin-entry, chat-service, etc.).
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createApiHandler, readJsonBody, READY_WAIT_MS } from '../lib/http-api.js'
import { Inbox } from '../lib/inbox.js'

function mockReqRes(path, { method = 'GET', body, headers = {} } = {}) {
  const raw = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body))
  const req = Object.assign(new Readable({ read() { this.push(raw); this.push(null) } }), {
    method, url: '/api/relay' + path, headers: { 'content-type': 'application/json', ...headers },
  })
  const res = {
    headersSent: false, __body: undefined,
    writeHead(status, hdrs) { this.status = status; this.headers = hdrs; this.headersSent = true },
    end(chunk) { this.__body = chunk ? JSON.parse(chunk) : undefined },
    write(chunk) { (this.chunks ??= []).push(String(chunk)) },
    on() { return this },
  }
  return { req, res }
}

/** A service double that records every call and answers from `answers`. */
function fakeService(answers = {}) {
  const calls = []
  const svc = new Proxy({}, {
    get(_t, prop) {
      if (prop === '__calls') return calls
      if (prop in answers) {
        const v = answers[prop]
        return (...args) => { calls.push([prop, ...args]); return typeof v === 'function' ? v(...args) : Promise.resolve(v) }
      }
      return (...args) => { calls.push([prop, ...args]); return Promise.resolve({ ok: true, method: prop, args }) }
    },
  })
  return svc
}

const drive = async (deps, path, init) => {
  const { req, res } = mockReqRes(path, init)
  await createApiHandler(deps)(req, res)
  return res
}

const base = (overrides = {}) => ({
  getService: () => fakeService(overrides.service),
  getRepos: () => ['acme/a', 'acme/b'],
  getChatConfig: () => ({ chatRepo: 'acme/chat', channelLabel: 'channel', provider: 'github', viewers: { github: { login: 'me' } } }),
  ...overrides,
})

test('readJsonBody: parses JSON, tolerates an empty body, rejects bad JSON and oversized bodies', async () => {
  const mk = (raw) => Object.assign(new Readable({ read() { this.push(raw); this.push(null) } }), {})
  assert.deepEqual(await readJsonBody(mk('{"a":1}')), { a: 1 })
  assert.deepEqual(await readJsonBody(mk('')), {})
  await assert.rejects(readJsonBody(mk('{oops')), /invalid JSON body/)
  await assert.rejects(readJsonBody(mk('x'.repeat(50)), 10), /request body too large/)
})

test('GET /me prefers the live viewers map and falls back to the service, then to "not connected"', async () => {
  const a = await drive(base(), '/me')
  assert.equal(a.status, 200)
  assert.equal(a.__body.connected, true)
  assert.equal(a.__body.viewer.login, 'me')
  assert.deepEqual(a.__body.repos, ['acme/a', 'acme/b'])
  assert.equal(a.__body.chatRepo, 'acme/chat')
  // viewers present but empty → not connected, with a reason
  const b = await drive(base({ getChatConfig: () => ({ chatRepo: '', channelLabel: 'channel', provider: 'github', viewers: {} }) }), '/me')
  assert.equal(b.__body.connected, false)
  assert.match(b.__body.error, /no connected provider/)
  // no viewers key at all → ask the service
  // a plain service object (the Proxy would answer `repos()` with a Promise)
  const svc = { viewer: async () => ({ login: 'svc' }), repos: () => ['svc/r'] }
  const c = await drive(base({ getService: () => svc, getChatConfig: () => ({ chatRepo: '', channelLabel: 'channel' }) }), '/me')
  assert.equal(c.__body.connected, true)
  assert.equal(c.__body.viewer.login, 'svc')
  assert.deepEqual(c.__body.repos, ['svc/r'])
  // service throws → connected:false with the message
  const d = await drive(base({ getService: () => ({ viewer() { throw new Error('token expired') } }), getChatConfig: () => ({}) }), '/me')
  assert.equal(d.__body.connected, false)
  assert.equal(d.__body.error, 'token expired')
})

test('GET /me waits for startup, bounded, instead of answering "not connected" while the viewer is still being looked up', async () => {
  // asked during startup: the answer waits, then carries what startup found
  let finish = () => {}
  const starting = new Promise((r) => { finish = r })
  let cfg = { chatRepo: '', channelLabel: 'channel', provider: 'github', viewers: {} }
  const pending = drive(base({ whenReady: () => starting.then(() => null), getChatConfig: () => cfg }), '/me')
  let answered = false
  pending.then(() => { answered = true })
  await new Promise((r) => setImmediate(r))
  assert.equal(answered, false, 'no answer while startup runs')
  cfg = { chatRepo: '', channelLabel: 'channel', provider: 'github', viewers: { github: { login: 'me' } } }
  finish()
  const res = await pending
  assert.equal(res.__body.connected, true)
  assert.equal(res.__body.viewer.login, 'me')
  // startup failed: its own error is the reason
  const failed = await drive(base({ whenReady: () => 'no provider credentials', getChatConfig: () => ({ chatRepo: '', channelLabel: 'channel', provider: 'github', viewers: {} }) }), '/me')
  assert.equal(failed.__body.connected, false)
  assert.equal(failed.__body.error, 'no provider credentials')
  assert.equal(failed.__body.starting, undefined)
  // still running when the wait runs out: not connected, and marked as still starting
  const slow = await drive(base({ whenReady: () => new Promise(() => {}), readyWaitMs: 20, getChatConfig: () => ({ chatRepo: '', channelLabel: 'channel', provider: 'github', viewers: {} }) }), '/me')
  assert.equal(slow.__body.connected, false)
  assert.equal(slow.__body.starting, true)
  assert.match(slow.__body.error, /no connected provider/)
  // whenReady itself rejects: answered at once, not connected, not "starting"
  const thrown = await drive(base({ whenReady: () => Promise.reject(new Error('boom')), getChatConfig: () => ({ chatRepo: '', channelLabel: 'channel', provider: 'github', viewers: {} }) }), '/me')
  assert.equal(thrown.__body.connected, false)
  assert.equal(thrown.__body.starting, undefined)
  assert.equal(READY_WAIT_MS, 10_000)
})

test('simple GET reads pass the query through and echo the service result', async () => {
  const svc = fakeService({
    searchThreads: { threads: [1] }, listMembers: { members: [] }, repoInfo: { repo: 'acme/a' },
    pullRequest: { repo: 'acme/a', number: '3', pr: { state: 'open' }, files: [] },
    listBranches: { defaultBranch: 'main' }, listThreads: { threads: [] }, getThread: { repo: 'acme/a', number: '3', thread: {}, comments: [] },
    listChannels: { channels: [] }, listReactions: { supported: true },
  })
  const deps = base({ getService: () => svc })
  const cases = [
    ['/search?repo=acme%2Fa&q=bug', 'searchThreads', [{ repo: 'acme/a', q: 'bug' }], 'threads'],
    ['/members?repo=acme%2Fa&number=3', 'listMembers', [{ repo: 'acme/a', number: '3' }], 'members'],
    ['/repo', 'repoInfo', [{ repo: undefined }], 'repo'],
    ['/branches?repo=acme%2Fa', 'listBranches', [{ repo: 'acme/a' }], 'defaultBranch'],
    ['/threads?repo=acme%2Fa&state=open', 'listThreads', [{ repo: 'acme/a', state: 'open' }], 'threads'],
    ['/thread?repo=acme%2Fa&number=3', 'getThread', [{ repo: 'acme/a', number: '3' }], 'comments'],
    ['/pr?repo=acme%2Fa&number=3', 'pullRequest', [{ repo: 'acme/a', number: '3' }], 'pr'],
    ['/channels?repo=acme%2Fchat', 'listChannels', [{ repo: 'acme/chat' }], 'channels'],
    ['/reactions?repo=acme%2Fa&number=3', 'listReactions', [{ repo: 'acme/a', number: '3' }], 'supported'],
  ]
  for (const [path, method, args, key] of cases) {
    const r = await drive(deps, path)
    assert.equal(r.status, 200, path)
    assert.ok(key in r.__body, `${path} echoes ${key}`)
    const call = svc.__calls.find((c) => c[0] === method)
    assert.deepEqual(call.slice(1), args, `${path} → ${method}`)
  }
})

test('simple POST writes forward the parsed body to the service', async () => {
  const svc = fakeService({ postComment: { comment: { body: 'hi', author: 'me' } }, getThread: { repo: 'acme/a', number: '3', thread: { title: 'T', isPull: false, url: 'u', updatedAt: 't' } } })
  const wakes = []
  const deps = base({ getService: () => svc, deliverEvent: async (ev, sid) => { wakes.push([ev, sid]); return { messageId: 'm1' } } })
  const writes = [
    ['/channel/update', 'updateChannel', { body: { repo: 'acme/c', number: 1, title: '#a', topic: 'b', state: 'open' }, expect: { repo: 'acme/c', number: 1, title: '#a', topic: 'b', state: 'open' } }],
    ['/subscribe', 'setSubscription', { body: { repo: 'acme/c', number: 1, on: false }, expect: { repo: 'acme/c', number: 1, on: false } }],
    // channel invite is a repo collaborator/channel add; it carries no email
    ['/channel/invite', 'inviteToChannel', { body: { repo: 'acme/c', number: 1, login: 'bob' }, expect: { repo: 'acme/c', number: 1, login: 'bob' } }],
    // a Space invite is an organization invitation (never a channel)
    ['/space/invite', 'inviteToSpace', { body: { org: 'acme', login: 'bob', email: 'bob@example.com' }, expect: { org: 'acme', login: 'bob', email: 'bob@example.com' } }],
    // `on` defaults to true when the body omits it
    ['/subscribe', 'setSubscription', { body: { repo: 'acme/c', number: 2 }, expect: { repo: 'acme/c', number: 2, on: true } }],
    ['/issue/state', 'setIssueState', { body: { repo: 'acme/a', number: 3, state: 'closed' }, expect: { repo: 'acme/a', number: 3, state: 'closed' } }],
    ['/channel', 'createChannel', { body: { repo: 'acme/c', title: '#new', topic: '' }, expect: { repo: 'acme/c', title: '#new', topic: '' } }],
    ['/issue', 'createIssue', { body: { repo: 'acme/a', title: 'T', body: 'B' }, expect: { repo: 'acme/a', title: 'T', body: 'B' } }],
    ['/comment/update', 'updateComment', { body: { repo: 'acme/a', id: 9, body: 'edited' }, expect: { repo: 'acme/a', commentId: 9, body: 'edited', replyTo: undefined } }],
    ['/comment/delete', 'deleteComment', { body: { repo: 'acme/a', id: 9 }, expect: { repo: 'acme/a', commentId: 9 } }],
    ['/reaction', 'toggleReaction', { body: { repo: 'acme/a', commentId: 9, content: '+1' }, expect: { repo: 'acme/a', commentId: 9, content: '+1' } }],
    // the human's decision on the PR intent: merge (GitHub merge API)
    ['/pr/merge', 'mergePull', { body: { repo: 'acme/a', number: 3 }, expect: { repo: 'acme/a', number: 3, method: undefined } }],
  ]
  for (const { path, method, body, expect } of writes.map((w) => ({ path: w[0], method: w[1], ...w[2] }))) {
    const r = await drive(deps, path, { method: 'POST', body })
    assert.equal(r.status, 200, path)
    const call = svc.__calls.filter((c) => c[0] === method).pop()
    assert.deepEqual(call.slice(1), [expect], `${path} → ${method}`)
  }
  // a plain comment with no agent mention does not wake
  const quiet = await drive(deps, '/comment', { method: 'POST', body: { repo: 'acme/a', number: 3, body: 'plain text' } })
  assert.equal(quiet.__body.woke, undefined)
  assert.deepEqual(wakes, [])
})

test('project document ensure is idempotent at the service; ordinary channels only accept title and topic', async () => {
  const document = {
    kind: 'project-document', revision: 1, body: '', hash: 'a'.repeat(64), topic: '',
    updatedBy: 'me', updatedAt: 'now', updatedKind: 'human', history: [],
  }
  const svc = fakeService({
    ensureProjectDocument: (input) => ({ repo: input.repo, number: 11, issue: { number: 11 }, document, created: false }),
  })
  const deps = base({ getService: () => svc })
  const ensured = await drive(deps, '/project/document/ensure', {
    method: 'POST', body: { repo: 'acme/app' },
  })
  assert.equal(ensured.status, 200)
  assert.equal(ensured.__body.number, 11)
  assert.deepEqual(svc.__calls.find((call) => call[0] === 'ensureProjectDocument').slice(1), [{ repo: 'acme/app' }])

  const created = await drive(deps, '/channel', {
    method: 'POST', body: { repo: 'acme/chat', title: '#Guide', topic: '讨论指南', document: '# ignored' },
  })
  assert.equal(created.status, 200)
  assert.deepEqual(svc.__calls.find((call) => call[0] === 'createChannel').slice(1), [{
    repo: 'acme/chat', title: '#Guide', topic: '讨论指南',
  }])

  const removed = await drive(deps, '/channel/document/propose', {
    method: 'POST', body: { repo: 'acme/chat', number: 11 },
  })
  assert.equal(removed.status, 404)
})

test('project document drafting creates a job through the Host and exposes its status', async () => {
  const starts = []
  const job = {
    id: 'job-1', sessionId: 'sess-draft', ownerSessionId: 'sess-owner',
    repo: 'acme/app', number: 42, baseRevision: 1, baseHash: 'a'.repeat(64), status: 'running',
  }
  const deps = base({
    documentDraftStart: async (input) => { starts.push(input); return job },
    documentDraftGet: (id) => id === 'job-1' ? { ...job, status: 'done', revision: 2 } : null,
  })

  const started = await drive(deps, '/project/document/draft', {
    method: 'POST',
    body: { sessionId: 'sess-owner', repo: 'acme/app', number: 42, baseRevision: 1, baseHash: 'a'.repeat(64) },
  })
  assert.equal(started.status, 200)
  assert.equal(started.__body.sessionId, 'sess-draft')
  assert.deepEqual(starts, [{
    ownerSessionId: 'sess-owner', repo: 'acme/app', number: 42, baseRevision: 1, baseHash: 'a'.repeat(64),
  }])

  const done = await drive(deps, '/project/document/draft/status?jobId=job-1')
  assert.equal(done.status, 200)
  assert.equal(done.__body.status, 'done')
  assert.equal(done.__body.revision, 2)

  const missing = await drive(deps, '/project/document/draft/status?jobId=nope')
  assert.equal(missing.status, 404)

  const unavailable = await drive(base(), '/project/document/draft', { method: 'POST', body: {} })
  assert.equal(unavailable.status, 503)
})

test('POST /comment wakes the Agent only for an @me /agent self-mention, and reports a failed wake', async () => {
  const thread = { repo: 'acme/a', number: '3', thread: { title: 'T', isPull: true, url: 'u', updatedAt: 't' } }
  const ok = fakeService({ postComment: { comment: { body: 'can you look @me /agent', author: 'me' } }, getThread: thread })
  const wakes = []
  const r = await drive(base({ getService: () => ok, deliverEvent: async (ev) => { wakes.push(ev); return { messageId: 'm1' } } }), '/comment',
    { method: 'POST', body: { repo: 'acme/a', number: 3, body: 'can you look @me /agent' } })
  assert.equal(r.__body.woke, true)
  assert.equal(wakes.length, 1)
  assert.equal(wakes[0].reason, 'mention')
  assert.equal(wakes[0].type, 'PullRequest')
  // deliverEvent reports an error → woke:false with wakeError
  const fail = await drive(base({ getService: () => ok, deliverEvent: async () => ({ error: 'no addressable Session' }) }), '/comment',
    { method: 'POST', body: { repo: 'acme/a', number: 3, body: '@me /agent' } })
  assert.equal(fail.__body.woke, false)
  assert.equal(fail.__body.wakeError, 'no addressable Session')
  // getThread throws after the comment posted → still woke:false, comment still returned
  const boom = fakeService({ postComment: { comment: { body: '@me /agent', author: 'me' } } })
  const c = await drive(base({ getService: () => boom, deliverEvent: async () => ({ messageId: 'x' }) }), '/comment',
    { method: 'POST', body: { repo: 'acme/a', number: 3, body: '@me /agent' } })
  assert.equal(c.__body.woke, false)
  assert.ok(c.__body.wakeError)
})

test('setup routes: token/repo need their dependency, repos degrade on error, status reflects viewers', async () => {
  const noDeps = base({ getChatConfig: () => ({ viewers: {} }) })
  assert.equal((await drive(noDeps, '/setup/token', { method: 'POST', body: { provider: 'github', token: 't' } })).status, 503)
  assert.equal((await drive(noDeps, '/setup/repo', { method: 'POST', body: { repo: 'a/b' } })).status, 503)
  const seen = []
  const r = await drive(base({ saveToken: async (p, tok) => { seen.push(['token', p, tok]); return { connected: true } }, addRepo: async (repo) => { seen.push(['repo', repo]); return { repos: [repo] } } }),
    '/setup/token', { method: 'POST', body: { provider: 'gitee', token: 'abc' } })
  assert.deepEqual(r.__body, { connected: true })
  const r2 = await drive(base({ addRepo: async (repo) => ({ repos: [repo] }) }), '/setup/repo', { method: 'POST', body: { repo: 'x/y' } })
  assert.deepEqual(r2.__body, { repos: ['x/y'] })
  assert.deepEqual(seen, [['token', 'gitee', 'abc']])
  // /setup/repos → service result, or {repos:[],error}
  const good = await drive(base({ getService: () => fakeService({ repoChoices: [{ ref: 'a/b' }] }) }), '/setup/repos?limit=5')
  assert.deepEqual(good.__body, { repos: [{ ref: 'a/b' }] })
  const bad = await drive(base({ getService: () => ({ repoChoices: async () => { throw new Error('offline') } }) }), '/setup/repos')
  assert.deepEqual(bad.__body, { repos: [], error: 'offline' })
  // /setup/status derives connected/github/gitee from the viewers map
  const st = await drive(base({ getChatConfig: () => ({ viewers: { gitee: { login: 'g' } } }) }), '/setup/status')
  assert.deepEqual(st.__body, { viewers: { gitee: { login: 'g' } }, connected: true, repos: ['acme/a', 'acme/b'], github: false, gitee: true })
  const st0 = await drive(base({ getChatConfig: () => { throw new Error('not started') } }), '/setup/status')
  assert.equal(st0.__body.connected, false)
})

test('setup repo remove: needs its dependency, forwards the repo and maps a domain error to 400', async () => {
  assert.equal((await drive(base(), '/setup/repo/remove', { method: 'POST', body: { repo: 'a/b' } })).status, 503)
  const seen = []
  const okRes = await drive(base({ removeRepo: async (repo) => { seen.push(repo); return { repos: ['x/y'] } } }), '/setup/repo/remove', { method: 'POST', body: { repo: 'a/b' } })
  assert.equal(okRes.status, 200)
  assert.deepEqual(okRes.__body, { repos: ['x/y'] })
  assert.deepEqual(seen, ['a/b'])
  const bad = await drive(base({ removeRepo: async () => { throw new Error('这个仓库不在项目列表中') } }), '/setup/repo/remove', { method: 'POST', body: { repo: 'a/b' } })
  assert.equal(bad.status, 400)
  assert.match(bad.__body.error, /不在项目列表/)
})

test('invitations: list, accept repo, accept org, decline, and errors become 400', async () => {
  const svc = fakeService({ invitations: { repository: [{ id: 1 }], organization: [] } })
  const r = await drive(base({ getService: () => svc }), '/invitations')
  assert.deepEqual(r.__body, { repository: [{ id: 1 }], organization: [] })
  const down = await drive(base({ getService: () => ({ invitations: async () => { throw new Error('401') } }) }), '/invitations')
  assert.equal(down.status, 200)
  assert.match(down.__body.error, /401/)
  const svc2 = fakeService({ acceptOrganizationInvitation: { ok: true, org: 'acme' }, acceptRepositoryInvitation: { ok: true, id: 1 }, declineRepositoryInvitation: { ok: true, id: 2 } })
  const d = base({ getService: () => svc2 })
  assert.deepEqual((await drive(d, '/invitation/accept', { method: 'POST', body: { org: 'acme' } })).__body, { ok: true, org: 'acme' })
  assert.deepEqual((await drive(d, '/invitation/accept', { method: 'POST', body: { id: 1 } })).__body, { ok: true, id: 1 })
  assert.deepEqual((await drive(d, '/invitation/decline', { method: 'POST', body: { id: 2 } })).__body, { ok: true, id: 2 })
  const e = await drive(base({ getService: () => ({ declineRepositoryInvitation: async () => { throw new Error('GitHub 422: invitation not found') } }) }), '/invitation/decline', { method: 'POST', body: { id: 'nope' } })
  assert.equal(e.status, 400)
  assert.match(e.__body.error, /422/)
  // accept on a throwing service is also a 400
  const e2 = await drive(base({ getService: () => ({ acceptOrganizationInvitation: async () => { throw new Error('GitHub 403: not invited') } }) }), '/invitation/accept', { method: 'POST', body: { org: 'acme' } })
  assert.equal(e2.status, 400)
})

test('/local-projects needs its scanner; without one it answers an empty list', async () => {
  assert.deepEqual((await drive(base(), '/local-projects')).__body, { repos: [] })
  const r = await drive(base({ scanLocalProjects: async (sid) => ({ repos: [{ repo: 'a/b', path: '/x' }], sid }) }), '/local-projects?sessionId=s1')
  assert.equal(r.__body.sid, 's1')
  const e = await drive(base({ scanLocalProjects: async () => { throw new Error('unknown Session') } }), '/local-projects')
  assert.equal(e.__body.repos.length, 0)
  assert.equal(e.__body.error, 'unknown Session')
})

test('memory: read/write/restore forward args; the four init routes guard their dependency and map errors to 400', async () => {
  const mem = {
    memoryGet: async (a) => ({ got: a }), memoryWrite: async (a) => ({ wrote: a }), memoryRestore: async (a) => ({ restored: a }),
    memoryInitGet: async (a) => ({ status: 'idle', a }), memoryInitStart: async (a) => ({ status: 'pending', a }),
    memoryInitApply: async (a) => ({ applied: a }), memoryInitCancel: async (a) => ({ cancelled: a }),
  }
  const deps = base(mem)
  const g = await drive(deps, '/memory?repo=a%2Fb&number=3&rootCommentId=9&scope=thread')
  assert.deepEqual(g.__body.got, { repo: 'a/b', number: '3', rootCommentId: '9', scope: 'thread' })
  const w = await drive(deps, '/memory/write', { method: 'POST', body: { repo: 'a/b', number: 3, rootCommentId: 9, scope: 'workspace', slot: 'decisions', content: 'x' } })
  assert.deepEqual(w.__body.wrote, { repo: 'a/b', number: 3, rootCommentId: 9, scope: 'workspace', slot: 'decisions', content: 'x' })
  const rr = await drive(deps, '/memory/restore', { method: 'POST', body: { repo: 'a/b', number: 3, rootCommentId: '', scope: 'workspace', slot: 'decisions', index: 2 } })
  assert.deepEqual(rr.__body.restored, { repo: 'a/b', number: 3, rootCommentId: '', scope: 'workspace', slot: 'decisions', index: 2 })
  const missing = [
    ['GET', '/memory/init', 'memoryInitGet'],
    ['POST', '/memory/init', 'memoryInitStart'],
    ['POST', '/memory/init/apply', 'memoryInitApply'],
    ['POST', '/memory/init/cancel', 'memoryInitCancel'],
  ]
  for (const [method, path, key] of missing) {
    const none = await drive(base(), path, { method, body: { sessionId: 's', repo: 'a/b' } })
    assert.equal(none.status, 503, `${method} ${path} without ${key}`)
    assert.match(none.__body.error, /unavailable/)
  }
  assert.equal((await drive(deps, '/memory/init?sessionId=s&repo=a%2Fb')).__body.status, 'idle')
  assert.deepEqual((await drive(deps, '/memory/init?sessionId=s&repo=a%2Fb')).__body.a, { sessionId: 's', repo: 'a/b' })
  assert.equal((await drive(deps, '/memory/init', { method: 'POST', body: { sessionId: 's', repo: 'a/b' } })).__body.status, 'pending')
  const ap = await drive(deps, '/memory/init/apply', { method: 'POST', body: { sessionId: 's', repo: 'a/b', slots: { decisions: 'd' } } })
  assert.deepEqual(ap.__body.applied.slots, { decisions: 'd' })
  assert.ok((await drive(deps, '/memory/init/cancel', { method: 'POST', body: { sessionId: 's', repo: 'a/b' } })).__body.cancelled)
  const throws = base({ ...mem, memoryInitStart: async () => { throw new Error('只能初始化当前 Session 所属项目的记忆') } })
  const err = await drive(throws, '/memory/init', { method: 'POST', body: {} })
  assert.equal(err.status, 400)
  assert.match(err.__body.error, /当前 Session/)
  // the cancel route awaits its dependency and maps a rejection to 400
  const cancelThrows = base({ ...mem, memoryInitCancel: async () => { throw new Error('boom') } })
  assert.equal((await drive(cancelThrows, '/memory/init/cancel', { method: 'POST', body: { sessionId: 's', repo: 'a/b' } })).status, 400)
})

test('agent-activity: list, forget a missing entry → 404, forget works; absent activity degrades', async () => {
  const activity = { list: () => [{ id: 1 }], forget: (id) => id === 1 }
  assert.deepEqual((await drive(base({ activity }), '/agent-activity')).__body, { entries: [{ id: 1 }] })
  assert.deepEqual((await drive(base(), '/agent-activity')).__body, { entries: [] })
  assert.deepEqual((await drive(base({ activity }), '/agent-activity/forget', { method: 'POST', body: { id: 1 } })).__body, { ok: true })
  assert.equal((await drive(base({ activity }), '/agent-activity/forget', { method: 'POST', body: { id: 2 } })).status, 404)
  assert.equal((await drive(base(), '/agent-activity/forget', { method: 'POST', body: { id: 1 } })).status, 404)
})

test('followups write routes require a same-origin JSON request and pass the body through', async () => {
  const seen = []
  const followups = { add: async (b) => { seen.push(['add', b]); return { id: 'f1' } }, act: async (id, action) => { seen.push(['act', id, action]); return { ok: true } } }
  const deps = base({ followups })
  const ok = await drive(deps, '/followups', { method: 'POST', body: { title: 'x' } })
  assert.equal(ok.__body.id, 'f1')
  const act = await drive(deps, '/followups/action', { method: 'POST', body: { id: 'f1', action: 'done' } })
  assert.equal(act.__body.ok, true)
  assert.deepEqual(seen, [['add', { title: 'x' }], ['act', 'f1', 'done']])
  // not JSON content-type → 403
  const ct = await drive(deps, '/followups', { method: 'POST', body: { title: 'x' }, headers: { 'content-type': 'text/plain' } })
  assert.equal(ct.status, 403)
  // cross-site → 403
  const xs = await drive(deps, '/followups', { method: 'POST', body: { title: 'x' }, headers: { 'sec-fetch-site': 'cross-site' } })
  assert.equal(xs.status, 403)
  // domain error → 400 with the message
  const bad = await drive(base({ followups: { add: async () => { throw new Error('title is required') }, act: async () => {} } }), '/followups', { method: 'POST', body: {} })
  assert.equal(bad.status, 400)
  assert.equal(bad.__body.error, 'title is required')
  // no followups dependency → the route is skipped and the request falls through to 404
  assert.equal((await drive(base(), '/followups', { method: 'POST', body: {} })).status, 404)
})

test('all write routes enforce same-origin JSON requests (CSRF hardening)', async () => {
  const svc = fakeService({ postComment: { repo: 'a/b', number: 1, comment: { id: 1, author: 'me', body: 'hi' } }, getThread: { repo: 'a/b', number: 1, thread: {}, comments: [] } })
  const deps = base({ getService: () => svc })
  const badType = await drive(deps, '/comment', { method: 'POST', body: { repo: 'a/b', number: 1, body: 'hi' }, headers: { 'content-type': 'text/plain' } })
  assert.equal(badType.status, 403, 'text/plain write is refused even on non-followup routes')
  const crossSite = await drive(deps, '/comment', { method: 'POST', body: { repo: 'a/b', number: 1, body: 'hi' }, headers: { 'sec-fetch-site': 'cross-site' } })
  assert.equal(crossSite.status, 403)
  const badOrigin = await drive(deps, '/comment', { method: 'POST', body: { repo: 'a/b', number: 1, body: 'hi' }, headers: { host: 'dsh.local', origin: 'https://evil.example' } })
  assert.equal(badOrigin.status, 403)
  const ok = await drive(deps, '/comment', { method: 'POST', body: { repo: 'a/b', number: 1, body: 'hi' }, headers: { host: 'dsh.local', origin: 'http://dsh.local' } })
  assert.equal(ok.status, 200)
  const token = await drive(deps, '/setup/token', { method: 'POST', body: { provider: 'github', token: 'x' }, headers: { 'content-type': 'text/plain' } })
  assert.equal(token.status, 403)
})

test('POST /comment: replying with @me /agent still wakes the Agent even though the parsed reply strips the mention', async () => {
  const wakes = []
  const svc = {
    postComment: async () => ({ repo: 'a/b', number: 1, comment: { id: 9, author: 'me', body: '/agent please', replyTo: 501 } }),
    getThread: async () => ({ repo: 'a/b', number: 1, thread: { title: 'T', isPull: false, url: 'u', updatedAt: '' }, comments: [{ id: 501, author: 'bob', body: 'parent' }] }),
  }
  const deps = base({ getService: () => svc, deliverEvent: async (ev, sid) => { wakes.push([ev, sid]); return { messageId: 'm' } } })
  const r = await drive(deps, '/comment', { method: 'POST', body: { repo: 'a/b', number: 1, body: '@me /agent please\n\n<!-- dsh-reply-to:501 -->', sessionId: 's1' } })
  assert.equal(r.status, 200)
  assert.equal(r.__body.woke, true)
  assert.equal(wakes.length, 1)
  assert.equal(wakes[0][0].reason, 'mention')
  assert.equal(wakes[0][0].replyTo, '501')
})

test('tasks: list merges proposals, claim/accept validate input and map domain errors', async () => {
  const none = await drive(base(), '/tasks')
  assert.equal(none.status, 503)
  const seenProposals = []
  const deps = base({ tasksList: async (f) => ({ f }), taskProposalsList: async (repo) => { seenProposals.push(repo); return [{ id: 'p1' }] }, taskClaim: async (r, n) => ({ claimed: [r, n] }), taskAccept: async (r, n) => ({ accepted: [r, n] }) })
  const list = await drive(deps, '/tasks?repo=acme%2Fa&project=P')
  assert.deepEqual(list.__body, { tasks: { f: { repo: 'acme/a', project: 'P' } }, proposals: [{ id: 'p1' }] })
  // without ?repo the proposals list is asked for every repo
  assert.deepEqual((await drive(deps, '/tasks')).__body.proposals, [{ id: 'p1' }])
  assert.deepEqual(seenProposals, ['acme/a', undefined])
  assert.deepEqual((await drive(deps, '/tasks/claim', { method: 'POST', body: { repo: 'a/b', number: 7 } })).__body, { task: { claimed: ['a/b', '7'] } })
  assert.deepEqual((await drive(deps, '/tasks/accept', { method: 'POST', body: { repo: 'a/b', number: '7' } })).__body, { task: { accepted: ['a/b', '7'] } })
  assert.equal((await drive(deps, '/tasks/claim', { method: 'POST', body: { repo: 'a/b' } })).status, 400)
  assert.equal((await drive(base({ taskClaim: async () => { throw new Error('not a relay task') } }), '/tasks/claim', { method: 'POST', body: { repo: 'a/b', number: 7 } })).status, 400)
  // the dependency the specific verb needs is missing → 503 (the other verb's fn being present does not help)
  assert.equal((await drive(base({ taskClaim: async () => ({}) }), '/tasks/accept', { method: 'POST', body: { repo: 'a/b', number: 7 } })).status, 503)
  assert.equal((await drive(base({ taskAccept: async () => ({}) }), '/tasks/claim', { method: 'POST', body: { repo: 'a/b', number: 7 } })).status, 503)
})

test('POST /tasks/parent forwards repo/number/parent/newParentTitle and maps errors to 400', async () => {
  assert.equal((await drive(base(), '/tasks/parent', { method: 'POST', body: { repo: 'a/b', number: 1 } })).status, 503)
  const seen = []
  const deps = base({ taskSetParent: async (...a) => { seen.push(a); return { ok: true, parent: a[2] } } })
  const r = await drive(deps, '/tasks/parent', { method: 'POST', body: { repo: 'a/b', number: 7, parent: '#3' } })
  assert.equal(r.status, 200)
  assert.deepEqual(r.__body, { task: { ok: true, parent: '#3' } })
  assert.deepEqual(seen[0], ['a/b', '7', '#3', ''])
  await drive(deps, '/tasks/parent', { method: 'POST', body: { repo: 'a/b', number: '7', newParentTitle: ' 登录整套 ' } })
  assert.deepEqual(seen[1], ['a/b', '7', '', ' 登录整套 '])
  assert.equal((await drive(deps, '/tasks/parent', { method: 'POST', body: { parent: '#3' } })).status, 400, 'repo + number required')
  assert.equal((await drive(base({ taskSetParent: async () => { throw new Error('invalid parent reference: x') } }), '/tasks/parent', { method: 'POST', body: { repo: 'a/b', number: 1, parent: 'x' } })).status, 400)
})

test('GET /image serves only .relay/attachments bytes through readImage with a content type', async () => {
  const seen = []
  const deps = base({ getService: () => ({ readImage: async (args) => { seen.push(args); return { data: Buffer.from([1, 2, 3]), contentType: 'image/png' } } }) })
  const { req, res } = mockReqRes('/image?repo=' + encodeURIComponent('gitee:o/r') + '&path=' + encodeURIComponent('.relay/attachments/x.png'))
  res.end = (chunk) => { res.__body = chunk }
  await createApiHandler(deps)(req, res)
  assert.equal(res.status, 200)
  assert.equal(res.headers['content-type'], 'image/png')
  assert.equal(res.headers['x-content-type-options'], 'nosniff')
  assert.deepEqual([...res.__body], [1, 2, 3])
  assert.deepEqual(seen[0], { repo: 'gitee:o/r', path: '.relay/attachments/x.png' })
  const before = seen.length
  const bad = await drive(deps, '/image?repo=a&path=' + encodeURIComponent('../secret'))
  assert.equal(bad.status, 400); assert.equal(seen.length, before, 'invalid paths never reach the service')
  const failing = base({ getService: () => ({ readImage: async () => { throw new Error('missing') } }) })
  assert.equal((await drive(failing, '/image?repo=a&path=' + encodeURIComponent('.relay/attachments/x.png'))).status, 404)
  const remote = []
  const remoteDeps = base({ getService: () => ({ readImage: async (args) => { remote.push(args); return { data: Buffer.from([4, 5]), contentType: 'image/png' } } }) })
  const { req: rreq, res: rres } = mockReqRes('/image?url=' + encodeURIComponent('https://github.com/user-attachments/assets/abc'))
  rres.end = (chunk) => { rres.__body = chunk }
  await createApiHandler(remoteDeps)(rreq, rres)
  assert.equal(rres.status, 200)
  assert.deepEqual([...rres.__body], [4, 5])
  assert.deepEqual(remote[0], { url: 'https://github.com/user-attachments/assets/abc' })
})

test('GET /thread/comments forwards the requested earlier page to listOlderComments', async () => {
  const seen = []
  const deps = base({ getService: () => ({ listOlderComments: async (args) => {
    seen.push(args)
    return { repo: 'o/r', number: '1', page: 1, hasEarlier: false, comments: [{ id: 10, body: 'old' }] }
  } }) })
  const r = await drive(deps, '/thread/comments?repo=' + encodeURIComponent('o/r') + '&number=1&page=1')
  assert.equal(r.status, 200)
  assert.deepEqual(seen[0], { repo: 'o/r', number: '1', page: 1 })
  assert.equal(r.__body.comments[0].body, 'old')
})

test('GET /update reports the check result without pushing an actionable inbox entry', async () => {
  const pushed = []
  const inbox = { list: () => [], push: (e) => { pushed.push(e); return { seq: 1, ...e } } }
  const deps = base({
    inbox,
    updateCheck: async () => ({ current: '0.1.4', latest: '0.1.6', hasUpdate: true, url: 'https://www.npmjs.com/package/@dsh-relay/relay' }),
  })
  const r = await drive(deps, '/update')
  assert.equal(r.status, 200)
  assert.equal(r.__body.hasUpdate, true)
  assert.equal(r.__body.latest, '0.1.6')
  assert.equal(pushed.length, 0, 'an update notice stays a banner, not a 需要你处理 inbox row')
})

test('POST /upload/image decodes base64, passes raw bytes to uploadImage, and guards empty/oversized data', async () => {
  const payload = { repo: 'a/b', name: 'x.png', contentType: 'image/png', data: Buffer.from('hello').toString('base64') }
  assert.equal((await drive(base(), '/upload/image', { method: 'POST', body: payload })).status, 503)
  const seen = []
  const deps = base({ uploadImage: async (repo, file) => { seen.push([repo, file]); return { url: 'https://x/y.png', markdown: '![x.png](https://x/y.png)' } } })
  const r = await drive(deps, '/upload/image', { method: 'POST', body: payload })
  assert.equal(r.status, 200)
  assert.deepEqual(r.__body, { url: 'https://x/y.png', markdown: '![x.png](https://x/y.png)' })
  assert.equal(seen[0][0], 'a/b')
  assert.equal(seen[0][1].name, 'x.png'); assert.equal(seen[0][1].contentType, 'image/png')
  assert.equal(Buffer.from(seen[0][1].data).toString(), 'hello', 'base64 decoded to raw bytes')
  // a data: URL prefix is tolerated
  await drive(deps, '/upload/image', { method: 'POST', body: { repo: 'a/b', data: 'data:image/png;base64,' + Buffer.from('xy').toString('base64') } })
  assert.equal(Buffer.from(seen[1][1].data).toString(), 'xy')
  assert.equal((await drive(deps, '/upload/image', { method: 'POST', body: { repo: 'a/b', data: '' } })).status, 400)
  assert.equal((await drive(deps, '/upload/image', { method: 'POST', body: { repo: 'a/b', data: Buffer.alloc(8 * 1024 * 1024 + 1).toString('base64') } })).status, 400)
  const failing = base({ uploadImage: async () => { throw new Error('only image uploads are supported') } })
  const bad = await drive(failing, '/upload/image', { method: 'POST', body: { repo: 'a/b', data: 'aGk=' } })
  assert.equal(bad.status, 400); assert.match(bad.__body.error, /only image/)
})

test('POST /tasks/renew and /tasks/release need their deps, validate repo+number, forward and map errors', async () => {
  const payload = { repo: 'a/b', number: 7 }
  assert.equal((await drive(base(), '/tasks/renew', { method: 'POST', body: payload })).status, 503)
  assert.equal((await drive(base(), '/tasks/release', { method: 'POST', body: payload })).status, 503)
  const seen = []
  const deps = base({
    taskRenew: async (r, n) => { seen.push(['renew', r, n]); return { id: r + '#' + n, leaseUntil: 123 } },
    taskRelease: async (r, n) => { seen.push(['release', r, n]); return { id: r + '#' + n, owner: '' } },
  })
  assert.deepEqual((await drive(deps, '/tasks/renew', { method: 'POST', body: payload })).__body, { task: { id: 'a/b#7', leaseUntil: 123 } })
  assert.deepEqual((await drive(deps, '/tasks/release', { method: 'POST', body: { repo: 'a/b', number: '7' } })).__body, { task: { id: 'a/b#7', owner: '' } })
  assert.deepEqual(seen, [['renew', 'a/b', '7'], ['release', 'a/b', '7']])
  assert.equal((await drive(deps, '/tasks/renew', { method: 'POST', body: { repo: 'a/b' } })).status, 400)
  const failing = base({ taskRelease: async () => { throw new Error('任务由 @alice 认领，只有负责人可以释放') } })
  const bad = await drive(failing, '/tasks/release', { method: 'POST', body: payload })
  assert.equal(bad.status, 400); assert.match(bad.__body.error, /只有负责人/)
})

test('conventions: read merges proposals; propose validates; approve/reject need an id and map errors', async () => {
  assert.equal((await drive(base(), '/conventions')).status, 503)
  const deps = base({
    conventionsRead: async (repo) => ({ entries: [repo] }), conventionsList: async (repo) => [{ repo }],
    conventionsPropose: async (p) => p, conventionsApprove: async (id) => ({ approved: id }), conventionsReject: async (id) => ({ rejected: id }),
  })
  assert.deepEqual((await drive(deps, '/conventions?repo=a%2Fb')).__body, { shared: { entries: ['a/b'] }, proposals: [{ repo: 'a/b' }] })
  const prop = await drive(deps, '/conventions/propose', { method: 'POST', body: { heading: 'h', content: 'c', source: 's', by: 'me', repo: 'a/b' } })
  // the fake echoes the argument it received: content is mapped onto `body`
  assert.deepEqual(prop.__body.proposal, { heading: 'h', body: 'c', source: 's', by: 'me', repo: 'a/b' })
  // optionals default when the body omits them
  const bare = (await drive(deps, '/conventions/propose', { method: 'POST', body: { heading: 'only', content: 'x' } })).__body.proposal
  assert.deepEqual(bare, { heading: 'only', body: 'x', source: '', by: '' }) // JSON drops the absent repo
  assert.equal((await drive(deps, '/conventions/propose', { method: 'POST', body: { heading: 'h' } })).status, 400)
  assert.deepEqual((await drive(deps, '/conventions/approve', { method: 'POST', body: { id: 'x1' } })).__body, { proposal: { approved: 'x1' } })
  assert.deepEqual((await drive(deps, '/conventions/reject', { method: 'POST', body: { id: 'x1' } })).__body, { proposal: { rejected: 'x1' } })
  assert.equal((await drive(deps, '/conventions/approve', { method: 'POST', body: {} })).status, 400)
  assert.equal((await drive(base({ conventionsReject: async () => { throw new Error('gone') } }), '/conventions/reject', { method: 'POST', body: { id: 'x' } })).status, 400)
})

test('task proposals: propose, confirm and reject; validation and domain errors → 400', async () => {
  const deps = base({ taskPropose: async (b) => ({ proposed: b.title }), taskProposalConfirm: async (id) => ({ confirmed: id }), taskProposalReject: async (id) => ({ rejected: id }) })
  assert.deepEqual((await drive(deps, '/tasks/propose', { method: 'POST', body: { repo: 'a/b', title: 'T' } })).__body, { proposal: { proposed: 'T' } })
  assert.deepEqual((await drive(deps, '/tasks/proposals/confirm', { method: 'POST', body: { id: 'p1' } })).__body, { proposal: { confirmed: 'p1' } })
  assert.deepEqual((await drive(deps, '/tasks/proposals/reject', { method: 'POST', body: { id: 'p1' } })).__body, { proposal: { rejected: 'p1' } })
  assert.equal((await drive(deps, '/tasks/proposals/confirm', { method: 'POST', body: {} })).status, 400)
  assert.equal((await drive(deps, '/tasks/proposals/reject', { method: 'POST', body: { id: 'p' } })).status, 200)
  assert.equal((await drive(base({ taskPropose: async () => { throw new Error('invalid title') } }), '/tasks/propose', { method: 'POST', body: {} })).status, 400)
})

test('requests, summary and permissions: 503 without the dependency, read through, and grant/revoke validation', async () => {
  assert.equal((await drive(base(), '/requests')).status, 503)
  assert.equal((await drive(base(), '/summary')).status, 503)
  assert.equal((await drive(base(), '/permissions')).status, 503)
  const deps = base({
    requestsList: async (f) => [{ f }], workDigest: async (f) => ({ digest: f }),
    permissionsSnapshot: () => [{ behaviour: 'read.public', level: 'allow' }],
    permissionGrant: (b, o) => ({ granted: b, o }), permissionRevoke: (b) => ({ revoked: b }),
  })
  assert.deepEqual((await drive(deps, '/requests?repo=a%2Fb')).__body, { requests: [{ f: { repo: 'a/b' } }] })
  assert.deepEqual((await drive(deps, '/summary?repo=a%2Fb&project=P')).__body, { digest: { repo: 'a/b', project: 'P' } })
  assert.deepEqual((await drive(deps, '/permissions')).__body, { behaviours: [{ behaviour: 'read.public', level: 'allow' }] })
  const grant = await drive(deps, '/permissions/grant', { method: 'POST', body: { behaviour: 'code.modify', ttlSeconds: 3600 } })
  assert.deepEqual(grant.__body.result, { granted: 'code.modify', o: { ttlMs: 3600000 } })
  assert.deepEqual((await drive(deps, '/permissions/revoke', { method: 'POST', body: { behaviour: 'code.modify' } })).__body.result, { revoked: 'code.modify' })
  assert.equal((await drive(deps, '/permissions/grant', { method: 'POST', body: { behaviour: 'Not Valid' } })).status, 400)
  assert.equal((await drive(deps, '/permissions/grant', { method: 'POST', body: { behaviour: 'code.modify', ttlSeconds: -1 } })).status, 400)
  // a denied/unknown behaviour is the caller's fault (400); other failures are 500
  assert.equal((await drive(base({ permissionGrant: () => { throw new Error('denied behaviour cannot be granted') }, permissionsSnapshot: () => [] }), '/permissions/grant', { method: 'POST', body: { behaviour: 'read.private' } })).status, 400)
  assert.equal((await drive(base({ permissionGrant: () => { throw new Error('disk full') }, permissionsSnapshot: () => [] }), '/permissions/grant', { method: 'POST', body: { behaviour: 'code.modify' } })).status, 500)
  assert.equal((await drive(base({ permissionsSnapshot: () => [] }), '/permissions/revoke', { method: 'POST', body: { behaviour: 'code.modify' } })).status, 503)
})

test('usage: summary degrades to zeros, POST validates the action name and records it', async () => {
  assert.deepEqual((await drive(base(), '/usage')).__body, { actions: [], total: 0, days: {} })
  const usage = { summary: async () => ({ actions: [{ action: 'a', count: 1 }], total: 1 }), record: async (a) => { usage.recorded = a } }
  assert.equal((await drive(base({ usage }), '/usage')).__body.total, 1)
  assert.equal((await drive(base({ usage }), '/usage', { method: 'POST', body: { action: 'comment.send' } })).__body.ok, true)
  assert.equal(usage.recorded, 'comment.send')
  assert.equal((await drive(base({ usage }), '/usage', { method: 'POST', body: { action: 'Bad Action' } })).status, 400)
  // a store without record() still answers ok
  assert.equal((await drive(base({ usage: {} }), '/usage', { method: 'POST', body: { action: 'x' } })).__body.ok, true)
})

test('inbox: list includes followups (and reports a follow-up read failure), accept validates seq and re-parks on failure', async () => {
  const inbox = { list: () => [{ seq: 1, repo: 'a/b', number: 2, title: 'T', reason: 'mention', url: 'u', receivedAt: 9, actor: 'lei', snippet: '看看这条' }], take: (seq) => (seq === 1 ? { seq: 1, repo: 'a/b', number: 2 } : null), push: (e) => { inbox.pushed = e } }
  const deps = base({ inbox, followups: { list: async () => [{ id: 'f1' }] } })
  const r = await drive(deps, '/inbox')
  assert.deepEqual(r.__body.followups, [{ id: 'f1' }])
  assert.equal(r.__body.followupError, '')
  assert.equal(r.__body.entries[0].seq, 1)
  assert.equal(r.__body.entries[0].receivedAt, 9)
  assert.deepEqual(r.__body.entries[0].preview, { author: 'lei', body: '看看这条' }, 'the row carries the triggering post preview')
  const broken = await drive(base({ inbox, followups: { list: async () => { throw new Error('corrupt') } } }), '/inbox')
  assert.match(broken.__body.followupError, /无法读取/)
  const ok = await drive({ ...deps, deliverEvent: async (ev, sid) => ({ messageId: 'm', sid }) }, '/inbox/accept', { method: 'POST', body: { seq: 1, sessionId: 's' } })
  assert.deepEqual(ok.__body, { ok: true, seq: 1, repo: 'a/b', number: 2, messageId: 'm', sid: 's' })
  assert.equal((await drive(deps, '/inbox/accept', { method: 'POST', body: { seq: 0 } })).status, 400)
  assert.equal((await drive(deps, '/inbox/accept', { method: 'POST', body: { seq: 'x' } })).status, 400)
  assert.equal((await drive(deps, '/inbox/accept', { method: 'POST', body: { seq: 99 } })).status, 404)
  const fail = await drive({ ...deps, deliverEvent: async () => ({ error: 'no session' }) }, '/inbox/accept', { method: 'POST', body: { seq: 1 } })
  assert.equal(fail.status, 409)
  assert.equal(inbox.pushed.seq, 1, 'a failed delivery is re-parked')
  // Dismiss drops the entry without ever delivering it or waking an Agent.
  let delivered = 0
  const dropped = await drive({ ...deps, deliverEvent: async () => { delivered += 1; return { messageId: 'm' } } }, '/inbox/dismiss', { method: 'POST', body: { seq: 1 } })
  assert.equal(dropped.status, 200)
  assert.deepEqual(dropped.__body, { ok: true, seq: 1 })
  assert.equal(delivered, 0, 'dismiss never delivers')
  assert.equal((await drive(deps, '/inbox/dismiss', { method: 'POST', body: { seq: 0 } })).status, 400)
  assert.equal((await drive(deps, '/inbox/dismiss', { method: 'POST', body: { seq: 'x' } })).status, 400)
  assert.equal((await drive(deps, '/inbox/dismiss', { method: 'POST', body: { seq: 99 } })).status, 404)
})

test('POST /wake builds a manual event from the thread and reports a delivery failure as 409', async () => {
  const svc = fakeService({ getThread: { repo: 'acme/a', number: '3', thread: { title: 'T', isPull: false, url: 'u', updatedAt: 't' } } })
  const wakes = []
  const r = await drive(base({ getService: () => svc, deliverEvent: async (ev, sid) => { wakes.push([ev, sid]); return { messageId: 'm1' } } }), '/wake',
    { method: 'POST', body: { repo: 'acme/a', number: 3, sessionId: 's2' } })
  assert.equal(r.__body.ok, true)
  assert.equal(wakes[0][0].reason, 'manual')
  assert.equal(wakes[0][0].title, 'T')
  assert.equal(wakes[0][1], 's2')
  const fail = await drive(base({ getService: () => svc, deliverEvent: async () => ({ error: 'no addressable Session' }) }), '/wake', { method: 'POST', body: { repo: 'acme/a', number: 3 } })
  assert.equal(fail.status, 409)
})

test('POST /wake anchors a manual wake to the comment being replied to and carries the draft', async () => {
  const svc = fakeService({ getThread: {
    repo: 'acme/a', number: 3, thread: { title: 'T', isPull: false, url: 'u', updatedAt: 't' },
    comments: [{ id: 7883353689, author: 'Lei9476', body: '有意思' }, { id: 2, author: 'other', body: 'x'.repeat(400) }],
  } })
  const wakes = []
  const deliverEvent = async (ev, sid) => { wakes.push([ev, sid]); return { messageId: 'm1' } }
  const deps = base({ getService: () => svc, deliverEvent })
  let r = await drive(deps, '/wake', { method: 'POST', body: { repo: 'acme/a', number: 3, replyTo: 7883353689, draft: '  欢迎，说说你对哪块感兴趣  ' } })
  assert.equal(r.status, 200)
  let ev = wakes[0][0]
  assert.equal(ev.reason, 'manual')
  assert.equal(ev.replyTo, '7883353689')
  assert.equal(ev.replyAuthor, 'Lei9476')
  assert.equal(ev.replyExcerpt, '有意思')
  assert.equal(ev.draft, '欢迎，说说你对哪块感兴趣')
  r = await drive(deps, '/wake', { method: 'POST', body: { repo: 'acme/a', number: 3, replyTo: 2, draft: 'x'.repeat(6000) } })
  assert.equal(r.status, 200)
  assert.equal(wakes[1][0].replyExcerpt.length, 240)
  assert.equal(wakes[1][0].draft.length, 4000)
  r = await drive(deps, '/wake', { method: 'POST', body: { repo: 'acme/a', number: 3 } })
  assert.equal(r.status, 200)
  assert.equal('replyTo' in wakes[2][0], false)
  assert.equal('draft' in wakes[2][0], false)
  const before = wakes.length
  for (const bad of [999, 'abc']) {
    r = await drive(deps, '/wake', { method: 'POST', body: { repo: 'acme/a', number: 3, replyTo: bad } })
    assert.equal(r.status, 400)
    assert.match(r.__body.error, /replyTo/)
  }
  assert.equal(wakes.length, before, 'a bad reply target wakes nobody')
})

test('inbox lifecycle: opening marks seen only; a reply in the thread resolves mention/comment entries and keeps assignments', async () => {
  const inbox = new Inbox()
  const mention = inbox.push({ repo: 'github:acme/a', number: '3', title: '#社区', reason: 'mention', preview: { author: 'lei', body: '在吗' } })
  const otherRepo = inbox.push({ repo: 'gitee:lei/other', number: 'IL1', title: '任务', reason: 'comment' })
  const assigned = inbox.push({ repo: 'acme/a', number: '3', title: '#社区', reason: 'assigned' })
  const svc = fakeService({
    postComment: { repo: 'acme/a', number: 3, comment: { id: 9, author: 'me', body: '我来回复' } },
    getThread: { repo: 'acme/a', number: 3, thread: { title: '#社区', isPull: false, url: 'u', updatedAt: 't' }, comments: [] },
  })
  const deps = base({ inbox, getService: () => svc, deliverEvent: async () => ({ messageId: 'm1' }) })
  // Opening the thread is seen, not handled: the entry stays pending.
  let r = await drive(deps, '/inbox/seen', { method: 'POST', body: { seq: mention.seq } })
  assert.equal(r.status, 200)
  assert.ok(typeof r.__body.seenAt === 'number')
  r = await drive(deps, '/inbox')
  assert.equal(r.__body.entries.find((e) => e.seq === mention.seq).seenAt, inbox.list().find((e) => e.seq === mention.seq).seenAt)
  assert.equal(inbox.list().length, 3, 'seeing it does not consume it')
  assert.equal((await drive(deps, '/inbox/seen', { method: 'POST', body: { seq: 999 } })).status, 404)
  assert.equal((await drive(deps, '/inbox/seen', { method: 'POST', body: { seq: 0 } })).status, 400)
  // Replying in the thread handles its mention/comment notifications.
  r = await drive(deps, '/comment', { method: 'POST', body: { repo: 'acme/a', number: 3, body: '我来回复' } })
  assert.equal(r.status, 200)
  assert.deepEqual(inbox.list().map((e) => e.seq), [otherRepo.seq, assigned.seq], 'same-thread mention resolved; other repo and assignment intact')
})

test('POST /wake carries an explicit instruction note (trimmed, capped) separately from the draft', async () => {
  const svc = fakeService({ getThread: { repo: 'acme/a', number: 3, thread: { title: 'T', isPull: true, url: 'u', updatedAt: 't' }, comments: [] } })
  const wakes = []
  const deps = base({ getService: () => svc, deliverEvent: async (ev) => { wakes.push(ev); return { messageId: 'm' } } })
  let r = await drive(deps, '/wake', { method: 'POST', body: { repo: 'acme/a', number: 3, note: '  PR #3 与 base 分支有冲突  ' } })
  assert.equal(r.status, 200)
  assert.equal(wakes[0].reason, 'manual')
  assert.equal(wakes[0].type, 'PullRequest')
  assert.equal(wakes[0].note, 'PR #3 与 base 分支有冲突')
  assert.equal('draft' in wakes[0], false, 'a note is not a draft')
  r = await drive(deps, '/wake', { method: 'POST', body: { repo: 'acme/a', number: 3, note: 'x'.repeat(3000) } })
  assert.equal(wakes[1].note.length, 2000, 'notes are capped at 2000 chars')
  r = await drive(deps, '/wake', { method: 'POST', body: { repo: 'acme/a', number: 3 } })
  assert.equal('note' in wakes[2], false, 'no note field without one')
  r = await drive(deps, '/wake', { method: 'POST', body: { repo: 'acme/a', number: 3, note: '   ' } })
  assert.equal('note' in wakes[3], false, 'blank notes are dropped')
})

test('GET /events: 503 without a watch hub; otherwise an SSE stream that forwards a thread event and cleans up on close', async () => {
  assert.equal((await drive(base(), '/events?repo=a&number=1')).status, 503)
  const svc = fakeService({ getThread: { repo: 'acme/a', number: '3', thread: {} } })
  let listener = null
  const hub = { watch: (key, fn) => { listener = { key, fn }; return () => { listener.off = true } } }
  const { req, res } = mockReqRes('/events?repo=acme%2Fa&number=3')
  await createApiHandler(base({ getService: () => svc, watchHub: hub }))(req, res)
  assert.equal(res.headers['content-type'], 'text/event-stream; charset=utf-8')
  assert.equal(res.chunks[0], ': connected\n\n')
  assert.equal(listener.key, 'acme/a#3')
  listener.fn({ repo: 'acme/a', number: '3' })
  assert.equal(res.chunks[1], 'event: thread\ndata: {"repo":"acme/a","number":"3"}\n\n')
  // res.write throwing (client gone) must not break the listener
  res.write = () => { throw new Error('socket hang up') }
  assert.doesNotThrow(() => listener.fn({ again: true }))
  // close → the hub subscription is released. The handler registers its own
  // res.on('close'), so install a recorder that can fire it afterwards.
  const { req: req2, res: res2 } = mockReqRes('/events?repo=acme%2Fa&number=3')
  const hooks = {}
  res2.on = (ev, fn) => { hooks[ev] = fn }
  await createApiHandler(base({ getService: () => svc, watchHub: hub }))(req2, res2)
  assert.equal(typeof hooks.close, 'function')
  hooks.close()
  assert.equal(listener.off, true)
  // cleanup is idempotent: a second close does not unsubscribe twice or throw
  assert.doesNotThrow(() => hooks.close())
})

test('unknown endpoints are 404 and thrown errors map GitHubError→502, validation→400, otherwise 500', async () => {
  const unknown = await drive(base(), '/nope', { method: 'POST', body: {} })
  assert.equal(unknown.status, 404)
  assert.match(unknown.__body.error, /unknown relay endpoint/)
  const cases = [
    [Object.assign(new Error('GitHub 404: Not Found'), { name: 'GitHubError' }), 502],
    [new Error('chatRepo is not configured'), 400],
    [new Error('invalid issue number'), 400],
    [new Error('number is required'), 400],
    [new Error('login must be a GitHub username'), 400],
    [new Error('unknown memory scope: x'), 400],
    [new Error('no addressable Session'), 400],
    [new Error('content too long'), 400],
    [new Error('pass either login or email, not both'), 400],
    [new Error('repo is required'), 400],
    [new Error('ECONNRESET'), 500],
  ]
  for (const [err, expected] of cases) {
    const r = await drive(base({ getService: () => ({ repoInfo: async () => { throw err } }) }), '/repo')
    assert.equal(r.status, expected, err.message)
    assert.equal(r.__body.error, err.message)
  }
})

test('GET /popout serves a self-contained thread page for the pop-out window', async () => {
  const deps = base({})
  const { req, res } = mockReqRes('/popout?repo=' + encodeURIComponent('gitee:o/r') + '&number=7')
  res.end = (chunk) => { res.__body = chunk }
  await createApiHandler(deps)(req, res)
  assert.equal(res.status, 200)
  assert.ok(/text\/html/.test(res.headers['content-type']), 'html content type')
  const html = String(res.__body)
  assert.ok(html.includes('"repo":"gitee:o/r"') && html.includes('"number":"7"'), 'carries the thread coordinates')
  assert.ok(html.includes('/api/relay') && html.includes('id="draft"') && html.includes('id="thread"'), 'loads and posts through the relay API')
  assert.ok(!/<script src=/.test(html), 'self-contained: no external scripts')
  assert.ok(!html.includes('prefers-color-scheme'), 'popout follows the DSH host theme, not the OS media query')
  assert.ok(html.includes('data-ds-dark-theme') && html.includes('MutationObserver'), 'popout mirrors the host dark theme attribute')
  const evil = base({})
  const { req: ereq, res: eres } = mockReqRes('/popout?repo=' + encodeURIComponent('</script><script>alert(1)</script>') + '&number=1')
  eres.end = (chunk) => { eres.__body = chunk }
  await createApiHandler(evil)(ereq, eres)
  assert.ok(!String(eres.__body).includes('</script><script>alert(1)'), 'repo is escaped inside the inline script')
})
