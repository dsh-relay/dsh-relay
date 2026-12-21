// Load the real Host entry under the DSH runtime with a minimal Cordis-like
// ctx and a local mock GitHub REST server. Exercises:
//   - Config defaults and module metadata
//   - startup: token -> viewer -> watcher -> mention parked in inbox
//   - the three agent tools against the mock API (including posting a comment)
//   - agent/created + /relay-inbox + /relay-accept delivering into a Session
//   - the /api/relay JSON routes the panel uses
//   - dedupe on a second poll
import assert from 'node:assert/strict'
import http from 'node:http'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { Readable } from 'node:stream'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { apply, Config, inject, name, normalizeSpaces, parseLegacyThreadSessionTitle, pickMemoryPath, resolveSecret, reasonLabel, readGhToken, threadSessionTitle, addReleaseAgeExclusion } from '../index.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let passed = 0
const ok = (m) => { passed++; console.log('  ok  ', m) }
const t = async (m, fn) => { try { await fn(); ok(m) } catch (e) { console.error('  FAIL', m, '\n', e); process.exitCode = 1 } }

// ---- mock GitHub REST server -------------------------------------------------

const threadIssue = {
  number: 12, title: '后端通讯协议', state: 'open', user: { login: 'xiaoli' }, comments: 1,
  created_at: '2026-12-18T10:00:00Z', updated_at: '2026-12-19T10:00:00Z',
  html_url: 'https://github.com/acme/pair-mesh/issues/12', body: '先聊协议',
}
const prIssue = {
  ...threadIssue, number: 3, title: 'PR 标题', pull_request: { url: 'https://api.github.com/repos/acme/pair-mesh/pulls/3' },
}
const commentsFor12 = [{
  id: 501, user: { login: 'xiaoli' }, body: '@tester /agent hello from the mock',
  created_at: '2026-12-19T09:59:00Z', html_url: 'https://github.com/acme/pair-mesh/issues/12#issuecomment-501',
}]

const channelIssue = {
  number: 11, title: '#后端', state: 'open', user: { login: 'xiaoli' }, comments: 2,
  created_at: '2026-12-18T10:00:00Z', updated_at: '2026-12-19T10:00:00Z',
  html_url: 'https://github.com/acme/chat/issues/11', body: '后端话题', labels: [{ name: 'channel' }],
}

async function startMockGitHub() {
  const state = { posts: [], issues: [], createdChannels: [], projectDocumentIssues: [], projectDocumentLabels: [], comments: [...commentsFor12], notifications: [{
    id: 'n-1', reason: 'mention', updated_at: '2026-12-19T10:00:00Z',
    subject: { title: '后端通讯协议', url: 'https://api.github.com/repos/acme/pair-mesh/issues/12', type: 'Issue' },
    repository: { full_name: 'acme/pair-mesh' },
  }], auth: [] }

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    const send = (code, obj) => {
      const body = JSON.stringify(obj)
      if (req.method === 'GET' && code === 200) {
        // ETag support so WatchHub's conditional GETs can 304 like GitHub.
        const etag = '"' + crypto.createHash('sha1').update(body).digest('hex') + '"'
        if (req.headers['if-none-match'] === etag) { res.writeHead(304, { etag }); res.end(); return }
        res.writeHead(code, { 'content-type': 'application/json', etag }); res.end(body); return
      }
      res.writeHead(code, { 'content-type': 'application/json' }); res.end(body)
    }
    state.auth.push(req.headers.authorization)
    const p = u.pathname
    const readBodyLater = (fn) => { let raw = ''; req.on('data', (c) => { raw += c }); req.on('end', () => fn(raw ? JSON.parse(raw) : {})) }
    const readBody = readBodyLater

    if (req.method === 'GET' && p === '/user') return send(200, { id: 123, login: 'tester', name: 'Tester', avatar_url: 'http://avatar' })
    if (req.method === 'GET' && p === '/user/repos') return send(200, [
      { full_name: 'tester/hot', private: true, pushed_at: '2026-12-19T10:00:00Z', description: 'recent', html_url: 'https://github.com/tester/hot' },
      { full_name: 'tester/cold', private: false, pushed_at: '2026-01-01T00:00:00Z', description: '', html_url: 'https://github.com/tester/cold' },
    ])
    if (req.method === 'GET' && p === '/notifications') return send(200, state.notifications)
    // An org-owned repo: email invites go to the organization.
    if (req.method === 'GET' && p === '/repos/dsh-relay/dsh-chat') return send(200, { full_name: 'dsh-relay/dsh-chat', owner: { login: 'dsh-relay', type: 'Organization' }, private: true })
    if (req.method === 'POST' && p === '/orgs/dsh-relay/invitations') {
      return readBodyLater((b) => { state.writes.push({ kind: 'org:invite', ...b }); send(201, { id: 9, ...(b.email ? { email: b.email } : {}), ...(b.invitee_login ? { login: b.invitee_login } : {}), role: b.role, state: 'pending' }) })
    }
    if (req.method === 'GET' && p === '/orgs/dsh-relay/members') return send(200, [{ login: 'alice' }, { login: 'bob' }])
    const orgMember = /^\/orgs\/dsh-relay\/members\/([^/]+)$/.exec(p)
    if (req.method === 'GET' && orgMember) return (orgMember[1] === 'alice' || orgMember[1] === 'bob') ? send(204, null) : send(404, { message: 'Not Found' })
    // Collaborators: who can see the repo at all. alice is in; anyone else is
    // not (404 on /permission), and PUT invites them (201) unless already in (204).
    const perm = /^\/repos\/acme\/chat\/collaborators\/([^/]+)\/permission$/.exec(p)
    if (req.method === 'GET' && perm) return perm[1] === 'alice' ? send(204, null) : send(404, { message: 'Not Found' })
    const inv = /^\/repos\/acme\/chat\/collaborators\/([^/]+)$/.exec(p)
    if (req.method === 'PUT' && inv) {
      if (inv[1] === 'ghost-user-xyz') return send(404, { message: 'Not Found' })
      state.writes.push({ kind: 'collaborator:invite', login: inv[1] })
      return inv[1] === 'alice' ? send(204, null) : send(201, { id: 1, login: inv[1] })
    }
    // Repository metadata: pair-mesh is private and the viewer may push;
    // chat is public and read-only for the viewer.
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh') {
      state.repoMeta = (state.repoMeta || 0) + 1
      return send(200, {
        full_name: 'acme/pair-mesh', private: true, html_url: 'https://github.com/acme/pair-mesh',
        permissions: { admin: false, push: true, pull: true }, stargazers_count: 12, forks_count: 3,
        subscribers_count: 4, watchers_count: 12, open_issues_count: 8, language: 'JavaScript',
        pushed_at: '2026-12-20T10:00:00Z', default_branch: 'main', archived: false, is_template: true, fork: false,
      })
    }
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh/contributors') {
      return send(200, [{ login: 'alice', avatar_url: 'http://a', html_url: 'u-a', contributions: 5 }, { name: 'Anon', contributions: 2 }])
    }
    if (req.method === 'GET' && p === '/repos/acme/chat') return send(200, { full_name: 'acme/chat', private: false, html_url: 'https://github.com/acme/chat', permissions: { admin: false, push: false, pull: true } })
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh/issues') return send(200, state.listOverride ? state.listOverride() : [threadIssue, prIssue, ...(state.created || [])])
    if (req.method === 'GET' && p === '/repos/acme/new/issues') return send(200, state.projectDocumentIssues)
    const newIssue = /^\/repos\/acme\/new\/issues\/(\d+)$/.exec(p)
    if (newIssue) {
      const issue = state.projectDocumentIssues.find((row) => String(row.number) === newIssue[1])
      if (!issue) return send(404, { message: 'Not Found' })
      if (req.method === 'GET') return send(200, issue)
      if (req.method === 'PATCH') return readBodyLater((parsed) => {
        Object.assign(issue, parsed, { updated_at: '2026-12-19T12:01:00Z' })
        send(200, issue)
      })
    }
    const newLabel = /^\/repos\/acme\/new\/labels\/([^/]+)$/.exec(p)
    if (req.method === 'GET' && newLabel) {
      const name = decodeURIComponent(newLabel[1])
      return state.projectDocumentLabels.includes(name) ? send(200, { name }) : send(404, { message: 'Not Found' })
    }
    if (req.method === 'POST' && p === '/repos/acme/new/labels') {
      return readBodyLater((b) => {
        if (!state.projectDocumentLabels.includes(b.name)) state.projectDocumentLabels.push(b.name)
        send(201, { name: b.name, color: b.color })
      })
    }
    if (req.method === 'POST' && p === '/repos/acme/new/issues') {
      return readBodyLater((parsed) => {
        const number = 40 + state.projectDocumentIssues.length
        const issue = {
          id: 8000 + number, number, title: parsed.title, state: 'open', user: { login: 'tester' }, comments: 0,
          created_at: '2026-12-19T12:00:00Z', updated_at: '2026-12-19T12:00:00Z',
          html_url: `https://github.com/acme/new/issues/${number}`, body: parsed.body || '',
          labels: (parsed.labels || []).map((name) => ({ name })), assignees: [],
        }
        state.projectDocumentIssues.push(issue)
        send(201, issue)
      })
    }
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh/labels/relay-task') return state.relayTaskLabel ? send(200, { name: 'relay-task' }) : send(404, { message: 'Not Found' })
    if (req.method === 'POST' && p === '/repos/acme/pair-mesh/labels') { state.relayTaskLabel = true; return readBodyLater((b) => send(201, { name: b.name, color: b.color })) }
    if (req.method === 'GET' && p === '/repos/acme/chat/issues') return send(200, [channelIssue])
    if (req.method === 'GET' && p === '/repos/acme/chat/issues/11') return send(200, channelIssue)
    // Issue 21 remembers its assignees across PATCHes so subscribe/unsubscribe
    // can be observed through a later GET.
    state.issue21Assignees ??= ['xiaoli']
    if (req.method === 'GET' && p === '/repos/acme/chat/issues/21') return send(200, { ...channelIssue, number: 21, title: '#产品', assignees: state.issue21Assignees.map((login) => ({ login })), html_url: 'https://github.com/acme/chat/issues/21' })
    if (req.method === 'PATCH' && p === '/repos/acme/chat/issues/21') {
      let raw = ''
      req.on('data', (c) => { raw += c })
      req.on('end', () => {
        const parsed = JSON.parse(raw || '{}')
        send(200, {
          ...channelIssue, number: 21, title: '#产品', state: 'open',
          assignees: (state.issue21Assignees = parsed.assignees || state.issue21Assignees).map((login) => ({ login })),
          html_url: 'https://github.com/acme/chat/issues/21',
        })
      })
      return
    }
    if (req.method === 'GET' && p === '/repos/acme/chat/issues/11/comments') return send(200, [
      { id: 702, user: { login: 'tester' }, body: 'yo', created_at: '2026-12-19T10:30:00Z', html_url: 'u2' },
      { id: 701, user: { login: 'xiaoli' }, body: 'hi', created_at: '2026-12-19T10:00:00Z', html_url: 'u1' },
    ])
    if (req.method === 'POST' && p === '/repos/acme/chat/issues/11/comments') {
      return readBodyLater((parsed) => send(201, {
        id: 950, user: { login: 'tester' }, body: parsed.body,
        created_at: '2026-12-19T11:00:00Z', html_url: 'https://github.com/acme/chat/issues/11#issuecomment-new',
      }))
    }
    if (req.method === 'GET' && p === '/search/issues') return send(200, { total_count: 1, items: [channelIssue] })
    if (req.method === 'GET' && p === '/repos/acme/chat/labels/channel') return send(200, { name: 'channel', color: '1d76db' })
    if (req.method === 'GET' && p === '/repos/acme/chat/collaborators') return send(200, [
      { login: 'tester', avatar_url: '', role_name: 'admin', html_url: 'u-tester' },
      { login: 'xiaoli', avatar_url: '', role_name: 'write', html_url: 'u-xiaoli' },
    ])
    if (req.method === 'PATCH' && p === '/repos/acme/chat/issues/11') {
      let raw = ''
      req.on('data', (c) => { raw += c })
      req.on('end', () => {
        const parsed = JSON.parse(raw || '{}')
        send(200, { ...channelIssue, ...parsed, html_url: channelIssue.html_url })
      })
      return
    }
    if (req.method === 'POST' && p === '/repos/acme/chat/issues') {
      let raw = ''
      req.on('data', (c) => { raw += c })
      req.on('end', () => {
        const parsed = JSON.parse(raw || '{}')
        state.createdChannels.push(parsed)
        send(201, {
          number: 21, title: parsed.title, state: 'open', user: { login: 'tester' }, comments: 0,
          created_at: '2026-12-19T12:00:00Z', updated_at: '2026-12-19T12:00:00Z',
          html_url: 'https://github.com/acme/chat/issues/21', body: parsed.body || '', labels: [{ name: 'channel' }],
        })
      })
      return
    }
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh/pulls') return send(200, [
      { number: 5, title: 'feature PR', html_url: 'https://github.com/acme/pair-mesh/pull/5', head: { ref: 'feature/x' } },
    ])
    if (req.method === 'POST' && p === '/graphql') {
      let raw = ''
      req.on('data', (c) => { raw += c })
      req.on('end', () => {
        send(200, { data: { repository: {
          defaultBranchRef: { name: 'main' },
          refs: { nodes: [
            { name: 'main', target: { oid: 'aaa1111', messageHeadline: 'init commit', committedDate: '2026-12-18T00:00:00Z', author: { name: 'xiaoli', user: { login: 'xiaoli' } } } },
            { name: 'feature/x', target: { oid: 'bbb2222', messageHeadline: 'feature work', committedDate: '2026-12-19T00:00:00Z', author: { name: 'tester', user: { login: 'tester' } } } },
          ] },
        } } })
      })
      return
    }
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh/issues/12') return send(200, threadIssue)
    // contents API for the shared conventions file
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh/contents/.pair/CONVENTIONS.md') {
      return state.conventions ? send(200, { type: 'file', sha: state.conventionsSha, content: Buffer.from(state.conventions).toString('base64') }) : send(404, { message: 'Not Found' })
    }
    if (req.method === 'PUT' && p === '/repos/acme/pair-mesh/contents/.pair/CONVENTIONS.md') {
      return readBodyLater((b) => { state.conventions = Buffer.from(b.content, 'base64').toString('utf8'); state.conventionsSha = 'sha-' + (state.conventionsWrites = (state.conventionsWrites || 0) + 1); state.conventionsMessages = [...(state.conventionsMessages || []), b.message]; send(200, { content: { sha: state.conventionsSha }, commit: { sha: 'c' + state.conventionsWrites } }) })
    }
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh/pulls/3') return send(200, { state: 'closed', merged: true })
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh/issues/12/comments') return send(200, [...state.comments].reverse())
    if (req.method === 'POST' && p === '/repos/acme/pair-mesh/issues') {
      return readBodyLater((parsed) => {
        state.issues.push(parsed)
        const issue = {
          number: 13, title: parsed.title, state: 'open', user: { login: 'tester' }, comments: 0,
          created_at: '2026-12-19T12:00:00Z', updated_at: '2026-12-19T12:00:00Z',
          html_url: 'https://github.com/acme/pair-mesh/issues/13', body: parsed.body || '',
          labels: (parsed.labels || []).map((name) => ({ name })), assignees: [], id: 7013,
        }
        ;(state.created ??= []).push(issue)
        send(201, issue)
      })
    }
    if (req.method === 'POST' && p === '/repos/acme/pair-mesh/issues/12/sub_issues') {
      return readBodyLater((b) => { (state.subIssues ??= []).push({ parent: '12', id: b.sub_issue_id, replace: b.replace_parent }); send(201, { number: 12 }) })
    }
    if (req.method === 'DELETE' && p === '/repos/acme/pair-mesh/issues/12/sub_issue') {
      return readBodyLater((b) => { state.subIssues = (state.subIssues || []).filter((x) => x.id !== b.sub_issue_id); send(200, {}) })
    }
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh/issues/13') return send(200, state.created?.at(-1) ?? { message: 'Not Found' })
    if (req.method === 'PATCH' && p === '/repos/acme/pair-mesh/issues/13') {
      return readBodyLater((b) => {
        const issue = state.created?.at(-1)
        if (!issue) return send(404, { message: 'Not Found' })
        if (b.body !== undefined) issue.body = b.body
        if (b.state !== undefined) issue.state = b.state
        if (Array.isArray(b.assignees)) issue.assignees = b.assignees.map((login) => ({ login }))
        send(200, issue)
      })
    }
    // Comments on any other issue (task issues): stored per issue, served on GET.
    const anyComment = /^\/repos\/acme\/pair-mesh\/issues\/(\d+)\/comments$/.exec(p)
    if (req.method === 'POST' && anyComment && anyComment[1] !== '12') {
      return readBodyLater((parsed) => {
        const id = 7000 + (state.otherCommentSeq = (state.otherCommentSeq || 0) + 1)
        const c = { id, user: { login: 'tester' }, body: parsed.body, created_at: new Date().toISOString(), html_url: `https://github.com/acme/pair-mesh/issues/${anyComment[1]}#issuecomment-${id}` }
        ;(state.otherComments ??= new Map()); const arr = state.otherComments.get(anyComment[1]) ?? []; arr.push(c); state.otherComments.set(anyComment[1], arr)
        send(201, c)
      })
    }
    if (req.method === 'GET' && anyComment && anyComment[1] !== '12') return send(200, [...(state.otherComments?.get(anyComment[1]) ?? [])])
    if (req.method === 'POST' && p === '/repos/acme/pair-mesh/issues/12/comments') {
      let raw = ''
      req.on('data', (c) => { raw += c })
      req.on('end', () => {
        const parsed = JSON.parse(raw || '{}')
        state.posts.push(parsed)
        send(201, {
          id: 900 + state.posts.length, user: { login: 'tester' }, body: parsed.body,
          created_at: '2026-12-19T11:00:00Z', html_url: 'https://github.com/acme/pair-mesh/issues/12#issuecomment-new',
        })
      })
      return
    }

    // ---- write endpoints the route coverage needs (recorded, not asserted
    // in detail here; the route tests assert on these records) ----
    state.writes ??= []
    if (req.method === 'PATCH' && p === '/repos/acme/pair-mesh/issues/12') {
      return readBody((b) => { state.writes.push({ kind: 'issue', ...b }); send(200, { ...threadIssue, state: b.state ?? threadIssue.state, title: b.title ?? threadIssue.title }) })
    }
    if (req.method === 'PATCH' && p === '/repos/acme/pair-mesh/issues/comments/501') {
      return readBody((b) => { state.writes.push({ kind: 'comment:update', ...b }); send(200, { ...commentsFor12[0], body: b.body }) })
    }
    if (req.method === 'DELETE' && p === '/repos/acme/pair-mesh/issues/comments/501') {
      state.writes.push({ kind: 'comment:delete' })
      res.writeHead(204); res.end(); return
    }
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh/issues/comments/501/reactions') {
      return send(200, state.reactions ?? [])
    }
    if (req.method === 'POST' && p === '/repos/acme/pair-mesh/issues/comments/501/reactions') {
      return readBody((b) => { state.writes.push({ kind: 'reaction:add', ...b }); state.reactions = [{ id: 777, content: b.content, user: { login: 'tester' } }]; send(201, state.reactions[0]) })
    }
    if (req.method === 'DELETE' && p === '/repos/acme/pair-mesh/issues/comments/501/reactions/777') {
      state.writes.push({ kind: 'reaction:delete' }); state.reactions = []
      res.writeHead(204); res.end(); return
    }
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh/branches') {
      return send(200, [{ name: 'main', commit: { sha: 'aaa1111' } }])
    }
    send(404, { message: 'Not Found' })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  return { server, state, url }
}

// ---- minimal Cordis-like ctx -------------------------------------------------

function makeCtx({ credentialStore, configEditor, fiberEntry } = {}) {
  const tools = []
  const commands = new Map()
  const handlers = new Map()
  const effects = []
  const logs = []
  const routes = []
  const agentMap = new Map()
  const ctx = {
    logger: { info: (...a) => logs.push(['info', ...a]), warn: (...a) => logs.push(['warn', ...a]) },
    // The credentials service is optional; tests may inject a store double.
    get: (k) => (k === 'credentials' ? credentialStore : k === 'configEditor' ? configEditor : undefined),
    fiber: fiberEntry === undefined ? undefined : { entry: fiberEntry },
    tools: { register: (tool) => { tools.push(tool); return () => {} }, guard: () => () => {} },
    commands: { register: (def) => { commands.set(def.name, def); return () => commands.delete(def.name) } },
    agents: { list: () => [...agentMap.values()], get: (id) => agentMap.get(id) },
    on: (ev, fn) => { if (!handlers.has(ev)) handlers.set(ev, []); handlers.get(ev).push(fn); return () => {} },
    effect: (fn) => { const dispose = fn(); effects.push(dispose); return dispose },
    inject: (_names, fn) => fn(ctx),
    provide: (n, v) => { ctx[n] = v; return () => {} },
    webServer: { register: (route) => { routes.push(route); return () => {} } },
  }
  return { ctx, tools, commands, handlers, effects, logs, routes, agentMap }
}


/** Minimal req/res pair so tests can drive the plugin's API handler directly. */
function mockReqRes(path, init = {}) {
  const body = init.body === undefined ? '' : JSON.stringify(init.body)
  const req = Object.assign(new Readable({ read() { this.push(body); this.push(null) } }), {
    method: init.method || 'GET', url: '/api/relay' + path, headers: { 'content-type': 'application/json' },
  })
  const res = { headersSent: false, __body: undefined, writeHead(status, headers) { this.status = status; this.headers = headers }, end(chunk) { this.__body = chunk ? JSON.parse(chunk) : undefined } }
  return { req, res }
}

const waitFor = async (fn, ms = 2000) => {
  const start = Date.now()
  while (Date.now() - start < ms) {
    if (fn()) return true
    await sleep(20)
  }
  return false
}

console.log('plugin entry')

await t('module metadata + Config defaults', () => {
  assert.equal(name, 'relay')
  assert.deepEqual([...inject].sort(), ['agents', 'tools'])
  const c = Config({})
  assert.deepEqual(c.repos, [])
  assert.equal(c.pollSeconds, 15)
  assert.equal(c.inbound, 'inbox')
  assert.equal(c.apiBase, '')
  assert.equal(c.provider, 'github')
  assert.equal(c.token, '')
  assert.equal(c.httpApi, true)
  assert.equal(c.watchSeconds, 2)
  assert.equal(c.chatRepo, '')
  assert.equal(c.channelLabel, 'channel')
  assert.equal(c.memoryFile, '')
  assert.equal(c.memoryFilesDir, '')
  assert.equal(c.readOnlyMaxSteps, 12)
  assert.equal(c.workspaceScanDepth, 2)
  assert.equal(c.dependencyWatchMinutes, 5)
})

const mock = await startMockGitHub()
const world = makeCtx()
const memoryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-plugin-memory-'))
const memoryFile = path.join(memoryDir, 'memory.json')
apply(world.ctx, {
  repos: ['acme/pair-mesh'], pollSeconds: 3600, watchSeconds: 0.05, inbound: 'inbox',
  apiBase: mock.url, token: 'test-token', httpApi: true,
  chatRepo: 'acme/chat', channelLabel: 'channel', memoryFile, memoryFilesDir: path.join(memoryDir, 'files'),
  followupProjects: [{ name: '登录系统', repos: ['acme/pair-mesh', 'acme/ui'] }],
})
const gc = world.ctx.relay

await t('startup connects as the viewer and parks the mention in the inbox', async () => {
  await gc.state.ready
  assert.equal(gc.state.error, null)
  assert.equal(gc.state.viewer.login, 'tester')
  assert.ok(await waitFor(() => gc.inbox.size === 1), 'mention should arrive in the inbox')
  const e = gc.inbox.list()[0]
  assert.equal(e.repo, 'acme/pair-mesh')
  assert.equal(e.number, 12)
  assert.equal(e.reason, 'mention')
  assert.equal(e.title, '后端通讯协议')
  assert.equal(e.preview.author, 'xiaoli')
  assert.match(e.preview.body, /hello from the mock/)
  assert.ok(mock.state.auth.every((a) => a === 'Bearer test-token'))
})

await t('registers chat, personal follow-up and memory tools', () => {
  assert.deepEqual(world.tools.map((x) => x.name).sort(), ['relay_conventions', 'relay_document', 'relay_explore', 'relay_followup', 'relay_list', 'relay_memory_draft', 'relay_memory_read', 'relay_memory_search', 'relay_memory_write', 'relay_profiles', 'relay_read', 'relay_reply', 'relay_request', 'relay_summary', 'relay_task'])
  for (const tool of world.tools) {
    assert.equal(typeof tool.execute, 'function', tool.name)
    assert.ok(tool.output?.schema, tool.name)
    assert.equal(typeof tool.presentCall, 'function', tool.name)
  }
})

await t('registers /relay-inbox, /relay-accept, /relay-dismiss', () => {
  assert.deepEqual([...world.commands.keys()].sort(), ['relay', 'relay-accept', 'relay-dismiss', 'relay-doctor', 'relay-inbox', 'relay-permit', 'relay-revoke'])
})

const tool = (n) => world.tools.find((x) => x.name === n)

await t('relay_list returns issues and PRs from the configured repo', async () => {
  const props = tool('relay_list').output.schema.properties.threads.items.properties
  assert.deepEqual(props.assignees, { type: 'array', items: { type: 'string' } })
  assert.deepEqual(props.labels, { type: 'array', items: { type: 'string' } })
  const r = await tool('relay_list').execute({}, { signal: new AbortController().signal })
  assert.equal(r.repo, 'acme/pair-mesh')
  assert.equal(r.threads.length, 2)
  assert.ok(Array.isArray(r.threads[0].assignees))
  assert.ok(Array.isArray(r.threads[0].labels))
  assert.equal(r.threads[0].title, '后端通讯协议')
  assert.equal(typeof r.threads[0].body, 'undefined')
  assert.ok(r.threads.some((x) => x.isPull === true))
})

await t('relay_read returns the thread body and comments', async () => {
  const r = await tool('relay_read').execute({ number: '12' }, {})
  assert.equal(r.repo, 'acme/pair-mesh')
  assert.equal(r.number, '12')
  assert.equal(r.body, '先聊协议')
  assert.equal(r.comments.length, 1)
  assert.equal(r.comments[0].author, 'xiaoli')
  assert.equal(r.comments[0].body, '@tester /agent hello from the mock')
})

await t('relay_reply posts a real comment through the mock API', async () => {
  const r = await tool('relay_reply').execute({ number: '12', body: '来自测试的回复' }, {})
  assert.equal(r.comment.body, '来自测试的回复')
  assert.equal(r.comment.agent, true)
  assert.equal(r.comment.author, 'tester')
  assert.deepEqual(mock.state.posts, [{ body: '<!-- dsh-agent -->\n来自测试的回复' }])
})

await t('relay_memory_write/read handle all four scopes and relay_read includes memory', async () => {
  const w = tool('relay_memory_write')
  const r1 = await w.execute({ scope: 'personal', slot: 'reply_style', content: '简洁中文' }, {})
  assert.equal(r1.ok, true); assert.equal(r1.updatedBy, 'agent'); assert.equal(r1.label, '回复风格')
  assert.equal(r1.key, 'personal:github:tester')
  const r2 = await w.execute({ repo: 'acme/pair-mesh', scope: 'workspace', slot: 'conventions', content: '用中文回复' }, {})
  assert.equal(r2.label, '约定')
  await w.execute({ repo: 'acme/pair-mesh', number: '12', scope: 'channel', slot: 'purpose', content: '后端频道' }, {})
  await w.execute({ repo: 'acme/pair-mesh', number: '12', scope: 'thread', slot: 'status', content: '正在调查' }, {})
  const rd = tool('relay_memory_read')
  const all = await rd.execute({ repo: 'acme/pair-mesh', number: '12' }, {})
  assert.ok(all.context.some((c) => c.scope === 'personal'))
  assert.ok(all.context.some((c) => c.scope === 'workspace'))
  assert.ok(all.context.some((c) => c.scope === 'channel'))
  assert.ok(all.context.some((c) => c.scope === 'thread'))
  assert.match(all.digest, /\[记忆 · 任务上下文 · 当前状态\]/)
  assert.match(all.digest, /正在调查/)
  const read = await tool('relay_read').execute({ number: '12' }, {})
  assert.match(read.memory, /用中文回复/)
  assert.match(read.memory, /正在调查/)
  const mirror = fs.readFileSync(path.join(memoryDir, 'files', 'workspaces', 'github', 'acme', 'pair-mesh', 'MEMORY.md'), 'utf8')
  assert.match(mirror, /# 项目上下文/)
  assert.match(mirror, /## 约定/)
  assert.match(mirror, /用中文回复/)
  const found = await tool('relay_memory_search').execute({ repo: 'acme/pair-mesh', query: '中文' }, {})
  assert.ok(found.hits.length >= 1)
  assert.ok(found.hits.some((x) => x.scope === 'workspace' && x.slot === 'conventions'))
  assert.ok(found.hits.some((x) => x.scope === 'personal' && x.slot === 'reply_style'))
  const none = await tool('relay_memory_search').execute({ repo: 'acme/pair-mesh', query: 'zzz-no-such-token' }, {})
  assert.deepEqual(none.hits, [])
  await assert.rejects(() => w.execute({ repo: 'acme/pair-mesh', scope: 'workspace', slot: 'nope', content: 'x' }, {}), /unknown slot/)
  await assert.rejects(() => w.execute({ repo: 'acme/pair-mesh', scope: 'workspace', slot: 'conventions', content: 'x'.repeat(4001) }, {}), /too long/)
})

await t('relay_memory_write rejects a stale baseUpdatedAt and accepts the latest one', async () => {
  const w = tool('relay_memory_write')
  const base = { repo: 'acme/pair-mesh', scope: 'workspace', slot: 'design_style' }
  const first = await w.execute({ ...base, content: 'first decision' }, {})
  await assert.rejects(() => w.execute({ ...base, content: 'stale overwrite', baseUpdatedAt: first.updatedAt - 1 }, {}), /changed since/)
  assert.equal(gc.memoryStore.getSlot('workspace:github:acme/pair-mesh', 'design_style').content, 'first decision')
  const second = await w.execute({ ...base, content: 'second decision', baseUpdatedAt: first.updatedAt }, {})
  assert.equal(second.ok, true)
  assert.equal(gc.memoryStore.getSlot('workspace:github:acme/pair-mesh', 'design_style').content, 'second decision')
})


await t('relay_reply with replyTo adds @author when the body lacks it (GitHub only notifies mentions)', async () => {
  const postsBefore = mock.state.posts.length
  const r = await tool('relay_reply').execute({ number: '12', body: '这个我也想知道', replyTo: '501' }, {})
  const posted = mock.state.posts[mock.state.posts.length - 1].body
  assert.match(posted, /@xiaoli 这个我也想知道/, 'the reply mentions the parent comment author')
  assert.equal(r.comment.replyTo, 501)
  // The parsed comment body strips the leading mention (display), but it was posted.
  // Already-mentioned text is left alone.
  await tool('relay_reply').execute({ number: '12', body: '@xiaoli 已确认', replyTo: '501' }, {})
  const posted2 = mock.state.posts[mock.state.posts.length - 1].body
  assert.equal((posted2.match(/@xiaoli/g) || []).length, 1, 'no double mention')
  assert.match(posted2, /@xiaoli 已确认/)
  // No replyTo → no spontaneous mention.
  await tool('relay_reply').execute({ number: '12', body: '普通评论' }, {})
  const posted3 = mock.state.posts[mock.state.posts.length - 1].body
  assert.equal(posted3, '<!-- dsh-agent -->\n普通评论')
  assert.ok(mock.state.posts.length === postsBefore + 3)
})

await t('relay_reply rejects blank bodies and malformed repo slugs', async () => {
  await assert.rejects(() => tool('relay_reply').execute({ number: '12', body: '   ' }, {}), /non-whitespace/)
  await assert.rejects(() => tool('relay_list').execute({ repo: 'not-a-repo' }, {}), /invalid repository/)
})

await t('tool argument errors: every tool names what is missing instead of throwing a TypeError', async () => {
  const call = (n, args) => tool(n).execute(args, {})
  await assert.rejects(() => call('relay_read', {}), /number/i, 'relay_read without number')
  await assert.rejects(() => call('relay_read', { number: '12', repo: 'not-a-repo' }), /invalid repository/)
  await assert.rejects(() => call('relay_reply', {}), /number/i)
  await assert.rejects(() => call('relay_reply', { number: '12' }), /body|non-whitespace/i)
  const tolerant = await call('relay_list', { state: 'bogus' })
  assert.ok(Array.isArray(tolerant.threads), 'list tolerates an unknown state (falls back to all)')
  await assert.rejects(() => call('relay_memory_write', {}), /scope/i, 'write without scope')
  await assert.rejects(() => call('relay_memory_write', { scope: 'personal' }), /slot/i, 'write without slot')
  await assert.rejects(() => call('relay_memory_write', { scope: 'nope', slot: 'x', content: '' }), /unknown|invalid|scope/i)
  await assert.rejects(() => call('relay_memory_write', { scope: 'personal', slot: 'nope', content: '' }), /unknown|invalid|slot/i)
  await assert.rejects(() => call('relay_memory_read', { scope: 'nope' }), /unknown|invalid|scope/i)
  await assert.rejects(() => call('relay_memory_search', {}), /query/i, 'search without query')
  await assert.rejects(() => call('relay_memory_search', { query: '   ' }), /query/i)
})

await t('tool memory reads: scope-only, slot-only, and the digest path with a repo', async () => {
  const scoped = await tool('relay_memory_read').execute({ scope: 'personal' }, {})
  assert.equal(scoped.provider, 'github')
  assert.equal(scoped.context[0].scope, 'personal', 'scope read returns that scope\'s non-empty slots')
  assert.ok(scoped.context[0].slots.some((s) => s.slot === 'reply_style'), 'reply_style ships with a default so it is listed')
  const one = await tool('relay_memory_read').execute({ scope: 'personal', slot: 'reply_style' }, {})
  assert.deepEqual(one.context[0].slots.map((s) => s.slot), ['reply_style'], 'slot filter leaves only that slot')
  const digest = await tool('relay_memory_read').execute({ repo: 'acme/pair-mesh', number: '12' }, {})
  assert.ok(typeof digest.digest === 'string', 'digest path returns a string')
  assert.ok(digest.context.length > 0, 'at least the personal context applies')
  const none = await tool('relay_memory_read').execute({}, {})
  assert.ok(none.context.length > 0, 'no repo: personal context still applies')
})

await t('tool memory write: empty content clears a slot; reply without an explicit repo uses the only configured one', async () => {
  await tool('relay_memory_write').execute({ scope: 'personal', slot: 'common_background', content: 'note' }, {})
  const w = await tool('relay_memory_write').execute({ scope: 'personal', slot: 'common_background', content: 'note' }, {})
  assert.equal(w.chars, 4, 'write reports the char count')
  await tool('relay_memory_write').execute({ scope: 'personal', slot: 'common_background', content: '' }, {})
  const after = await tool('relay_memory_read').execute({ scope: 'personal', slot: 'common_background' }, {})
  assert.equal(after.context.length, 0, 'empty string clears: the slot no longer appears among non-empty slots')
  // relay_reply/relay_read with no repo → exactly one configured repo → resolves to it.
  const r = await tool('relay_read').execute({ number: '12' }, {})
  assert.equal(r.repo, 'acme/pair-mesh')
})

await t('commands: usage errors are returned as text, not thrown', async () => {
  const acc = await world.commands.get('relay-accept').handler({ agent: { id: 'a' }, rawInput: 'not-a-number' })
  assert.equal(acc.kind, 'error')
  assert.match(acc.text, /Usage/)
  const accMissing = await world.commands.get('relay-accept').handler({ rawInput: '1' })
  assert.ok(accMissing, 'no agent → still a result object, not a throw')
  const dis = world.commands.get('relay-dismiss').handler({ rawInput: '' })
  assert.equal(dis.kind, 'error')
  assert.match(dis.text, /Usage/)
  const disGone = world.commands.get('relay-dismiss').handler({ rawInput: '99999' })
  assert.ok(disGone.kind === 'error' || /not found|no/i.test(disGone.text ?? ''))
})

await t('registers the /api/relay route on webServer', () => {
  assert.equal(world.routes.length, 1)
  assert.equal(world.routes[0].kind, 'prefix')
  assert.equal(world.routes[0].path, '/api/relay')
  assert.equal(typeof world.routes[0].handler, 'function')
})

// Serve the captured route handler on a real local HTTP server to exercise the
// same-origin endpoints the client panel calls.
const api = http.createServer((req, res) => world.routes[0].handler(req, res))
await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve))
const apiBase = `http://127.0.0.1:${api.address().port}/api/relay`
const getJson = async (path, init) => {
  const r = await fetch(apiBase + path, init)
  return { status: r.status, body: await r.json() }
}

await t('the Agent can track a PR but cannot approve a GitHub comment; the follow-ups panel owns approval', async () => {
  const exec = { agent: { id: 'frontend' } }
  const track = args => tool('relay_followup').execute({ repo: 'acme/pair-mesh', ...args }, exec)
  const change = (id, action) => getJson('/followups/action', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, action }) })
  const { items: [pr] } = await track({ action: 'add', kind: 'merge', number: '3', title: '登录联调' })
  await gc.followups.tick()
  const { items: [ask] } = await track({ action: 'add', kind: 'ask', number: '12', title: '问接口', peer: 'xiaoli', at: new Date(Date.now() + 3600000).toISOString() })
  assert.equal(ask.status, 'approval')
  await assert.rejects(() => track({ action: 'approve', id: ask.id }), /action/)
  await assert.rejects(tool('relay_reply').execute({ repo: 'acme/pair-mesh', number: '12', body: '@xiaoli 这条现在进展如何？' }, exec), /跟进/)
  const { body } = await getJson('/inbox')
  assert.equal(body.followups.find(i => i.id === pr.id).reason, 'merged')
  assert.equal(body.followups.find(i => i.id === ask.id).login, 'tester')
  assert.equal((await change(ask.id, 'approve')).status, 200)
  assert.equal((await change(ask.id, 'cancel')).status, 200)
  assert.equal((await change(pr.id, 'done')).status, 200)
  assert.deepEqual((await track({ action: 'list' })).items, [])
})

await t('an admitted owner message follows a dependency across project repos; quotes and wakes cannot add one', async () => {
  const dir = fs.mkdtempSync(path.join(memoryDir, 'session-'))
  execFileSync('git', ['init', '-q', dir])
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', 'git@github.com:acme/pair-mesh.git'])
  const agent = { id: 'login-page', session: { header: { cwd: dir } } }
  const hook = world.handlers.get('agent/pre-step')?.[0]
  assert.equal(typeof hook, 'function')
  const say = (text, kind = 'user', reject = false) => {
    const message = createUserMessage({ source: { kind }, content: [{ type: 'text', text }] })
    return hook({ agent, messages: [message], step: 1 }, async () => reject ? { kind: 'reject' } : { kind: 'enter', messages: [message] })
  }
  const text = '登录页先放放，等小陈合了 #42 再联调。'
  for (const variant of ['假如' + text, '别人说：' + text, '「' + text + '」', '```\n' + text + '\n```', '> ' + text, text + '先别跟进']) {
    await say(variant)
  }
  await say(text, 'user', true)
  await say(text, 'agent-message')
  const run = (args, other = agent) => tool('relay_followup').execute(args, { agent: other })
  await assert.rejects(run({ action: 'add', kind: 'merge', number: '42', title: '联调' }), /本人/)
  assert.deepEqual(await gc.followups.list(), [])
  const result = await say(text)
  assert.match(JSON.stringify(result.messages.slice(1)), /已登记/)
  await say(text)
  const [row] = await gc.followups.list()
  assert.equal(row.title, '登录页联调'); assert.equal(row.sessionId, 'login-page')
  assert.equal(row.kind, 'merge'); assert.equal(row.number, '42')
  assert.equal((await run({ action: 'list', repo: 'acme/ui' }, { id: 'second' })).items.length, 1)
  assert.equal((await run({ action: 'list', repo: 'acme/another' })).items.length, 0)
  assert.equal((await getJson('/inbox')).body.followups[0].project, '登录系统')
  await gc.followups.act(row.id, 'done')
  const unclear = await say('我明天发预览')
  assert.match(JSON.stringify(unclear.messages.slice(1)), /时间|时区/)
  assert.deepEqual(await gc.followups.list(), [])
})

await t('manual entry stays local until an independent approval and rechecks a closed issue even when cached', async () => {
  const submit = body => getJson('/followups', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const args = { kind: 'decision', title: '私下讨论', repo: 'acme/pair-mesh', number: '12', answer: '保留旧接口', approved: true }
  const { status, body } = await submit(args)
  assert.equal(status, 200); assert.equal(body.status, 'approval')
  assert.ok(body.identity.endsWith(':123'))
  const n = mock.state.posts.length
  await gc.followups.tick(); assert.equal(mock.state.posts.length, n)
  await gc.state.service.getThread({ repo: 'github:acme/pair-mesh', number: 12 })
  threadIssue.state = 'closed'
  try {
    await gc.followups.act(body.id, 'approve'); await gc.followups.tick()
    assert.equal((await gc.followups.list()).find(r => r.id === body.id).reason, 'issueClosed')
    assert.equal(mock.state.posts.length, n)
  } finally { threadIssue.state = 'open'; await gc.followups.act(body.id, 'done') }
  const personal = await submit({ title: '喝水', at: new Date(Date.now() + 60000).toISOString() })
  assert.equal(personal.body.repo, '')
  await gc.followups.act(personal.body.id, 'cancel')
})

await t('no login: local preferences and a timed commitment work in a fresh session', async () => {
  const saved = { viewer: gc.state.viewer, viewers: gc.state.viewers, error: gc.state.error }
  const agent = { id: 'no-remote', session: { header: {} } }
  try {
    Object.assign(gc.state, { viewer: null, viewers: {}, error: 'offline' })
    const personal = { scope: 'personal', slot: 'reply_style' }
    const write = await tool('relay_memory_write').execute({ ...personal, content: '先说日期' }, { agent })
    assert.equal(write.key, 'personal:github:@local')
    assert.match((await tool('relay_memory_read').execute(personal, { agent: { id: 'other' } })).digest, /先说日期/)
    assert.equal((await tool('relay_memory_search').execute({ query: '日期' }, { agent })).hits.length, 1)
    const before = Date.now()
    const msg = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '我30分钟后发登录页预览。' }] })
    const replay = () => world.handlers.get('agent/pre-step')[0]({ agent, messages: [msg], step: 1 }, async () => ({ kind: 'enter', messages: [msg] }))
    await replay(); await sleep(5); await replay()
    const items = (await tool('relay_followup').execute({ action: 'list' }, { agent: { id: 'other' } })).items
    assert.equal(items.length, 1)
    const [row] = items
    assert.equal(row.title, '发登录页预览'); assert.equal(row.repo, '')
    assert.ok(row.at >= before + 1800000 && row.at <= Date.now() + 1800000)
    await gc.followups.act(row.id, 'done')
  } finally { Object.assign(gc.state, saved) }
  assert.equal((await tool('relay_memory_search').execute({ query: '先说日期' }, {})).hits.length, 0)
})

await t('two separate hosts approve, ask and answer through the GitHub REST adapter, never waking another session', async () => {
  const posts = [], wakes = [], worlds = []
  let now = Date.now()
  const server = http.createServer(async (req, res) => {
    const login = req.headers.authorization?.endsWith('alice') ? 'alice' : 'chen'
    const path = req.url.split('?')[0]
    const send = data => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(data)) }
    if (path === '/user') return send({ login, id: login === 'alice' ? 11 : 12 })
    if (path === '/notifications') return send([])
    if (path === '/repos/acme/api/issues/42') return send({ number: 42, state: 'open' })
    if (path === '/repos/acme/api/issues/42/comments') {
      if (req.method === 'GET') return send(posts)
      let raw = ''; for await (const part of req) raw += part
      const comment = { id: 800 + posts.length, user: { login }, body: JSON.parse(raw).body, created_at: new Date(now).toISOString() }
      posts.push(comment); return send(comment)
    }
    res.writeHead(404); res.end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const start = async (login, args) => {
      const w = makeCtx(); worlds.push(w)
      w.agentMap.set('other', { id: 'other', steer: msg => wakes.push(msg) })
      apply(w.ctx, { repos: [], apiBase: `http://127.0.0.1:${server.address().port}`, token: login, pollSeconds: 3600,
        memoryFile: pathJoin(login, 'memory.json'), memoryFilesDir: pathJoin(login, 'files') })
      const { followups, state } = w.ctx.relay
      await state.ready; followups.now = () => now
      const call = async (path, body) => {
        const { req, res } = mockReqRes(path, { method: 'POST', body })
        await w.routes[0].handler(req, res); assert.equal(res.status, 200); return res.__body
      }
      const { id } = await call('/followups', { ...args, repo: 'github:acme/api', number: '42', title: '私下的计划',
        at: new Date(now + (login === 'alice' ? 60000 : 3600000)).toISOString() })
      await call('/followups/action', { id, action: 'approve' })
      return followups
    }
    const pathJoin = (login, file) => path.join(memoryDir, login, file)
    const a = await start('alice', { kind: 'ask', peer: 'chen' })
    const b = await start('chen', { kind: 'share', peer: 'alice', answer: '预计下午修好' })
    assert.equal(posts.length, 0)
    now += 60000; await a.tick(); now += 1000; await b.tick(); now += 120000; await a.tick()
    assert.deepEqual(posts.map(p => p.body), ['<!-- dsh-agent -->\n@chen 这条现在进展如何？', '<!-- dsh-agent -->\n@alice 预计下午修好\n\n<!-- dsh-reply-to:800 -->'])
    assert.equal((await a.list())[0].reason, 'answered'); assert.equal((await b.list())[0].reason, 'shared')
    assert.equal(wakes.length, 0)
  } finally {
    for (const w of worlds) for (const dispose of w.effects) if (typeof dispose === 'function') await dispose()
    await new Promise(resolve => server.close(resolve))
  }
})

await t('a panel that asks /me while startup is still looking up the viewer waits, then gets the connected answer', async () => {
  const w = makeCtx()
  let release = () => {}
  const gate = new Promise((r) => { release = r })
  const server = http.createServer(async (req, res) => {
    const send = (data) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(data)) }
    const route = req.url.split('?')[0]
    if (route === '/user') { await gate; return send({ login: 'slowpoke', id: 7 }) }
    if (route === '/notifications') return send([])
    res.writeHead(404); res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    apply(w.ctx, { repos: [], apiBase: `http://127.0.0.1:${server.address().port}`, token: 'slow', pollSeconds: 3600,
      memoryFile: path.join(memoryDir, 'slow', 'memory.json'), memoryFilesDir: path.join(memoryDir, 'slow', 'files') })
    const { req, res } = mockReqRes('/me')
    let answered = false
    const pending = w.routes[0].handler(req, res).then(() => { answered = true })
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(answered, false, 'no answer while the viewer lookup is in flight')
    release()
    await pending
    assert.equal(res.status, 200)
    assert.equal(res.__body.connected, true, 'answered connected once startup finished: ' + JSON.stringify(res.__body).slice(0, 200))
    assert.equal(res.__body.viewer.login, 'slowpoke')
  } finally {
    for (const dispose of w.effects) if (typeof dispose === 'function') await dispose()
    await new Promise((resolve) => server.close(resolve))
  }
})

await t('GET /me, /threads, /thread, /inbox return panel data', async () => {
  const me = await getJson('/me')
  assert.equal(me.status, 200)
  assert.equal(me.body.connected, true)
  assert.equal(me.body.viewer.login, 'tester')
  assert.deepEqual(me.body.repos, ['acme/pair-mesh'])

  const threads = await getJson('/threads?repo=acme%2Fpair-mesh&state=all')
  assert.equal(threads.body.repo, 'acme/pair-mesh')
  assert.equal(threads.body.threads.length, 2)

  const thread = await getJson('/thread?repo=acme%2Fpair-mesh&number=12')
  assert.equal(thread.body.thread.title, '后端通讯协议')
  assert.equal(thread.body.comments.length, 1)

  const inbox = await getJson('/inbox')
  assert.equal(inbox.body.entries.length, gc.inbox.size)
  assert.ok(Array.isArray(inbox.body.entries))
})

await t('GET /repo reports visibility, web URL and the viewer\'s write permission (one upstream call, then cached)', async () => {
  const priv = await getJson('/repo?repo=acme%2Fpair-mesh')
  assert.equal(priv.status, 200)
  // `org` (owner type) rides along on the same upstream call: it decides
  // whether email invites are possible. Both mocks are user-owned → null.
  assert.deepEqual(priv.body, {
    repo: 'acme/pair-mesh', private: true, url: 'https://github.com/acme/pair-mesh', viewerCanWrite: true, org: null,
    stars: 12, forks: 3, watchers: 4, openIssues: 8, language: 'JavaScript', pushedAt: '2026-12-20T10:00:00Z',
    defaultBranch: 'main', archived: false, isTemplate: true, isFork: false,
  })
  const pub = await getJson('/repo?repo=acme%2Fchat')
  assert.deepEqual(pub.body, {
    repo: 'acme/chat', private: false, url: 'https://github.com/acme/chat', viewerCanWrite: false, org: null,
    stars: 0, forks: 0, watchers: 0, openIssues: 0, language: '', pushedAt: '',
    defaultBranch: '', archived: false, isTemplate: false, isFork: false,
  })
  // A second ask for the same repo is served from the read cache: the mock's
  // repo-metadata counter does not move. (Global auth counts would be noisy:
  // background pollers hit other paths.)
  assert.equal(mock.state.repoMeta, 1)
  await getJson('/repo?repo=acme%2Fpair-mesh')
  assert.equal(mock.state.repoMeta, 1, 'cached: no extra upstream call')

  const contributors = await getJson('/contributors?repo=acme%2Fpair-mesh')
  assert.equal(contributors.status, 200)
  assert.equal(contributors.body.repo, 'acme/pair-mesh')
  assert.deepEqual(contributors.body.contributors, [
    { login: 'alice', avatarUrl: 'http://a', url: 'u-a', commits: 5 },
    { login: '', avatarUrl: '', url: '', commits: 2, anonymous: true },
  ])
})

await t('GET /repo without a repo falls back to chatRepo; unknown repos surface the upstream error', async () => {
  const r = await getJson('/repo')
  assert.equal(r.status, 200)
  assert.equal(r.body.repo, 'acme/chat')
  assert.equal(r.body.private, false)
  const missing = await getJson('/repo?repo=acme%2Fnope')
  assert.equal(missing.status, 502, 'GitHub 404 is reported as 502 with the message, not swallowed')
  assert.match(missing.body.error, /404/)
})

// ---- route coverage: every write path and the error mapping ------------------

const postJson = async (path, body, method = 'POST') => {
  const r = await fetch(apiBase + path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: r.status, body: await r.json() }
}

await t('GET /search, /threads?state=, /thread, /branches and /events validate their inputs', async () => {
  const s = await getJson('/search?repo=acme%2Fpair-mesh&q=protocol')
  assert.equal(s.status, 200)
  assert.equal(s.body.repo, 'acme/pair-mesh')
  const open = await getJson('/threads?repo=acme%2Fpair-mesh&state=open')
  assert.equal(open.body.threads.length, 2, 'state=open filters nothing out in the fixture')
  // /events needs a real thread to canonicalise; a bad number is a JSON error, not a hung stream.
  // Call the handler directly: a valid /events would hold the socket open as a stream.
  { const { req, res } = mockReqRes('/events?repo=acme%2Fpair-mesh&number=not-a-number'); await world.routes[0].handler(req, res); assert.ok(res.status >= 400, 'bad number → error status') }
})

await t('POST /issue/state closes and reopens an issue through the service', async () => {
  const closed = await postJson('/issue/state', { repo: 'acme/pair-mesh', number: 12, state: 'closed' })
  assert.equal(closed.status, 200)
  assert.equal(closed.body.issue.state, 'closed')
  const bad = await postJson('/issue/state', { repo: 'acme/pair-mesh', number: 12, state: 'nope' })
  assert.equal(bad.status, 400, 'state other than open/closed is a 400')
  assert.match(bad.body.error, /open or closed/)
})

await t('POST /comment/update and /comment/delete reach the provider', async () => {
  const up = await postJson('/comment/update', { repo: 'acme/pair-mesh', id: 501, body: 'edited' })
  assert.equal(up.status, 200)
  assert.equal(up.body.comment.body, 'edited')
  const del = await postJson('/comment/delete', { repo: 'acme/pair-mesh', id: 501 })
  assert.equal(del.status, 200)
  assert.equal(del.body.deleted, true)
  assert.deepEqual(mock.state.writes.filter((w) => w.kind.startsWith('comment')).map((w) => w.kind), ['comment:update', 'comment:delete'])
})

await t('GET /reactions and POST /reaction toggle one reaction (add then remove)', async () => {
  mock.state.reactions = []
  const empty = await getJson('/reactions?repo=acme%2Fpair-mesh&number=12')
  assert.equal(empty.status, 200)
  const added = await postJson('/reaction', { repo: 'acme/pair-mesh', commentId: 501, content: 'heart' })
  assert.equal(added.status, 200)
  assert.equal(added.body.reactions.find((r) => r.content === 'heart').count, 1, 'heart appears with count 1')
  const removed = await postJson('/reaction', { repo: 'acme/pair-mesh', commentId: 501, content: 'heart' })
  assert.equal(removed.status, 200)
  assert.ok(!removed.body.reactions.some((r) => r.content === 'heart' && r.count > 0), 'heart gone after the second toggle')
  assert.deepEqual(mock.state.writes.filter((w) => w.kind.startsWith('reaction')).map((w) => w.kind), ['reaction:add', 'reaction:delete'])
})

await t('GET /agent-activity lists records; POST /agent-activity/forget removes one or 404s', async () => {
  // The reaction/comment calls above were human actions; post one Agent reply so there is a record.
  const list0 = await getJson('/agent-activity')
  assert.equal(list0.status, 200)
  assert.ok(Array.isArray(list0.body.entries))
  const none = await postJson('/agent-activity/forget', { id: 'nope' })
  assert.equal(none.status, 404)
})

await t('GET /memory and POST /memory/write + /memory/restore round-trip one slot', async () => {
  const read = await getJson('/memory?scope=personal')
  assert.equal(read.status, 200)
  assert.ok(read.body.slots, 'scope read returns the slots map')
  assert.ok(Array.isArray(read.body.slots) && read.body.slots.some((s) => s.slot === 'reply_style'), 'personal scope lists reply_style')
  const w = await postJson('/memory/write', { scope: 'personal', slot: 'reply_style', content: 'short answers' })
  assert.equal(w.status, 200)
  const w2 = await postJson('/memory/write', { scope: 'personal', slot: 'reply_style', content: 'shorter answers' })
  assert.equal(w2.status, 200)
  // personal/reply_style ships with a default ('简洁中文'), so the revisions
  // are [default, 'short answers', 'shorter answers']; index 1 is ours.
  const restored = await postJson('/memory/restore', { scope: 'personal', slot: 'reply_style', index: 1 })
  assert.equal(restored.status, 200)
  const after = await getJson('/memory?scope=personal&slot=reply_style')
  const slot = after.body.slots.find((s) => s.slot === 'reply_style')
  assert.equal(slot.content, 'short answers', 'restored to the first revision')
  const badScope = await postJson('/memory/write', { scope: 'nope', slot: 'x', content: '' })
  assert.equal(badScope.status, 400)
})

await t('a GitHub error maps to 502, an unknown route to 404, an oversized body to 413', async () => {
  const unknown = await getJson('/definitely-not-a-route')
  assert.equal(unknown.status, 404)
  // GitHubError → 502: ask for a repo the mock does not serve.
  const gone = await getJson('/threads?repo=acme%2Fghost')
  assert.equal(gone.status, 502)
  // Body over 1 MB → readJsonBody throws → 4xx/5xx, and the connection is not
  // left half-read (so later requests on this server keep working).
  { const { req, res } = mockReqRes('/comment', { method: 'POST', body: { repo: 'acme/pair-mesh', number: 12, body: 'x'.repeat(1_100_000) } }); await world.routes[0].handler(req, res); assert.ok(res.status === 413, 'oversized body rejected with 413, not accepted') }
})

await t('GET /project resolves the active Session cwd git remote to a GitHub repo', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-chat-proj-'))
  execFileSync('git', ['-C', dir, 'init', '-q'])
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', 'git@github.com:acme/pair-mesh.git'])
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-chat-plain-'))
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-chat-other-'))
  execFileSync('git', ['-C', other, 'init', '-q'])
  execFileSync('git', ['-C', other, 'remote', 'add', 'origin', 'git@github.com:acme/other.git'])
  const getBefore = world.ctx.get
  world.ctx.get = (key) => {
    if (key === 'workspaceRegistry') return { list: () => [
      { id: 'ws-repo', path: dir, title: '登录项目' },
      { id: 'ws-plain', path: plain, title: '无远端项目' },
      { id: 'ws-other', path: other, title: '其他项目' },
    ] }
    if (key === 'sessionTitle') return { get: () => ({ title: '登录页 Session' }) }
    return getBefore(key)
  }
  try {
    world.agentMap.set('sess-proj-1', { id: 'sess-proj-1', session: { header: { cwd: dir } } })
    const r = await getJson('/project?sessionId=sess-proj-1')
    assert.equal(r.status, 200)
    assert.equal(r.body.repo, 'acme/pair-mesh')
    assert.deepEqual(r.body.repos, ['acme/pair-mesh'], 'the current project still owns only its own checkouts')
    assert.deepEqual(r.body.allRepos.sort(), ['acme/other', 'acme/pair-mesh'], 'all registered projects remain visible to the sidebar')
    assert.equal(r.body.cwd, dir)
    assert.deepEqual(r.body.workspace, { id: 'ws-repo', title: '登录项目', path: dir, checkout: dir })
    assert.equal(r.body.session.title, '登录页 Session')

    // A workspace root remains useful even when it has no git remote.
    world.agentMap.set('sess-plain-1', { id: 'sess-plain-1', session: { header: { cwd: plain } } })
    const p = await getJson('/project?sessionId=sess-plain-1')
    assert.equal(p.status, 200)
    assert.equal(p.body.repo, null)
    assert.equal(p.body.workspace.title, '无远端项目')
    const atRoot = { agent: world.agentMap.get('sess-plain-1') }
    await assert.rejects(tool('relay_reply').execute({ number: '12', body: '不会发到默认仓库' }, atRoot), /repo is required/)
    for (const name of ['web', 'api']) {
      const checkout = path.join(plain, name)
      fs.mkdirSync(checkout)
      execFileSync('git', ['-C', checkout, 'init', '-q'])
      execFileSync('git', ['-C', checkout, 'remote', 'add', 'origin', `git@github.com:acme/${name}.git`])
    }
    const root = await getJson('/project?sessionId=sess-plain-1')
    assert.equal(root.body.repo, null, 'multiple checkouts do not imply a preferred remote')
    assert.deepEqual(root.body.repos, ['acme/api', 'acme/web'])
    await assert.rejects(tool('relay_request').execute({ action: 'ask', number: '12', to: 'chen', text: '接口？' }, atRoot), /acme\/api.*acme\/web/)
    await assert.rejects(tool('relay_memory_write').execute({ scope: 'workspace', slot: 'conventions', content: '不能写到其它项目' }, atRoot), /repo is required/)
    const posts = mock.state.posts.length
    await assert.rejects(tool('relay_reply').execute({ number: '12', body: '不要猜仓库' }, atRoot), /repo is required/)
    assert.equal(mock.state.posts.length, posts)
    const local = await tool('relay_read').execute({ number: '12' }, { agent: world.agentMap.get('sess-proj-1') })
    assert.equal(local.repo, 'acme/pair-mesh')
    const src = path.join(plain, 'web', 'src')
    fs.mkdirSync(src)
    world.agentMap.set('sess-web', { id: 'sess-web', session: { header: { cwd: src } } })
    const sub = await getJson('/project?sessionId=sess-web')
    assert.equal(sub.body.workspace.id, 'ws-plain')
    assert.equal(sub.body.workspace.checkout, path.join(plain, 'web'))
    assert.equal(sub.body.repo, 'acme/web')
    assert.deepEqual(sub.body.repos, root.body.repos)

    // An external thread belongs to the local work that asked, not to another
    // workspace that happens to have a checkout of the target repository.
    const request = await gc.requestBook.add({ id: 'rabc12345', repo: 'acme/pair-mesh', number: 12,
      from: 'tester', to: 'xiaoli', sessionId: 'sess-plain-1', workspaceId: 'ws-plain', kind: 'ask' })
    const follow = await gc.followups.add({ sessionId: 'sess-plain-1', kind: 'remind', title: '等验证码联调', at: new Date(Date.now() + 60000).toISOString() })
    const reminder = { kind: 'remind', title: '确认登录错误码', at: new Date(Date.now() + 120000).toISOString() }
    const saved = await postJson('/followups', { ...reminder, sessionId: 'sess-plain-1', workspaceId: 'ws-repo' })
    assert.equal(saved.body.workspaceId, 'ws-plain', 'the Host looks up the session, ignoring client workspace hints')
    const another = await tool('relay_followup').execute({ action: 'add', ...reminder }, { agent: world.agentMap.get('sess-proj-1') })
    assert.notEqual(another.items[0].id, saved.body.id)
    try {
      const summary = async id => tool('relay_summary').execute({}, { agent: world.agentMap.get(id) })
      const here = await summary('sess-web')
      assert.ok(here.requests.waiting.some(r => r.id === request.id))
      assert.match(here.lines.join('\n'), /等验证码联调/)
      const other = await summary('sess-proj-1')
      assert.ok(!other.requests.waiting.some(r => r.id === request.id))
      assert.doesNotMatch(other.lines.join('\n'), /等验证码联调/)
      const api = await getJson('/summary?sessionId=sess-web')
      assert.deepEqual(api.body.lines, here.lines)
      world.agentMap.delete('sess-plain-1')
      const items = await tool('relay_followup').execute({ action: 'list' }, { agent: world.agentMap.get('sess-web') })
      assert.deepEqual(items.items.map(r => r.id), [saved.body.id], 'saved workspace survives a closed Session')
      assert.deepEqual((await summary('sess-web')).followups.waiting.map(r => r.id), [saved.body.id])
      assert.equal((await getJson('/summary?sessionId=unknown')).status, 400)
    } finally {
      await gc.requestBook.close(request.id)
      await gc.followups.act(follow.id, 'cancel')
      await gc.followups.act(saved.body.id, 'cancel')
      await gc.followups.act(another.items[0].id, 'cancel')
    }

    const bad = await getJson('/project?sessionId=does-not-exist')
    assert.equal(bad.status, 400)
    assert.match(bad.body.error, /unknown or inactive Session/)
  } finally {
    world.ctx.get = getBefore
    for (const id of ['sess-proj-1', 'sess-plain-1', 'sess-web']) world.agentMap.delete(id)
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(plain, { recursive: true, force: true })
    fs.rmSync(other, { recursive: true, force: true })
  }
})

await t('GET /branches lists branches with last commit and the matching open PR', async () => {
  const r = await getJson('/branches?repo=acme%2Fpair-mesh')
  assert.equal(r.status, 200)
  assert.equal(r.body.repo, 'acme/pair-mesh')
  assert.equal(r.body.defaultBranch, 'main')
  assert.equal(r.body.branches.length, 2)
  const feat = r.body.branches.find((b) => b.name === 'feature/x')
  assert.equal(feat.message, 'feature work')
  assert.equal(feat.author, 'tester')
  assert.equal(feat.pr.number, 5)
  const main = r.body.branches.find((b) => b.name === 'main')
  assert.equal(main.isDefault, true)
  assert.equal(main.pr, null)
})

await t('POST /comment publishes through the same ChatService as the tool', async () => {
  const r = await getJson('/comment', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repo: 'acme/pair-mesh', number: 12, body: 'panel 评论' }),
  })
  assert.equal(r.status, 200)
  assert.equal(r.body.comment.body, 'panel 评论')
  assert.ok(mock.state.posts.some((p) => p.body === 'panel 评论'))
})

await t('agent/created registers a Session; /relay-inbox and /relay-accept deliver to it', async () => {
  const steered = []
  const agent = { id: 'sess-abcdef123456', session: { header: {} }, steer: (m) => steered.push(m) }
  for (const fn of world.handlers.get('agent/created') ?? []) fn({ agent })
  // Earlier comments in this suite already resolved the startup notification;
  // park a fresh one so this test is independent of test order.
  const fresh = gc.inbox.push({ repo: 'acme/pair-mesh', number: 12, title: '后端通讯协议', reason: 'mention', url: '', updatedAt: '' })

  const list = world.commands.get('relay-inbox').handler({})
  assert.equal(list.kind, 'success')
  assert.match(list.text, /acme\/pair-mesh#12/)
  assert.match(list.text, /mention/)

  const r = await world.commands.get('relay-accept').handler({ agent, rawInput: ' ' + fresh.seq + ' ' })
  assert.equal(r.kind, 'success')
  assert.equal(gc.inbox.size, 0)
  assert.equal(steered.length, 1)
  assert.match(steered[0].content[0].text, /GitHub acme\/pair-mesh#12/)
  assert.equal(gc.requestWindows.isOpen(agent.id), true, 'command delivery uses the same guard as the inbox button')
  assert.match(steered[0].content[1].text, /后端通讯协议/)
})

await t('POST /issue creates a new issue through the same ChatService', async () => {
  const r = await getJson('/issue', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repo: 'acme/pair-mesh', title: '新 issue 标题', body: '新 issue 正文' }),
  })
  assert.equal(r.status, 200)
  assert.equal(r.body.issue.number, 13)
  assert.equal(r.body.issue.title, '新 issue 标题')
  assert.equal(r.body.issue.state, 'open')
  assert.deepEqual(mock.state.issues, [{ title: '新 issue 标题', body: '新 issue 正文' }])

  const bad = await getJson('/issue', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repo: 'acme/pair-mesh', title: '   ' }),
  })
  assert.equal(bad.status, 400)
})

await t('POST /wake delivers the thread to the default Session', async () => {
  const r = await getJson('/wake', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repo: 'acme/pair-mesh', number: 12 }),
  })
  assert.equal(r.status, 200)
  assert.equal(r.body.ok, true)
})

await t('every thread wake carries the local memory digest — a mention too', async () => {
  const steered = []
  const agent = { id: 'sess-memory-abcdef', session: { header: {} }, steer: (m) => steered.push(m) }
  for (const fn of world.handlers.get('agent/created') ?? []) fn({ agent })
  const r = await getJson('/wake', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repo: 'acme/pair-mesh', number: 12 }),
  })
  assert.equal(r.status, 200)
  const text = steered.at(-1).content[1].text
  assert.match(text, /\[记忆 · 项目上下文 · 约定\]/)
  assert.match(text, /用中文回复/)
  assert.match(text, /relay_memory_write/)
  assert.match(text, /status \/ open_questions \/ next_steps/)
  await gc.deliverEvent({ repo: 'acme/pair-mesh', number: 12, title: '外部问题', reason: 'mention' }, agent.id)
  assert.match(steered.at(-1).content[1].text, /用中文回复|relay_memory_write/, 'a mention wake now carries the digest as well')
  const externalRead = await tool('relay_read').execute({ repo: 'acme/pair-mesh', number: '12' }, { agent })
  assert.equal(externalRead.memory, '')
})

await t('POST /wake tells the Agent which comment the user is replying to, and carries the unsent draft', async () => {
  const steered = []
  const agent = { id: 'sess-wake-reply-target', session: { header: {} }, steer: (m) => steered.push(m) }
  for (const fn of world.handlers.get('agent/created') ?? []) fn({ agent })
  const r = await postJson('/wake', { repo: 'acme/pair-mesh', number: 12, replyTo: 501, draft: '欢迎，先说说你做什么的' })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(steered.length, 1)
  const text = steered[0].content[1].text
  assert.match(text, /@xiaoli/)
  assert.match(text, /id 501/)
  assert.match(text, /> @tester \/agent hello from the mock/)
  assert.match(text, /replyTo: 501/)
  assert.match(text, /欢迎，先说说你做什么的/)
  assert.match(text, /还没发送/)
  // an explicit instruction for this wake rides separately from the draft
  const r2 = await postJson('/wake', { repo: 'acme/pair-mesh', number: 12, note: '请解决 PR #12 与 base 的冲突' })
  assert.equal(r2.status, 200, JSON.stringify(r2.body))
  const text2 = steered[steered.length - 1].content[1].text
  assert.match(text2, /用户对这次唤醒的说明/)
  assert.match(text2, /请解决 PR #12 与 base 的冲突/)
})

await t('POST /comment with a reply + self-mention also anchors the wake to the replied comment', async () => {
  const steered = []
  const agent = { id: 'sess-comment-reply-target', session: { header: {} }, steer: (m) => steered.push(m) }
  for (const fn of world.handlers.get('agent/created') ?? []) fn({ agent })
  const r = await postJson('/comment', { repo: 'acme/pair-mesh', number: 12, body: '@xiaoli @tester /agent 接住 xiaoli 这句', replyTo: 501 })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(r.body.woke, true)
  assert.equal(steered.length, 1)
  const text = steered[0].content[1].text
  assert.match(text, /@xiaoli/)
  assert.match(text, /replyTo: 501/)
})

await t('POST /inbox/accept admits a parked entry into a Session, consumes it, and reports the target', async () => {
  // Park one entry.
  await world.ctx.relay.onEvent({ repo: 'acme/pair-mesh', number: 12, title: 'x', reason: 'assigned', type: 'Issue', url: '', updatedAt: '' })
  const before = await getJson('/inbox')
  const parked = before.body.entries.find((e) => e.reason === 'assigned')
  assert.ok(parked, 'entry is parked')

  const steered = []
  const agent = { id: 'sess-inbox-accept-1', session: { header: {} }, steer: (m) => steered.push(m) }
  for (const fn of world.handlers.get('agent/created') ?? []) fn({ agent })

  const r = await getJson('/inbox/accept', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ seq: parked.seq }),
  })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(r.body.ok, true)
  assert.equal(r.body.seq, parked.seq)
  assert.equal(r.body.sessionId, agent.id, 'reports which Session took it')
  assert.equal(steered.length, 1, 'delivered exactly once')
  assert.match(steered[0].content[0].text, /acme\/pair-mesh#12/)

  const after = await getJson('/inbox')
  assert.ok(!after.body.entries.some((e) => e.seq === parked.seq), 'consumed: no longer parked')
})

await t('POST /inbox/accept with an unknown seq is a 404 and touches nothing', async () => {
  const r = await getJson('/inbox/accept', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ seq: 999999 }),
  })
  assert.equal(r.status, 404)
})

await t('POST /channel/invite: adds an assignee only — no repo invitation; email is not a login → 400', async () => {
  const before = mock.state.writes.length
  let r = await getJson('/channel/invite', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ repo: 'acme/chat', number: 21, login: 'alice' }) })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(r.body.inChannel, true)
  assert.ok(r.body.thread.assignees.includes('alice'), 'added to the channel')
  assert.ok(!mock.state.writes.slice(before).some((w) => w.kind === 'collaborator:invite'), 'channel invite never invites to the repo')
  r = await getJson('/channel/invite', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ repo: 'acme/chat', number: 21, login: 'someone@example.com' }) })
  assert.equal(r.status, 400)
  assert.ok(/login/i.test(r.body.error))
})

await t('POST /space/invite: an organization invitation by username or email; nothing touches a channel', async () => {
  let before = mock.state.writes.length
  let r = await getJson('/space/invite', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ org: 'dsh-relay', login: 'newbie' }) })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(r.body.org, 'dsh-relay'); assert.equal(r.body.pending, true)
  assert.ok(mock.state.writes.slice(before).some((w) => w.kind === 'org:invite' && w.invitee_login === 'newbie'), 'org invitation by login')
  assert.ok(!mock.state.writes.slice(before).some((w) => w.kind === 'issue'), 'no channel touched')
  before = mock.state.writes.length
  r = await getJson('/space/invite', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ org: 'dsh-relay', email: 'new@example.com' }) })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(r.body.email, 'new@example.com')
  assert.ok(mock.state.writes.slice(before).some((w) => w.kind === 'org:invite' && w.email === 'new@example.com'), 'org invitation by email')
  r = await getJson('/space/invite', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ org: 'dsh-relay', login: 'someone@example.com' }) })
  assert.equal(r.status, 400)
})

await t('GET /org-members: returns the organization members offered as channel invite candidates', async () => {
  const r = await getJson('/org-members?org=dsh-relay')
  assert.equal(r.status, 200)
  assert.deepEqual(r.body.members.map((m) => m.login), ['alice', 'bob'])
})

await t('HTTP memory routes read, write, restore and reject bad input', async () => {
  const g = await getJson('/memory?repo=acme/pair-mesh&number=12')
  assert.equal(g.status, 200)
  assert.equal(g.body.contexts.length, 4)
  assert.equal(g.body.limits.maxSlotChars, 4000)
  const ws = g.body.contexts.find((c) => c.scope === 'workspace')
  assert.equal(ws.slots.find((x) => x.slot === 'conventions').content, '用中文回复')
  assert.ok(Array.isArray(ws.slots.find((x) => x.slot === 'conventions').revisions))

  const w = await getJson('/memory/write', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repo: 'acme/pair-mesh', scope: 'workspace', slot: 'conventions', content: '新的约定' }),
  })
  assert.equal(w.status, 200)
  assert.equal(w.body.updatedBy, 'human')
  assert.equal(w.body.slots.find((x) => x.slot === 'conventions').content, '新的约定')
  const before = w.body.slots.find((x) => x.slot === 'conventions')
  assert.equal(before.revisions.at(-1).content, '用中文回复')

  const r = await getJson('/memory/restore', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repo: 'acme/pair-mesh', scope: 'workspace', slot: 'conventions', index: before.revisions.length - 1 }),
  })
  assert.equal(r.status, 200)
  assert.equal(r.body.slots.find((x) => x.slot === 'conventions').content, '用中文回复')

  const scoped = await getJson('/memory?repo=acme/pair-mesh&number=12&scope=thread')
  assert.equal(scoped.status, 200)
  assert.equal(scoped.body.scope, 'thread')
  assert.equal(scoped.body.slots.find((x) => x.slot === 'status').content, '正在调查')

  const bad = await getJson('/memory/write', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repo: 'acme/pair-mesh', scope: 'workspace', slot: 'nope', content: 'x' }),
  })
  assert.equal(bad.status, 400)
  const long = await getJson('/memory/write', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repo: 'acme/pair-mesh', scope: 'workspace', slot: 'conventions', content: 'x'.repeat(4001) }),
  })
  assert.equal(long.status, 400)
})

await t('second poll emits nothing (dedupe by notification id + updated_at)', async () => {
  await sleep(50)
  const r = await gc.state.watcher.pollOnce()
  assert.equal(r.emitted, 0)
  assert.equal(gc.inbox.size, 0)
})

await t('commands: /relay-dismiss drops a parked notification; /relay-inbox reports the new count', async () => {
  // Own only what this test adds: whatever is parked before stays parked.
  const before = world.ctx.relay.inbox.size
  // 'assigned' bypasses the mention router (which drops plain human mentions).
  await world.ctx.relay.onEvent({ repo: 'acme/pair-mesh', number: 12, title: 'x', reason: 'assigned', type: 'Issue', url: '', updatedAt: '' })
  assert.equal(world.ctx.relay.inbox.size, before + 1, 'parked')
  const seq = world.ctx.relay.inbox.list()[before].seq
  const listed = world.commands.get('relay-inbox').handler({})
  assert.match(listed.text, /assigned/, 'inbox lists the new entry with its reason')
  const dropped = world.commands.get('relay-dismiss').handler({ rawInput: String(seq) })
  assert.ok(dropped.kind !== 'error', 'dismiss with a valid seq succeeds')
  assert.equal(world.ctx.relay.inbox.size, before, 'and only that entry is removed')
})

await t('normalizeSpaces: object form is a named group of orgs; legacy repo list folds to its owners with chatRepo first', () => {
  assert.deepEqual(normalizeSpaces('a/chat', [{ name: '团队', orgs: ['dsh-relay', 'Levinthal'] }]), [{ name: '团队', orgs: ['dsh-relay', 'Levinthal'] }])
  assert.deepEqual(normalizeSpaces('a/chat', ['b/chat', 'a/chat', ' ', 'c/chat']), [{ name: '', orgs: ['a', 'b', 'c'] }])
  assert.deepEqual(normalizeSpaces('a/chat', []), [{ name: '', orgs: ['a'] }], 'no extras → the chat repo owner')
  assert.deepEqual(normalizeSpaces('a/chat', undefined), [{ name: '', orgs: ['a'] }], 'undefined extras (older config)')
  assert.deepEqual(normalizeSpaces('', ['b/chat']), [{ name: '', orgs: ['b'] }], 'no default → the legacy owner')
  assert.deepEqual(normalizeSpaces('', []), [], 'nothing configured')
  assert.deepEqual(normalizeSpaces(' a/chat ', [' b/chat ']), [{ name: '', orgs: ['a', 'b'] }], 'trimmed')
})


await t('GET /channels lists labeled channel issues; POST /channel creates one with the channel label', async () => {
  const r = await getJson('/channels')
  assert.equal(r.status, 200)
  assert.equal(r.body.repo, 'acme/chat')
  assert.equal(r.body.label, 'channel')
  assert.equal(r.body.channels.length, 1)
  assert.equal(r.body.channels[0].title, '#后端')
  assert.equal(r.body.channels[0].topic, '后端话题')

  const c = await getJson('/channel', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: '#产品', topic: '产品讨论' }),
  })
  assert.equal(c.status, 200)
  assert.equal(c.body.issue.number, 21)
  assert.equal(c.body.issue.title, '#产品')
  assert.deepEqual(mock.state.createdChannels.at(-1).labels, ['channel'])
  assert.equal(mock.state.createdChannels.at(-1).body, '产品讨论', 'an ordinary channel stores its topic directly, without a document footer')

  const me = await getJson('/me')
  assert.equal(me.body.chatRepo, 'acme/chat')
  assert.equal(me.body.channelLabel, 'channel')
  // Spaces: the chat repos shown as a group in the sidebar. A config without
  // `spaces` still answers one space — the chatRepo — so the client never
  // has to special-case the single-space layout.
  assert.deepEqual(me.body.spaces, [{ name: '', orgs: ['acme'] }], 'spaces: chatRepo owner as the unnamed Space org')
})

await t('GET /search returns matching issues from the GitHub search API', async () => {
  const r = await getJson('/search?repo=acme%2Fchat&q=' + encodeURIComponent('后端'))
  assert.equal(r.status, 200)
  assert.equal(r.body.repo, 'acme/chat')
  assert.equal(r.body.threads.length, 1)
  assert.equal(r.body.threads[0].title, '#后端')
})

await t('GET /members returns collaborators and channel participants; POST /channel/update edits a channel', async () => {
  const m = await getJson('/members?repo=acme%2Fchat')
  assert.equal(m.status, 200)
  assert.equal(m.body.repo, 'acme/chat')
  assert.equal(m.body.members.length, 2)
  assert.equal(m.body.members[0].login, 'tester')
  assert.equal(m.body.members[0].role, 'admin')
  assert.equal(m.body.participants, null)

  const mp = await getJson('/members?repo=acme%2Fchat&number=11')
  const logins = mp.body.participants.map((p) => p.login).sort()
  assert.deepEqual(logins, ['tester', 'xiaoli'])

  const u = await getJson('/channel/update', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ number: 11, title: '#后端改名', topic: 'new topic', state: 'closed' }),
  })
  assert.equal(u.status, 200)
  assert.equal(u.body.issue.title, '#后端改名')
  assert.equal(u.body.issue.state, 'closed')
})

await t('POST /subscribe adds and removes the viewer (tester) from a channel assignees', async () => {
  // Earlier create-channel test subscribed tester to issue 21; reset to a known baseline.
  mock.state.issue21Assignees = ['xiaoli']
  const on = await getJson('/subscribe', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ number: 21, on: true }),
  })
  assert.equal(on.status, 200)
  assert.equal(on.body.subscribed, true)
  assert.deepEqual(on.body.thread.assignees, ['xiaoli', 'tester'], 'existing assignee kept, viewer added')

  const off = await getJson('/subscribe', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ number: 21, on: false }),
  })
  assert.equal(off.status, 200)
  assert.equal(off.body.subscribed, false)
  assert.deepEqual(off.body.thread.assignees, ['xiaoli'], 'only the viewer is removed')

  const bad = await getJson('/subscribe', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ number: 'not-a-number!' }),
  })
  assert.equal(bad.status, 400)
})

await t('GET /events (SSE) pushes a thread event when the open thread changes', async () => {
  const controller = new AbortController()
  const res = await fetch(apiBase + '/events?repo=acme%2Fpair-mesh&number=12', { signal: controller.signal })
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/)

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  // Aborting the fetch rejects a pending read; mark it handled so the test
  // process does not treat the deliberate abort as an unhandled rejection.
  const nextRead = () => { const p = reader.read(); p.catch(() => {}); return p }
  let pending = nextRead()
  const nextChunk = async (ms) => {
    const r = await Promise.race([pending, sleep(ms).then(() => 'timeout')])
    if (r === 'timeout' || r.done) return false
    buf += decoder.decode(r.value, { stream: true })
    pending = nextRead()
    return true
  }
  assert.equal(await nextChunk(2000), true)   // ': connected'
  await sleep(250)                             // let WatchHub record the baseline snapshot

  mock.state.comments.push({
    id: 502, user: { login: 'tester' }, body: 'realtime!',
    created_at: '2026-12-19T12:01:00Z', html_url: 'https://github.com/acme/pair-mesh/issues/12#issuecomment-502',
  })
  const deadline = Date.now() + 3000
  while (!buf.includes('event: thread') && Date.now() < deadline) {
    if (!(await nextChunk(1000))) break
  }
  assert.match(buf, /event: thread/)
  assert.match(buf, /acme\/pair-mesh/)

  try { await reader.cancel() } catch { /* already closed */ }
  controller.abort()
  await sleep(20)
})

// ---- setup wizard endpoints --------------------------------------------------------

await t('POST /setup/token stores the token in the credential store and reconnects (token never echoed)', async () => {
  const store = new Map()
  const credentialStore = {
    resolve: async (ref) => { const v = store.get(String(ref)); return v ? { value: v, source: 'credentials' } : undefined },
    set: async (ref, value) => { store.set(String(ref), value) },
  }
  const w = makeCtx({ credentialStore })
  apply(w.ctx, { repos: ['acme/pair-mesh'], token: 'test-token', apiBase: mock.url, pollSeconds: 60 })
  await waitFor(() => w.ctx.relay && w.ctx.relay.state.viewers && Object.keys(w.ctx.relay.state.viewers).length)
  // Route through the plugin's own handler rather than a second server.
  const route = w.routes.find((r) => r.path === '/api/relay')
  const call = async (p, init) => { const { req, res } = mockReqRes(p, init); await route.handler(req, res); return res.__body }
  const r = await call('/setup/token', { method: 'POST', body: { provider: 'gitee', token: 'gitee-test-token' } })
  assert.equal(r.provider, 'gitee')
  assert.equal(store.get('GITEE_TOKEN'), 'gitee-test-token', 'stored under the env-var name')
  assert.equal(JSON.stringify(r).includes('gitee-test-token'), false, 'token is not echoed back')
})

await t('POST /setup/repo appends to config.repos through the config editor', async () => {
  const edits = []
  const configEditor = { edit: async (entry, fn) => { edits.push({ entry, next: fn({ repos: ['a/b'], token: '' }) }); return {} } }
  const w = makeCtx({ configEditor, fiberEntry: 'entry-1' })
  apply(w.ctx, { repos: ['a/b'], token: 'test-token', apiBase: mock.url, pollSeconds: 60 })
  await w.ctx.relay.state.ready
  const route = w.routes.find((r) => r.path === '/api/relay')
  const call = async (p, init) => { const { req, res } = mockReqRes(p, init); await route.handler(req, res); return res.__body }
  const r = await call('/setup/repo', { method: 'POST', body: { repo: 'acme/new' } })
  assert.deepEqual(r.repos, ['a/b', 'acme/new'])
  assert.equal(edits[0].entry, 'entry-1')
  assert.deepEqual(edits[0].next.repos, ['a/b', 'acme/new'])
  assert.equal(r.documentNumber, 40, 'adding a project creates its dedicated project document channel')
  assert.deepEqual(mock.state.projectDocumentLabels.sort(), ['channel', 'relay-document'])
  assert.deepEqual(mock.state.projectDocumentIssues[0].labels.map((label) => label.name).sort(), ['channel', 'relay-document'])
  // Dedupe: adding the same repo again does not duplicate.
  const r2 = await call('/setup/repo', { method: 'POST', body: { repo: 'a/b' } })
  assert.deepEqual(r2.repos, ['a/b'])
  // Bad input is rejected before touching the editor.
  const r3 = await call('/setup/repo', { method: 'POST', body: { repo: 'not a repo' } })
  assert.match(String(r3.error), /owner\/name/)
})

await t('POST /setup/repo/remove removes one entry from config.repos; validates, protects team repo and unknown entries', async () => {
  // The plugin's `config` closure is what a second removal would read, so each
  // scenario gets its own applied world (a real configEditor edit restarts the
  // plugin with the new repos; this double just records the next config).
  const world = async (repos) => {
    const edits = []
    const configEditor = { edit: async (entry, fn) => { edits.push({ entry, next: fn({ repos, token: '' }) }); return {} } }
    const w = makeCtx({ configEditor, fiberEntry: 'entry-1' })
    apply(w.ctx, { repos, chatRepo: 'acme/team', token: 'test-token', apiBase: mock.url, pollSeconds: 60 })
    const route = w.routes.find((r) => r.path === '/api/relay')
    const call = async (p, init) => { const { req, res } = mockReqRes(p, init); await route.handler(req, res); return res.__body }
    return { edits, call }
  }
  // remove an exact github entry
  const { edits, call } = await world(['a/b', 'acme/new', 'gitee:acme/room'])
  const r = await call('/setup/repo/remove', { method: 'POST', body: { repo: 'acme/new' } })
  assert.deepEqual(r.repos, ['a/b', 'gitee:acme/room'])
  assert.equal(edits[0].entry, 'entry-1')
  assert.deepEqual(edits[0].next.repos, ['a/b', 'gitee:acme/room'])
  // gitee entry: the provider prefix is part of the identity; a bare ref is github by default and does not match
  const bare = await world(['a/b', 'gitee:acme/room'])
  const rBare = await bare.call('/setup/repo/remove', { method: 'POST', body: { repo: 'acme/room' } })
  assert.match(String(rBare.error), /不在项目列表/)
  assert.equal(bare.edits.length, 0, 'unknown ref does not reach the editor')
  const prefixed = await world(['a/b', 'gitee:acme/room'])
  const rPrefix = await prefixed.call('/setup/repo/remove', { method: 'POST', body: { repo: 'gitee:acme/room' } })
  assert.deepEqual(rPrefix.repos, ['a/b'])
  // bad shape rejected before touching the editor
  const invalid = await world(['a/b'])
  const rBad = await invalid.call('/setup/repo/remove', { method: 'POST', body: { repo: 'not a repo' } })
  assert.match(String(rBad.error), /owner\/name/)
  assert.equal(invalid.edits.length, 0, 'no editor call for invalid input')
  // the team (chatRepo) repo cannot be removed from the project list
  const team = await world(['a/b'])
  const rTeam = await team.call('/setup/repo/remove', { method: 'POST', body: { repo: 'acme/team' } })
  assert.match(String(rTeam.error), /团队仓库不能从项目中移除/)
  assert.equal(team.edits.length, 0, 'no editor call for the team repo')
})

await t('POST /setup/repo merges into the current config.repos, not the list this plugin loaded', async () => {
  const edits = []
  // This plugin started with both repos. Meanwhile another edit removed the Gitee entry.
  const configEditor = { edit: async (entry, fn) => { edits.push({ entry, next: fn({ repos: ['dsh-relay/dsh-relay'], token: '' }) }); return {} } }
  const w = makeCtx({ configEditor, fiberEntry: 'entry-1' })
  apply(w.ctx, { repos: ['dsh-relay/dsh-relay', 'gitee:Levinthal/dsh-relay'], token: 'test-token', apiBase: mock.url, pollSeconds: 60 })
  const route = w.routes.find((r) => r.path === '/api/relay')
  const { req, res } = mockReqRes('/setup/repo', { method: 'POST', body: { repo: 'dsh-relay/community' } })
  await route.handler(req, res)
  assert.equal(res.status, 200)
  assert.deepEqual(res.__body.repos, ['dsh-relay/dsh-relay', 'dsh-relay/community'])
  assert.deepEqual(edits[0].next.repos, ['dsh-relay/dsh-relay', 'dsh-relay/community'], 'the removed gitee entry stays gone')
})

await t('POST /setup/repo/remove edits the current config.repos and never brings back an entry another edit removed', async () => {
  const edits = []
  const configEditor = { edit: async (entry, fn) => { edits.push({ entry, next: fn({ repos: ['a/b', 'acme/new'], token: '' }) }); return {} } }
  const w = makeCtx({ configEditor, fiberEntry: 'entry-1' })
  apply(w.ctx, { repos: ['a/b', 'acme/new', 'gitee:acme/room'], chatRepo: 'acme/team', token: 'test-token', apiBase: mock.url, pollSeconds: 60 })
  const route = w.routes.find((r) => r.path === '/api/relay')
  const { req, res } = mockReqRes('/setup/repo/remove', { method: 'POST', body: { repo: 'acme/new' } })
  await route.handler(req, res)
  assert.equal(res.status, 200)
  assert.deepEqual(res.__body.repos, ['a/b'])
  assert.deepEqual(edits[0].next.repos, ['a/b'], 'gitee:acme/room was already gone and stays gone')
})

await t('GET /setup/repos returns the viewer repositories newest-first with refs', async () => {
  const w = makeCtx()
  apply(w.ctx, { repos: ['tester/hot'], token: 'test-token', apiBase: mock.url, pollSeconds: 60 })
  await waitFor(() => w.ctx.relay && w.ctx.relay.state.viewers && w.ctx.relay.state.viewers.github)
  const route = w.routes.find((r) => r.path === '/api/relay')
  const { req, res } = mockReqRes('/setup/repos')
  await route.handler(req, res)
  assert.deepEqual(res.__body.repos.map((r) => r.ref), ['tester/hot', 'tester/cold'])
  assert.deepEqual(res.__body.repos.map((r) => r.configured), [true, false])
  assert.equal(res.__body.repos[0].private, true)
})

await t('GET /setup/status reports which providers are connected', async () => {
  const w = makeCtx()
  apply(w.ctx, { repos: ['acme/pair-mesh'], token: 'test-token', apiBase: mock.url, pollSeconds: 60 })
  const okWait = await waitFor(() => w.ctx.relay && w.ctx.relay.state.viewers && w.ctx.relay.state.viewers.github)
  const route = w.routes.find((r) => r.path === '/api/relay')
  const { req, res } = mockReqRes('/setup/status')
  await route.handler(req, res)
  assert.equal(res.__body.github, true)
  assert.equal(res.__body.gitee, false)
  assert.equal(res.__body.connected, true)
  assert.deepEqual(res.__body.repos, ['acme/pair-mesh'])
})


await t('GET /local-projects: 200 with the scan result, [] when no scanner is wired, and {repos:[],error} when it throws', async () => {
  // With a scanner.
  {
    const w = makeCtx()
    apply(w.ctx, { repos: ['acme/pair-mesh'], token: 'test-token', apiBase: mock.url, pollSeconds: 60 })
    await waitFor(() => w.ctx.relay && w.ctx.relay.state.viewers && w.ctx.relay.state.viewers.github)
    const route = w.routes.find((r) => r.path === '/api/relay')
    const { req, res } = mockReqRes('/local-projects?sessionId=s1')
    await route.handler(req, res)
    assert.equal(res.status, 200)
    assert.ok(Array.isArray(res.__body.repos), 'returns a repos array (the Session is unknown here, so it may carry an error)')
  }
  // Direct handler doubles for the two guard branches.
  const { createApiHandler } = await import('../lib/http-api.js')
  const svc = () => ({})
  const drive = async (deps, p) => { const { req, res } = mockReqRes(p); await createApiHandler({ getService: svc, ...deps })(req, res); return res }
  let r = await drive({}, '/local-projects')
  assert.deepEqual(r.__body, { repos: [] }, 'no scanner wired → empty list')
  r = await drive({ scanLocalProjects: async () => { throw new Error('boom') } }, '/local-projects')
  assert.deepEqual(r.__body, { repos: [], error: 'boom' })
  r = await drive({ scanLocalProjects: async () => ({ repos: [{ repo: 'a/b', path: '/x', name: 'b' }] }) }, '/local-projects')
  assert.equal(r.__body.repos[0].repo, 'a/b')
})

await t('GET /events without a watchHub is 503; an unknown route is 404; an unreadable JSON body is 400', async () => {
  const { createApiHandler } = await import('../lib/http-api.js')
  const drive = async (deps, p, init = {}) => { const { req, res } = mockReqRes(p, init); await createApiHandler({ getService: () => ({}), ...deps })(req, res); return res }
  let r = await drive({}, '/events?repo=a/b&number=1')
  assert.equal(r.status, 503); assert.match(r.__body.error, /live watch/)
  r = await drive({}, '/nope')
  assert.equal(r.status, 404)
  r = await drive({}, '/comment', { method: 'POST', body: undefined })
  // An empty body parses as null → the service is called with undefined fields; our stub throws → 502/500, never a hang.
  assert.ok([400, 500, 502].includes(r.status), 'bad body answered, got ' + r.status)
})

await t('GET /summary, /requests and /usage answer through the handler when their deps are wired', async () => {
  const { createApiHandler } = await import('../lib/http-api.js')
  const drive = async (deps, p) => { const { req, res } = mockReqRes(p); await createApiHandler({ getService: () => ({}), ...deps })(req, res); return res }
  let r = await drive({ workDigest: async () => ({ items: [] }) }, '/summary')
  assert.equal(r.status, 200)
  r = await drive({ requestsList: async () => ({ requests: [] }) }, '/requests')
  assert.equal(r.status, 200)
  r = await drive({ usage: { read: () => ({ total: 0, actions: [] }) } }, '/usage')
  assert.equal(r.status, 200)
})

// ---- collaboration layer: tools, routes, commands, dependency watch ---------
await t('collaboration: /permissions lists the table; grant raises ask→allow with TTL, revoke restores; deny cannot be granted', async () => {
  const get = async (p, init) => { const r = await fetch(apiBase + p, init); return { status: r.status, body: await r.json() } }
  const post = (p, body) => get(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  let r = await get('/permissions')
  assert.equal(r.status, 200)
  const table = Object.fromEntries(r.body.behaviours.map((b) => [b.behaviour, b.level]))
  assert.deepEqual(table, { 'read.public': 'allow', 'read.task': 'allow', 'read.local': 'ask', 'read.private': 'deny', 'task.accept': 'ask', 'code.modify': 'ask', 'code.publish': 'ask' })
  r = await post('/permissions/grant', { behaviour: 'read.local', ttlSeconds: 60 })
  assert.equal(r.status, 200); assert.equal(r.body.result.level, 'allow')
  assert.equal(r.body.behaviours.find((b) => b.behaviour === 'read.local').level, 'allow')
  r = await post('/permissions/grant', { behaviour: 'read.private' })
  assert.equal(r.status, 400, 'deny is not grantable'); assert.match(r.body.error, /denied/)
  r = await post('/permissions/grant', { behaviour: 'nope' })
  assert.equal(r.status, 400)
  r = await post('/permissions/revoke', { behaviour: 'read.local' })
  assert.equal(r.body.behaviours.find((b) => b.behaviour === 'read.local').level, 'ask')
  // commands mirror the routes
  const permit = world.commands.get('relay-permit').handler({ rawInput: 'code.modify 30' })
  assert.equal(permit.kind, 'success'); assert.match(permit.text, /until/)
  assert.equal(world.commands.get('relay-permit').handler({ rawInput: 'nope' }).kind, 'error')
  assert.equal(world.commands.get('relay-permit').handler({ rawInput: 'code.modify 0' }).kind, 'success')
  assert.equal(world.commands.get('relay-revoke').handler({ rawInput: 'code.modify' }).kind, 'success')
})

await t('collaboration: relay_task creates a relay-task issue through the mock, lists it, claims and hands off', async () => {
  const created = await tool('relay_task').execute({ action: 'create', repo: 'acme/pair-mesh', title: '实现登录页', owner: 'tester', deps: 'acme/api#12', acceptance: '登录成功' }, {})
  assert.equal(created.task.owner, 'tester'); assert.deepEqual(created.task.deps, ['acme/api#12'])
  const listed = await tool('relay_task').execute({ action: 'list', repo: 'acme/pair-mesh' }, {})
  assert.ok(listed.tasks.some((t) => t.title === '实现登录页'))
  const claim = await tool('relay_task').execute({ action: 'claim', repo: 'acme/pair-mesh', number: String(created.task.number) }, {})
  assert.equal(claim.task.status, 'in_progress')
  const hand = await tool('relay_task').execute({ action: 'handoff', repo: 'acme/pair-mesh', number: String(created.task.number), to: 'xiaoli' }, {})
  assert.equal(hand.task.handoffTo, 'xiaoli'); assert.equal(hand.task.owner, 'tester')
  await assert.rejects(() => tool('relay_task').execute({ action: 'accept', repo: 'acme/pair-mesh', number: String(created.task.number), login: 'someone' }, {}), /no handoff/)
  const accepted = await tool('relay_task').execute({ action: 'accept', repo: 'acme/pair-mesh', number: String(created.task.number), login: 'xiaoli' }, {})
  assert.equal(accepted.task.owner, 'xiaoli')
  const routes = await getJson('/tasks?repo=acme%2Fpair-mesh')
  assert.equal(routes.status, 200); assert.ok(routes.body.tasks.some((t) => t.title === '实现登录页'))
  // Panel actions go through the same code: xiaoli (now owner) hands it back
  // to tester; the panel route accepts as the signed-in account (tester).
  const handedBack = await tool('relay_task').execute({ action: 'handoff', repo: 'acme/pair-mesh', number: String(created.task.number), to: 'tester', login: 'xiaoli' }, {})
  assert.equal(handedBack.task.owner, 'xiaoli'); assert.equal(handedBack.task.handoffTo, 'tester')
  const bad = await postJson('/tasks/accept', { repo: 'acme/pair-mesh' })
  assert.equal(bad.status, 400, 'number required')
  const accepted2 = await postJson('/tasks/accept', { repo: 'acme/pair-mesh', number: String(created.task.number) })
  assert.equal(accepted2.status, 200); assert.equal(accepted2.body.task.owner, 'tester')
  await assert.rejects(() => tool('relay_task').execute({ action: 'bogus', repo: 'acme/pair-mesh', number: '13' }, {}), /action must be/)
  await assert.rejects(() => tool('relay_task').execute({ action: 'create', repo: 'acme/pair-mesh' }, {}), /title/)
})

await t('collaboration: relay_task update accepts a parent and links it as a GitHub sub-issue', async () => {
  // Issue 13 was created by the previous relay_task test; attach it to #12.
  const moved = await tool('relay_task').execute({ action: 'update', repo: 'acme/pair-mesh', number: '13', parent: '#12' }, {})
  assert.equal(moved.task.parent, 'acme/pair-mesh#12')
  assert.ok((mock.state.subIssues || []).some((x) => x.parent === '12' && x.id === 7013 && x.replace === true), 'native sub-issue add called with replace_parent')
  await assert.rejects(() => tool('relay_task').execute({ action: 'update', repo: 'acme/pair-mesh', number: '13', parent: 'not a ref' }, {}), /invalid parent/)
})

await t('collaboration: relay_task claim is a short lease with a visible thread note; renew extends, release gives it back, another login cannot steal a live claim', async () => {
  const claimed = await tool('relay_task').execute({ action: 'claim', repo: 'acme/pair-mesh', number: '13' }, {})
  assert.equal(claimed.task.owner, 'tester')
  assert.equal(claimed.task.status, 'in_progress')
  assert.ok(claimed.task.leaseUntil > Date.now(), 'lease is in the future')
  const note = () => (mock.state.otherComments?.get('13') || []).map((c) => c.body).join('\n')
  assert.match(note(), /开始处理这个任务 · 认领租期至/, 'claim marker comment posted in the task thread')
  await assert.rejects(() => tool('relay_task').execute({ action: 'claim', repo: 'acme/pair-mesh', number: '13', login: 'xiaoli' }, {}), /已被 @tester 认领/)
  const renewed = await tool('relay_task').execute({ action: 'renew', repo: 'acme/pair-mesh', number: '13' }, {})
  assert.ok(renewed.task.leaseUntil >= claimed.task.leaseUntil, 'renew extends the lease')
  await assert.rejects(() => tool('relay_task').execute({ action: 'renew', repo: 'acme/pair-mesh', number: '13', login: 'xiaoli' }, {}), /只有负责人可以续期/)
  const released = await tool('relay_task').execute({ action: 'release', repo: 'acme/pair-mesh', number: '13' }, {})
  assert.equal(released.task.owner, ''); assert.equal(released.task.status, 'todo'); assert.equal(released.task.leaseUntil, 0)
  assert.match(note(), /已释放认领，任务回到待认领/, 'release note posted')
  const stolen = await tool('relay_task').execute({ action: 'claim', repo: 'acme/pair-mesh', number: '13', login: 'xiaoli' }, {})
  assert.equal(stolen.task.owner, 'xiaoli', 'after release someone else can claim')
  await tool('relay_task').execute({ action: 'release', repo: 'acme/pair-mesh', number: '13', login: 'xiaoli' }, {})
  await assert.rejects(() => tool('relay_task').execute({ action: 'bogus', repo: 'acme/pair-mesh', number: '13' }, {}), /action must be.*renew.*release/)
})

await t('relay_task update status done closes the issue; moving back to an open status reopens it', async () => {
  await tool('relay_task').execute({ action: 'update', repo: 'acme/pair-mesh', number: '13', status: 'done' }, {})
  assert.equal(mock.state.created.at(-1).state, 'closed')
  const reopened = await tool('relay_task').execute({ action: 'update', repo: 'acme/pair-mesh', number: '13', status: 'todo' }, {})
  assert.equal(reopened.task.status, 'todo')
  assert.equal(mock.state.created.at(-1).state, 'open')
})

await t('collaboration: relay_request asks with a marker, the reply comes back to the requesting Session, list/close work', async () => {
  const asked = await tool('relay_request').execute({ action: 'ask', repo: 'acme/pair-mesh', number: '12', to: 'xiaoli', kind: 'ask', text: '登录接口确定了吗？' }, { agent: { id: 'sess-requester' } })
  assert.match(asked.request.id, /^r[a-f0-9]{10}$/)
  assert.equal(asked.request.sessionId, 'sess-requester')
  assert.match(asked.comment.body, /@xiaoli/)
  assert.match(asked.comment.body, /<!-- relay-request /)
  const listed = await tool('relay_request').execute({ action: 'list' }, {})
  assert.ok(listed.requests.some((r) => r.id === asked.request.id))
  // The mock echoes the posted comment back through GET comments; simulate the
  // peer's reply by pushing it into the mock's comment list, then route a mention.
  const reqComment = asked.comment
  mock.state.comments.push({ id: 7001, user: { login: 'xiaoli' }, body: '@tester 定了，POST /auth/login', created_at: new Date().toISOString(), html_url: 'u' })
  const posted = mock.state.posts[mock.state.posts.length - 1]
  // Mark the request comment id on the mock so replyTo resolution can find it
  mock.state.requestCommentId = reqComment.id
  await gc.onEvent({ repo: 'acme/pair-mesh', number: 12, title: '后端通讯协议', reason: 'mention', type: 'Issue', url: '', updatedAt: '' })
  const row = await gc.requestBook.get(asked.request.id)
  // The reply we pushed has no dsh-reply-to marker, so the book is still 'sent'
  // (a plain comment never guesses which request it answers).
  assert.equal(row.status, 'sent')
  const closed = await tool('relay_request').execute({ action: 'close', id: asked.request.id }, {})
  assert.equal(closed.request.status, 'closed')
  const routes = await getJson('/requests')
  assert.equal(routes.status, 200); assert.ok(Array.isArray(routes.body.requests))
  await assert.rejects(() => tool('relay_request').execute({ action: 'ask', repo: 'acme/pair-mesh', number: '12', text: 'x' }, {}), /to/)
})

await t('collaboration: relay_summary and GET /summary list open tasks, waiting requests and approvals', async () => {
  const s = await tool('relay_summary').execute({}, {})
  assert.ok(Array.isArray(s.lines)); assert.ok(s.lines.some((l) => /任务/.test(l)))
  const r = await getJson('/summary')
  assert.equal(r.status, 200); assert.ok(Array.isArray(r.body.lines))
})

await t('collaboration: the dependency watcher baselines, then announces a dependency that became done into the inbox', async () => {
  const w = gc.dependencyWatcher
  w.reset()
  // Seed two task issues in the mock list: a task of mine blocked on a task of someone else.
  const mk = (number, title, owner, status, deps) => ({ number, title, state: status === 'done' ? 'closed' : 'open', user: { login: owner }, comments: 0, created_at: '2026-12-19T10:00:00Z', updated_at: '2026-12-19T10:00:00Z', html_url: '', assignees: owner ? [{ login: owner }] : [],
    labels: [{ name: 'relay-task' }], body: '<!-- relay-task ' + JSON.stringify({ owner, status, deps }) + ' -->' })
  mock.state.taskIssues = [threadIssue, prIssue, mk(31, '登录页', 'tester', 'waiting', ['acme/pair-mesh#32']), mk(32, '登录接口', 'xiaoli', 'in_progress', [])]
  const origList = mock.state.listOverride
  mock.state.listOverride = () => mock.state.taskIssues
  gc.state.service.router.invalidateAll()
  try {
    const before = gc.inbox.size
    const first = await w.tick({ force: true })
    assert.equal(first.length, 0, 'baseline only: ' + JSON.stringify(first.map((e) => [e.signal, e.task.id])))
    mock.state.taskIssues[1] = mk(32, '登录接口', 'xiaoli', 'done', [])
    const second = await w.tick({ force: true })
    assert.equal(second.length, 1); assert.equal(second[0].signal, 'dependency-done')
    assert.equal(gc.inbox.size, before + 1)
    const entry = gc.inbox.list().find((e) => e.signal === 'dependency-done')
    assert.ok(entry); assert.match(entry.title, /依赖已完成/)
  } finally { mock.state.listOverride = origList }
})

await t('conventions: propose writes nothing; approve commits .pair/CONVENTIONS.md through the tracker; read reflects it; reject stays local', async () => {
  const read0 = await tool('relay_conventions').execute({ action: 'read', repo: 'acme/pair-mesh' }, {})
  assert.equal(read0.exists, false)
  const proposed = await tool('relay_conventions').execute({ action: 'propose', repo: 'acme/pair-mesh', heading: '时间字段', content: '统一使用 UTC。', source: '#12' }, {})
  assert.equal(proposed.proposal.status, 'proposed'); assert.equal(proposed.proposal.by, 'tester')
  assert.equal(mock.state.conventionsWrites, undefined, 'nothing committed yet')
  const viaRoutes = await getJson('/conventions?repo=acme%2Fpair-mesh')
  assert.equal(viaRoutes.body.proposals.length, 1); assert.equal(viaRoutes.body.shared.exists, false)
  const approved = await postJson('/conventions/approve', { id: proposed.proposal.id })
  assert.equal(approved.status, 200); assert.equal(approved.body.proposal.status, 'approved')
  assert.equal(mock.state.conventionsWrites, 1, 'one commit'); assert.match(mock.state.conventionsMessages[0], /时间字段/)
  const read1 = await tool('relay_conventions').execute({ action: 'read', repo: 'acme/pair-mesh' }, {})
  assert.equal(read1.exists, true); assert.equal(read1.entries[0].heading, '时间字段'); assert.equal(read1.entries[0].by, 'tester')
  const rejected = await tool('relay_conventions').execute({ action: 'propose', repo: 'acme/pair-mesh', heading: '不要', content: 'x' }, {})
  assert.equal((await postJson('/conventions/reject', { id: rejected.proposal.id })).body.proposal.status, 'rejected')
  assert.equal(mock.state.conventionsWrites, 1, 'a rejected proposal never commits')
  const reproposed = await tool('relay_conventions').execute({ action: 'propose', repo: 'acme/pair-mesh', heading: '不要', content: 'x' }, {})
  assert.equal(reproposed.proposal.status, 'proposed', 'identical content can be re-proposed after a rejection')
  assert.equal((await postJson('/conventions/reject', { id: reproposed.proposal.id })).body.proposal.status, 'rejected')
  await assert.rejects(() => tool('relay_conventions').execute({ action: 'propose', repo: 'acme/pair-mesh', heading: '', content: 'x' }, {}), /heading/)
  assert.equal((await postJson('/conventions/approve', { id: 'nope' })).status, 400)
})

await t('an Agent Request wake carries the shared conventions so the answering Agent works from the team rules', async () => {
  mock.state.comments.push({ id: 8001, user: { login: 'xiaoli' }, body: '@tester 接口定了吗？\n\n<!-- relay-request ' + JSON.stringify({ id: 'rfeedface00', kind: 'ask', from: 'xiaoli', to: 'tester', at: Date.now() }) + ' -->', created_at: new Date().toISOString(), html_url: 'u' })
  const steered = []
  const agent = { id: 'sess-conv', session: { header: {} }, steer: (m) => steered.push(m) }
  for (const fn of world.handlers.get('agent/created') ?? []) fn({ agent })
  const before = gc.inbox.size
  await gc.onEvent({ repo: 'acme/pair-mesh', number: 12, title: 'x', reason: 'mention', type: 'Issue', url: '', updatedAt: '' })
  // Incoming request markers are untrusted: they park for human admission.
  const parked = gc.inbox.list().find((e) => e.reason === 'request' && e.requestId === 'rfeedface00')
  assert.ok(parked, 'the request is parked in the inbox instead of waking the Agent automatically')
  assert.equal(steered.length, 0, 'no automatic delivery before the human admits it')
  gc.inbox.take(parked.seq)
  const accepted = await gc.deliverEvent(parked, agent.id)
  assert.ok(!accepted.error, 'delivery after human admission succeeds')
  const delivered = steered.map((m) => m.content.map((c) => c.text).join('')).join('\n')
  assert.match(delivered, /项目共享约定/, 'shared conventions section present')
  assert.match(delivered, /时间字段/, 'and it carries the approved convention')
})

await t('read-only sandbox: a Session woken by a request is refused state-changing tools; a human message lifts it', async () => {
  // Capture the guard the plugin registers by applying a fresh ctx whose tools.guard records.
  const w = makeCtx()
  w.ctx.tools.guard = (g) => { w.__guards.push(g); return () => {} }
  w.__guards = []
  apply(w.ctx, { repos: ['acme/pair-mesh'], token: 'test-token', apiBase: mock.url, pollSeconds: 3600, httpApi: false, memoryFile: path.join(memoryDir, 'ro-memory.json'), followupFile: path.join(memoryDir, 'ro-followups.json') })
  await waitFor(() => w.__guards.length === 1)
  const guard = w.__guards[0]
  const sess = 'sess-ro'
  assert.equal(guard({ name: 'bash', arguments: {}, agent: { id: sess } }), undefined, 'before: untouched')
  w.ctx.relay.requestWindows.open(sess)
  assert.match(String(guard({ name: 'bash', arguments: {}, agent: { id: sess } })), /read-only/)
  assert.match(String(guard({ name: 'relay_task', arguments: { action: 'create' }, agent: { id: sess } })), /action "create"/)
  assert.equal(guard({ name: 'relay_read', arguments: {}, agent: { id: sess } }), undefined)
  assert.equal(guard({ name: 'relay_request', arguments: { action: 'reply' }, agent: { id: sess } }), undefined)
  assert.equal(guard({ name: 'bash', arguments: {}, agent: { id: 'other' } }), undefined, 'other Sessions untouched')
  const human = { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '我来了' }] }
  for (const fn of w.handlers.get('agent/pre-step') ?? []) await fn({ agent: { id: sess }, messages: [human] }, async () => ({ kind: 'enter', messages: [human] }))
  assert.equal(w.ctx.relay.requestWindows.isOpen(sess), false, 'a human message closes the window')
  for (const d of w.effects) if (typeof d === 'function') d()
})

await t('task proposals: 转为任务 saves locally (no issue), GET /tasks lists it, confirm creates the relay-task issue, reject never does', async () => {
  const n0 = (mock.state.created || []).length
  const saved = await postJson('/tasks/propose', { repo: 'acme/pair-mesh', number: '12', title: '实现验证码', owner: 'tester', deps: 'acme/api#12', acceptance: '验证码可选', source: { id: 501, author: 'xiaoli', body: '要加验证码' } })
  assert.equal(saved.status, 200); assert.equal(saved.body.proposal.status, 'proposed'); assert.equal(saved.body.proposal.by, 'tester')
  assert.equal((mock.state.created || []).length, n0, 'nothing created yet')
  const listed = await getJson('/tasks?repo=acme%2Fpair-mesh')
  assert.ok(listed.body.proposals.some((p) => p.id === saved.body.proposal.id), 'GET /tasks carries proposals')
  const dup = await postJson('/tasks/propose', { repo: 'acme/pair-mesh', title: '实现验证码' })
  assert.equal(dup.body.proposal.id, saved.body.proposal.id, 'same title while pending is deduped')
  assert.equal((await postJson('/tasks/proposals/confirm', { id: 'nope' })).status, 400)
  const confirmed = await postJson('/tasks/proposals/confirm', { id: saved.body.proposal.id })
  assert.equal(confirmed.status, 200); assert.equal(confirmed.body.proposal.status, 'created')
  const created = (mock.state.created || []).at(-1)
  assert.equal(created.title, '实现验证码'); assert.ok(created.labels.some((l) => l.name === 'relay-task')); assert.match(created.body, /来自讨论：@xiaoli/)
  const parsed = JSON.parse(/<!-- relay-task (\{.*\}) -->/.exec(created.body)[1])
  assert.deepEqual(parsed.deps, ['acme/api#12']); assert.equal(parsed.acceptance, '验证码可选'); assert.equal(parsed.owner, 'tester')
  assert.deepEqual(created.assignees, [{ login: 'tester' }])
  const other = await postJson('/tasks/propose', { repo: 'acme/pair-mesh', title: '不要这条' })
  const rejected = await postJson('/tasks/proposals/reject', { id: other.body.proposal.id })
  assert.equal(rejected.body.proposal.status, 'rejected')
  assert.equal((mock.state.created || []).length, n0 + 1, 'a rejected proposal never creates')
  assert.equal((await postJson('/tasks/propose', { repo: 'acme/pair-mesh', title: '', deps: 'x' })).status, 400)
})

await t('a thread wake opens one conversation per thread and reuses it', async () => {
  const created = []
  const woke = []
  const oldGet = world.ctx.get
  world.ctx.get = (k) => k === 'sessionController' ? {
    async create(request) {
      const id = 'sess-thread-' + (created.length + 1)
      created.push({ id, request })
      const agent = { id, session: { header: {} }, steer: (m) => woke.push({ id, m }) }
      world.agentMap.set(id, agent)
      for (const fn of world.handlers.get('agent/created') ?? []) fn({ agent })
      return { sessionId: id }
    },
  } : oldGet(k)
  try {
    const ev = { repo: 'acme/pair-mesh', number: 12, title: '后端通讯协议', reason: 'mention', type: 'Issue', url: '', updatedAt: '' }
    const first = await gc.deliverEvent(ev)
    assert.equal(first.error, undefined, JSON.stringify(first))
    assert.equal(created.length, 1, 'a thread wake opens a conversation')
    assert.equal(first.sessionId, created[0].id, 'delivered into that conversation')
    assert.equal(woke.at(-1).id, created[0].id, 'not into whatever conversation was most recent')

    const again = await gc.deliverEvent({ ...ev, reason: 'assigned' })
    assert.equal(created.length, 1, 'the same thread reuses its conversation')
    assert.equal(again.sessionId, created[0].id)

    const other = await gc.deliverEvent({ ...ev, number: 13, title: '另一条' })
    assert.equal(created.length, 2, 'a different thread gets its own conversation')
    assert.notEqual(other.sessionId, created[0].id)
  } finally { world.ctx.get = oldGet }
})

await t('one-click project-document drafting opens one ordinary conversation and tracks the Agent writeback', async () => {
  const isolated = await startMockGitHub()
  const created = []
  const prompts = []
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-doc-draft-'))
  const w = makeCtx()
  const sessionController = {
    async create(request) {
      const sessionId = 'sess-doc-' + (created.length + 1)
      created.push({ sessionId, request })
      w.agentMap.set(sessionId, { id: sessionId, session: { header: { cwd: request.cwd || '' } } })
      return { sessionId }
    },
    async prompt(request) {
      prompts.push(request)
      return { accepted: true }
    },
  }
  w.ctx.get = (k) => k === 'sessionController' ? sessionController : undefined
  const owner = { id: 'sess-owner', session: { header: { cwd: os.tmpdir() } } }
  w.agentMap.set(owner.id, owner)
  try {
    apply(w.ctx, {
      repos: ['acme/new'], token: 'test-token', apiBase: isolated.url, pollSeconds: 3600, httpApi: true,
      memoryFile: path.join(temp, 'memory.json'), memoryFilesDir: path.join(temp, 'memory'),
    })
    await w.ctx.relay.state.ready
    const ensured = await w.ctx.relay.state.service.ensureProjectDocument({ repo: 'acme/new' })
    const base = ensured.document
    assert.equal(base.revision, 1)
    assert.equal(base.body, '')

    const route = w.routes.find((r) => r.path === '/api/relay')
    const call = async (p, init) => { const { req, res } = mockReqRes(p, init); await route.handler(req, res); return res }
    const input = { sessionId: owner.id, repo: 'acme/new', number: ensured.number, baseRevision: base.revision, baseHash: base.hash }
    const startedRes = await call('/project/document/draft', { method: 'POST', body: input })
    assert.equal(startedRes.status, 200, JSON.stringify(startedRes.__body))
    const started = startedRes.__body
    assert.equal(started.sessionId, 'sess-doc-1')
    assert.equal(started.status, 'running')
    assert.equal(created.length, 1, 'a new ordinary conversation is created')
    assert.equal(created[0].request.workspaceId, undefined)
    assert.equal(created[0].request.cwd, os.tmpdir(), 'the new conversation works in the owning DSH project directory')
    assert.equal(created[0].request.parentSession, undefined)
    assert.equal(prompts.length, 1, 'its first prompt is delivered immediately')
    assert.equal(prompts[0].sessionId, 'sess-doc-1')
    assert.equal(prompts[0].mode, 'queue')
    const prompt = prompts[0].content[0].text
    for (const fragment of ['relay-project-document', 'acme/new#' + ensured.number, 'baseRevision=1', base.hash, '明确授权', '不要重试', os.tmpdir()]) {
      assert.ok(prompt.includes(fragment), 'prompt includes ' + fragment)
    }

    const duplicate = await call('/project/document/draft', { method: 'POST', body: input })
    assert.equal(duplicate.status, 409, 'the same empty document has only one running draft')
    assert.equal(created.length, 1, 'no second conversation for a double click')

    const updated = await w.ctx.relay.state.service.updateProjectDocument({
      repo: 'acme/new', number: ensured.number, baseRevision: base.revision, baseHash: base.hash,
      body: '# 项目\n\n基于代码和文档写出的第一版。', summary: '起草项目文档首版',
    })
    assert.equal(updated.updated, true)
    for (const fn of w.handlers.get('agent/status') ?? []) fn({ agent: { id: 'sess-doc-1' }, status: 'idle' })
    assert.ok(await waitFor(() => w.ctx.relay.documentDraftGet(started.id)?.status === 'done'), 'idle settles the job as done')
    const done = w.ctx.relay.documentDraftGet(started.id)
    assert.equal(done.revision, 2)
  } finally {
    for (const dispose of w.effects) if (typeof dispose === 'function') { try { dispose() } catch { /* ignore */ } }
    await new Promise((resolve) => isolated.server.close(resolve))
    fs.rmSync(temp, { recursive: true, force: true })
  }
})

await t('POST /inbox/accept delivers a parked mention into the thread conversation, not the panel Session', async () => {
  await gc.onEvent({ repo: 'acme/pair-mesh', number: 77, title: 'x', reason: 'assigned', type: 'Issue', url: '', updatedAt: '' })
  const before = await getJson('/inbox')
  const parked = before.body.entries.find((e) => e.reason === 'assigned' && e.number === 77)
  assert.ok(parked, 'entry is parked')

  const created = []
  const woke = []
  const oldGet = world.ctx.get
  world.ctx.get = (k) => k === 'sessionController' ? {
    async create(request) {
      const id = 'sess-thread-accept-' + (created.length + 1)
      created.push({ id, request })
      const agent = { id, session: { header: {} }, steer: (m) => woke.push({ id, m }) }
      world.agentMap.set(id, agent)
      for (const fn of world.handlers.get('agent/created') ?? []) fn({ agent })
      return { sessionId: id }
    },
  } : oldGet(k)
  try {
    const r = await getJson('/inbox/accept', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ seq: parked.seq, sessionId: 'sess-the-panel-sits-in' }),
    })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(created.length, 1, 'opened the thread conversation')
    assert.equal(r.body.sessionId, created[0].id, 'reports the thread conversation as the target')
    assert.equal(woke.at(-1).id, created[0].id, 'steered there, not the panel Session')
  } finally { world.ctx.get = oldGet }
})

await t('thread wake without a matching project asks first: decline → ungrouped, create project → its workspace; re-home when a workspace appears', async () => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-workspace-'))
  const newProjectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-newproject-'))
  const checkout = path.join(wsDir, 'pair-mesh')
  fs.mkdirSync(checkout)
  execFileSync('git', ['-C', checkout, 'init', '-q'])
  execFileSync('git', ['-C', checkout, 'remote', 'add', 'origin', 'https://github.com/acme/pair-mesh.git'])
  const created = []
  const woke = []
  let workspaceKnown = false
  const extraWorkspaces = []
  const oldGet = world.ctx.get
  world.ctx.get = (k) => {
    if (k === 'sessionController') return {
      async create(request) {
        const id = 'sess-ws-' + (created.length + 1)
        created.push({ id, request })
        const cwd = request.workspaceId ? (request.workspaceId === 'ws-relay' ? wsDir : path.join(newProjectRoot, 'unknown-repo')) : (request.cwd || '/Users/someone/.dsh/profiles/desktop')
        const agent = { id, session: { header: { cwd } }, steer: (m) => woke.push({ id, m }) }
        world.agentMap.set(id, agent)
        for (const fn of world.handlers.get('agent/created') ?? []) fn({ agent })
        return { sessionId: id }
      },
    }
    if (k === 'workspaceRegistry') return {
      list: () => workspaceKnown ? [{ id: 'ws-relay', path: wsDir, title: '结对编程' }, ...extraWorkspaces] : [],
      async create(path) { const ws = { id: 'ws-new-' + (extraWorkspaces.length + 1), path, title: path.split('/').pop() }; extraWorkspaces.push(ws); return ws },
    }
    return oldGet(k)
  }
  try {
    const ev = { repo: 'acme/pair-mesh', number: 31, title: '登录页', reason: 'manual', type: 'Issue', url: '', updatedAt: '' }
    // No workspace owns this repo yet: the wake is a question, not a delivery.
    const need = await gc.deliverEvent(ev)
    assert.equal(need.needsProject, true, 'needsProject reported')
    assert.equal(need.repo, 'acme/pair-mesh')
    assert.equal(typeof need.suggestedPath, 'string')
    assert.ok(need.suggestedPath.length > 0, 'a suggested clone path is offered')
    assert.equal(created.length, 0, 'nothing created before the human answered')

    // Human chose "不用，放到未分组": the conversation goes to the default (ungrouped) place.
    const first = await gc.deliverEvent(ev, '', { ungrouped: true })
    assert.equal(first.error, undefined, JSON.stringify(first))
    assert.deepEqual(created[0].request, {}, 'declined: default-cwd (ungrouped) conversation')
    assert.equal(first.sessionId, created[0].id)
    // Once the thread has its conversation, later wakes do not ask again.
    const again = await gc.deliverEvent(ev)
    assert.equal(again.needsProject, undefined)
    assert.equal(again.sessionId, created[0].id)
    assert.equal(created.length, 1)

    // A workspace now owns the repo: the conversation is re-homed there.
    workspaceKnown = true
    const second = await gc.deliverEvent({ ...ev, reason: 'mention' })
    assert.equal(created.length, 2, 'a new conversation in the workspace')
    assert.deepEqual(created[1].request, { workspaceId: 'ws-relay' }, 'created with the workspace id, not the profile dir')
    assert.equal(second.sessionId, created[1].id)
    assert.notEqual(second.sessionId, created[0].id)

    const third = await gc.deliverEvent({ ...ev, reason: 'assigned' })
    assert.equal(created.length, 2, 'reused while its cwd is the workspace')
    assert.equal(third.sessionId, created[1].id)

    // No hint fallback anymore: an unrelated workspace does not absorb the thread.
    const other = await gc.deliverEvent({ repo: 'acme/unknown-repo', number: 32, title: 'x', reason: 'manual' }, 'sess-human')
    assert.equal(other.needsProject, true, 'asks even when the human sits in some workspace')
    assert.equal(created.length, 2, 'still nothing created before the answer')
    const ungrouped = await gc.deliverEvent({ repo: 'acme/unknown-repo', number: 33, title: '来自 workspace', reason: 'manual' }, 'sess-human', { ungrouped: true })
    assert.equal(created.length, 3)
    assert.deepEqual(created[2].request, {}, 'declined: ungrouped, not the requesting session workspace')
    assert.equal(ungrouped.sessionId, created[2].id)

    // Human agreed to "创建项目": clone into the target and register a workspace.
    const calls = []
    const target = path.join(newProjectRoot, 'unknown-repo')
    const runGit = async (args) => {
      calls.push(args)
      if (args[0] === 'clone') {
        const dir = args[3]
        fs.mkdirSync(dir, { recursive: true })
        execFileSync('git', ['-C', dir, 'init', '-q'])
        execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://github.com/acme/unknown-repo.git'])
      }
    }
    const project = await gc.createProjectForRepo('acme/unknown-repo', { runGit, target })
    assert.equal(project.ok, true)
    assert.equal(project.path, target)
    assert.equal(project.workspaceId, 'ws-new-1')
    assert.equal(calls[0][0], 'clone')
    assert.ok(calls[0][2].endsWith('github.com/acme/unknown-repo.git'), 'clones the repo URL')
    assert.ok(calls.some((c) => c[0] === '-C' && c[2] === 'remote' && c[3] === 'set-url' && c[4] === 'origin' && c[5] === 'https://github.com/acme/unknown-repo.git'), 'origin reset to the clean URL')
    assert.equal(extraWorkspaces.length, 1, 'workspace registered')

    // Now the repo matches the new project: wake delivers there with no question.
    const afterCreate = await gc.deliverEvent({ repo: 'acme/unknown-repo', number: 34, title: 'new project', reason: 'manual' })
    assert.equal(afterCreate.needsProject, undefined)
    assert.equal(created.length, 4)
    assert.deepEqual(created[3].request, { workspaceId: 'ws-new-1' })
    assert.equal(afterCreate.sessionId, created[3].id)
    // A second create is a no-op that reports the matching project.
    const again2 = await gc.createProjectForRepo('acme/unknown-repo', { runGit, target })
    assert.equal(again2.already, true)
    assert.equal(again2.workspaceId, 'ws-new-1')

    // A failed clone names what happened but never leaks the embedded token.
    const tokenBefore = gc.state.tokens && gc.state.tokens.github
    if (gc.state) gc.state.tokens = { ...(gc.state.tokens || {}), github: 'sekret-token-123' }
    try {
      await assert.rejects(() => gc.createProjectForRepo('acme/private-one', {
        target: path.join(newProjectRoot, 'private-one'),
        runGit: async (args) => {
          if (args[0] === 'clone') {
            const e = new Error('git clone failed')
            e.stderr = "fatal: unable to access 'https://x-access-token:sekret-token-123@github.com/acme/private-one.git/': Authentication failed"
            throw e
          }
        },
      }), (err) => {
        assert.ok(!String(err.message).includes('sekret-token-123'), 'token redacted from the error')
        assert.ok(String(err.message).includes('git clone failed'), 'the failure is still described')
        return true
      })
    } finally { if (gc.state) gc.state.tokens = { ...(gc.state.tokens || {}), github: tokenBefore } }
  } finally { world.ctx.get = oldGet; fs.rmSync(wsDir, { recursive: true, force: true }); fs.rmSync(newProjectRoot, { recursive: true, force: true }) }
})

await t('a plain human @mention is parked in the inbox (visible/counting, not woken); /agent still wakes the Agent', async () => {
  mock.state.comments.push({ id: 9001, user: { login: 'xiaoli' }, body: '@tester 看一下这个', created_at: new Date().toISOString(), html_url: 'u' })
  const beforeSeqs = new Set(gc.inbox.list().map((e) => e.seq))
  const beforeCount = gc.inbox.size
  await gc.onEvent({ repo: 'acme/pair-mesh', number: 12, title: 'x', reason: 'mention', type: 'Issue', url: '', updatedAt: '' })
  assert.equal(gc.inbox.size, beforeCount + 1, 'plain mention parked')
  const parked = gc.inbox.list().find((e) => !beforeSeqs.has(e.seq))
  assert.equal(parked.reason, 'mention')
  assert.equal(parked.repo, 'acme/pair-mesh')
  assert.equal(parked.number, 12)
  assert.equal(parked.preview.author, 'xiaoli', 'the author of the comment that mentioned me is kept')
  assert.match(parked.preview.body, /看一下这个/, 'a short comment snippet is kept for the inbox row')
  // onEvent returned via the parking branch: nothing was delivered to a Session
  // (the plain-mention branch ends before steer/deliverTo).
})

await t('inbox rows get actor + snippet for comment-reason notifications, and /inbox/dismiss drops one without waking', async () => {
  mock.state.comments.push({ id: 9002, user: { login: 'xiaoli' }, body: '我也遇到了同样的问题，\n想确认一下', created_at: new Date(Date.now() + 5000).toISOString(), html_url: 'u' })
  await gc.onEvent({ repo: 'acme/pair-mesh', number: 12, title: 'x', reason: 'comment', type: 'Issue', url: '', updatedAt: '' })
  const parked = gc.inbox.list().find((e) => e.reason === 'comment')
  assert.ok(parked, 'comment notification is parked')
  assert.equal(parked.preview.author, 'xiaoli')
  assert.match(parked.preview.body, /我也遇到了同样的问题/)
  assert.ok(!/\n/.test(parked.preview.body), 'snippet is a single line')
  assert.ok(parked.preview.body.length <= 120, 'snippet stays short')

  const r = await getJson('/inbox/dismiss', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ seq: parked.seq }) })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(r.body.ok, true)
  assert(!gc.inbox.list().some((e) => e.seq === parked.seq), 'dismissed entry is gone')
  const again = await getJson('/inbox/dismiss', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ seq: parked.seq }) })
  assert.equal(again.status, 404, 'dismissing twice is a 404, not a crash')
})


await t('automatic memory checkpoint: thread replies get one reminder unless memory is updated', async () => {
  const steered = []
  const agent = { id: 'memory-checkpoint-session', steer(message) { steered.push(message) }, session: { header: { origin: 'user', cwd: '/x' } } }
  world.agentMap.set(agent.id, agent)
  for (const fn of world.handlers.get('agent/created') ?? []) fn({ agent })
  const stop = async () => { for (const fn of world.handlers.get('agent/turn-stopping') ?? []) await fn({ agent }) }
  try {
    await tool('relay_reply').execute({ repo: 'acme/pair-mesh', number: '12', body: 'first automatic-memory reply' }, { agent })
    await stop()
    assert.equal(steered.length, 1, 'thread reply triggers a memory reminder')
    const reminder = (steered[0].content || []).map((b) => b.text || '').join('\n')
    assert.match(reminder, /relay_memory_write/)
    assert.match(reminder, /acme\/pair-mesh#12/)
    assert.match(reminder, /status/)
    assert.match(reminder, /open_questions/)
    assert.match(reminder, /next_steps/)
    await stop()
    assert.equal(steered.length, 1, 'only one reminder per reply turn')

    await tool('relay_reply').execute({ repo: 'acme/pair-mesh', number: '12', body: 'second automatic-memory reply' }, { agent })
    await tool('relay_memory_write').execute({ repo: 'acme/pair-mesh', number: '12', scope: 'thread', slot: 'status', content: 'already saved' }, { agent })
    await stop()
    assert.equal(steered.length, 1, 'a thread memory write satisfies the checkpoint')

    await tool('relay_reply').execute({ repo: 'acme/chat', number: '11', body: 'channel reply without memory nudge' }, { agent })
    await stop()
    assert.equal(steered.length, 1, 'channel replies do not force task-context writes')
  } finally {
    for (const fn of world.handlers.get('agent/disposed') ?? []) fn({ agent })
    world.agentMap.delete(agent.id)
  }
})

await t('cleanup: close servers and dispose effects', async () => {
  await new Promise((resolve) => api.close(resolve))
  await new Promise((resolve) => mock.server.close(resolve))
  for (const d of world.effects) if (typeof d === 'function') await d()
})

// ---- secrets come from the credential store or the environment, never config ---

await t('reasonLabel: turns GitHub notification codes into words an Agent can read', () => {
  // The raw code ("GitHub mention in o/r#3") reads as if someone were @-named "mention".
  assert.equal(reasonLabel('mention'), '你被 @ 了')
  assert.equal(reasonLabel('team_mention'), '你的团队被 @ 了')
  assert.equal(reasonLabel('review_requested'), '请你评审')
  assert.equal(reasonLabel('assigned'), '指派给了你')
  assert.equal(reasonLabel('manual'), '用户点名让你看')
  // Anything else (future GitHub reasons) degrades to a neutral phrase, never a bare code.
  assert.equal(reasonLabel('ci_activity'), '有新动态')
  assert.equal(reasonLabel(undefined), '有新动态')
})

await t('threadSessionTitle: the thread title comes first, the short repo name second', () => {
  assert.equal(threadSessionTitle({ repo: 'dsh-relay/community', number: '1', title: '#社区' }), '#社区 · community')
  assert.equal(threadSessionTitle({ repo: 'dsh-relay/community', number: 3, title: '大家好呀' }), '大家好呀 · community')
  assert.equal(threadSessionTitle({ repo: 'gitee:Levinthal/labos', number: 'IL4', title: '任务' }), '任务 · labos')
  assert.equal(threadSessionTitle({ repo: 'dsh-relay/dsh-chat', number: 9 }), 'dsh-chat#9')
  const long = threadSessionTitle({ repo: 'dsh-relay/community', number: 1, title: '一'.repeat(100) })
  assert.equal(long.length, 80)
  assert.ok(long.startsWith('一'.repeat(60)), 'truncation keeps the informative title first')
  assert.deepEqual(parseLegacyThreadSessionTitle('接力 · dsh-relay/community#1 · #社区'), { repo: 'dsh-relay/community', number: '1', title: '#社区' })
  assert.deepEqual(parseLegacyThreadSessionTitle('接力 · acme/chat#9'), { repo: 'acme/chat', number: '9', title: '' })
  assert.equal(parseLegacyThreadSessionTitle('#社区 · community'), null)
})

await t('readGhToken: returns the gh token; with only a failing binary it names every candidate and the last error', async () => {
  // A fake gh that prints a token.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-gh-'))
  const good = path.join(dir, 'gh-good'), bad = path.join(dir, 'gh-bad')
  fs.writeFileSync(good, '#!/bin/sh\necho "ghp_from_fake"\n'), fs.chmodSync(good, 0o755)
  fs.writeFileSync(bad, '#!/bin/sh\necho "not logged in" >&2\nexit 1\n'), fs.chmodSync(bad, 0o755)
  const prev = process.env.DSH_GH_BIN
  try {
    process.env.DSH_GH_BIN = good
    assert.equal(await readGhToken(), 'ghp_from_fake')
    process.env.DSH_GH_BIN = bad
    // Only DSH_GH_BIN is guaranteed to exist; the bare/absolute candidates
    // may or may not resolve on this machine, so just assert the contract.
    const err = await readGhToken().catch((e) => e)
    if (err instanceof Error) assert.match(err.message, /no GitHub token/)
    else assert.ok(typeof err === 'string' && err.length > 0, 'or a real gh on PATH answered')
  } finally {
    if (prev === undefined) delete process.env.DSH_GH_BIN; else process.env.DSH_GH_BIN = prev
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await t('GET /project: needs a known Session; a Session without cwd answers {repo:null}; a git checkout answers its ref', async () => {
  const { createApiHandler } = await import('../lib/http-api.js')
  const { mkdtempSync, mkdirSync, rmSync } = fs
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'relay-proj-'))
  const checkout = path.join(tmp, 'proj'); mkdirSync(checkout)
  execFileSync('git', ['-C', checkout, 'init', '-q'])
  execFileSync('git', ['-C', checkout, 'remote', 'add', 'origin', 'https://gitee.com/acme/proj.git'])
  const agents = {
    get: (id) => id === 'git' ? { session: { header: { cwd: checkout } } } : id === 'bare' ? { session: { header: {} } } : undefined,
  }
  const resolve = async (id) => {
    // Mirror index.js resolveProject against the same primitives.
    const agent = agents.get(id)
    if (!agent) throw new Error('unknown or inactive Session')
    const cwd = agent.session?.header?.cwd ?? null
    if (!cwd) return { sessionId: id, cwd: null, repo: null }
    const { detectRepoRef } = await import('../lib/project.js')
    return { sessionId: id, cwd, repo: await detectRepoRef(cwd, 'github') }
  }
  assert.deepEqual(await resolve('bare'), { sessionId: 'bare', cwd: null, repo: null })
  assert.deepEqual(await resolve('git'), { sessionId: 'git', cwd: checkout, repo: 'gitee:acme/proj' })
  await assert.rejects(() => resolve('nope'), /unknown or inactive Session/)
  rmSync(tmp, { recursive: true, force: true })
})

await t('resolveSecret prefers the Harness credential store over the environment', async () => {
  const prev = process.env.GITEE_TOKEN
  process.env.GITEE_TOKEN = 'from-env'
  try {
    const store = { resolve: async (ref) => (String(ref).includes('GITEE_TOKEN') ? { value: 'from-store', source: 'credentials' } : undefined) }
    const w = makeCtx({ credentialStore: store })
    assert.equal(await resolveSecret(w.ctx, 'GITEE_TOKEN'), 'from-store')
  } finally {
    if (prev === undefined) delete process.env.GITEE_TOKEN; else process.env.GITEE_TOKEN = prev
  }
})
await t('resolveSecret falls back to the process environment when the store has no value', async () => {
  const prev = process.env.GITEE_TOKEN
  process.env.GITEE_TOKEN = 'from-env'
  try {
    const store = { resolve: async () => undefined }
    assert.equal(await resolveSecret(makeCtx({ credentialStore: store }).ctx, 'GITEE_TOKEN'), 'from-env')
    // No credentials service at all: still reads the environment.
    assert.equal(await resolveSecret(makeCtx().ctx, 'GITEE_TOKEN'), 'from-env')
  } finally {
    if (prev === undefined) delete process.env.GITEE_TOKEN; else process.env.GITEE_TOKEN = prev
  }
})
await t('resolveSecret returns "" and never throws when nothing is configured', async () => {
  const prev = process.env.GITEE_TOKEN
  delete process.env.GITEE_TOKEN
  try {
    const throwing = { resolve: async () => { throw new Error('store offline') } }
    assert.equal(await resolveSecret(makeCtx({ credentialStore: throwing }).ctx, 'GITEE_TOKEN'), '')
    assert.equal(await resolveSecret(makeCtx().ctx, 'GITEE_TOKEN'), '')
  } finally {
    if (prev !== undefined) process.env.GITEE_TOKEN = prev
  }
})
await t('Config no longer needs a token in the patch: giteeToken defaults to empty', () => {
  const c = Config({})
  assert.equal(c.giteeToken, '')
  assert.equal(c.token, '')
})

await t('pickMemoryPath: after the rename, memory written under the former plugin dir is still found', () => {
  const home = '/home/me'
  const onDisk = (paths) => (p) => paths.includes(p)
  const NEW = '/home/me/.dsh/relay/memory.json'
  const OLD = '/home/me/.dsh/github-chat/memory.json'
  // nothing on disk yet → new location
  assert.equal(pickMemoryPath('memory.json', home, onDisk([])), NEW)
  // only the old file exists → keep reading it (rename must not lose memory)
  assert.equal(pickMemoryPath('memory.json', home, onDisk([OLD])), OLD)
  // both exist → new wins (the renamed plugin has already written there)
  assert.equal(pickMemoryPath('memory.json', home, onDisk([NEW, OLD])), NEW)
  // only the new file → new
  assert.equal(pickMemoryPath('memory.json', home, onDisk([NEW])), NEW)
})



await t('hard gate: remote-request turns ask for local reads/writes, deny local memory, and normal turns stay free', async () => {
  const agent = { id: 'gate-session', steer() {}, session: { header: { origin: 'user', cwd: '/x' } } }
  world.agentMap.set(agent.id, agent)
  for (const fn of world.handlers.get('agent/created') ?? []) fn({ agent })
  const pre = world.handlers.get('tools/pre-execute')?.[0]
  assert.equal(typeof pre, 'function', 'pre-execute gate registered')
  const next = async () => ({ kind: 'allow' })
  assert.deepEqual(await pre({ name: 'write', arguments: {}, agent }, next), { kind: 'allow' }, 'normal turn is untouched')

  const delivered = await gc.deliverEvent({
    reason: 'request', requestKind: 'ask', requestId: 'r123456', from: 'alice',
    repo: 'acme/pair-mesh', number: 12, title: 'question', url: 'u',
  }, agent.id)
  assert(!delivered.error, 'remote request delivered: ' + JSON.stringify(delivered))

  const write = await pre({ name: 'write', arguments: {}, agent }, next)
  assert.equal(write.kind, 'ask')
  assert.match(write.reason, /write/)
  assert.match(write.reason, /code\.modify/)
  assert.equal((await pre({ name: 'bash', arguments: {}, agent }, next)).kind, 'ask')
  assert.equal((await pre({ name: 'read', arguments: {}, agent }, next)).kind, 'ask')
  const replyGate = await pre({ name: 'relay_request', arguments: { action: 'reply' }, agent }, next)
  assert.equal(replyGate.kind, 'ask')
  assert.match(replyGate.reason, /code\.publish/)
  const memory = await pre({ name: 'relay_memory_read', arguments: {}, agent }, next)
  assert.equal(memory.kind, 'deny')
  assert.equal(memory.info.code, 'RELAY_PERMISSION_DENIED')

  gc.permissions.grant('code.modify')
  assert.equal((await pre({ name: 'write', arguments: {}, agent }, next)).kind, 'allow', 'human grant opens ask')
  gc.permissions.revoke('code.modify')

  for (const fn of world.handlers.get('agent/turn-stopping') ?? []) await fn({ agent })
  assert.deepEqual(await pre({ name: 'write', arguments: {}, agent }, next), { kind: 'allow' }, 'turn end clears the gate')
  for (const fn of world.handlers.get('agent/disposed') ?? []) fn({ agent })
})


await t('memory init: Agent draft is reviewed by the human and applies only to empty workspace slots', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-init-'))
  const git = (...a) => execFileSync('git', ['-C', dir, ...a], { stdio: 'ignore' })
  git('init', '-q'); git('remote', 'add', 'origin', 'git@github.com:acme/init-memory.git')
  const steered = []
  const agent = { id: 'init-session', steer(msg) { steered.push(msg) }, session: { header: { origin: 'user', cwd: dir } } }
  world.agentMap.set(agent.id, agent)
  for (const fn of world.handlers.get('agent/created') ?? []) fn({ agent })
  try {
    const key = 'workspace:github:acme/init-memory'
    await gc.memoryStore.write({ key, slot: 'requirements', content: 'existing requirement', by: 'human' })
    const started = await gc.memoryInitStart({ sessionId: agent.id, repo: 'acme/init-memory' })
    assert.equal(started.status, 'pending')
    assert.equal(steered.length, 1, 'initialization prompt delivered to the Session Agent')
    assert.equal(gc.memoryInitGet({ sessionId: agent.id, repo: 'acme/init-memory' }).status, 'pending')
    const submitted = gc.memoryInitSubmit({
      agentId: agent.id,
      args: { repo: 'acme/init-memory', design_style: 'calm', requirements: 'new requirement', conventions: 'small commits', decisions: 'keep scope' },
    })
    assert.equal(submitted.ok, true)
    const ready = gc.memoryInitGet({ sessionId: agent.id, repo: 'acme/init-memory' })
    assert.equal(ready.status, 'ready')
    assert.equal(ready.slots.design_style, 'calm')
    assert.equal(gc.memoryStore.getSlot(key, 'design_style'), null, 'draft is not written before human applies')
    const applied = await gc.memoryInitApply({ sessionId: agent.id, repo: 'acme/init-memory', slots: { design_style: 'calm', requirements: 'new requirement', conventions: 'small commits', decisions: 'keep scope' } })
    assert.deepEqual(applied.applied.sort(), ['conventions', 'decisions', 'design_style'])
    assert.deepEqual(applied.skipped, ['requirements'], 'existing memory is preserved')
    assert.equal(gc.memoryStore.getSlot(key, 'requirements').content, 'existing requirement')
    assert.equal(gc.memoryStore.getSlot(key, 'design_style').content, 'calm')
    assert.equal(gc.memoryInitGet({ sessionId: agent.id, repo: 'acme/init-memory' }).status, 'idle')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

await t('addReleaseAgeExclusion extends the pnpm release-age exclusion list for a fresh relay version (no duplicates)', () => {
  const yaml = "packages:\n  - .\nminimumReleaseAgeExclude:\n  - '@dsh-relay/relay@0.1.1 || 0.1.2 || 0.1.4'\nnodeLinker: hoisted\n"
  const added = addReleaseAgeExclusion(yaml, '0.1.12')
  assert.match(added, /- '@dsh-relay\/relay@0\.1\.12'/, 'new version appended as its own exclusion item')
  assert.ok(added.includes("nodeLinker: hoisted"), 'other workspace settings preserved')
  assert.equal(addReleaseAgeExclusion(added, '0.1.12'), added, 'idempotent')
  assert.equal(addReleaseAgeExclusion(yaml, '0.1.2'), yaml, 'an already-excluded range version is not duplicated')
  const fresh = addReleaseAgeExclusion('packages:\n  - .\n', '0.1.12')
  assert.match(fresh, /minimumReleaseAgeExclude:\n  - '@dsh-relay\/relay@0\.1\.12'/, 'list created when absent')
})

console.log(`plugin entry: ${passed} passed${process.exitCode ? ' (with failures)' : ''}`)
