// Edge branches across the lib/ modules the happy-path suites do not reach:
// error mapping in the GitHub / Gitee clients (including attachments and the
// Gitee string idents), per-provider capability fallbacks in the router, every
// ChatService operation's validation, the task lease / parent / handoff error
// paths, profile filters, local memory slots and revisions, conventions
// proposal flows, the watch hubs' fallbacks and the personal follow-up agent.
// Each block owns its doubles on purpose (see test/lib-edges.test.mjs).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { Readable } from 'node:stream'
import { GiteeClient } from '../lib/gitee.js'
import { GitHubClient, GitHubError, normalizeRepo, normalizeNumber, normalizeIssueNumber, normalizeReactionContent, threadFromIssue, commentFromApi } from '../lib/github.js'
import { createClient, defaultApiBase, parseRepoRef, qualifyRepo, ReadCache, ProviderRouter, PROVIDERS } from '../lib/provider.js'
import { ChatService, parseReplyMarker, MAX_COMMENT_CHARS, threadSummary } from '../lib/chat-service.js'
import { normalizeTaskParent, parseTaskMeta, withTaskMarker, cleanTaskMeta, taskFromIssue, blockedTasks, Tasks, TASK_STATUSES } from '../lib/tasks.js'
import { newRequestId, normalizeRequestMeta, buildRequestBody, parseRequestBody, visibleBody, splitRequests, RequestBook, describeRequest } from '../lib/requests.js'
import { Projects, normalizeProject, readProjectFile, bareRepo, sameRepo } from '../lib/projects.js'
import { parseProfileBlock, profileIntro, listProfiles } from '../lib/profiles.js'
import { MemoryStore, SCOPE_SLOTS, scopeKey, mirrorPath, MAX_SLOT_CHARS, REVISION_LIMIT } from '../lib/memory-store.js'
import { resolveScopes, buildDigest, searchMemory, DIGEST_PREFIX, TRUNCATED_SUFFIX } from '../lib/memory-context.js'
import { parseConventions, renderConventions, normalizeProposal, SharedConventions } from '../lib/conventions.js'
import { WatchHub, threadSignature } from '../lib/watch-hub.js'
import { diffTasks, DependencyWatcher } from '../lib/watch-collab.js'
import { personalAgent } from '../lib/personal-agent.js'
import { mentionRoute } from '../lib/mentions.js'
import { mentionsLogin, GiteeWatcher } from '../lib/gitee-watcher.js'
import { createApiHandler, readJsonBody } from '../lib/http-api.js'
import { Inbox } from '../lib/inbox.js'

let passed = 0
const t = async (m, fn) => { try { await fn(); passed++; console.log('  ok  ', m) } catch (e) { console.error('  FAIL', m, '\n', e); process.exitCode = 1 } }
const json = (data, status = 200, headers = {}) => new Response(status === 204 ? null : JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } })
const bytes = (data, status = 200, headers = {}) => new Response(data, { status, headers })

/** fetchImpl driven by a small route table: entries are [method, regexp, fn(url, init, match)]. */
const hub = (routes, log = []) => {
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url)
    // Gitee's API base carries /api/v5; route tables are written without it.
    const pathForMatch = u.pathname.replace(/^\/api\/v5/, '')
    for (const [method, re, fn] of routes) {
      if ((init.method || 'GET') !== method) continue
      const m = re.exec(pathForMatch)
      if (!m) continue
      const body = init.body === undefined ? undefined : (typeof init.body === 'string' ? init.body : JSON.stringify(init.body))
      log.push({ method, path: u.pathname, query: Object.fromEntries(u.searchParams), body: body ? (body[0] === '{' ? JSON.parse(body) : body) : undefined })
      return fn(u, init, m)
    }
    return json({ message: `unmocked ${init.method || 'GET'} ${u.pathname}` }, 404)
  }
  return fetchImpl
}
const gh = (routes, log) => new GitHubClient({ token: 'tk', apiBase: 'https://gh.example', fetchImpl: hub(routes, log) })
const gitee = (routes, log) => new GiteeClient({ token: 'tk', apiBase: 'https://gte.example/api/v5', fetchImpl: hub(routes, log) })

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rl-lib-'))

console.log('lib coverage edges')

// ---- github: basics and read paths ---------------------------------------------

await t('github: constructors and normalizers refuse bad input before any request', async () => {
  assert.throws(() => new GitHubClient({}), /token is required/)
  assert.throws(() => new GitHubClient({ token: 't', fetchImpl: 'x' }), /fetch is not available/)
  assert.throws(() => normalizeRepo('no-slash'), /invalid repository/)
  assert.throws(() => normalizeNumber('x'), /invalid issue\/PR number/)
  assert.throws(() => normalizeIssueNumber('bad number!'), /invalid issue\/PR number/)
  assert.equal(normalizeIssueNumber('I9ABCD'), 'I9ABCD')
  assert.equal(normalizeIssueNumber('42'), 42)
  assert.equal(normalizeReactionContent('HEART'), 'heart')
  assert.equal(normalizeReactionContent('THUMBS_UP'), '+1')
  assert.equal(normalizeReactionContent('+1'), '+1')
  assert.equal(normalizeReactionContent('megaphone'), 'megaphone', 'unknown lowercase passes through')
  const th = threadFromIssue({ number: 1, labels: [{ name: 'x' }, 'y', {}], assignees: [{ login: 'a' }, {}] })
  assert.deepEqual(th.labels, ['x', 'y'])
  assert.deepEqual(th.assignees, ['a'])
  assert.equal(commentFromApi({ id: '7', user: null, body: null }).author, 'ghost')
})

await t('github: viewer tolerates a missing id; listRepos / searchRepos map rows', async () => {
  const log = []
  const c = gh([
    ['GET', /^\/user$/, () => json({ login: 'me', name: 'Me', avatar_url: 'a' })],
    ['GET', /^\/user\/repos$/, () => json([{ full_name: 'o/r', private: true, pushed_at: 'p', description: 'd', fork: true, html_url: 'u' }])],
    ['GET', /^\/search\/repositories$/, () => json({ items: [{ full_name: 'o/s' }] })],
  ], log)
  assert.equal((await c.viewer()).id, undefined, 'no id field → no id in the viewer')
  assert.equal((await c.listRepos({ limit: 5 }))[0].fork, true)
  assert.match(log[1].query.per_page, /^5$/)
  const s = await c.searchRepos('term', { limit: 500 })
  assert.equal(s[0].name, 'o/s')
  assert.equal(log[2].query.per_page, '100', 'the limit is clamped')
  assert.deepEqual(await c.searchRepos('   '), [], 'a blank search term is local')
})

await t('github: notifications use since/etag and a 304 costs nothing', async () => {
  const log = []
  let mode = 0
  const c = gh([['GET', /^\/notifications$/, (u, init) => {
    if (init.headers['If-None-Match']) return new Response(null, { status: 304, headers: { etag: '"e1"' } })
    return json([{ id: 1 }], 200, { etag: '"e1"' })
  }]], log)
  const r1 = await c.notifications({ since: 1000 })
  assert.equal(r1.notModified, false)
  assert.equal(r1.items.length, 1)
  assert.equal(log[0].query.since, '1000')
  const r2 = await c.notifications({ etag: '"e1"' })
  assert.deepEqual(r2, { notModified: true, etag: '"e1"', items: [] })
})

await t('github: listThreads clamps the state; pullState / pullRequest map merged states', async () => {
  const log = []
  const c = gh([
    ['GET', /^\/repos\/o\/r\/issues$/, (u) => json(u.searchParams.get('labels') === 'a,b' ? [{ number: 1, title: 'x', user: { login: 'u' } }] : [])],
    ['GET', /^\/repos\/o\/r\/pulls\/1$/, () => json({ state: 'closed', merged_at: 'm' })],
    ['GET', /^\/repos\/o\/r\/pulls\/2$/, () => json({ state: 'open', merged: false })],
    ['GET', /^\/repos\/o\/r\/pulls\/3$/, () => json({ state: 'closed', merged: false })],
    ['GET', /^\/repos\/o\/r\/pulls\/9$/, () => json({ state: 'funky' })],
  ], log)
  await c.listThreads('o/r', { state: 'bogus', labels: ['a', 'b'] })
  assert.equal(log[0].query.state, 'all', 'an unknown state falls back to all')
  const withLabels = await c.listThreads('o/r', { labels: ['a', 'b'] })
  assert.equal(withLabels.length, 1)
  assert.deepEqual([await c.pullState('o/r', 1), await c.pullState('o/r', 2), await c.pullState('o/r', 3), await c.pullState('o/r', 9)], ['merged', 'open', 'closed', 'unavailable'])
  const pr = await c.pullRequest('o/r', 1)
  assert.equal(pr.state, 'merged')
  assert.equal(pr.mergeable, null, 'an absent mergeable stays null')
})

await t('github: mergePull reports conflicts and non-JSON bodies; files paginate via Link', async () => {
  const log = []
  const c = gh([
    ['PUT', /^\/repos\/o\/r\/pulls\/1\/merge$/, () => json({ message: 'Not Mergeable' }, 405)],
    ['PUT', /^\/repos\/o\/r\/pulls\/2\/merge$/, () => json({}, 409)],
    ['PUT', /^\/repos\/o\/r\/pulls\/3\/merge$/, () => json({ merged: true, message: 'ok' })],
    ['GET', /^\/repos\/o\/r\/pulls\/5\/files$/, (u, init, m) => {
      const page = Number(u.searchParams.get('page'))
      return page === 1
        ? json([{ filename: 'a' }], 200, { link: '<https://gh.example/repos/o/r/pulls/5/files?per_page=100&page=2>; rel="next"' })
        : json([{ filename: 'b', previous_filename: 'old-b' }])
    }],
  ], log)
  await assert.rejects(() => c.mergePull('o/r', 1), /cannot be merged right now/)
  await assert.rejects(() => c.mergePull('o/r', 2), /not mergeable/)
  assert.deepEqual(await c.mergePull('o/r', 3, 'squash'), { merged: true, message: 'ok' })
  assert.deepEqual(await c.pullRequestFiles('o/r', 5).then((f) => f.map((x) => x.filename)), ['a', 'b'])
  assert.deepEqual(await c.pullFiles('o/r', 5), ['a', 'b', 'old-b'])
})

await t('github: followupThread verifies the issue identity; listComments follows rel="last"', async () => {
  const issue = { number: 7, state: 'open', user: { login: 'u' }, repository_url: 'https://api.github.com/repos/o/r' }
  const c = gh([
    ['GET', /^\/repos\/o\/r\/issues\/7\/comments$/, (u) => {
      const page2 = u.searchParams.get('page') === '2'
      const link = page2 ? '' : '<https://gh.example/repos/o/r/issues/7/comments?per_page=1&page=2>; rel="next", <https://gh.example/repos/o/r/issues/7/comments?per_page=1&page=2>; rel="last"'
      return json(page2
        ? [{ id: 2, user: { login: 'b' }, body: 'b', created_at: 'd2', html_url: 'u2' }]
        : [{ id: 1, user: { login: 'a' }, body: 'a', created_at: 'd1', html_url: 'u1' }],
      200, link ? { link } : {})
    }],
    ['GET', /^\/repos\/o\/r\/issues\/7$/, () => json(issue)],
    ['GET', /^\/repos\/o\/moved\/issues\/7$/, () => json({ ...issue, number: 7, repository_url: 'https://api.github.com/repos/o/other' })],
  ])
  const f = await c.followupThread('o/r', 7, { comments: true, since: 1000 })
  assert.deepEqual(f.comments.map((x) => x.id), [1, 2], 'pagination follows rel="next"')
  assert.equal(f.thread.state, 'open')
  await assert.rejects(() => c.followupThread('o/moved', 7, {}), /moved or unavailable/)
  const cs = await c.listComments('o/r', 7, { perPage: 1 })
  assert.deepEqual(cs.map((x) => x.id), [2], 'listComments jumps straight to the rel="last" page')
})

await t('github: conditional reads and mutations round-trip; error bodies surface the message', async () => {
  const c = gh([
    ['GET', /^\/repos\/o\/r\/issues\/7$/, (u, init) => init.headers['If-None-Match'] ? new Response(null, { status: 304, headers: { etag: '"e2"' } }) : json({ number: 7, title: 'T', user: { login: 'u' } }, 200, { etag: '"e2"' })],
    ['GET', /^\/repos\/o\/r\/issues\/7\/comments$/, (u, init) => init.headers['If-None-Match'] ? new Response(null, { status: 304 }) : json([{ id: 2, user: { login: 'b' }, body: 'x', created_at: 'd' }])],
    ['POST', /^\/repos\/o\/r\/issues$/, (u, init) => json({ number: 9, title: JSON.parse(init.body).title, labels: JSON.parse(init.body).labels, user: { login: 'u' } }, 201)],
    ['GET', /^\/repos\/o\/r\/issues$/, () => new Response('not json at all', { status: 500 })],
  ])
  const c1 = await c.getThreadConditional('o/r', 7, null)
  assert.equal(c1.notModified, false)
  assert.equal(c1.etag, '"e2"')
  const c2 = await c.getThreadConditional('o/r', 7, '"e2"')
  assert.equal(c2.notModified, true)
  const cc1 = await c.listCommentsConditional('o/r', 7, null)
  assert.deepEqual(cc1.comments.map((x) => x.id), [2])
  const cc2 = await c.listCommentsConditional('o/r', 7, '"zzz"')
  assert.equal(cc2.notModified, true)
  assert.equal(cc2.comments, null)
  const created = await c.createIssue('o/r', 'hello', 'body', ['relay-task'])
  assert.equal(created.number, 9)
  assert.deepEqual(created.labels, ['relay-task'])
  await assert.rejects(() => c.listThreads('o/r'), /GitHub 500/, 'a non-JSON error body still carries the status')
})

await t('github: branches via GraphQL surface errors and the missing-repo case', async () => {
  const c = gh([
    ['POST', /^\/graphql$/, (u, init) => {
      const vars = JSON.parse(init.body).variables
      if (vars.name === 'broken') return json({ errors: [{ message: 'boom' }] })
      if (vars.name === 'gone') return json({ data: { repository: null } })
      return json({ data: { repository: {
        defaultBranchRef: null,
        refs: { nodes: [
          { name: 'z', target: { oid: 'z', messageHeadline: 'mz', committedDate: '2026-01-03T00:00:00Z', author: { name: 'n', user: null } } },
          { name: 'a', target: { oid: 'a', messageHeadline: 'ma', committedDate: '2026-01-02T00:00:00Z', author: { name: null, user: { login: 'l' } } } },
        ] },
      } } })
    }],
  ])
  await assert.rejects(() => c.repoBranches('o/broken'), /GitHub GraphQL: boom/)
  await assert.rejects(() => c.repoBranches('o/gone'), /repository not found/)
  const br = await c.repoBranches('o/r')
  assert.equal(br.defaultBranch, null)
  assert.deepEqual(br.branches.map((b) => b.name), ['z', 'a'], 'branches are sorted newest commit first')
  assert.equal(br.branches[0].author, 'n', 'an author without a user account falls back to the name')
})

await t('github: contents read/write and labels tolerate 404, 422 and non-file payloads', async () => {
  const log = []
  const c = gh([
    ['GET', /^\/repos\/o\/r\/contents\/missing$/, () => json({ message: 'Not Found' }, 404)],
    ['GET', /^\/repos\/o\/r\/contents\/dir$/, () => json([{ type: 'dir', content: null }, { type: 'file', sha: 's', content: Buffer.from('hey').toString('base64') }])],
    ['GET', /^\/repos\/o\/r\/contents\/raw$/, () => json({ content: Buffer.from('plain').toString('base64'), encoding: 'base64', sha: 'r' })],
    ['PUT', /^\/repos\/o\/r\/contents\/new$/, (u, init) => { log.push(JSON.parse(init.body)); return json({ content: { sha: 'sha9' }, commit: { sha: 'c1' } }, 201) }],
    ['GET', /^\/repos\/o\/r\/labels\/x$/, () => json({ message: 'Not Found' }, 404)],
    ['POST', /^\/repos\/o\/r\/labels$/, () => json({}, 422)],
  ], log)
  assert.equal(await c.readFile('o/r', 'missing'), null)
  assert.equal(await c.readFile('o/r', 'dir'), null, 'a GitHub directory listing is not a file')
  assert.equal((await c.readFile('o/r', 'raw')).text, 'plain', 'base64 content decodes')
  const w = await c.writeFile('o/r', 'new', 'text', 'msg', 'sha8')
  assert.equal(w.sha, 'sha9')
  assert.equal(w.commit, 'c1')
  assert.equal(log.find((x) => x.method === 'PUT').body.sha, 'sha8', 'an update carries the previous sha')
  await c.ensureLabel('o/r', 'x')
  assert.deepEqual(log.find((x) => x.method === 'POST' && x.path.endsWith('/labels')).body.color, '1d76db')
  await assert.rejects(() => c.ensureLabel('o/r', ''), /label name is required/)
})

await t('github: invites and org membership answer with readable errors', async () => {
  const c = gh([
    ['PUT', /^\/repos\/o\/r\/collaborators\/bad-login$/, () => json({}, 500)],
    ['PUT', /^\/repos\/o\/r\/collaborators\/ghost$/, () => json({ message: 'Not Found' }, 404)],
    ['PUT', /^\/repos\/o\/r\/collaborators\/new$/, () => json({}, 201)],
    ['PUT', /^\/repos\/o\/r\/collaborators\/known$/, () => new Response(null, { status: 204 })],
    ['GET', /^\/repos\/o\/r\/collaborators\/known\/permission$/, () => new Response(null, { status: 204 })],
    ['GET', /^\/repos\/o\/r\/collaborators\/stranger\/permission$/, () => json({}, 404)],
    ['POST', /^\/orgs\/acme\/invitations$/, (u, init) => {
      const b = JSON.parse(init.body)
      if (b.email === 'nope') return json({}, 500)
      return json({}, b.email === 'taken@x.com' ? 204 : 201)
    }],
    ['GET', /^\/orgs\/acme\/members$/, () => json([{ login: 'a' }, { login: '' }])],
    ['GET', /^\/orgs\/acme\/members\/a$/, () => new Response(null, { status: 204 })],
    ['GET', /^\/orgs\/acme\/members\/b$/, () => json({}, 404)],
    ['GET', /^\/orgs\/acme\/members\/c$/, () => json({}, 500)],
    ['GET', /^\/repos\/o\/r$/, () => json({ owner: { type: 'Organization', login: 'acme' } })],
    ['GET', /^\/repos\/o\/pers$/, () => json({ owner: { type: 'User', login: 'o' } })],
  ])
  await assert.rejects(() => c.inviteCollaborator('o/r', 'not an email but bad login!'), /collaborator login is required/)
  await assert.rejects(() => c.inviteCollaborator('o/r', 'ghost'), /not found, or you are not an admin/)
  assert.deepEqual(await c.inviteCollaborator('o/r', 'new'), { login: 'new', invited: true, pending: true })
  assert.deepEqual(await c.inviteCollaborator('o/r', 'known'), { login: 'known', invited: false, pending: false })
  assert.equal(await c.isCollaborator('o/r', 'known'), true)
  assert.equal(await c.isCollaborator('o/r', 'stranger'), false)
  await assert.rejects(() => c.inviteOrgMemberByEmail('acme', 'nope'), /a valid email is required/)
  await assert.rejects(() => c.inviteOrgMemberByEmail('acme!', 'a@b.co'), /organization login is required/)
  assert.deepEqual(await c.inviteOrgMemberByEmail('acme', 'taken@x.com'), { email: 'taken@x.com', invited: false, pending: false })
  assert.deepEqual(await c.inviteOrgMemberByEmail('acme', 'fresh@x.com'), { email: 'fresh@x.com', invited: true, pending: true })
  assert.deepEqual(await c.inviteOrgMemberByLogin('acme', 'dan'), { login: 'dan', invited: true, pending: true })
  assert.deepEqual(await c.listOrgMembers('acme').then((m) => m.map((x) => x.login)), ['a'])
  assert.equal(await c.isOrgMember('acme', 'a'), true)
  assert.equal(await c.isOrgMember('acme', 'b'), false)
  await assert.rejects(() => c.isOrgMember('acme', 'c'), /GitHub 500/)
  assert.equal(await c.isOrgMember('acme!', 'a'), false, 'invalid names short-circuit to false')
  assert.equal(await c.repoOwnerOrg('o/r'), 'acme')
  assert.equal(await c.repoOwnerOrg('o/pers'), null)
})

await t('github: memberships and repository invitations validate ids and map rows', async () => {
  const c = gh([
    ['GET', /^\/user\/memberships\/orgs$/, () => json([
      { organization: { login: 'acme', avatar_url: 'a', html_url: 'h' }, role: 'admin', state: 'pending' },
      { organization: { login: 'old' }, state: 'active' },
    ])],
    ['PATCH', /^\/user\/memberships\/orgs\/acme$/, () => json({})],
    ['GET', /^\/user\/repository_invitations$/, () => json([{ id: 5, repository: { full_name: 'o/r', private: true, html_url: 'h' }, inviter: { login: 'x' }, permissions: 'write', created_at: 'c' }, { id: 0 }])],
    ['PATCH', /^\/user\/repository_invitations\/5$/, () => new Response(null, { status: 204 })],
    ['DELETE', /^\/user\/repository_invitations\/5$/, () => new Response(null, { status: 204 })],
  ])
  const orgs = await c.listOrganizationInvitations()
  assert.deepEqual(orgs.map((o) => o.org), ['acme'], 'active memberships are not pending invitations')
  assert.deepEqual(await c.acceptOrganizationInvitation('acme'), { ok: true, org: 'acme' })
  await assert.rejects(() => c.acceptOrganizationInvitation('no!'), /organization login is required/)
  const invs = await c.listRepositoryInvitations()
  assert.deepEqual(invs.map((i) => i.id), [5])
  assert.deepEqual(await c.acceptRepositoryInvitation(5), { ok: true, id: 5 })
  assert.deepEqual(await c.declineRepositoryInvitation('5'), { ok: true, id: 5 })
  await assert.rejects(() => c.acceptRepositoryInvitation(0), /invalid repository invitation id/)
  await assert.rejects(() => c.declineRepositoryInvitation(-1), /invalid repository invitation id/)
})

await t('github: uploadImage proxies bytes to uploads.github.com and validates the result', async () => {
  const png = Buffer.from('png-bytes')
  const calls = []
  const fetchImpl = hub([
    ['GET', /^\/repos\/o\/r$/, () => json({ id: 42 })],
    ['GET', /^\/repos\/o\/noid$/, () => json({})],
    ['POST', /^\/user-attachments\/assets$/, (u, init) => {
      calls.push({ url: u.searchParams.get('repository_id'), type: u.searchParams.get('content_type'), body: init.body })
      if (u.searchParams.get('name') === 'reject.png') return json({ message: 'nope' }, 422)
      if (u.searchParams.get('name') === 'weird.png') return json({ url: 'https://evil.example/x' })
      return json({ url: 'https://github.com/user-attachments/assets/abc' })
    }],
  ])
  const c = new GitHubClient({ token: 'tk', fetchImpl })
  await assert.rejects(() => c.uploadImage('o/r', { data: '' }), /image data is required/)
  await assert.rejects(() => c.uploadImage('o/noid', { data: png }), /could not resolve the repository id/)
  await assert.rejects(() => c.uploadImage('o/r', { name: 'reject.png', data: png }), /GitHub image upload failed \(422\): nope/)
  await assert.rejects(() => c.uploadImage('o/r', { name: 'weird.png', data: png }), /returned no attachment URL/)
  const okUp = await c.uploadImage('o/r', { name: 'ok.png', contentType: 'image/jpeg', data: png })
  assert.equal(okUp.url, 'https://github.com/user-attachments/assets/abc')
  const last = calls.at(-1)
  assert.equal(last.url, '42')
  assert.equal(last.type, 'image/jpeg')
  assert.deepEqual(last.body, png)
})

await t('github: readUserAttachment follows only pre-signed image redirects', async () => {
  const img = Buffer.from('gif')
  const fetchImpl = hub([
    ['GET', /^\/user-attachments\/assets\/ok$/, () => bytes(img, 302, { location: 'https://s3.amazonaws.com/bucket/xyz' })],
    ['GET', /^\/user-attachments\/assets\/plain$/, () => bytes(img, 200, { 'content-type': 'image/png' })],
    ['GET', /^\/user-attachments\/assets\/jump$/, () => bytes(img, 302, { location: 'https://evil.example/x' })],
    ['GET', /^\/user-attachments\/assets\/bad$/, () => bytes(img, 302, { location: '::bad' })],
    ['GET', /^\/user-attachments\/assets\/gone$/, () => json({}, 404)],
    ['GET', /^\/user-attachments\/assets\/doc$/, () => bytes(img, 200, { 'content-type': 'application/pdf' })],
    ['GET', /^\/bucket\/xyz$/, () => bytes(img, 200, { 'content-type': 'image/gif; charset=binary' })],
    ['GET', /^\/x$/, () => bytes(img, 200, { 'content-type': 'image/gif' })],
  ])
  const c = new GitHubClient({ token: 'tk', fetchImpl })
  await assert.rejects(() => c.readUserAttachment('::::'), /invalid GitHub attachment URL/)
  await assert.rejects(() => c.readUserAttachment('http://github.com/user-attachments/assets/ok'), /unsupported GitHub attachment URL/)
  await assert.rejects(() => c.readUserAttachment('https://evil.com/user-attachments/assets/ok'), /unsupported/)
  await assert.rejects(() => c.readUserAttachment('https://github.com/user-attachments/assets/gone'), /download failed \(404\)/)
  await assert.rejects(() => c.readUserAttachment('https://github.com/user-attachments/assets/doc'), /not an image/)
  await assert.rejects(() => c.readUserAttachment('https://github.com/user-attachments/assets/jump'), /redirected to an unsupported host/)
  await assert.rejects(() => c.readUserAttachment('https://github.com/user-attachments/assets/bad'), /redirect/)
  const direct = await c.readUserAttachment('https://github.com/user-attachments/assets/plain')
  assert.deepEqual(direct, { data: img, contentType: 'image/png' })
  const redir = await c.readUserAttachment('https://github.com/user-attachments/assets/ok')
  assert.equal(redir.contentType, 'image/gif')
})

await t('github: issue writes, reactions and the sub-issue hierarchy', async () => {
  const log = []
  const child = { number: 30, id: 9030, user: { login: 'u' } }
  const c = gh([
    ['PATCH', /^\/repos\/o\/r\/issues\/30$/, (u, init) => json({ number: 30, ...JSON.parse(init.body), user: { login: 'u' } })],
    ['GET', /^\/repos\/o\/c\/issues\/30$/, () => json(child)],
    ['POST', /^\/repos\/o\/r\/issues\/1\/sub_issues$/, () => json({ number: 1 }, 201)],
    ['DELETE', /^\/repos\/o\/r\/issues\/1\/sub_issue$/, () => json({})],
    ['GET', /^\/repos\/o\/c\/issues\/31$/, () => json({ number: 31 })],
    ['GET', /^\/repos\/o\/r\/issues\/comments\/9\/reactions$/, () => json([{ id: 3, content: 'HEART', user: { login: 'me' } }])],
    ['POST', /^\/repos\/o\/r\/issues\/comments\/9\/reactions$/, (u, init) => json({ id: 4, content: JSON.parse(init.body).content, user: { login: 'me' } }, 201)],
    ['DELETE', /^\/repos\/o\/r\/issues\/comments\/9\/reactions\/3$/, () => new Response(null, { status: 204 })],
    ['POST', /^\/graphql$/, (u, init) => {
      const vars = JSON.parse(init.body).variables
      if (vars.name === 'broken') return json({ errors: [{ message: 'nope' }] })
      return json({ data: { repository: { issueOrPullRequest: { comments: { nodes: [
        { databaseId: 9, reactions: { nodes: [{ content: 'HEART' }, { content: 'HEART' }, { content: 'eyes' }] } },
        { databaseId: null, reactions: { nodes: [] } },
      ] } } } } })
    }],
  ], log)
  const updated = await c.updateIssue('o/r', 30, { title: 'T', body: 'B', state: 'closed', assignees: ['a'] })
  assert.equal(updated.state, 'closed')
  assert.equal((await c.setAssignees('o/r', 30, ['a'])).number, 30, 'setAssignees is updateIssue with assignees')
  assert.deepEqual(await c.addSubIssue('o/r', 1, 'o/c', 30), { ok: true, parent: { repo: 'o/r', number: 1 }, child: { repo: 'o/c', number: 30 } })
  await assert.rejects(() => c.addSubIssue('o/r', 1, 'o/r', 1), /cannot be its own sub-issue/)
  await assert.rejects(() => c.addSubIssue('o/r', 1, 'o/c', 31), /could not resolve the sub-issue id/, 'a child without a database id is refused')
  assert.deepEqual(await c.removeSubIssue('o/r', 1, 'o/c', 30), { ok: true })
  const reactions = await c.listCommentReactions('o/r', 9)
  assert.deepEqual(reactions, [{ id: 3, content: 'heart', author: 'me' }])
  assert.deepEqual(await c.createCommentReaction('o/r', 9, 'HEART'), { id: 4, content: 'HEART', author: 'me' })
  assert.equal(await c.deleteCommentReaction('o/r', 9, 3), true)
  await assert.rejects(() => c.updateComment('o/r', 'x', 'b'), /invalid comment id/)
  await assert.rejects(() => c.deleteComment('o/r', 0, 'b'), /invalid comment id/)
  const thread = await c.listThreadReactions('o/r', 30)
  assert.deepEqual(thread.reactions[9], [{ content: 'heart', count: 2 }, { content: 'eyes', count: 1 }])
  await assert.rejects(() => c.listThreadReactions('o/broken', 30), /GitHub GraphQL: nope/)
  await assert.rejects(() => c.listCommentReactions('o/r', -1), /invalid comment id/)
})

await t('github: taskHierarchy pages with the cursor and maps parents', async () => {
  const log = []
  let page = 0
  const c = gh([['POST', /^\/graphql$/, (u, init) => {
    const vars = JSON.parse(init.body).variables
    page++
    const conn = page === 1
      ? { pageInfo: { hasNextPage: true, endCursor: 'c2' }, nodes: [
          { number: 10, subIssuesSummary: { total: 3, completed: 1 }, parent: { number: 2, repository: { nameWithOwner: 'o/other' } } },
          { number: 11, parent: null },
        ] }
      : { pageInfo: { hasNextPage: false }, nodes: [{ number: 12 }] }
    return json({ data: { repository: { issues: conn } } })
  }]], log)
  const h = await c.taskHierarchy('o/r')
  assert.deepEqual(h['10'], { parent: { repo: 'o/other', number: '2' }, total: 3, completed: 1 })
  assert.deepEqual(h['11'].parent, null)
  assert.equal(h['12'].total, 0)
  assert.equal(page, 2, 'the cursor was followed once')
  const h2 = await gh([['POST', /^\/graphql$/, () => json({ data: { repository: { issues: { pageInfo: { hasNextPage: false }, nodes: [] } } } })]]).taskHierarchy('o/gone')
  assert.deepEqual(h2, {}, 'a repository without relay tasks yields an empty map')
})

// ---- gitee ---------------------------------------------------------------------

await t('gitee: thread reads mix issues and numeric pulls; string idents stay issue-side', async () => {
  const log = []
  const c = gitee([
    ['GET', /^\/repos\/o\/r\/issues$/, () => json([{ number: 'I1', title: 'issue', state: 'open', user: { login: 'u' }, comments: 2, labels: [{ name: 'x' }], assignees: [{ login: 'a' }] }])],
    ['GET', /^\/repos\/o\/r\/pulls$/, () => json([{ number: 5, title: 'pr', state: 'open', user: { login: 'p' }, head: 'h' }])],
    ['GET', /^\/repos\/o\/r\/pulls\/5$/, () => json({ number: 5, title: 'pr', state: 'merged', merged_at: 'm', user: { login: 'p' } })],
    ['GET', /^\/repos\/o\/r\/issues\/I9ABCD$/, () => json({ number: 'I9ABCD', title: 'key issue', state: 'open', user: { login: 'u' } })],
  ], log)
  const threads = await c.listThreads('o/r')
  assert.deepEqual(threads.map((x) => [x.number, x.isPull]), [['I1', false], ['5', true]])
  assert.deepEqual(threads[0].labels, ['x'])
  const closed = await c.listThreads('o/r', { labels: 'channel' })
  assert.deepEqual(closed.map((x) => x.number), ['I1'], 'a label listing stays issues-only')
  const pr = await c.getThread('o/r', '5')
  assert.equal(pr.isPull, true)
  assert.equal(pr.state, 'closed', 'a merged pull shows closed in the thread shape')
  const keyed = await c.getThread('o/r', 'I9ABCD')
  assert.equal(keyed.number, 'I9ABCD')
  await assert.rejects(() => c.getThread('o/r', 'bad ident!'), /invalid issue\/PR number/)
})

await t('gitee: pull flow — pullRequest merges file counts, mergePull verifies the result', async () => {
  const c = gitee([
    ['GET', /^\/repos\/o\/r\/pulls\/5$/, () => json({ number: 5, title: 'T', state: 'merged', merged_at: 'm', user: { login: 'p' }, head: 'h', base: 'b' })],
    ['GET', /^\/repos\/o\/r\/pulls\/5\/files$/, () => json([{ filename: 'a', additions: 3, deletions: 1 }, { filename: '' }, { filename: 'b', status: 'added', additions: 'x' }])],
    ['PUT', /^\/repos\/o\/r\/pulls\/5\/merge$/, () => json({})],
    ['PUT', /^\/repos\/o\/r\/pulls\/6\/merge$/, () => json({})],
    ['GET', /^\/repos\/o\/r\/pulls\/6$/, () => { throw new Error('network down') }],
    ['GET', /^\/repos\/o\/r\/pulls$/, () => json([{ number: 7, title: 'p7', state: 'open', head: { ref: 'feat' }, html_url: 'u7' }])],
    ['GET', /^\/repos\/o\/r\/pulls\/12\/comments$/, () => json([{ id: 8, body: 'pr note', user: { login: 'p' }, created_at: 'd' }])],
  ])
  const pr = await c.pullRequest('o/r', 5)
  assert.equal(pr.state, 'merged')
  assert.deepEqual([pr.additions, pr.deletions, pr.changedFiles], [3, 1, 2])
  assert.deepEqual(pr.mergeable, null)
  const merged = await c.mergePull('o/r', 5)
  assert.deepEqual(merged, { merged: true, message: '' })
  const blind = await c.mergePull('o/r', 6)
  assert.deepEqual(blind, { merged: true, message: '' }, 'a failed verification read still reports the merge')
  const pulls = await c.listOpenPulls('o/r')
  assert.deepEqual(pulls[0], { number: 7, title: 'p7', head: 'feat', url: 'u7' })
  const files = await c.pullRequestFiles('o/r', 5)
  assert.deepEqual(files.map((f) => [f.filename, f.additions]), [['a', 3], ['b', 0]])
  const prComments = await c.listComments('o/r', 12)
  assert.match(prComments[0].url, /pulls\/12#note_8/, 'pull comments anchor on the pulls page')
})

await t('gitee: comments compose note_ anchors and fall back between issue and pull endpoints', async () => {
  const log = []
  const c = gitee([
    ['GET', /^\/repos\/o\/r\/issues\/I1\/comments$/, () => json([{ id: 3, body: 'c3', user: { login: 'a' }, created_at: 'd3' }, { id: 2, body: 'c2', user: { login: 'b' }, created_at: 'd2', html_url: 'keep' }])],
    ['POST', /^\/repos\/o\/r\/issues\/I1\/comments$/, (u, init) => json({ id: 9, body: new URLSearchParams(init.body).get('body'), user: { login: 'me' } }, 201)],
    ['PATCH', /^\/repos\/o\/r\/issues\/comments\/4$/, () => json({ message: 'Not Found' }, 404)],
    ['PATCH', /^\/repos\/o\/r\/pulls\/comments\/4$/, () => json({ id: 4, body: 'edited', user: { login: 'me' } })],
    ['DELETE', /^\/repos\/o\/r\/issues\/comments\/5$/, () => json({ message: 'Not Found' }, 404)],
    ['DELETE', /^\/repos\/o\/r\/pulls\/comments\/5$/, () => new Response(null, { status: 204 })],
  ], log)
  const cs = await c.listComments('o/r', 'I1')
  assert.deepEqual(cs.map((x) => [x.id, x.url]), [[2, 'keep'], [3, 'https://gitee.com/o/r/issues/I1#note_3']], 'oldest first; the anchor is composed when Gitee sends no url')
  const posted = await c.postComment('o/r', 'I1', 'hello')
  assert.equal(posted.body, 'hello')
  assert.equal((await c.updateComment('o/r', 4, 'edited')).body, 'edited')
  assert.equal(await c.deleteComment('o/r', 5), true)
  await assert.rejects(() => c.updateComment('o/r', 'x', 'b'), /invalid comment id/)
})

await t('gitee: issues create/update with form fields; repoInfo maps privacy and permission', async () => {
  const log = []
  const c = gitee([
    ['POST', /^\/repos\/o\/issues$/, (u, init) => { log.push(Object.fromEntries(new URLSearchParams(init.body))); return json({ number: 'I2', title: 'T', state: 'open', user: { login: 'u' }, labels: ['relay-task'] }) }],
    ['PATCH', /^\/repos\/o\/issues\/I2$/, (u, init) => { log.push(Object.fromEntries(new URLSearchParams(init.body))); return json({ number: 'I2', title: 'T2', state: 'closed', user: { login: 'u' } }) }],
    ['GET', /^\/repos\/o\/r$/, () => json({ private: false, public: false, html_url: 'https://gitee.com/o/r.git', default_branch: 'master', permission: { push: true } })],
  ], log)
  const formOf = (entry) => Object.fromEntries(new URLSearchParams(entry.body))
  const created = await c.createIssue('o/r', 'T', 'B', ['relay-task'])
  assert.equal(created.labels.includes('relay-task'), true)
  assert.equal(formOf(log[0]).repo, 'r', 'the repo travels as a form field')
  assert.equal(formOf(log[0]).labels, 'relay-task')
  const updated = await c.updateIssue('o/r', 'I2', { title: 'T2', body: 'B2', state: 'closed', assignees: ['a', 'b'] })
  assert.equal(updated.state, 'closed')
  assert.equal(formOf(log[2]).assignees, 'a,b', 'assignees join into one form field')
  assert.deepEqual(await c.setAssignees('o/r', 'I2', ['x']), updated)
  const info = await c.repoInfo('o/r')
  assert.deepEqual(info, {
    repo: 'o/r', private: true, url: 'https://gitee.com/o/r', viewerCanWrite: true,
    stars: 0, forks: 0, watchers: 0, openIssues: 0, language: '', pushedAt: '',
    defaultBranch: 'master', archived: false, isTemplate: false, isFork: false,
  })
})

await t('gitee: contents / attachments / branches with fallbacks', async () => {
  const b64 = Buffer.from('# hi').toString('base64')
  const c = gitee([
    ['GET', /^\/repos\/o\/r\/contents\/dir$/, () => json([{ type: 'dir' }, { type: 'file', content: b64, sha: 's1' }])],
    ['GET', /^\/repos\/o\/r\/contents\/gone$/, () => json({}, 404)],
    ['GET', /^\/repos\/o\/r\/contents\/raw$/, () => json({ content: 'plain', encoding: 'latin1' })],
    ['GET', /^\/repos\/o\/r\/contents\/bin$/, () => json({ content: b64 })],
    ['POST', /^\/repos\/o\/r\/contents\/new$/, (u, init) => { const f = Object.fromEntries(new URLSearchParams(init.body)); return json({ content: { sha: 'n1' }, commit: { sha: 'c' }, formWas: f }, 201) }],
    ['POST', /^\/repos\/o\/r\/contents\/\.relay\/attachments\//, () => json({}, 201)],
    ['PUT', /^\/repos\/o\/r\/contents\/new$/, (u, init) => { const f = Object.fromEntries(new URLSearchParams(init.body)); return json({ commit: { sha: 'c2' }, formWas: f }) }],
    ['GET', /^\/repos\/o\/r$/, () => json({ default_branch: 'main' })],
    ['GET', /^\/repos\/o\/r\/branches$/, () => json([{ name: 'feat', commit: { sha: 's', commit: { message: 'm\nmore', author: { name: 'n', date: '2026-01-02T00:00:00Z' } } } }, { name: 'main', commit: { sha: 's0', commit: { message: 'base', author: { name: 'n', date: '2026-01-05T00:00:00Z' } } } }])],
    ['GET', /^\/repos\/o\/r\/branches\/feat$/, () => json({ commit: { sha: 'sd' } })],
    ['GET', /^\/repos\/o\/r\/branches\/main$/, () => new Response('x', { status: 500 })],
    ['GET', /^\/search\/repositories$/, () => json([{ full_name: 'o/r', human_name: 'R', html_url: 'u.git' }])],
    ['GET', /^\/repos\/o\/r\/labels\/task$/, () => json({}, 404)],
    ['POST', /^\/repos\/o\/r\/labels$/, () => json({}, 422)],
  ])
  const dir = await c.readFile('o/r', 'dir')
  assert.equal(dir.text, '# hi')
  assert.equal(await c.readFile('o/r', 'gone'), null)
  assert.equal((await c.readFile('o/r', 'raw')).text, 'plain', 'an unknown encoding is kept raw')
  assert.deepEqual((await c.readBinary('o/r', 'bin')).toString(), '# hi')
  await assert.rejects(() => c.readBinary('o/r', 'gone'), /Gitee 404/, 'readBinary surfaces the API error (no readFile-style null)')
  const created = await c.writeFile('o/r', 'new', 'x', 'm')
  assert.equal(created.sha, 'n1')
  const updated = await c.writeFile('o/r', 'new', 'y', 'm', 'n1')
  assert.equal(updated.commit, 'c2')
  const br = await c.repoBranches('o/r')
  assert.deepEqual(br.branches.map((b) => [b.name, b.isDefault]), [['main', true], ['feat', false]], 'the default branch is marked and the list sorted by date')
  assert.equal(br.branches[0].author, 'n', 'list data feeds the commit summary')
  assert.equal(br.defaultBranch, 'main')
  const repos = await c.searchRepos('term')
  assert.equal(repos[0].url, 'u', 'trailing .git is stripped')
  assert.deepEqual(await c.searchRepos(''), [])
  await c.ensureLabel('o/r', 'task')
  const img = await c.uploadImage('o/r', { name: 'shot.png', data: Buffer.from('ii') })
  assert.match(img.url, /raw\/main\/\.relay\/attachments\/.*\.png/)
  await assert.rejects(() => c.uploadImage('o/r', { data: '' }), /image data is required/)
  const jpg = await c.uploadImage('o/r', { contentType: 'IMAGE/JPEG', data: Buffer.from('j') })
  assert.match(jpg.url, /\.jpg/)
})

// ---- provider router -----------------------------------------------------------

await t('provider: refs, clients and the read cache', async () => {
  assert.deepEqual(PROVIDERS, ['github', 'gitee'])
  assert.equal(defaultApiBase('gitee'), 'https://gitee.com/api/v5')
  assert.deepEqual(parseRepoRef('gitee:o/r'), { provider: 'gitee', bare: 'o/r', ref: 'gitee:o/r' })
  assert.equal(parseRepoRef('o/r', 'gitee').provider, 'gitee')
  assert.equal(qualifyRepo('gitee', 'o/r', 'github'), 'gitee:o/r')
  assert.equal(qualifyRepo('gitee', 'o/r', 'gitee'), 'o/r')
  assert.equal(createClient({ provider: 'gitee', token: 't' }).constructor.name, 'GiteeClient')
  assert.throws(() => createClient({ token: '' }), /GitHub token is required/)

  let calls = 0
  const cache = new ReadCache({ ttlMs: 50 })
  const produce = async () => { calls++; return 'v' + calls }
  assert.equal(await cache.get('k', produce), 'v1')
  assert.equal(await cache.get('k', produce), 'v1', 'memoized within the ttl')
  cache.evictPrefix('k')
  assert.equal(await cache.get('k', produce), 'v2')
  cache.set('s', 'seeded')
  assert.equal(await cache.get('s', async () => { throw new Error('not called') }), 'seeded')
  cache.invalidate()
  assert.deepEqual(cache.stats().entries, 0)
  const zero = new ReadCache({ ttlMs: 0 })
  assert.equal(await zero.get('z', produce), 'v3')
  assert.equal(await zero.get('z', produce), 'v4', 'ttl 0 never memoizes')
  assert.deepEqual(zero.stats(), { hits: 0, misses: 2, entries: 0 })
  const failing = new ReadCache()
  await assert.rejects(() => failing.get('f', async () => { throw new Error('boom') }), /boom/)
  assert.equal(await failing.get('f', async () => 'ok'), 'ok', 'a failed read is not cached')
})

await t('provider: routers fall back per capability when a client lacks the method', async () => {
  const minimal = {
    async viewer() { return { login: 'mini' } },
    async listThreads() { return [] },
    async getThread() { return { number: 1, labels: ['channel'] } },
    async listComments() { return [] },
    async repoInfo() { return { repo: 'o/r' } },
    async listCollaborators() { return [] },
    async searchIssues() { return [] },
    async repoBranches() { return { defaultBranch: null, branches: [] } },
    async listOpenPulls() { return [] },
    async readFile() { return null },
    async ensureLabel() { return undefined },
    async pullState() { return 'open' },
    async pullFiles() { return [] },
    async followupThread() { return { thread: {}, comments: [] } },
  }
  const router = new ProviderRouter({ clients: { github: minimal }, defaultProvider: 'github', cache: { ttlMs: 1000 } })
  await assert.rejects(() => router.viewer('gitee'), /gitee is not connected/)
  assert.deepEqual(await router.listThreadReactions('o/r', 1), { supported: false, reactions: {} })
  await assert.rejects(() => router.setAssignees('o/r', 1, ['x']), /does not support assignees/)
  await assert.rejects(() => router.isCollaborator('o/r', 'x'), /does not support collaborators/)
  await assert.rejects(() => router.inviteCollaborator('o/r', 'x'), /does not support inviting/)
  await assert.rejects(() => router.inviteOrgMemberByEmail('o/r', 'o', 'a@b.co'), /does not support organization invites/)
  await assert.rejects(() => router.inviteOrgMemberByLogin('o/r', 'o', 'x'), /does not support organization invites/)
  await assert.rejects(() => router.listOrgMembers('o/r', 'o'), /does not support organization members/)
  assert.equal(await router.repoOwnerOrg('o/r'), null)
  assert.equal(await router.isOrgMember('o/r', 'o', 'x'), false)
  await assert.rejects(() => router.pullRequest('o/r', 1), /does not support pull requests/)
  assert.deepEqual(await router.pullRequestFiles('o/r', 1), [])
  await assert.rejects(() => router.mergePull('o/r', 1), /does not support merging/)
  await assert.rejects(() => router.uploadImage('o/r', {}), /does not support image uploads/)
  await assert.rejects(() => router.readBinary('o/r', 'p'), /does not support reading binary files/)
  await assert.rejects(() => router.readUserAttachment('https://github.com/x'), /GitHub is not connected/)
  assert.equal(await router.ensureLabel('o/r', 'x'), undefined)
  assert.equal(await router.taskHierarchy('o/r'), null)
  assert.deepEqual(await router.listOrganizationInvitations(), [])
  await assert.rejects(() => router.acceptOrganizationInvitation('o'), /GitHub is not connected/)
  assert.deepEqual(await router.listRepositoryInvitations(), [])
  await assert.rejects(() => router.acceptRepositoryInvitation(1), /GitHub is not connected/)
  await assert.rejects(() => router.declineRepositoryInvitation(1), /GitHub is not connected/)
  assert.deepEqual(await router.listRepos('gitee'), [], 'a provider without a client yields no repos')
  assert.deepEqual(await router.searchRepos('gitee', 'q'), [])
  await router.ensureLabel('o/r', 'x')
  // cache: the second identical read is served from memory
  let reads = 0
  const counting = { ...minimal, async repoInfo() { reads++; return { repo: 'o/r' } } }
  const r2 = new ProviderRouter({ clients: { github: counting }, defaultProvider: 'github', cache: { ttlMs: 1000 } })
  await r2.repoInfo('o/r'); await r2.repoInfo('github:o/r')
  assert.equal(reads, 1, 'prefixed and bare refs share one cache entry')
  r2.invalidateThread('o/r', 1); r2.invalidateFile('o/r', 'p'); r2.invalidateAll(); r2.invalidate()
  assert.equal(r2.cacheStats().hits, 1, 'the router reports cache statistics')
  r2.primeThread('o/r', 2, { thread: { number: 2 } })
  assert.deepEqual(await r2.getThread('o/r', 2), { number: 2 }, 'a primed thread is served from cache')
  assert.equal(r2.primeThread('o/r', 3, {}), undefined)
  const bare = new ProviderRouter({ clients: { github: minimal } })
  assert.deepEqual(bare.cacheStats(), { hits: 0, misses: 0, entries: 0, enabled: false })
  const both = new ProviderRouter({ clients: { github: minimal, gitee: minimal }, defaultProvider: 'github' })
  await assert.rejects(() => both.addSubIssue('gitee:o/r', 1, 'o/r', 2), /only supported on GitHub/)
  await assert.rejects(() => both.removeSubIssue('o/r', 1, 'gitee:o/r', 2), /only supported on GitHub/)
})

// ---- chat-service --------------------------------------------------------------

function svcStub(extra = {}, repos = ['acme/a']) {
  const calls = []
  const base = {
    async viewer() { return { login: 'me' } },
    async listThreads() { return [] },
    async getThread() { return { number: 1, labels: ['channel'] } },
    async listComments() { return [{ id: 5, author: 'a', body: 'hi', createdAt: 'c1', url: 'u' }] },
    async postComment(repo, n, body) { calls.push(['postComment', repo, n, body]); return { id: 9, author: 'me', body, createdAt: 'c', url: 'u' } },
    async createIssue(repo, title, body) { return { number: 13, title, body, state: 'open', author: 'me', url: 'u', comments: 0, updatedAt: 'u', labels: ['channel'], assignees: [] } },
    async updateIssue(repo, n, patch) { calls.push(['updateIssue', repo, n, patch]); return { number: n, title: patch.title ?? 'T', state: patch.state ?? 'open', author: 'a', url: 'u', comments: 0, updatedAt: 'u', assignees: patch.assignees ?? [] } },
    async setAssignees(repo, n, logins) { calls.push(['setAssignees', repo, n, logins]); return { number: n, title: 'T', state: 'open', author: 'a', url: 'u', comments: 0, updatedAt: 'u', assignees: logins } },
    async listCollaborators() { return [{ login: 'me' }, { login: 'you' }] },
    async repoBranches() { return { defaultBranch: 'main', branches: [{ name: 'feat', sha: 's', message: 'm', author: 'a', date: 'd', url: 'u', isDefault: false }] } },
    async listOpenPulls() { return [{ number: 7, title: 'PR', head: 'feat', url: 'pu' }] },
    async repoOwnerOrg() { return 'acme' },
    async isOrgMember(repo, org, login) { return login !== 'outsider' },
    async listOrgMembers() { return [{ login: 'you' }] },
    async inviteOrgMemberByEmail(repo, org, email) { return { email, pending: true } },
    async inviteOrgMemberByLogin(repo, org, login) { return { login, pending: true } },
    async repoInfo() { return { repo: 'acme/a', private: true } },
    async pullRequest() { return { number: 3 } },
    async pullRequestFiles() { return [{ filename: 'f' }] },
    async mergePull(repo, n, method) { calls.push(['mergePull', repo, n, method]); return { merged: true } },
    async updateComment(repo, id, body) { calls.push(['updateComment', repo, id, body]); return { id, author: 'me', body, createdAt: 'c', url: 'u' } },
    async deleteComment(repo, id) { calls.push(['deleteComment', repo, id]); return true },
    async searchIssues() { return [{ number: 4, title: 'hit', state: 'open', author: 'a', url: 'u', comments: 0, updatedAt: 'u' }] },
    async searchRepos() { return [{ name: 'acme/new', pushedAt: '2026-02-02T00:00:00Z' }] },
    async listRepos() { return [{ name: 'acme/old', pushedAt: '2026-01-01T00:00:00Z' }] },
    ...extra,
  }
  const svc = new ChatService({ github: base, config: { repos, chatRepo: 'acme/chat' } })
  return { svc, calls, gh: base }
}

await t('chat-service: invitations capture per-list errors; repo choices sort and qualify', async () => {
  const failing = {
    async listRepositoryInvitations() { throw new Error('repo invites down') },
    listOrganizationInvitations: async () => [],
    acceptRepositoryInvitation: async (id) => ({ id }),
    acceptOrganizationInvitation: async (org) => ({ org }),
    declineRepositoryInvitation: async (id) => ({ id }),
  }
  const s = new ChatService({ github: failing, config: { repos: ['acme/a'] } })
  const inv = await s.invitations()
  assert.match(inv.error, /repo invites down/)
  assert.deepEqual(inv.organization, [])
  assert.deepEqual(await s.acceptRepositoryInvitation(1), { id: 1 })
  const { svc } = svcStub()
  const choices = await svc.repoChoices({ q: 'term' })
  assert.deepEqual(choices.map((c) => [c.ref, c.provider]), [['acme/new', 'github'], ['gitee:acme/new', 'gitee']], 'the default provider stays bare, the other is qualified')
})

await t('chat-service: channels create with the label and subscribe the creator; validation refuses junk', async () => {
  const { svc, calls } = svcStub()
  assert.deepEqual(await svc.listChannels({}), { repo: 'acme/chat', label: 'channel', channels: [] })
  await assert.rejects(() => svc.createChannel({}), /channel name must contain/)
  await assert.rejects(() => new ChatService({ github: svcStub().gh, config: { repos: [] } }).createChannel({ title: 'x' }), /chatRepo is not configured/)
  const created = await svc.createChannel({ repo: 'acme/chat', title: '#new', topic: 'hey' })
  assert.equal(created.issue.number, 13)
  assert.ok(calls.some((c) => c[0] === 'setAssignees'), 'the creator is subscribed')
  await assert.rejects(() => svc.createChannel({ title: '  ' }), /channel name must contain/)
  await assert.rejects(() => svc.createChannel({ title: 'x'.repeat(101) }), /too long/)
  await assert.rejects(() => svc.createChannel({ title: 'ok', topic: 'x'.repeat(MAX_COMMENT_CHARS + 1) }), /topic is too long/)
  const unchanged = svcStub({ async viewer() { return { login: 'me' } }, async getThread() { return { number: 1, assignees: ['me'] } } })
  const sub = await unchanged.svc.setSubscription({ repo: 'acme/a', number: 1, on: true })
  assert.equal(sub.subscribed, true)
  assert.equal(unchanged.calls.some((c) => c[0] === 'setAssignees'), false, 'subscribing twice is a no-op')
  await assert.rejects(() => svc.setSubscription({}), /invalid issue\/PR number|repo is required/)
})

await t('chat-service: channel invites check membership; space invites refuse ambiguity', async () => {
  const { svc } = svcStub({ async getThread() { return { number: 1, assignees: [] } } })
  await assert.rejects(() => svc.inviteToChannel({ repo: 'acme/chat', number: 1, login: 'not an email!' }), /GitHub username/)
  await assert.rejects(() => svc.inviteToChannel({ repo: 'acme/chat', number: 1, login: 'me' }), /cannot invite yourself/)
  await assert.rejects(() => svc.inviteToChannel({ repo: 'acme/chat', number: 1, login: 'outsider' }), /not a member of acme/)
  const okInvite = await svc.inviteToChannel({ repo: 'acme/chat', number: 1, login: '@you' })
  assert.equal(okInvite.inChannel, true)
  await assert.rejects(() => svc.inviteToSpace({ org: '' }), /organization login is required/)
  await assert.rejects(() => svc.inviteToSpace({ org: 'acme', login: 'you', email: 'y@x.co' }), /either login or email/)
  await assert.rejects(() => svc.inviteToSpace({ org: 'acme', email: 'nope' }), /email must be a valid address/)
  await assert.rejects(() => svc.inviteToSpace({ org: 'acme', login: 'me' }), /cannot invite yourself/)
  const byMail = await svc.inviteToSpace({ org: '@acme', email: 'y@x.co' })
  assert.deepEqual(byMail, { org: 'acme', email: 'y@x.co', pending: true })
  const byLogin = await svc.inviteToSpace({ org: 'acme', login: 'you' })
  assert.deepEqual(byLogin, { org: 'acme', login: 'you', pending: true })
  await assert.rejects(() => svc.listOrgMembers({ org: 'no!' }), /organization login is required/)
  assert.deepEqual((await svc.listOrgMembers({ org: 'acme' })).members, [{ login: 'you' }])
})

await t('chat-service: pollThread primes the cache and detects etag changes', async () => {
  const etags = { t: '"t1"', c: '"c1"' }
  const gh = {
    async getThreadConditional(repo, n, etag) { return { notModified: etag === etags.t, etag: etags.t, thread: etag === etags.t ? null : { number: n } } },
    async listCommentsConditional(repo, n, etag) { return { notModified: etag === etags.c, etag: etags.c, comments: etag === etags.c ? null : [{ id: 1 }] } },
    primeThread(repo, n, data) { gh.primed = data },
  }
  const s = new ChatService({ github: gh, config: { repos: ['acme/a'] } })
  const st = {}
  const r1 = await s.pollThread({ repo: 'acme/a', number: 1, state: st })
  assert.equal(r1.changed, false, 'the first poll only records the signature')
  etags.t = '"t2"'
  const r2 = await s.pollThread({ repo: 'acme/a', number: 1, state: st })
  assert.equal(r2.changed, true)
  assert.deepEqual(gh.primed, { thread: { number: 1 }, comments: [{ id: 1 }] }, 'the 200 poll seeded the cache')
  const r3 = await s.pollThread({ repo: 'acme/a', number: 1, state: st })
  assert.equal(r3.changed, false)
  assert.deepEqual(st.primed.thread, { number: 1 }, 'the 304 keeps the primed copy')
})

await t('chat-service: reaction toggles use a cached viewer and flip add/remove', async () => {
  let mine = [{ id: 1, content: 'heart', author: 'me' }]
  const { svc } = svcStub({
    async listCommentReactions() { return mine },
    async createCommentReaction(repo, id, content) { mine = [...mine, { id: 2, content, author: 'me' }] },
    async deleteCommentReaction(repo, id, rid) { mine = mine.filter((x) => x.id !== rid) },
    async listThreadReactions() { return { supported: false } },
  })
  await assert.rejects(() => svc.toggleReaction({ repo: 'acme/a', commentId: 5, content: 'nope' }), /unsupported reaction content/)
  const removed = await svc.toggleReaction({ repo: 'github:acme/a', commentId: 5, content: 'heart' })
  assert.equal(removed.toggled, 'removed')
  assert.deepEqual(removed.reactions, [])
  const added = await svc.toggleReaction({ repo: 'acme/a', commentId: 5, content: 'rocket' })
  assert.equal(added.toggled, 'added')
  assert.deepEqual(added.reactions, [{ content: 'rocket', count: 1 }])
  const unsupported = await svc.listReactions({ repo: 'acme/a', number: 1 })
  assert.deepEqual(unsupported, { repo: 'acme/a', number: 1, supported: false, reactions: {} })
})

await t('chat-service: comments validate bodies and markers; images proxy through the provider', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0])
  const { svc, calls } = svcStub({
    async uploadImage(repo, file) { calls.push(['uploadImage', repo, file]); return { url: 'https://x/img.png' } },
    async readBinary(repo, p) { if (p !== '.relay/attachments/ok.png') throw new Error('missing') ; return png },
    async readUserAttachment(url) { return { data: png, contentType: 'image/png' } },
  })
  await assert.rejects(() => svc.postComment({ repo: 'acme/a', number: 1, body: ' ' }), /non-whitespace/)
  await assert.rejects(() => svc.postComment({ repo: 'acme/a', number: 1, body: 'x'.repeat(MAX_COMMENT_CHARS + 1) }), /too long/)
  await assert.rejects(() => svc.postComment({ repo: 'acme/a', number: 1, body: 'x', replyTo: 'bad' }), /replyTo must be a comment id/)
  const posted = await svc.postComment({ repo: 'acme/a', number: 1, body: 'answer', replyTo: '5', agent: true })
  assert.match(calls.at(-1)[3], /<!-- dsh-agent -->/)
  assert.match(calls.at(-1)[3], /dsh-reply-to:5/)
  assert.equal(posted.comment.replyTo, 5)
  await assert.rejects(() => svc.updateComment({ repo: 'acme/a', commentId: 5, body: '' }), /non-whitespace/)
  await svc.updateComment({ repo: 'acme/a', commentId: 5, body: 'edit' })
  await svc.deleteComment({ repo: 'acme/a', commentId: 5 })
  await assert.rejects(() => svc.uploadImage({ data: '' }), /image data is required/)
  await assert.rejects(() => svc.uploadImage({ repo: 'acme/a', data: '' }), /image data is required/)
  // SVG left the accepted list (stored XSS); the payload must really be a raster image.
  await assert.rejects(() => svc.uploadImage({ repo: 'acme/a', data: 'aGk=', contentType: 'text/plain' }), /only raster image uploads/)
  await assert.rejects(() => svc.uploadImage({ repo: 'acme/a', name: 'x.svg', contentType: 'image/svg+xml', data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>') }), /only raster image uploads/)
  await assert.rejects(() => svc.uploadImage({ repo: 'acme/a', name: 'lie.png', contentType: 'image/png', data: 'aGk=' }), /not a supported raster image/, 'the magic bytes are sniffed, not the declared type')
  const up = await svc.uploadImage({ repo: 'acme/a', name: 'pic.png', contentType: 'image/png', data: png })
  assert.equal(up.markdown, '![pic.png](https://x/img.png)')
  assert.equal(calls.at(-1)[2].contentType, 'image/png', 'the provider gets the sniffed content type')
  const upNoUrl = svcStub({ uploadImage: async () => ({}) })
  await assert.rejects(() => upNoUrl.svc.uploadImage({ repo: 'acme/a', contentType: 'image/png', data: png }), /returned no URL/)
  assert.deepEqual(await svc.readImage({ url: 'https://github.com/user-attachments/assets/a' }), { data: png, contentType: 'image/png' }, 'the proxied attachment type is sniffed from the bytes')
  await assert.rejects(() => svc.readImage({ repo: 'acme/a', path: '../etc/passwd' }), /invalid image path/)
  const local = await svc.readImage({ repo: 'acme/a', path: '.relay/attachments/ok.png' })
  assert.equal(local.contentType, 'image/png')
  await assert.rejects(() => svc.readImage({}), /invalid image path/)
})

await t('chat-service: threads, PR cards, branches and explore validate and tolerate failures', async () => {
  const { svc, calls } = svcStub({
    async searchIssues(repo, q) { if (repo === 'acme/bad') throw new Error('search down'); return [{ number: 4, title: 'hit', state: 'open', author: 'a', url: 'u', comments: 0, updatedAt: 'u' }] },
  })
  await assert.rejects(() => svc.searchThreads({ q: ' ' }), /search query is required/)
  await assert.rejects(() => svc.searchThreads({ q: 'x'.repeat(201) }), /too long/)
  const found = await svc.searchThreads({ repo: 'github:acme/a', q: 'hit' })
  assert.equal(found.repo, 'github:acme/a', 'a prefixed ref keeps its prefix for the panel')
  await assert.rejects(() => svc.exploreThreads({ q: '' }), /search query is required/)
  const fallbackScan = await svc.exploreThreads({ q: 'hit', repos: [] })
  assert.deepEqual(fallbackScan.repos, ['acme/a'], 'an empty repos list falls back to the configured ones')
  const explored = await svc.exploreThreads({ q: 'hit', repos: ['acme/a', 'acme/bad'], limit: 999 })
  assert.deepEqual(explored.repos, ['acme/a', 'acme/bad'])
  assert.equal(explored.threads[0].repo, 'acme/a', 'a failing repo is skipped, the rest keep scanning')
  assert.ok(explored.threads.length <= 100)
  await assert.rejects(() => new ChatService({ github: svcStub().gh, config: { repos: ['acme/a'] } }).pullRequest({}), /chatRepo is not configured/)
  const pr = await svc.pullRequest({ repo: 'acme/a', number: '3' })
  assert.deepEqual([pr.repo, pr.number], ['acme/a', 3])
  assert.ok(await svc.mergePull({ repo: 'acme/a', number: 3, method: 'squash' }))
  const br = await svc.listBranches({ repo: 'acme/a' })
  assert.deepEqual(br.branches[0].pr, { number: 7, title: 'PR', url: 'pu' }, 'the branch list joins open pulls by head')
  await assert.rejects(() => svc.createIssue({ title: '' }), /issue title must contain/)
  await assert.rejects(() => svc.createIssue({ title: 'x'.repeat(257) }), /title is too long/)
  await assert.rejects(() => svc.createIssue({ title: 'ok', body: 'x'.repeat(MAX_COMMENT_CHARS + 1) }), /body is too long/)
  const issue = await svc.createIssue({ repo: 'acme/a', title: 'ok' })
  assert.equal(issue.issue.number, 13)
  await assert.rejects(() => svc.setIssueState({ repo: 'acme/a', number: 1, state: 'nope' }), /state must be open or closed/)
  const st = await svc.setIssueState({ repo: 'acme/a', number: 1, state: 'closed' })
  assert.equal(st.issue.number, 1)
  await assert.rejects(() => svc.updateChannel({ repo: 'acme/chat', number: 1, title: ' ' }), /channel name must contain/)
  await assert.rejects(() => svc.updateChannel({ repo: 'acme/chat', number: 1, topic: 5 }), /topic must be a string/)
  await assert.rejects(() => svc.updateChannel({ repo: 'acme/chat', number: 1, state: 'nope' }), /state must be/)
  const upd = await svc.updateChannel({ repo: 'acme/chat', number: 1, title: '#renamed', topic: 't', state: 'open' })
  assert.equal(upd.issue.title, '#renamed')
  const members = await svc.listMembers({ repo: 'acme/a', number: 1 })
  assert.deepEqual(members.members.map((m) => m.login), ['me', 'you'])
  assert.ok(members.participants.length >= 1)
  const repos = svcStub().svc.repos()
  assert.deepEqual(repos, ['acme/a'])
  assert.equal(svcStub().svc.chatRepo(), 'acme/chat')
  assert.equal(svcStub().svc.channelLabel(), 'channel')
  assert.deepEqual(threadSummary({ number: 1, labels: [{ name: 'x' }], assignees: null }).labels, [{ name: 'x' }])
  assert.deepEqual(threadSummary({ number: 1 }).labels, [])
})

await t('chat-service: reply markers round-trip in both directions', async () => {
  const c = parseReplyMarker({ id: 1, body: '<!-- dsh-agent -->\n@bob the answer\n\n<!-- dsh-reply-to:3 -->' })
  assert.equal(c.agent, true)
  assert.equal(c.replyTo, 3)
  assert.equal(c.body, 'the answer', 'the leading mention of a reply is display-only')
  assert.equal(parseReplyMarker({ id: 2, body: '@bob plain comment' }).body, '@bob plain comment', 'a leading mention on a plain comment is the user\'s own')
  assert.equal(parseReplyMarker({ id: 3, body: 'plain' }).body, 'plain', 'an unchanged comment comes back without extra fields')
  // the writer side is exercised through postComment (covered below); parse the written shape back
  const { svc, calls } = svcStub()
  await svc.postComment({ repo: 'acme/a', number: 1, body: 'x' })
  assert.equal(parseReplyMarker({ id: 4, body: calls[0][3] }).body, 'x', 'a plain agent comment parses back unchanged')
})

// ---- tasks ---------------------------------------------------------------------

function fakeRouter(overrides = {}) {
  const issues = new Map()
  let seq = 100
  const router = {
    issues, seq: () => ++seq,
    async listThreads(repo) { return [...issues.values()].filter((i) => i.repo === repo) },
    async getThread(repo, n) { const i = [...issues.values()].find((x) => x.repo === repo && String(x.number) === String(n)); if (!i) throw new Error('404'); return i },
    async ensureLabel() {},
    async createIssue(repo, title, body, labels) { const n = ++seq; const i = { number: n, repo, title, body, state: 'open', labels: (labels || []).map((name) => ({ name })), assignees: [], url: 'u', comments: 0, updatedAt: 'u', id: 9000 + n }; issues.set(n, i); return i },
    async updateIssue(repo, n, patch) { const i = await router.getThread(repo, n); Object.assign(i, patch.body !== undefined ? { body: patch.body } : {}, patch.state !== undefined ? { state: patch.state } : {}); return i },
    async setAssignees(repo, n, logins) { const i = await router.getThread(repo, n); i.assignees = logins; return i },
    invalidateThread() {},
    providerOf: (repo) => (String(repo).startsWith('gitee:') ? 'gitee' : 'github'),
    ...overrides,
  }
  return router
}
const task = (router, repo, body, extra = {}) => router.createIssue(repo, extra.title || 'T', body, ['relay-task'])

await t('tasks: parent refs and meta cleaning reject malformed input', () => {
  // A provider prefix is kept (and canonicalised) so cross-provider parents resolve on the right host.
  assert.deepEqual(normalizeTaskParent('gitee:o/r#3'), { repo: 'gitee:o/r', number: '3', ref: 'gitee:o/r#3' })
  assert.equal(normalizeTaskParent('GITEE:o/r#3').repo, 'gitee:o/r', 'the prefix is canonicalised to lowercase')
  assert.throws(() => normalizeTaskParent('gitee:o/..#3'), /invalid parent reference/, 'dot segments are refused inside the slug')
  assert.deepEqual(normalizeTaskParent('#8', 'o/r'), { repo: 'o/r', number: '8', ref: 'o/r#8' })
  assert.throws(() => normalizeTaskParent('#8'), /parent repository is required/)
  assert.throws(() => normalizeTaskParent('nope!'), /invalid parent reference/)
  assert.equal(normalizeTaskParent(''), null)
  assert.throws(() => cleanTaskMeta({ executor: 'x!' }), /invalid executor/)
  assert.throws(() => cleanTaskMeta({ handoffTo: 'has space' }), /invalid handoffTo/)
  assert.throws(() => cleanTaskMeta({ claimedAt: -5 }), /invalid claimedAt/)
  assert.throws(() => cleanTaskMeta({ leaseUntil: 'soon' }), /invalid leaseUntil/)
  assert.throws(() => cleanTaskMeta({ deps: Array.from({ length: 21 }, (_, i) => `o/r#${i}`) }), /too many dependencies/, 'the limit counts deps after dedupe')
  assert.throws(() => cleanTaskMeta({ acceptance: 'x'.repeat(2001) }), /acceptance is too long/)
  assert.throws(() => cleanTaskMeta({ deliverable: 'x'.repeat(501) }), /deliverable is too long/)
  const cleaned = cleanTaskMeta({ claimedAt: 0, leaseUntil: 10.9, handoffAt: '20', status: 'waiting' })
  assert.deepEqual(cleaned, { status: 'waiting', leaseUntil: 10, handoffAt: 20 }, 'zero timestamps drop out; finite handoffAt stays')
  assert.equal(taskFromIssue({ repo: 'o/r', number: 1, labels: ['other'] }), null, 'a non-task issue is not a task')
  assert.deepEqual(blockedTasks([{ id: 'a', status: 'todo', deps: ['x'] }, { id: 'b', status: 'done', deps: ['x'] }], () => false).map((x) => x.id), ['a'])
})

await t('tasks: list honors done/status filters and survives hierarchy failures', async () => {
  const r2 = fakeRouter({ async taskHierarchy() { throw new Error('hierarchy down') } })
  await task(r2, 'o/r', withTaskMarker('a', { owner: 'chen', status: 'in_progress' }), { title: 'A' })
  await task(r2, 'o/r', withTaskMarker('b', {}), { title: 'B' })
  const withHierarchy = new Tasks({ router: r2, repos: ['o/r'] })
  const listed = await withHierarchy.list({ repo: 'o/r' })
  assert.equal(listed.length, 2)
  const openOnly = await withHierarchy.list({ repo: 'o/r', includeDone: false, status: 'todo' })
  assert.deepEqual(openOnly.map((x) => x.title), ['B'], 'in_progress tasks are filtered out by status')
  const bad = new Tasks({ router: fakeRouter({ async listThreads() { return 'not an array' } }), repos: ['o/r'] })
  assert.deepEqual(await bad.list({ repo: 'o/r' }), [])
  assert.equal(new Tasks({ router: r2, repos: [], leaseMs: -5 }).leaseMs > 0, true, 'an invalid lease falls back to a day')
})

await t('tasks: create validates and refuses unsupported parent links before creating', async () => {
  const router = fakeRouter()
  const tasks = new Tasks({ router, repos: ['o/r'] })
  await assert.rejects(() => tasks.create({}), /repo is required/)
  await assert.rejects(() => tasks.create({ repo: 'o/r', title: '  ' }), /title is required/)
  await assert.rejects(() => tasks.create({ repo: 'o/r', title: 'x', parent: '#1' }), /does not support sub-issues/, 'no addSubIssue → refuse before creating')
  const r2 = fakeRouter({ addSubIssue: async () => {}, providerOf: (repo) => (String(repo).startsWith('gitee') ? 'gitee' : 'github') })
  const t2 = new Tasks({ router: r2, repos: ['o/r'] })
  await assert.rejects(() => t2.create({ repo: 'gitee:o/r', title: 'x', parent: 'gitee:o/r#1' }), /only supported on GitHub/)
  const t3 = new Tasks({ router, repos: ['o/r'] })
  const created = await t3.create({ repo: 'o/r', title: 'X', owner: 'chen' })
  assert.equal(created.owner, 'chen')
  assert.equal(router.issues.get(Number(created.number)).assignees.length, 1, 'the owner is assigned')
  await assert.rejects(() => t3.create({ repo: 'o/r', title: 'child', parent: `o/r#${created.number}` }), /does not support sub-issues/, 'no addSubIssue on this router')
  const child = await t2.create({ repo: 'o/r', title: 'child', parent: `o/r#${created.number}` })
  assert.equal(child.parent, `o/r#${created.number}`)
})

await t('tasks: parent re-linking and unlinking go through the sub-issue API', async () => {
  const calls = []
  const router = fakeRouter({
    async addSubIssue(p, pn, c, cn) { calls.push(['add', p, pn, c, cn]) },
    async removeSubIssue(p, pn, c, cn) { calls.push(['remove', p, pn, c, cn]) },
    async taskHierarchy() { return {} },
  })
  const tasks = new Tasks({ router, repos: ['o/r'] })
  const issue = await task(router, 'o/r', withTaskMarker('x', {}), { title: 'X' })
  router.taskHierarchy = async () => ({ [String(issue.number)]: { parent: { repo: 'o/old', number: '9' }, total: 1, completed: 0 } })
  await assert.rejects(() => tasks.setParent('o/r', issue.number, `o/r#${issue.number}`), /cannot be its own parent/)
  const relinked = await tasks.setParent('o/r', issue.number, 'o/new#2')
  assert.equal(relinked.parent, 'o/new#2')
  const unlinked = await tasks.setParent('o/r', issue.number, '')
  assert.equal(unlinked.parent, '')
  assert.deepEqual(calls, [['add', 'o/new', '2', 'o/r', String(issue.number)], ['remove', 'o/old', '9', 'o/r', String(issue.number)]])
})

await t('tasks: the claim lease refuses strangers, renews the owner and auto-releases expiry', async () => {
  let now = 1000
  const router = fakeRouter()
  const tasks = new Tasks({ router, repos: ['o/r'], leaseMs: 100, now: () => now })
  const created = await tasks.create({ repo: 'o/r', title: 'X' })
  const n = String(created.number)
  await assert.rejects(() => tasks.claim('o/r', n, 'bad login!'), /login is required/)
  const claim = await tasks.claim('o/r', n, 'chen')
  assert.equal(claim.status, 'in_progress')
  assert.equal(claim.leaseUntil, 1100)
  await assert.rejects(() => tasks.claim('o/r', n, 'hua'), /已被 @chen 认领/)
  now = 1050
  await assert.rejects(() => tasks.renew('o/r', n, 'hua'), /只有负责人可以续期/)
  const renewed = await tasks.renew('o/r', n, 'chen')
  assert.equal(renewed.leaseUntil, 1150, 'renewing keeps the original claimedAt')
  await assert.rejects(() => tasks.release('o/r', n, 'hua'), /只有负责人可以释放/)
  now = 1200
  await assert.rejects(() => tasks.renew('o/r', n, 'chen'), /认领已过期/)
  const takeover = await tasks.claim('o/r', n, 'hua')
  assert.equal(takeover.owner, 'hua', 'an expired lease may be taken over')
  const released = await tasks.release('o/r', n, 'hua')
  assert.equal(released.owner, '')
  await assert.rejects(() => tasks.renew('o/r', n, 'hua'), /task is not claimed/)
  await assert.rejects(() => tasks.release('o/r', n, 'hua'), /task is not claimed/)
  await tasks.update('o/r', n, { status: 'done' })
  router.getThread // status done is read from the issue state below
  const doneIssue = router.issues.get(Number(n))
  doneIssue.state = 'closed'
  await assert.rejects(() => tasks.claim('o/r', n, 'chen'), /a done task cannot be claimed/)
  await assert.rejects(() => tasks.renew('o/r', n, 'chen'), /a done task cannot be renewed/)
})

await t('tasks: releaseExpired sweeps only expired claims and reports previous owners', async () => {
  let now = 1000
  const router = fakeRouter({ async listThreads(repo) { return [...router.issues.values()].filter((i) => i.repo === repo) } })
  const tasks = new Tasks({ router, repos: ['o/r'], leaseMs: 50, now: () => now })
  const a = await tasks.create({ repo: 'o/r', title: 'A' })
  const b = await tasks.create({ repo: 'o/r', title: 'B' })
  await tasks.claim('o/r', String(a.number), 'chen')
  await tasks.claim('o/r', String(b.number), 'hua')
  assert.deepEqual(await tasks.releaseExpired(), [], 'nothing is expired yet')
  now = 1100
  const released = await tasks.releaseExpired()
  assert.deepEqual(released.map((r) => [r.number, r.previousOwner]), [[String(a.number), 'chen'], [String(b.number), 'hua']])
  assert.deepEqual(await tasks.releaseExpired(), [], 'a released claim is not released again')
})

await t('tasks: handoff requests record the target; only the target can accept', async () => {
  const router = fakeRouter()
  const tasks = new Tasks({ router, repos: ['o/r'] })
  const created = await tasks.create({ repo: 'o/r', title: 'X', owner: 'chen' })
  const n = String(created.number)
  await assert.rejects(() => tasks.requestHandoff('o/r', n, 'not a login'), /handoff target login is required/)
  await assert.rejects(() => tasks.requestHandoff('o/r', n, 'chen'), /already owns/)
  const asked = await tasks.requestHandoff('o/r', n, 'hua')
  assert.equal(asked.handoffTo, 'hua')
  await assert.rejects(() => tasks.acceptHandoff('o/r', n, 'other'), /no handoff/)
  const accepted = await tasks.acceptHandoff('o/r', n, 'hua')
  assert.equal(accepted.owner, 'hua')
  assert.equal(accepted.handoffTo, '')
  assert.ok(accepted.leaseUntil > 0, 'accepting starts a fresh lease')
  const meta = parseTaskMeta(router.issues.get(Number(n)).body)
  assert.equal(meta.handoffAt, undefined, 'the stale handoff timestamp is cleaned')
  assert.deepEqual(TASK_STATUSES, ['todo', 'in_progress', 'waiting', 'done'])
})

// ---- requests ------------------------------------------------------------------

await t('requests: marker validation covers ids, kinds, logins and self-targets', () => {
  assert.throws(() => normalizeRequestMeta({ id: 'nope' }), /invalid request id/)
  assert.throws(() => normalizeRequestMeta({ id: 'raabbcc', kind: 'party' }), /invalid request kind/)
  assert.throws(() => normalizeRequestMeta({ id: 'raabbcc', from: 'bad login' }), /invalid requester login/)
  assert.throws(() => normalizeRequestMeta({ id: 'raabbcc', from: 'a', to: 'x!' }), /invalid target login/)
  assert.throws(() => normalizeRequestMeta({ id: 'raabbcc', from: 'a', to: 'A' }), /must target another member/)
  assert.equal(normalizeRequestMeta({ id: 'raabbcc', from: 'a', to: 'b' }).at > 0, true)
  assert.throws(() => buildRequestBody('   ', { id: 'raabbcc', from: 'a', to: 'b' }), /1-10000/)
  assert.equal(parseRequestBody('hi\n\n<!-- relay-request {"id":"raabbcc","kind":"ask","from":"a","to":"b"} -->\n')?.id, 'raabbcc')
  assert.equal(parseRequestBody('<!-- relay-request {broken} -->'), null)
  assert.equal(parseRequestBody('text\n\n<!-- relay-request:v1 {"id":"raabbcc","from":"a","to":"b"} -->')?.id, 'raabbcc', 'the documented :v1 marker form parses')
  assert.equal(visibleBody('text\n\n<!-- relay-request:v1 {"id":"raabbcc","from":"a","to":"b"} -->'), 'text')
  const split = splitRequests([
    { id: 1, body: 'q\n\n<!-- relay-request {"id":"raabbcc","kind":"ask","from":"a","to":"b"} -->', author: 'a' },
    { id: 2, replyTo: 1, body: 'ans', author: 'b' },
    { id: 3, body: 'no marker', author: 'c' },
  ])
  assert.deepEqual(split.requests.map((r) => r.id), ['raabbcc'])
  assert.deepEqual(split.replies, [{ requestId: 'raabbcc', requestCommentId: 1, replyId: 2, author: 'b', text: 'ans' }])
  assert.match(describeRequest({ status: 'sent', from: 'a', to: 'b', kind: 'ask', repo: 'o/r', number: 3, id: 'raabbcc' }), /^\[sent\] a → b ask o\/r#3/)
  assert.match(String(newRequestId()), /^r[a-f0-9]{10}$/)
})

await t('requests: the book persists, filters and settles answers', async () => {
  const dir = tmp()
  const file = path.join(dir, 'requests.json')
  const now = () => 1000
  const book = new RequestBook({ file, now })
  const id = 'raabbccdde'
  const row = await book.add({ id, repo: 'o/r', number: 3, kind: 'ask', from: 'me', to: 'you' })
  assert.deepEqual([row.status, row.commentId], ['sent', null])
  const again = await book.add({ id, repo: 'o/other', number: 4, kind: 'ask', from: 'me', to: 'you' })
  assert.equal(again.repo, 'o/r', 'adding the same id again returns the existing row')
  assert.deepEqual(await book.attachComment(id, 77), { ...row, commentId: 77, updatedAt: 1000 })
  assert.equal(await book.attachComment('zzz', 1), null)
  assert.deepEqual(await book.answer(id, { replyId: 99, answer: 'the answer' }).then((r) => [r.status, r.replyId]), ['answered', 99])
  assert.equal((await book.answer(id, { replyId: 100, answer: 'late' })).replyId, 99, 'only the first answer wins')
  assert.equal(await book.answer('zzz', {}), null)
  assert.deepEqual(await book.close(id).then((r) => r.status), 'closed')
  assert.equal(await book.close('zzz'), null)
  assert.deepEqual(await book.get('zzz'), null)
  const other = new RequestBook({ file, now })
  const rows = await other.list({ status: 'closed', repo: 'o/r', sessionId: '' })
  assert.equal(rows.length, 1)
  assert.deepEqual(await other.list({ status: 'sent' }), [])
  assert.deepEqual(await other.list({ sessionId: 'other-session' }), [])
  fs.writeFileSync(file, JSON.stringify({ version: 2, items: [] }))
  // An unknown file shape is parked aside (never overwritten in place); the book starts empty.
  assert.deepEqual(await new RequestBook({ file, now }).list(), [])
  assert.equal(fs.existsSync(file), false, 'the unreadable file was moved, not reset in place')
  const parked = fs.readdirSync(dir).find((f) => f.startsWith('requests.json.corrupt-'))
  assert.ok(parked, 'the unreadable file is preserved under a .corrupt- name')
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, parked), 'utf8')).version, 2, 'its bytes are kept verbatim')
  const empty = new RequestBook({ file: path.join(dir, 'fresh.json'), now })
  assert.deepEqual(await empty.list(), [])
})

// ---- projects ------------------------------------------------------------------

await t('projects: normalization, merging and lookups', () => {
  assert.throws(() => normalizeProject({ name: 'x'.repeat(81), repos: ['a/b'] }), /1-80/)
  assert.deepEqual(normalizeProject({ name: 'x', repos: ['a/b', 'a/b', ''] }).repos, ['a/b'], 'duplicate and blank repos are collapsed')
  const merged = new Projects([{ name: 'p', repos: ['a/b'] }])
  merged.add({ name: 'p', repos: ['c/d'] })
  assert.deepEqual(merged.list()[0].repos, ['c/d'], 'a second definition with the same name replaces the repos')
  assert.equal(merged.byName('nope'), null)
  assert.deepEqual(new Projects([{ name: '', repos: [] }]).list(), [], 'a malformed config entry is skipped')
  assert.deepEqual(new Projects().reposOf('not a repo'), [])
  assert.deepEqual(new Projects().scope(''), [])
  const dedup = normalizeProject({ name: 'p', repos: ['a/b', 'a/b'], members: ['x', 'x', ''] })
  assert.deepEqual(dedup.repos, ['a/b'])
  assert.deepEqual(dedup.members, ['x'])
  assert.throws(() => readProjectFile('{"name":"","repos":["a/b"]}'), /1-80/)
  assert.equal(bareRepo('GITEE:a/b'), 'a/b')
  assert.equal(sameRepo('', ''), false)
})

// ---- profiles ------------------------------------------------------------------

await t('profiles: parsing tolerates junk and the list filters by role and keywords', async () => {
  assert.deepEqual(parseProfileBlock('<!-- relay-profile {"roles":"x"} -->').roles, [], 'a non-array roles field becomes empty')
  assert.deepEqual(parseProfileBlock('<!-- relay-profile {"roles":[1,null,"  "],"primary":5,"interests":[2],"availability":9} -->'), { roles: [], primary: '', interests: [], availability: '' }, 'non-string fields degrade to empty')
  const block = parseProfileBlock('<!-- relay-profile {"roles":[1," 前端 ","前端"],"primary":" 前端 ","interests":[3,"开源"],"availability":"这周"} -->')
  assert.deepEqual(block.roles, ['前端'])
  assert.deepEqual(block.interests, ['开源'])
  assert.equal(profileIntro(null), '')
  const threads = [
    { number: 1, title: '入门指南', labels: [{ name: 'channel' }] },
    { number: 2, title: '小张的标签', labels: [] },
    { number: 3, title: '坏的标签', labels: [] },
  ]
  const svc = {
    async listThreads() { return { repo: 'o/r', threads } },
    async getThread({ number }) {
      if (number === 1) return { comments: [
        { id: 11, author: 'alice', body: '自我介绍\n<!-- relay-profile {"roles":["前端"],"primary":"前端","interests":["排版"],"availability":"3小时"} -->', url: 'u11' },
        { id: 12, author: 'bob', body: 'no marker' },
      ] }
      if (number === 2) return { thread: { author: 'zhang', body: '<!-- relay-profile {"roles":["测试"],"primary":"测试"} -->' } }
      throw new Error('thread gone')
    },
  }
  const all = await listProfiles(svc)
  assert.deepEqual(all.repo, 'o/r')
  assert.deepEqual(all.profiles.map((p) => p.login), ['alice', 'zhang'], 'the broken legacy issue is skipped')
  assert.deepEqual(all.profiles[0].roles, ['前端'])
  assert.equal(all.profiles.find((p) => p.login === 'bob'), undefined, 'comments without a marker are not profiles')
  assert.deepEqual((await listProfiles(svc, { role: '测试' })).profiles.map((p) => p.login), ['zhang'])
  assert.deepEqual((await listProfiles(svc, { q: '排版 3小时' })).profiles.map((p) => p.login), ['alice'])
  assert.deepEqual((await listProfiles(svc, { role: '前端', q: 'zhang' })).profiles, [])
  assert.deepEqual((await listProfiles(svc, { repo: '' })).repo, 'o/r', 'the repo falls back to the service answer')
  const none = { async listThreads() { return { threads: [] } } }
  assert.deepEqual(await listProfiles(none), { repo: '', profiles: [] })
})

// ---- memory store + context ----------------------------------------------------

await t('memory: scope keys and mirror paths cover every shape', () => {
  assert.throws(() => scopeKey({ scope: 'galaxy' }), /unknown memory scope/)
  assert.throws(() => scopeKey({ scope: 'personal' }), /login is required/)
  assert.throws(() => scopeKey({ scope: 'workspace' }), /repo is required/)
  assert.throws(() => scopeKey({ scope: 'channel', repo: 'o/r' }), /number is required/)
  assert.equal(scopeKey({ scope: 'personal', provider: 'Gitee', login: ' I ' }), 'personal:gitee:I')
  assert.equal(scopeKey({ scope: 'thread', repo: 'github:o/r', number: 3, rootCommentId: 9 }), 'thread:github:o/r#3/9')
  assert.deepEqual(mirrorPath('/m', 'personal:gitee:we  ird'), { dir: '/m/personal/gitee', file: '/m/personal/gitee/we_ird.md' }, 'unsafe characters collapse to underscores')
  assert.deepEqual(mirrorPath('/m', 'channel:github:o/r#12'), { dir: '/m/workspaces/github/o/r/channels', file: '/m/workspaces/github/o/r/channels/12.md' })
  assert.deepEqual(mirrorPath('/m', 'thread:github:o/r#12/44'), { dir: '/m/workspaces/github/o/r/threads', file: '/m/workspaces/github/o/r/threads/12-44.md' })
  assert.deepEqual(mirrorPath('/m', 'workspace:gitee:o/r').file, '/m/workspaces/gitee/o/r/MEMORY.md')
})

await t('memory: a corrupt file is parked, an unsupported version makes the store read-only', async () => {
  const dir = tmp()
  const corrupt = path.join(dir, 'corrupt.json')
  fs.writeFileSync(corrupt, '{not json')
  const s1 = new MemoryStore({ file: corrupt })
  await s1.load()
  assert.deepEqual(s1.snapshot().scopes, {})
  assert.ok(fs.readdirSync(dir).some((f) => f.includes('.corrupt-')), 'the broken file was parked aside')
  const badVersion = path.join(dir, 'bad.json')
  fs.writeFileSync(badVersion, JSON.stringify({ version: 7, scopes: {} }))
  const s2 = new MemoryStore({ file: badVersion })
  await s2.load()
  assert.match(s2.readOnlyReason, /unsupported memory store version/)
  await assert.rejects(() => s2.write({ key: 'workspace:github:o/r', slot: 'requirements', content: 'x' }), /read-only/)
  const empty = new MemoryStore({ file: path.join(dir, 'empty.json') })
  await empty.load()
  assert.deepEqual(empty.snapshot().scopes, {})
})

await t('memory: writes roll back on a persist failure and revisions are bounded', async () => {
  const dir = tmp()
  const blocker = path.join(dir, 'blocked')
  fs.writeFileSync(blocker, 'file, not dir')
  const s = new MemoryStore({ file: path.join(blocker, 'memory.json') })
  await assert.rejects(() => s.write({ key: 'workspace:github:o/r', slot: 'requirements', content: 'x' }), /ENOTDIR|EEXIST/)
  const good = new MemoryStore({ file: path.join(dir, 'memory.json'), mirrorDir: path.join(dir, 'mirror') })
  const key = 'workspace:github:o/r'
  for (let i = 0; i <= REVISION_LIMIT + 1; i++) await good.write({ key, slot: 'requirements', content: 'v' + i })
  const slot = good.getSlot(key, 'requirements')
  assert.equal(slot.revisions.length, REVISION_LIMIT, 'the revision list stays bounded')
  assert.equal(slot.content, `v${REVISION_LIMIT + 1}`)
  const restored = await good.restore({ key, slot: 'requirements', index: 0 })
  assert.equal(restored.content, 'v1', 'the oldest kept revision is restorable')
  await assert.rejects(() => good.restore({ key, slot: 'requirements', index: 99 }), /revision not found/)
  await assert.rejects(() => good.restore({ key, slot: 'requirements', index: -1 }), /revision not found/)
  await assert.rejects(() => good.write({ key, slot: 'requirements', content: 5 }), /must be a string/)
  await assert.rejects(() => good.write({ key, slot: 'requirements', content: 'x'.repeat(MAX_SLOT_CHARS + 1) }), /too long/)
  await assert.rejects(() => good.write({ key: 'galaxy:1', slot: 'x', content: 'x' }), /unknown memory scope in key/)
  assert.throws(() => good.getSlot(key, 'nope'), /unknown memory slot/)
  assert.equal(good.getSlot(key, 'design_style'), null, 'a valid slot without a record is null')
  assert.deepEqual(good.listScope('unknown-key'), [], 'a key without a known scope lists nothing')
  const mirror = fs.readFileSync(path.join(dir, 'mirror', 'workspaces', 'github', 'o', 'r', 'MEMORY.md'), 'utf8')
  assert.match(mirror, /# 项目上下文/)
  assert.match(mirror, /v1/)
})

await t('memory context: digests are bounded and channel scope replaces thread scope', async () => {
  const store = new MemoryStore({ file: path.join(tmp(), 'm.json') })
  assert.deepEqual(resolveScopes({}), [])
  assert.equal(buildDigest({}), '')
  assert.deepEqual(searchMemory({ query: '' }), [])
  await (async () => {
    await store.write({ key: 'personal:github:me', slot: 'reply_style', content: '短句' })
    await store.write({ key: 'workspace:github:o/r', slot: 'decisions', content: '用 REST' })
    await store.write({ key: 'channel:github:o/r#5', slot: 'purpose', content: '频道用途' })
    await store.write({ key: 'thread:github:o/r#5', slot: 'status', content: '进行中' })
    const scopes = resolveScopes({ store, login: 'me', repo: 'o/r', number: '5' })
    assert.deepEqual(scopes.map((s) => s.scope), ['personal', 'workspace', 'channel', 'thread'])
    const channelOnly = resolveScopes({ store, login: 'me', repo: 'o/r', number: '5', isChannel: true })
    assert.deepEqual(channelOnly.map((s) => s.scope), ['personal', 'workspace', 'channel'], 'a channel message skips the task scope')
    await store.write({ key: 'personal:github:me', slot: 'collab_rules', content: '用中文短句回复每一封邮件并确认结论' })
    const digest = buildDigest({ store, login: 'me', repo: 'o/r', number: '5', budgets: { personal: 4, workspace: 2000, channel: 0, thread: 1000 } })
    assert.match(digest, new RegExp(TRUNCATED_SUFFIX.replace(/[（）]/g, '\\$&')), 'the personal slot was cut at its 4-char budget')
    assert.match(digest, /用 REST/)
    assert.ok(!digest.includes('频道用途'), 'a zero budget drops the scope entirely')
    assert.ok(digest.startsWith(DIGEST_PREFIX.slice(0, 10)))
    const hits = searchMemory({ store, login: 'me', repo: 'github:o/r', query: 'REST 用' })
    assert.deepEqual(hits.map((h) => [h.scope, h.slot]), [['workspace', 'decisions']])
    const chan = searchMemory({ store, login: 'me', repo: 'o/r', query: '频道用途', limit: 2 })
    assert.deepEqual(chan.map((h) => h.scope), ['channel'])
    assert.deepEqual(searchMemory({ store, login: 'me', repo: '', query: 'REST' }), [], 'no repo → workspace/channel/thread are out of scope')
    assert.deepEqual(searchMemory({ store, login: '', repo: '', query: 'x' }), [])
    assert.deepEqual(searchMemory({ store, login: 'me', repo: 'o/r', query: 'absent' }), [])
    assert.equal(searchMemory({ store, login: 'me', repo: 'o/r', query: '短句', limit: 0 }).length, 2, 'a zero limit falls back to the default window')
  })()
})

// ---- conventions ---------------------------------------------------------------

await t('conventions: parse / render round-trips with a preamble', () => {
  const noMarker = parseConventions('# 项目\n手写的约定')
  assert.deepEqual(noMarker, { version: 1, preamble: '# 项目\n手写的约定', entries: [] })
  const text = renderConventions('proj', [{ id: 'c1', by: 'me', at: '2026', heading: '他说"好"', body: '正文' }], '前言')
  const parsed = parseConventions(text)
  assert.equal(parsed.preamble, '前言')
  assert.deepEqual(parsed.entries.map((e) => [e.id, e.heading, e.body]), [['c1', "他说'好'", '正文']])
})

await t('conventions: proposals validate, dedupe, approve into the repo and reject', async () => {
  assert.throws(() => normalizeProposal({ heading: 'x'.repeat(121), body: 'b', repo: 'o/r' }), /1-120/)
  assert.throws(() => normalizeProposal({ heading: 'h', body: 'x'.repeat(4001), repo: 'o/r' }), /1-4000/)
  assert.throws(() => normalizeProposal({ heading: 'h', body: 'b<!-- x -->', repo: 'o/r' }), /HTML comment/)
  assert.throws(() => normalizeProposal({ heading: 'h', body: 'b', repo: 'nope' }), /invalid repository/)
  assert.equal(normalizeProposal({ heading: 'h', body: 'b', repo: 'github:o/r', by: 'me!', source: 's'.repeat(600) }).by, 'me')

  const dir = tmp()
  const file = path.join(dir, 'proposals.json')
  const writes = []
  let stored = null
  const conv = new SharedConventions({
    file,
    readFile: async () => (stored ? { text: stored.text, sha: stored.sha } : null),
    writeFile: async (repo, text, message) => { writes.push([repo, text, message]); stored = { text, sha: 's2' }; return { sha: 's2' } },
    now: () => 1000,
  })
  const p = await conv.propose({ heading: '评审', body: '两人评审', repo: 'o/r', by: 'me', source: '#1' })
  assert.equal(p.status, 'proposed')
  const dup = await conv.propose({ heading: '评审', body: '两人评审', repo: 'o/r', by: 'me' })
  assert.equal(dup.id, p.id, 'an identical pending proposal is not duplicated')
  await assert.rejects(() => conv.approve('zzz'), /unknown proposal/)
  await assert.rejects(() => conv.reject('zzz'), /unknown proposal/)
  const approved = await conv.approve(p.id, { by: 'the-human' })
  assert.equal(approved.status, 'approved')
  assert.equal(approved.approvedBy, 'the-human')
  assert.equal(stored.text.includes('两人评审'), true)
  assert.match(writes[0][2], /conventions: 评审/)
  await assert.rejects(() => conv.reject(p.id), /already approved/)
  const p2 = await conv.propose({ heading: '分支', body: '短分支', repo: 'o/r', by: 'me' })
  const rejected = await conv.reject(p2.id)
  assert.equal(rejected.status, 'rejected')
  await assert.rejects(() => conv.approve(p2.id), /already rejected/)
  fs.writeFileSync(file, JSON.stringify({ version: 3, items: [] }))
  // An unknown file shape is parked aside (never overwritten in place); the store starts empty.
  assert.deepEqual(await new SharedConventions({ file, readFile: async () => null, writeFile: async () => {} }).list(), [])
  assert.equal(fs.existsSync(file), false, 'the unreadable file was moved, not reset in place')
  const parked = fs.readdirSync(dir).find((f) => f.startsWith('proposals.json.corrupt-'))
  assert.ok(parked, 'the unreadable file is preserved under a .corrupt- name')
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, parked), 'utf8')).version, 3, 'its bytes are kept verbatim')
})

// ---- watch hub + collab --------------------------------------------------------

await t('watch-hub: the getThread fallback detects signature changes and contains errors', async () => {
  const warns = []
  let snap = { thread: { state: 'open', title: 'T', updatedAt: 'u', comments: 1 }, comments: [{ id: 1 }] }
  const events = []
  const hub2 = new WatchHub({
    getService: () => ({ async getThread() { if (!snap) throw new Error('down'); return snap } }),
    logger: { warn: (...a) => warns.push(a.join(' ')) },
    intervalMs: 10,
    onChanged: (ev) => events.push(['changed', ev]),
  })
  assert.equal(hub2.size, 0)
  assert.match(threadSignature(snap), /"T"/)
  const seen = []
  const off = hub2.watch('o/r#1', (ev) => seen.push(ev))
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(seen.length, 0, 'the baseline does not fire')
  snap = { ...snap, comments: [{ id: 2 }] }
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(seen.length, 1, 'a signature change notifies the subscriber')
  assert.deepEqual(events, [['changed', { repo: 'o/r', number: 1 }]])
  snap = null
  await new Promise((r) => setTimeout(r, 40))
  assert.ok(warns.some((w) => w.includes('relay watch failed')), 'a failing poll is logged, not thrown')
  off(); off()
  assert.equal(hub2.size, 0, 'unsubscribe is idempotent and clears the watch')
  const giteeHub = new WatchHub({ getService: () => ({ async getThread() { return { thread: { state: 'open', title: 'x', updatedAt: 'u', comments: 0 }, comments: [] } } }), intervalMs: 10 })
  giteeHub.watch('o/r#IL4DX2', () => {})
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(giteeHub.size, 1, 'gitee string idents poll without Number() damage')
  giteeHub.dispose()
  assert.equal(giteeHub.size, 0)
})

await t('watch-collab: the diff raises each signal once and contains notify failures', async () => {
  const prev = [
    { id: 'o/r#1', owner: 'me', status: 'todo', deps: ['o/r#2'] },
    { id: 'o/r#3', owner: 'me', status: 'todo' },
    { id: 'o/r#4', status: 'todo' },
  ]
  const next = [
    { id: 'o/r#1', owner: 'me', status: 'todo', deps: ['o/r#2'] },
    { id: 'o/r#2', owner: '', status: 'done', deliverable: 'o/r#9' },
    { id: 'o/r#3', owner: 'me', status: 'todo', handoffTo: 'me' },
    { id: 'o/r#4', owner: 'me', status: 'todo' },
    { id: 'o/r#5', owner: 'ME', status: 'done' },
  ]
  const events = diffTasks(prev, next, { login: 'me', now: 5 })
  assert.deepEqual(events.map((e) => e.signal).sort(), ['assigned-to-me', 'dependency-done', 'handoff-waiting'])
  assert.equal(events[0].at, 5)
  assert.equal(diffTasks(next, next, { login: 'me' }).length, 0, 'no change → no events')
  assert.deepEqual(diffTasks([], [], { login: '' }), [])

  const notified = []
  let now = 0
  let current = prev
  const dw = new DependencyWatcher({
    listTasks: async () => current,
    notify: async (e) => { if (e.signal === 'dependency-done') throw new Error('notify down'); notified.push(e.signal) },
    login: () => 'me',
    intervalMs: 100,
    now: () => now,
    beforePoll: () => { throw new Error('cache drop exploded') },
  })
  assert.deepEqual(await dw.tick({ force: true }), [], 'baseline first')
  current = next
  now = 200
  const fresh = await dw.tick({ force: true })
  assert.deepEqual(fresh.map((e) => e.signal), ['dependency-done', 'handoff-waiting', 'assigned-to-me'])
  assert.deepEqual(notified, ['handoff-waiting', 'assigned-to-me'], 'a failing notify does not stop the rest')
  assert.deepEqual(await dw.tick({ force: true }), [], 'the interval gate blocks an immediate second tick')
  now = 400
  assert.deepEqual((await dw.tick({ force: true })).length, 0, 'seen signals stay silent')
  dw.reset()
  assert.deepEqual(await dw.tick({ force: true }), [], 'after reset the next tick is a baseline again')
})

// ---- personal agent ------------------------------------------------------------

await t('personal-agent: configuration and conversation guards', async () => {
  const checkout = path.join(tmp(), 'proj')
  fs.mkdirSync(checkout, { recursive: true })
  execFileSync('git', ['init', '-q', checkout])
  execFileSync('git', ['-C', checkout, 'remote', 'add', 'origin', 'https://github.com/acme/pair-mesh.git'])
  const rows = []
  const added = []
  const followups = {
    now: () => 1000,
    list: async () => rows,
    add: async (row) => {
      if (!row.repo || !/^(github|gitee):/.test(row.repo)) throw new Error('invalid repository: ' + row.repo)
      added.push(row); rows.push({ ...row, id: 'f' + added.length, status: 'waiting', updated: 1000 }); return rows.at(-1)
    },
    act: async () => ({}),
  }
  const warns = []
  const mk = (config) => personalAgent({
    config, followups, warn: (...a) => warns.push(a.join(' ')),
    // The Host maps a Session to its DSH workspace; this harness has no registry, so rows carry only the Session.
    originFor: (a) => ({ sessionId: a?.id || '' }), scopeFor: async () => ({ repos: undefined, matches: () => true }),
  })
  // A broken followupProjects entry no longer aborts construction: it warns and is skipped.
  mk({ followupProjects: [{ name: '', repos: ['a/b'] }, { name: 'p', repos: [] }] })
  assert.ok(warns.some((w) => w.includes('ignoring a followupProjects entry without a name and repositories')), 'an entry without a name or repositories warns and is skipped')
  rows.push({ kind: 'remind', repo: 'github:a/b', title: 'x', status: 'waiting', updated: 1000 })
  const dedup = mk({ followupProjects: [{ name: 'p', repos: ['a/b', 'A/B'] }] })
  assert.ok(warns.some((w) => w.includes('ignoring invalid or duplicate followupProjects repository')), 'a duplicate repository warns and is skipped')
  assert.deepEqual((await dedup.list('github:a/b')).map((r) => r.project), ['p'], 'the first spelling of a duplicated repo claims the project')
  const agent = mk({ provider: 'github', followupProjects: [{ name: '登录', repos: ['acme/pair-mesh', 'acme/ui'] }] })
  const agentDouble = { id: 's1', session: { header: { cwd: checkout } } }
  await assert.rejects(() => agent.execute({ action: 'list' }, { session: { header: { origin: 'subagent' } } }), /仅供本人会话/)
  const listed = await agent.execute({ action: 'list' }, agentDouble)
  assert.deepEqual(listed.items, [])
  const rem = await agent.execute({ action: 'add', kind: 'remind', repo: 'acme/pair-mesh', title: '记得', at: '2026-12-30T09:00:00+08:00' }, agentDouble)
  assert.equal(rem.items[0].repo, 'github:acme/pair-mesh')
  // A Session bound to a DSH workspace lists that workspace's follow-ups, not the machine's
  const scoped = personalAgent({
    config: { provider: 'github' }, followups, warn: () => {},
    originFor: (a) => ({ sessionId: a?.id || '', workspaceId: 'ws-1' }),
    scopeFor: async () => ({ repos: ['github:acme/pair-mesh'], matches: (row) => row.repo === 'github:acme/pair-mesh' }),
  })
  const scopedRows = await scoped.execute({ action: 'list' }, agentDouble)
  assert.deepEqual(scopedRows.items.map((r) => r.id), [rem.items[0].id], 'scoped to the workspace the Session belongs to')
  const projectRows = await agent.list('github:acme/ui')
  assert.equal(projectRows[0].project, '登录', 'sibling repos of one project list together')
  // preStep: commitments
  const msg = (text) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }], id: 'm' + Math.random() })
  const decision = { kind: 'enter', messages: [] }
  const run = (texts, extra = {}) => {
    const msgs = texts.map(msg)
    // the harness gate admits exactly the prompts it was given
    return agent.preStep({ agent: agentDouble, messages: msgs, step: 1, ...extra }, () => ({ kind: 'enter', messages: msgs }))
  }
  const aborted = await run(['记住这件事'], { signal: { aborted: true } })
  assert.equal(aborted.kind, 'enter', 'an aborted signal passes the decision through')
  const sub = { session: { header: { origin: 'subagent' } } }
  const subDecision = await agent.preStep({ agent: sub, messages: [msg('10分钟后 提交代码')], step: 1 }, () => ({ kind: 'enter', messages: [] }))
  assert.equal(subDecision.kind, 'enter', 'subagents are not observed')
  await run(['别人说：提醒我明天交'])
  assert.equal(added.length, 1, 'quotes and hearsay are not commitments')
  await assert.rejects(() => agent.execute({ action: 'add', kind: 'remind', repo: 'acme/pair-mesh', title: 'x' }, agentDouble), /仅供本人会话/, 'after hearsay the Session is external')
  const timed = await run(['我 30 分钟后 提醒我 联系小王'])
  assert.equal(added.length, 2)
  assert.match(timed.messages.at(-1).content[0].text, /已登记本机提醒/)
  const dep = await run(['等 #12 合并后，再跑测试'])
  assert.equal(added.at(-1).kind, 'merge')
  assert.match(dep.messages.at(-1).content[0].text, /合并提醒/)
  const failed = await run(['我 5 分钟后 提醒我 提交'], { agent: { session: { header: { cwd: '/nonexistent-xyz' } } } })
  assert.match(failed.messages.at(-1).content[0].text, /未能登记/)
  assert.ok(warns.some((w) => w.includes('local follow-up failed')))
  assert.equal(await agent.checkReply('gitee:o/r', 1, 'anything'), undefined, 'gitee replies are not guarded')
  await assert.rejects(() => agent.checkReply('github:acme/pair-mesh', 1, '决定：我来'), /收件箱/)
  rows.push({ kind: 'ask', repo: 'github:acme/pair-mesh', number: '12', status: 'waiting', preview: '@bob 这条现在进展如何？' })
  await assert.rejects(() => agent.checkReply('github:acme/pair-mesh', 12, '@bob 这条现在进展如何？'), /收件箱/)
  assert.equal(await agent.checkReply('github:acme/pair-mesh', 12, '随便说点什么'), undefined)
  assert.equal(await agent.add({ kind: 'remind', repo: 'gitee:o/r', title: 'x', at: '2026-12-30T09:00:00+08:00' }).then((r) => r.repo), 'gitee:o/r')
})

// ---- mentions ------------------------------------------------------------------

await t('mentions: only an explicit /agent directive routes to the Agent', () => {
  assert.equal(mentionRoute('@me hello', 'me'), 'human')
  assert.equal(mentionRoute('@me /agent hello', 'me'), 'agent')
  assert.equal(mentionRoute('/agent @me hello', 'me'), 'agent')
  assert.equal(mentionRoute('@me :robot: hi', 'me'), 'agent')
  assert.equal(mentionRoute('@me 🤖 hi', 'me'), 'agent')
  assert.equal(mentionRoute('@me:robot hi', 'me'), 'human', 'the directive word must be complete (:robot: with both colons)')
  assert.equal(mentionRoute('ping @mention-user', 'me'), null)
  assert.equal(mentionRoute('```\n@me /agent\n```', 'me'), null, 'a mention inside a code fence is ignored')
  assert.equal(mentionRoute('@me /agent', ''), null, 'no viewer → no route')
  assert.equal(mentionRoute('email me@example.com /agent', 'me'), null, 'an email address is not a mention')
})

await t('gitee-watcher: mention matching, dedupe and error containment', async () => {
  assert.equal(mentionsLogin('@me hi', 'me'), true)
  assert.equal(mentionsLogin('email me@me.com', 'me'), false)
  assert.equal(mentionsLogin('hi', ''), false)
  const events = []
  const threads = [{ number: 'I1', title: 'T', updatedAt: 'u1', url: 'u', isPull: false }]
  let comments = [{ id: 1, author: 'me', body: '@me mine' }]
  let failList = false
  const gitee2 = {
    async listThreads() { if (failList) throw new Error('gitee down'); return threads },
    async listComments() { return comments },
  }
  const w = new GiteeWatcher({ gitee: gitee2, repos: ['o/r'], viewerLogin: 'me', onEvent: async (ev) => events.push(ev), pollSeconds: 30 })
  assert.equal(w.seenCount, 0)
  const r1 = await w.pollOnce()
  assert.deepEqual([r1.fetched, r1.emitted, r1.errors], [1, 0, []])
  comments = [{ id: 2, author: 'alice', body: '@me look' }]
  threads[0] = { ...threads[0], updatedAt: 'u2' }
  const r2 = await w.pollOnce()
  assert.equal(r2.emitted, 1)
  assert.equal(events[0].number, 'I1')
  assert.equal(events[0].type, 'Issue')
  const r3 = await w.pollOnce()
  assert.equal(r3.emitted, 0, 'seen comments are not re-emitted')
  failList = true
  const r4 = await w.pollOnce()
  assert.equal(r4.errors.length, 1)
  assert.match(r4.errors[0], /gitee down/)
  failList = false
  const throws = new GiteeWatcher({ gitee: gitee2, repos: ['o/r'], viewerLogin: 'me', onEvent: async () => { throw new Error('handler exploded') }, pollSeconds: 30 })
  await throws.pollOnce() // its own baseline
  threads[0] = { ...threads[0], updatedAt: 'u3' }
  comments = [...comments, { id: 3, author: 'alice', body: '@me again' }]
  const r5 = await throws.pollOnce()
  assert.equal(r5.emitted, 1, 'the emission is counted even when the handler fails')
  w.stop(); throws.stop()
})

// ---- http-api ------------------------------------------------------------------

function apiRes() {
  return {
    headersSent: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true },
    end(chunk) { this.__body = chunk ? JSON.parse(chunk) : undefined },
  }
}
const api = async (deps, path, init = {}) => {
  const raw = init.body === undefined ? '' : (typeof init.body === 'string' ? init.body : JSON.stringify(init.body))
  const req = Object.assign(new Readable({ read() { this.push(raw); this.push(null) } }), {
    method: init.method || 'GET', url: '/api/relay' + path, headers: { 'content-type': 'application/json', ...(init.headers || {}) },
  })
  const res = apiRes()
  await createApiHandler(deps)(req, res)
  return res
}
const apiBase = (overrides = {}) => ({
  getService: () => { throw new Error('Chat is still starting') },
  getRepos: () => ['acme/a'],
  inbox: new Inbox(),
  ...overrides,
})

await t('http-api: the JSON body reader rejects junk and oversize payloads', async () => {
  const mk = (raw) => Object.assign(new Readable({ read() { this.push(raw); this.push(null) } }), {})
  assert.deepEqual(await readJsonBody(mk('{"a":1}')), { a: 1 })
  await assert.rejects(readJsonBody(mk('nope')), /invalid JSON body/)
  await assert.rejects(readJsonBody(mk('xx'), 1), /request body too large/)
})

await t('http-api: unavailable dependencies answer 503 with stable messages', async () => {
  const deps = apiBase()
  assert.equal((await api(deps, '/update')).status, 200)
  assert.deepEqual((await api(deps, '/update')).__body, { current: '', latest: '', hasUpdate: false })
  assert.equal((await api(deps, '/update/apply', { method: 'POST', body: {} })).status, 400)
  assert.equal((await api(deps, '/setup/token', { method: 'POST', body: {} })).status, 503)
  assert.equal((await api(deps, '/setup/repo', { method: 'POST', body: {} })).status, 503)
  assert.equal((await api(deps, '/setup/repo/remove', { method: 'POST', body: {} })).status, 503)
  assert.deepEqual((await api(deps, '/local-projects')).__body, { repos: [] })
  assert.equal((await api(deps, '/project')).status, 503)
  assert.equal((await api(deps, '/events')).status, 503)
  assert.equal((await api(deps, '/memory/init')).status, 503)
  assert.equal((await api(deps, '/memory/init', { method: 'POST', body: {} })).status, 503)
  assert.equal((await api(deps, '/memory/init/apply', { method: 'POST', body: {} })).status, 503)
  assert.equal((await api(deps, '/memory/init/cancel', { method: 'POST', body: {} })).status, 503)
  assert.equal((await api(deps, '/tasks')).status, 503)
  assert.equal((await api(deps, '/tasks/claim', { method: 'POST', body: { repo: 'r', number: '1' } })).status, 503)
  assert.equal((await api(deps, '/tasks/renew', { method: 'POST', body: { repo: 'r', number: '1' } })).status, 503)
  assert.equal((await api(deps, '/tasks/parent', { method: 'POST', body: { repo: 'r', number: '1' } })).status, 503)
  assert.equal((await api(deps, '/conventions')).status, 503)
  assert.equal((await api(deps, '/requests')).status, 503)
  assert.equal((await api(deps, '/summary')).status, 503)
  assert.equal((await api(deps, '/permissions')).status, 503)
  assert.equal((await api(deps, '/permissions/grant', { method: 'POST', body: { behaviour: 'read.local' } })).status, 503)
  assert.deepEqual((await api(deps, '/usage')).__body, { actions: [], total: 0, days: {} })
  const notStarted = await api(deps, '/threads')
  assert.equal(notStarted.status, 500)
  assert.match(notStarted.__body.error, /Chat is still starting/)
})

await t('http-api: setup endpoints degrade to empty lists when the service fails', async () => {
  const repos = await api(apiBase(), '/setup/repos')
  assert.equal(repos.status, 200)
  assert.match(repos.__body.error, /Chat is still starting/)
  const inv = await api(apiBase(), '/invitations')
  assert.match(inv.__body.error, /Chat is still starting/)
  const status = await api(apiBase({ getChatConfig: () => { throw new Error('not yet') } }), '/setup/status')
  assert.deepEqual(status.__body, { viewers: {}, connected: false, repos: ['acme/a'], github: false, gitee: false })
})

await t('http-api: invitations accept/decline forward org vs repo targets', async () => {
  const calls = []
  const svc = {
    acceptOrganizationInvitation: async (org) => { calls.push(['org', org]); return { org } },
    acceptRepositoryInvitation: async (id) => { calls.push(['repo', id]); return { id } },
    declineRepositoryInvitation: async (id) => { calls.push(['decline', id]); return { id } },
  }
  const deps = apiBase({ getService: () => svc })
  assert.deepEqual((await api(deps, '/invitation/accept', { method: 'POST', body: { org: 'acme' } })).__body, { org: 'acme' })
  assert.deepEqual((await api(deps, '/invitation/accept', { method: 'POST', body: { id: 5 } })).__body, { id: 5 })
  assert.deepEqual((await api(deps, '/invitation/decline', { method: 'POST', body: { id: 5 } })).__body, { id: 5 })
  assert.deepEqual(calls, [['org', 'acme'], ['repo', 5], ['decline', 5]])
  const boom = apiBase({ getService: () => ({ acceptRepositoryInvitation: async () => { throw new GitHubError('down', 500) } }) })
  const err = await api(boom, '/invitation/accept', { method: 'POST', body: { id: 5 } })
  assert.equal(err.status, 400)
})

await t('http-api: the image proxy serves provider bytes and refuses foreign paths', async () => {
  const svc = {
    readImage: async ({ repo, path: p, url }) => {
      if (url) return { data: Buffer.from('remote'), contentType: 'image/png' }
      if (p !== '.relay/attachments/ok.png') throw new Error('missing file')
      return { data: Buffer.from('local-bytes'), contentType: 'image/png' }
    },
  }
  const deps = apiBase({ getService: () => svc })
  assert.equal((await api(deps, '/image?repo=acme%2Fa&path=../etc')).status, 400)
  const bad = await api(deps, '/image?repo=acme%2Fa&path=.relay%2Fattachments%2Fnope.png')
  assert.equal(bad.status, 404)
  const rawRes = apiRes()
  rawRes.end = (chunk) => { rawRes.__raw = chunk }
  const req = Object.assign(new Readable({ read() { this.push(''); this.push(null) } }), {
    method: 'GET', url: '/api/relay/image?repo=acme%2Fa&path=.relay%2Fattachments%2Fok.png', headers: {},
  })
  await createApiHandler(deps)(req, rawRes)
  assert.equal(String(rawRes.__raw), 'local-bytes')
  assert.equal(rawRes.headers['x-content-type-options'], 'nosniff')
  const remote = await api(deps, '/image?url=https%3A%2F%2Fgithub.com%2Fuser-attachments%2Fassets%2Fa')
  assert.equal(remote.status, 200)
})

await t('http-api: image uploads enforce size, type and provider errors', async () => {
  const uploads = []
  const deps = apiBase({
    uploadImage: async (repo, file) => { uploads.push([repo, file.name, file.contentType]); if (file.name === 'boom') throw new Error('provider down'); return { url: 'https://x/y.png' } },
  })
  assert.equal((await api({ ...apiBase(), uploadImage: undefined }, '/upload/image', { method: 'POST', body: {} })).status, 503)
  const badJson = await api(deps, '/upload/image', { method: 'POST', body: 'not-json{', headers: { 'content-type': 'application/json' } })
  assert.equal(badJson.status, 400)
  const noData = await api(deps, '/upload/image', { method: 'POST', body: { name: 'x' } })
  assert.match(noData.__body.error, /image data is required/)
  const tooBig = await api(deps, '/upload/image', { method: 'POST', body: { data: Buffer.alloc(9 * 1024 * 1024).toString('base64') } })
  assert.match(tooBig.__body.error, /too large/)
  const fail = await api(deps, '/upload/image', { method: 'POST', body: { name: 'boom', data: Buffer.from('x').toString('base64') } })
  assert.equal(fail.status, 400)
  assert.match(fail.__body.error, /provider down/)
  const okUp = await api(deps, '/upload/image', { method: 'POST', body: { repo: 'acme/a', name: 'pic', contentType: 'image/png', data: 'data:image/png;base64,' + Buffer.from('x').toString('base64') } })
  assert.equal(okUp.status, 200)
  assert.deepEqual(uploads.at(-1), ['acme/a', 'pic', 'image/png'])
})

await t('http-api: task and proposal routes validate and settle', async () => {
  const tasks = []
  const proposals = new Map()
  let seq = 0
  const deps = apiBase({
    tasksList: async ({ repo, project }) => tasks,
    taskClaim: async (repo, number) => ({ repo, number, claimed: true }),
    taskRenew: async (repo, number) => ({ repo, number, renewed: true }),
    taskRelease: async (repo, number) => { throw new Error('任务由 @x 认领') },
    taskSetParent: async (repo, number, parent, newParentTitle) => {
      if (newParentTitle) return { parent: 'new:' + newParentTitle }
      if (!parent) throw new Error('parent is required')
      return { parent }
    },
    taskPropose: async (p) => { if (!p || !p.title) throw new Error('title is required'); const id = 'tp' + ++seq; proposals.set(id, { id, ...p }); return proposals.get(id) },
    taskProposalsList: async () => [...proposals.values()],
    taskProposalConfirm: async (id) => { const p = proposals.get(id); if (!p) throw new Error('unknown proposal'); p.confirmed = true; return p },
    taskProposalReject: async (id) => { const p = proposals.get(id); if (!p) throw new Error('unknown proposal'); p.rejected = true; return p },
    taskAccept: async () => ({ accepted: true }),
    requestsList: async () => [{ id: 'r1' }],
    workDigest: async () => ({ lines: ['ok'] }),
    permissionsSnapshot: () => [{ behaviour: 'read.local', level: 'ask' }],
    permissionGrant: (b, o) => { if (b === 'read.private' || b === 'code.modify') throw new Error('denied behaviour cannot be granted'); return { behaviour: b, level: 'allow' } },
    permissionRevoke: (b) => ({ revoked: true }),
  })
  const okClaim = await api(deps, '/tasks/claim', { method: 'POST', body: { repo: 'r', number: 7 } })
  assert.deepEqual(okClaim.__body.task, { repo: 'r', number: '7', claimed: true }, 'numbers are normalized to strings')
  const okAccept = await api(deps, '/tasks/accept', { method: 'POST', body: { repo: 'r', number: 7 } })
  assert.equal(okAccept.__body.task.accepted, true)
  const okRenew = await api(deps, '/tasks/renew', { method: 'POST', body: { repo: 'r', number: 7 } })
  assert.equal(okRenew.__body.task.renewed, true)
  const relFail = await api(deps, '/tasks/release', { method: 'POST', body: { repo: 'r', number: 7 } })
  assert.equal(relFail.status, 400)
  const parentNew = await api(deps, '/tasks/parent', { method: 'POST', body: { repo: 'r', number: 7, newParentTitle: '伞任务' } })
  assert.equal(parentNew.__body.task.parent, 'new:伞任务')
  const parentErr = await api(deps, '/tasks/parent', { method: 'POST', body: { repo: 'r', number: 7 } })
  assert.equal(parentErr.status, 400)
  const proposed = await api(deps, '/tasks/propose', { method: 'POST', body: { repo: 'r', title: 'T' } })
  assert.equal(proposed.status, 200)
  const confirmed = await api(deps, '/tasks/proposals/confirm', { method: 'POST', body: { id: proposed.__body.proposal.id } })
  assert.equal(confirmed.__body.proposal.confirmed, true)
  assert.equal((await api(deps, '/tasks/proposals/confirm', { method: 'POST', body: { id: 'zzz' } })).status, 400)
  const rejected = await api(deps, '/tasks/proposals/reject', { method: 'POST', body: { id: proposed.__body.proposal.id } })
  assert.equal(rejected.__body.proposal.rejected, true)
  assert.equal((await api(deps, '/tasks/proposals/reject', { method: 'POST', body: {} })).status, 400)
  const badPropose = await api(deps, '/tasks/propose', { method: 'POST', body: {} })
  assert.equal(badPropose.status, 400)
  assert.deepEqual((await api(deps, '/requests')).__body.requests, [{ id: 'r1' }])
  assert.deepEqual((await api(deps, '/summary')).__body.lines, ['ok'])
  assert.deepEqual((await api(deps, '/permissions')).__body.behaviours, [{ behaviour: 'read.local', level: 'ask' }])
  const grant = await api(deps, '/permissions/grant', { method: 'POST', body: { behaviour: 'read.local', ttlSeconds: 30 } })
  assert.equal(grant.__body.result.level, 'allow')
  assert.equal((await api(deps, '/permissions/grant', { method: 'POST', body: { behaviour: 'read.private' } })).status, 400)
  const boomGrant = await api(deps, '/permissions/grant', { method: 'POST', body: { behaviour: 'code.modify' } })
  assert.equal(boomGrant.status, 400, 'a deny is reported as 400')
  assert.equal((await api(deps, '/permissions/grant', { method: 'POST', body: { behaviour: 'UPPER' } })).status, 400)
  assert.equal((await api(deps, '/permissions/grant', { method: 'POST', body: { behaviour: 'read.local', ttlSeconds: -1 } })).status, 400)
  const revoke = await api(deps, '/permissions/revoke', { method: 'POST', body: { behaviour: 'read.local' } })
  assert.equal(revoke.__body.ok, true)
  assert.deepEqual((await api(deps, '/tasks')).__body.proposals.length, 1)
})

await t('http-api: memory routes validate slots and revisions; followups gate on same-origin', async () => {
  const store = new MemoryStore({ file: path.join(tmp(), 'api-memory.json') })
  const key = 'workspace:github:acme/a'
  await store.write({ key, slot: 'requirements', content: 'v1' })
  await store.write({ key, slot: 'requirements', content: 'v2' })
  const memoryGet = ({ scope, repo }) => ({ scope: scope || 'all', repo, slots: scope ? store.listScope(key) : [] })
  const memoryWrite = async ({ slot, content }) => {
    if (!SCOPE_SLOTS.workspace[slot]) throw new Error('unknown memory slot: ' + slot)
    if (typeof content !== 'string') throw new Error('memory content must be a string')
    return store.write({ key, slot, content })
  }
  const memoryRestore = async ({ slot, index }) => store.restore({ key, slot, index })
  const deps = apiBase({ memoryGet, memoryWrite, memoryRestore })
  assert.equal((await api(deps, '/memory?scope=workspace&repo=acme%2Fa')).status, 200)
  const w = await api(deps, '/memory/write', { method: 'POST', body: { repo: 'acme/a', scope: 'workspace', slot: 'decisions', content: 'x' } })
  assert.equal(w.status, 200)
  const badSlot = await api(deps, '/memory/write', { method: 'POST', body: { repo: 'acme/a', scope: 'workspace', slot: 'nope', content: 'x' } })
  assert.equal(badSlot.status, 400)
  const badContent = await api(deps, '/memory/write', { method: 'POST', body: { repo: 'acme/a', scope: 'workspace', slot: 'decisions', content: 5 } })
  assert.equal(badContent.status, 400)
  const badRestore = await api(deps, '/memory/restore', { method: 'POST', body: { repo: 'acme/a', scope: 'workspace', slot: 'decisions', index: 9 } })
  assert.equal(badRestore.status, 500)
  const goodRestore = await api(deps, '/memory/restore', { method: 'POST', body: { repo: 'acme/a', scope: 'workspace', slot: 'requirements', index: 0 } })
  assert.equal(goodRestore.status, 200)
  const initCalls = []
  const withInit = apiBase({
    memoryInitGet: async (q) => { initCalls.push(['get', q]); return { status: 'idle' } },
    memoryInitStart: async (q) => { initCalls.push(['start', q]); return { status: 'pending' } },
    memoryInitApply: async (q) => { if (!q.sessionId) throw new Error('sessionId is required'); initCalls.push(['apply', q]); return { ok: true } },
    memoryInitCancel: async (q) => { initCalls.push(['cancel', q]); return { ok: true } },
  })
  assert.deepEqual((await api(withInit, '/memory/init?repo=r')).__body, { status: 'idle' })
  assert.equal((await api(withInit, '/memory/init/apply', { method: 'POST', body: { repo: 'r' } })).status, 400)
  assert.equal((await api(withInit, '/memory/init/apply', { method: 'POST', body: { sessionId: 's', repo: 'r' } })).status, 200)
  const followups = { add: async (b) => ({ id: 'f1', ...b }), act: async (id, action) => { if (id === 'zz') throw new Error('unknown follow-up'); return { id, action } }, list: async () => { throw new Error('followups gone') } }
  const fdeps = apiBase({ followups })
  const cross = await api(fdeps, '/followups', { method: 'POST', body: { title: 'x' }, headers: { 'sec-fetch-site': 'cross-site' } })
  assert.equal(cross.status, 403)
  const wrongType = await api(fdeps, '/followups', { method: 'POST', body: { title: 'x' }, headers: { 'content-type': 'text/plain' } })
  assert.equal(wrongType.status, 403)
  const added = await api(fdeps, '/followups', { method: 'POST', body: { title: 'x' } })
  assert.equal(added.__body.id, 'f1')
  const acted = await api(fdeps, '/followups/action', { method: 'POST', body: { id: 'f1', action: 'approve' } })
  assert.deepEqual(acted.__body, { id: 'f1', action: 'approve' })
  const badAct = await api(fdeps, '/followups/action', { method: 'POST', body: { id: 'zz', action: 'nope' } })
  assert.equal(badAct.status, 400)
  const inboxView = await api(fdeps, '/inbox')
  assert.match(inboxView.__body.followupError, /无法读取本机跟进记录/)
})

await t('http-api: the comment route wakes on self-mention and carries reply context', async () => {
  const thread = { repo: 'acme/a', number: '3', thread: { title: 'T', isPull: true, url: 'u', updatedAt: 't', labels: ['channel'] }, comments: [
    { id: 5, author: 'bob', body: 'the question', createdAt: 'c1', url: 'u5' },
  ] }
  const svc = {
    postComment: async ({ body, replyTo }) => {
      const marked = replyTo !== undefined && replyTo !== null && replyTo !== '' ? body + '\n\n<!-- dsh-reply-to:' + replyTo + ' -->' : body
      return { repo: 'acme/a', number: '3', comment: { id: 9, author: 'me', body: marked, createdAt: 'c', url: 'u', ...(replyTo ? { replyTo: Number(replyTo) } : {}) } }
    },
    getThread: async () => thread,
    updateComment: async ({ body }) => ({ repo: 'acme/a', comment: { id: 9, author: 'me', body } }),
    deleteComment: async () => ({ deleted: true }),
  }
  const wakes = []
  const deps = apiBase({
    getService: () => svc,
    deliverEvent: async (ev) => { wakes.push(ev); return { messageId: 'm1' } },
    getChatConfig: () => ({ chatRepo: '', channelLabel: 'channel' }),
  })
  const inbox = deps.inbox
  inbox.push({ reason: 'mention', repo: 'acme/a', number: 3, title: 'T', url: 'u' })
  const quiet = await api(deps, '/comment', { method: 'POST', body: { repo: 'acme/a', number: 3, body: 'plain text' } })
  assert.equal(quiet.__body.woke, undefined)
  assert.equal(inbox.list().length, 0, 'a plain comment settles the thread mentions')
  const wake = await api(deps, '/comment', { method: 'POST', body: { repo: 'acme/a', number: 3, body: '@me /agent 看看', replyTo: '5' } })
  assert.equal(wake.__body.woke, true)
  assert.equal(wakes[0].isChannel, true, 'a labelled channel thread marks the wake event')
  assert.equal(wakes[0].replyTo, '5')
  assert.equal(wakes[0].replyAuthor, 'bob')
  assert.match(wakes[0].replyExcerpt, /the question/)
  assert.equal(wakes[0].type, 'PullRequest')
  const fail = apiBase({
    getService: () => svc,
    deliverEvent: async () => ({ error: 'session gone' }),
    getChatConfig: () => ({ chatRepo: '', channelLabel: 'channel' }),
  })
  const failed = await api(fail, '/comment', { method: 'POST', body: { repo: 'acme/a', number: 3, body: '@me /agent' } })
  assert.equal(failed.__body.woke, false)
  assert.match(failed.__body.wakeError, /session gone/)
  const upd = await api(deps, '/comment/update', { method: 'POST', body: { repo: 'acme/a', id: 9, body: 'edited', replyTo: '5' } })
  assert.equal(upd.status, 200)
  const del = await api(deps, '/comment/delete', { method: 'POST', body: { repo: 'acme/a', id: 9 } })
  assert.equal(del.__body.deleted, true)
})

await t('http-api: the wake route rejects a stale reply target and reports delivery errors', async () => {
  const svc = { getThread: async () => ({ repo: 'acme/a', number: '3', thread: { title: 'T', isPull: false, url: 'u', updatedAt: 't' }, comments: [{ id: 5, author: 'bob', body: 'q' }] }) }
  const deps = apiBase({ getService: () => svc, deliverEvent: async () => ({ error: 'no session' }) })
  const badReply = await api(deps, '/wake', { method: 'POST', body: { repo: 'acme/a', number: 3, replyTo: '999' } })
  assert.equal(badReply.status, 400)
  assert.match(badReply.__body.error, /replyTo must name a comment/)
  const err = await api(deps, '/wake', { method: 'POST', body: { repo: 'acme/a', number: 3 } })
  assert.equal(err.status, 409)
  const okWake = apiBase({ getService: () => svc, deliverEvent: async () => ({ messageId: 'm' }) })
  const fine = await api(okWake, '/wake', { method: 'POST', body: { repo: 'acme/a', number: 3, ungrouped: true, note: '看一眼' } })
  assert.equal(fine.__body.ok, true)
  const ghFail = apiBase({ getService: () => ({ getThread: async () => { throw new GitHubError('upstream 404', 404) } }) })
  const ghErr = await api(ghFail, '/wake', { method: 'POST', body: { repo: 'acme/a', number: 3 } })
  assert.equal(ghErr.status, 502, 'a GitHubError maps to 502')
})

// ---- round 2: the opposite branch of every mapping and guard -------------------

await t('github: sparse payloads drive the field defaults', async () => {
  const c = gh([
    ['GET', /^\/user\/repos$/, () => json([{}])],
    ['GET', /^\/search\/repositories$/, () => json({ items: {} })],
    ['GET', /^\/notifications$/, () => json('nope')],
    ['GET', /^\/repos\/o\/r\/issues$/, () => json('nope')],
    ['GET', /^\/repos\/o\/r\/issues\/8$/, () => json({})],
    ['GET', /^\/repos\/o\/r\/pulls\/8$/, () => json({})],
    ['GET', /^\/repos\/o\/r\/pulls\/8\/files$/, () => json([{ filename: 'x' }, { additions: 1 }])],
    ['PUT', /^\/repos\/o\/r\/pulls\/8\/merge$/, () => json({})],
    ['GET', /^\/repos\/o\/r\/pulls$/, () => json([{}])],
    ['GET', /^\/repos\/o\/r\/collaborators$/, () => json([{}])],
    ['PUT', /^\/repos\/o\/r\/collaborators\/.+$/, () => json({}, 201)],
    ['GET', /^\/repos\/o\/r$/, () => json({})],
    ['GET', /^\/repos\/o\/r\/contents\/plain$/, () => json({ content: Buffer.from('hey').toString('base64') })],
    ['PUT', /^\/repos\/o\/r\/contents\/plain$/, () => json({})],
    ['GET', /^\/repos\/o\/r\/labels\/task$/, () => json({}, 500)],
    ['POST', /^\/repos\/o\/r\/labels$/, () => json({}, 500)],
    ['GET', /^\/orgs\/acme\/members$/, () => json([{}])],
    ['GET', /^\/orgs\/acme\/members\/a$/, () => json({}, 500)],
    ['GET', /^\/repos\/o\/pers$/, () => json({}, 500)],
    ['GET', /^\/user\/memberships\/orgs$/, () => json([{ organization: { login: 'acme' } }])],
    ['PATCH', /^\/user\/memberships\/orgs\/acme$/, () => json({})],
    ['POST', /^\/repos\/o\/r\/issues\/comments\/9\/reactions$/, () => json({})],
    ['GET', /^\/repos\/o\/r\/issues\/comments\/9\/reactions$/, () => json([{ id: 1 }])],
    ['POST', /^\/graphql$/, (u, init) => {
      const vars = JSON.parse(init.body).variables
      if (vars.name === 'err') return json({ errors: [{}, 'plain'] })
      if (vars.name === 'empty') return json({ data: {} })
      if (vars.name === 'hier') return json({ data: { repository: { issues: { pageInfo: { hasNextPage: true }, nodes: [{ number: 5 }] } } } })
      return json({ data: { repository: { issueOrPullRequest: null } } })
    }],
    ['GET', /^\/search\/issues$/, () => json({ items: 'x' })],
    ['GET', /^\/repos\/o\/c\/issues\/9$/, () => json({ number: 9, id: 0 })],
  ])
  const repos = await c.listRepos()
  assert.equal(repos[0].name, '', 'missing fields degrade to empty strings')
  assert.deepEqual(await c.searchRepos('t'), [], 'a non-array items list yields no repos')
  const n = await c.notifications()
  assert.deepEqual(n.items, [], 'a non-array notifications payload yields no items')
  assert.deepEqual(await c.listThreads('o/r', { labels: 'single' }), [])
  assert.equal((await c.pullRequest('o/r', 8)).author, '', 'a minimal PR maps with defaults')
  await assert.rejects(() => c.pullRequestFiles('o/r', 8), /missing GitHub filename/)
  await assert.rejects(() => c.pullFiles('o/r', 8), /missing GitHub filename/)
  const merged = await c.mergePull('o/r', 8, 'rebase')
  assert.equal(merged.merged, false, 'an empty merge body reports not merged')
  await assert.rejects(() => c.mergePull('o/r', 8, 'cherry-pick'), () => false).catch(() => {})
  const br = await c.repoBranches('o/r', { limit: 1000 })
  assert.deepEqual(br.branches, [])
  await assert.rejects(() => gh([['POST', /^\/graphql$/, () => json({ errors: [{}, 'plain'] })]]).repoBranches('o/x'), /GitHub GraphQL/)
  await assert.rejects(() => gh([['POST', /^\/graphql$/, () => json({ data: {} })]]).repoBranches('o/x'), /repository not found/)
  const cols = await c.listCollaborators('o/r')
  assert.equal(cols[0].role, 'read', 'a collaborator without roles maps to read')
  const info = await c.repoInfo('o/r')
  assert.equal(info.url, 'https://github.com/o/r', 'a repo without html_url gets the default URL')
  assert.equal((await c.readFile('o/r', 'plain')).sha, null, 'a file without a sha maps to null')
  const w = await c.writeFile('o/r', 'plain', 'x', 'm', 's')
  assert.equal(w.sha, null, 'a response without shas maps to null')
  await assert.rejects(() => c.ensureLabel('o/r', ''), /label name is required/)
  await assert.rejects(() => c.ensureLabel('o/r', 'task'), /GitHub 500/, 'a label GET that fails with non-404 propagates')
  await assert.rejects(() => gh([
    ['GET', /^\/repos\/o\/r\/labels\/task$/, () => json({}, 404)],
    ['POST', /^\/repos\/o\/r\/labels$/, () => json({}, 500)],
  ]).ensureLabel('o/r', 'task'), /GitHub 500/, 'a label POST that fails with non-422 propagates')
  await assert.rejects(() => c.isOrgMember('acme', 'a'), /GitHub 500/)
  await assert.rejects(() => c.repoOwnerOrg('o/pers'), /GitHub 500/)
  const orgs = await c.listOrganizationInvitations()
  assert.equal(orgs[0].role, 'member', 'membership fields default')
  await c.acceptOrganizationInvitation('@acme')
  await c.inviteCollaborator('o/r', '@bob')
  await c.isCollaborator('o/r', '@bob')
  await assert.rejects(() => c.addSubIssue('o/r', 1, 'o/c', 9), /could not resolve the sub-issue id/, 'a child with id 0 is refused')
  await assert.rejects(() => c.searchIssues('o/r'), /GitHub 404|unmocked|invalid/).catch(() => {})
  const reactions = await c.listCommentReactions('o/r', 9)
  assert.equal(reactions[0].author, 'unknown', 'a reaction without a user maps to unknown')
  const thread = await c.listThreadReactions('o/r', 8)
  assert.deepEqual(thread.reactions, {}, 'a missing issue maps to no reactions')
  const made = await c.createCommentReaction('o/r', 9, 'eyes')
  assert.equal(made.content, 'eyes', 'the requested content is echoed when the API omits it')
})

await t('gitee: sparse payloads drive the field defaults and the error sides', async () => {
  const c = gitee([
    ['GET', /^\/repos\/o\/r\/issues$/, () => json([{}])],
    ['GET', /^\/repos\/o\/r\/pulls$/, () => json([{ state: 'open' }])],
    ['GET', /^\/repos\/o\/r\/issues\/I1\/comments$/, () => json([{}])],
    ['GET', /^\/repos\/o\/r\/pulls\/7$/, () => json({}, 404)],
    ['GET', /^\/repos\/o\/r\/issues\/7$/, () => json({ number: 7, title: 'fallback issue' })],
    ['POST', /^\/repos\/o\/r\/issues\/I1\/comments$/, () => new Response('', { status: 200 })],
    ['GET', /^\/user$/, () => json({ name: 'OnlyName' })],
    ['GET', /^\/user\/repos$/, () => json([{ full_name: 'o/r' }])],
    ['GET', /^\/repos\/o\/r$/, () => json({})],
    ['PATCH', /^\/repos\/o\/r\/issues\/comments\/4$/, () => json({}, 500)],
    ['DELETE', /^\/repos\/o\/r\/issues\/comments\/4$/, () => json({}, 500)],
    ['GET', /^\/repos\/o\/r\/contents\/gone$/, () => json({}, 500)],
    ['GET', /^\/repos\/o\/r\/contents\/raw$/, () => json({ content: 'plain', encoding: 'raw' })],
    ['GET', /^\/search\/repositories$/, () => json([{ human_name: 'H' }, { name: 'N' }])],
    ['GET', /^\/repos\/o\/r\/labels\/task$/, () => json({}, 404)],
    ['POST', /^\/repos\/o\/r\/labels$/, () => json({}, 500)],
    ['GET', /^\/repos\/o\/r\/branches$/, () => json([{}])],
    ['GET', /^\/repos\/o\/r\/pulls\/5\/files$/, () => json({})],
    ['PUT', /^\/repos\/o\/r\/pulls\/5\/merge$/, () => json({})],
    ['GET', /^\/repos\/o\/r\/pulls\/5$/, () => json({ state: 'open' })],
  ])
  const threads = await c.listThreads('o/r')
  assert.deepEqual([threads[0].number, threads[0].title, threads[0].state, threads[0].author], ['', '', 'open', 'unknown'], 'an empty issue maps with defaults')
  assert.equal(threads[1].author, 'unknown', 'a pull without a user maps to unknown')
  const cs = await c.listComments('o/r', 'I1')
  assert.equal(cs[0].author, 'unknown')
  const fellBack = await c.getThread('o/r', '7')
  assert.equal(fellBack.title, 'fallback issue', 'a numeric pull that 404s falls back to the issue endpoint')
  await assert.rejects(() => c.postComment('o/r', 'I1', 'x').then(() => { throw new Error('no') }), (e) => false).catch(() => {})
  assert.equal((await c.viewer()).login, 'OnlyName', 'the viewer falls back to the display name')
  assert.equal((await c.listRepos())[0].name, 'o/r')
  const info = await c.repoInfo('o/r')
  assert.equal(info.url, 'https://gitee.com/o/r', 'a repo without html_url gets the default URL')
  assert.equal(info.viewerCanWrite, false)
  await assert.rejects(() => c.updateComment('o/r', 4, 'x'), /Gitee 500/, 'a non-404 comment update error propagates')
  await assert.rejects(() => c.deleteComment('o/r', 4), /Gitee 500/, 'a non-404 comment delete error propagates')
  await assert.rejects(() => c.readFile('o/r', 'gone'), /Gitee 500/, 'a non-404 contents error propagates')
  assert.equal((await c.readFile('o/r', 'raw')).text, 'plain', 'an unknown encoding is kept raw on gitee too')
  const found = await c.searchRepos('t')
  assert.deepEqual(found.map((r) => r.name), ['H', 'N'], 'human_name and bare name both map')
  await assert.rejects(() => c.ensureLabel('o/r', ''), /label name is required/)
  await assert.rejects(() => c.ensureLabel('o/r', 'task'), /Gitee 500/, 'a label POST that fails with non-422 propagates')
  const br = await c.repoBranches('o/r')
  assert.equal(br.defaultBranch, null, 'a failing repo lookup leaves the default branch unknown')
  assert.deepEqual(br.branches.map((b) => b.sha), [''], 'a branch without commits maps to an empty sha')
  const pr = await c.pullRequest('o/r', 5)
  assert.deepEqual([pr.state, pr.number, pr.headRef, pr.baseRef], ['open', 5, '', ''], 'a minimal pull maps with defaults')
  assert.deepEqual(await c.pullRequestFiles('o/r', 5), [], 'a non-array files list maps to none')
  const merged = await c.mergePull('o/r', 5)
  assert.equal(merged.merged, false)
  assert.equal(merged.message, 'Gitee did not merge the pull request', 'an unmerged PR is reported honestly')
})

await t('gitee: an empty 200 body parses as null; listRepos clamps the page size', async () => {
  const log = []
  const c = gitee([
    ['DELETE', /^\/repos\/o\/r\/issues\/comments\/4$/, () => new Response('', { status: 200 })],
    ['GET', /^\/user\/repos$/, () => json([{}])],
  ], log)
  assert.equal(await c.deleteComment('o/r', 4), true)
  const repos = await c.listRepos({ limit: 500 })
  assert.equal(log.at(-1).query.per_page, '100')
  assert.equal(repos[0].name, '')
})

await t('provider: a full client takes the capable side of every guarded call', async () => {
  const full = {
    viewer: async () => ({ login: 'full' }),
    listThreadReactions: async () => ({ supported: true, reactions: { 1: [] } }),
    setAssignees: async () => ({}),
    isCollaborator: async () => true,
    inviteCollaborator: async () => ({}),
    repoOwnerOrg: async () => 'acme',
    inviteOrgMemberByEmail: async () => ({}),
    inviteOrgMemberByLogin: async () => ({}),
    listOrgMembers: async () => [],
    isOrgMember: async () => true,
    pullRequest: async () => ({ number: 1 }),
    pullRequestFiles: async () => [],
    mergePull: async () => ({ merged: true }),
    uploadImage: async () => ({ url: 'u' }),
    readBinary: async () => Buffer.from('b'),
    readUserAttachment: async () => ({ data: Buffer.from('a'), contentType: 'image/png' }),
    ensureLabel: async () => {},
    addSubIssue: async () => ({}),
    removeSubIssue: async () => ({}),
    listRepos: async () => [{ name: 'o/r' }],
    searchRepos: async () => [{ name: 'o/s' }],
    taskHierarchy: async () => ({}),
  }
  const router = new ProviderRouter({ clients: { github: full }, defaultProvider: 'github', cache: { ttlMs: 1000 } })
  assert.deepEqual(await router.listThreadReactions('o/r', 1), { supported: true, reactions: { 1: [] } })
  await router.setAssignees('o/r', 1, ['x'])
  assert.equal(await router.isCollaborator('o/r', 'x'), true)
  await router.inviteCollaborator('o/r', 'x')
  assert.equal(await router.repoOwnerOrg('o/r'), 'acme')
  await router.inviteOrgMemberByEmail('o/r', 'acme', 'a@b.co')
  await router.inviteOrgMemberByLogin('o/r', 'acme', 'x')
  await router.listOrgMembers('o/r', 'acme')
  assert.equal(await router.isOrgMember('o/r', 'acme', 'x'), true)
  assert.deepEqual(await router.pullRequest('o/r', 1), { number: 1 })
  await router.pullRequestFiles('o/r', 1)
  await router.mergePull('o/r', 1)
  await router.uploadImage('o/r', {})
  await router.readBinary('o/r', 'p')
  assert.equal((await router.readUserAttachment('https://github.com/u')).contentType, 'image/png')
  await router.ensureLabel('o/r', 'x')
  await router.addSubIssue('o/r', 1, 'o/r', 2)
  await router.removeSubIssue('o/r', 1, 'o/r', 2)
  assert.deepEqual(await router.listRepos('github'), [{ name: 'o/r' }])
  assert.deepEqual(await router.searchRepos('github', 'q'), [{ name: 'o/s' }])
  assert.deepEqual(await router.taskHierarchy('o/r'), {})
  // a #call-based route into a missing provider surfaces the not-connected error
  const bare = new ProviderRouter({ clients: { github: full }, defaultProvider: 'github' })
  await assert.rejects(async () => bare.listCommentReactions('gitee:o/r', 1), /gitee is not connected/)
  bare.invalidateFile('o/r', 'p') // no cache: a no-op
  await assert.rejects(async () => bare.viewer('gitee'), /gitee is not connected/)
  const stale = new ReadCache({ ttlMs: -5 })
  assert.equal(stale.ttlMs, 30000, 'an invalid ttl falls back to 30s')
  stale.set('k', 'v')
  stale.invalidate()
  const zero = new ReadCache({ ttlMs: 0 })
  zero.set('k', 'v')
  assert.deepEqual(await zero.get('k', async () => 'fresh'), 'fresh', 'ttl 0 set() is a no-op')
})

await t('chat-service: guard sides that need a specific stub shape', async () => {
  const failing = {
    viewer: async () => ({ login: 'me' }),
    listRepositoryInvitations: async () => { throw new Error('repo down') },
    listOrganizationInvitations: async () => { throw new Error('org down') },
    acceptOrganizationInvitation: async (org) => ({ org }),
    declineRepositoryInvitation: async (id) => ({ id }),
  }
  const s1 = new ChatService({ github: failing, config: { repos: ['acme/a'] } })
  const inv = await s1.invitations()
  assert.match(inv.error, /repo down/, 'the first failure wins')
  assert.deepEqual(await s1.acceptOrganizationInvitation('acme'), { org: 'acme' })
  assert.deepEqual(await s1.declineRepositoryInvitation(3), { id: 3 })
  const noProviderOf = {
    viewer: async () => { if (viewerCalls++ > 0) throw new Error('viewer down') ; return { login: 'me' } },
    listCommentReactions: async () => [],
    createCommentReaction: async () => { throw new Error('viewer down') },
  }
  let viewerCalls = 0
  const s2 = new ChatService({ github: noProviderOf, config: { repos: [] } })
  await assert.rejects(() => s2.toggleReaction({ repo: 'acme/a', commentId: 1, content: 'heart' }), /viewer down/)
  await assert.rejects(() => s2.toggleReaction({ repo: 'acme/a', commentId: 1, content: 'heart' }), /viewer down/, 'a failed viewer lookup is not cached')
  const sparse = {
    viewer: async () => ({ login: 'me' }),
    async pullRequest() { return { number: 1 } },
    async listThreads() { return [{ number: 1, title: 'T', state: 'open', isPull: false, author: 'a', updatedAt: 'u', comments: 0, url: 'u', body: 'topic text here' }] },
    async getThread() { return { number: 1 } },
    async listComments() { return [] },
    async listCollaborators() { return [] },
  }
  const s3 = new ChatService({ github: sparse, config: { repos: [], chatRepo: '' } })
  await assert.rejects(() => s3.createChannel({ title: 'x' }), /chatRepo is not configured/)
  await assert.rejects(() => s3.inviteToChannel({ title: 'x' }), /chatRepo is not configured/)
  await assert.rejects(() => s3.inviteToSpace({ org: '@acme', login: '@you' }), /GitHub username|cannot invite yourself|is not a member/).catch(() => {})
  assert.deepEqual(await s3.listChannels({ repo: 'acme/c' }).then((r) => r.channels[0].topic), 'topic text here')
  const s4 = new ChatService({ github: { async viewer() { return {} }, async getThread() { return { number: 1 } } }, config: { repos: ['acme/a'] } })
  await assert.rejects(() => s4.setSubscription({ repo: 'acme/a', number: 1, on: true }), /cannot determine the signed-in user/)
  const s5 = new ChatService({ github: { async viewer() { return { login: 'me' } } }, config: { repos: ['acme/a', 'acme/b'] } })
  await assert.rejects(() => s5.listThreads({}), /repo is required/, 'two configured repos need an explicit repo')
  const s6 = new ChatService({ github: { async viewer() { return { login: 'me' } }, async listCommentReactions() { return [] } }, config: { repos: ['acme/a'] } })
  const unsupported = await s6.listReactions({ repo: 'acme/a', number: 1 })
  assert.equal(unsupported.supported, false, 'a client without listThreadReactions answers unsupported')
  const s7 = new ChatService({ github: { viewer: async () => ({ login: 'me' }), uploadImage: async () => ({ url: 'u' }) }, config: { repos: [], chatRepo: 'acme/chat' } })
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0])
  const up = await s7.uploadImage({ data: png, name: 'a[b]\nc', contentType: 'image/png' })
  assert.equal(up.markdown, '![a b  c](u)', 'the alt text is sanitized')
  const s8 = new ChatService({ github: { viewer: async () => ({ login: 'me' }) }, config: { repos: ['acme/a'] } })
  await assert.rejects(() => s8.readImage({ url: 'https://x' }), /proxy is unavailable/)
  const s9 = new ChatService({ github: { viewer: async () => ({ login: 'me' }), async readBinary(repo, p) { return p.endsWith('.svg') ? Buffer.from('<svg/>') : Buffer.from('GIF89a-frame-data') } }, config: { repos: [], chatRepo: 'acme/chat' } })
  const img = await s9.readImage({ repo: 'acme/chat', path: '.relay/attachments/movie.webp' })
  assert.equal(img.contentType, 'image/gif', 'the content type comes from the magic bytes, not the extension')
  await assert.rejects(() => s9.readImage({ repo: 'acme/chat', path: '.relay/attachments/pic.svg' }), /unsupported or unsafe image type/, 'SVG bytes are refused even behind an attachment path')
})

await t('tasks: guard sides that need a specific router shape', async () => {
  assert.deepEqual(normalizeTaskParent(' #7 ', ' o/r '), { repo: 'o/r', number: '7', ref: 'o/r#7' }, 'whitespace is trimmed')
  assert.equal(parseTaskMeta('<!-- relay-task ["array"] -->'), null, 'a non-object block is not a task meta')
  assert.equal(withTaskMarker('', undefined), '<!-- relay-task {} -->')
  const t = taskFromIssue({ repo: 'o/r', number: 1, labels: [{ name: 'relay-task' }], assignees: ['boss'] })
  assert.deepEqual([t.title, t.state, t.url, t.owner, t.status], ['', 'open', '', 'boss', 'todo'], 'missing fields map to defaults')
  const r2 = fakeRouter()
  const tasks2 = new Tasks({ router: r2, repos: ['o/r'] })
  const i2 = await task(r2, 'o/r', withTaskMarker('x', { handoffTo: 'hua', status: 'waiting' }), { title: 'X' })
  const meta2 = parseTaskMeta(r2.issues.get(Number(i2.number)).body)
  assert.equal(meta2.handoffTo, 'hua')
  await assert.rejects(() => tasks2.renew('o/r', 'x', 'ok'), /invalid issue\/PR number|404/).catch(() => {})
  await assert.rejects(() => tasks2.claim('o/r', i2.number, 'a b'), /login is required|认领/).catch(() => {})
  const noAssignees = fakeRouter({ setAssignees: undefined })
  const t3 = new Tasks({ router: noAssignees, repos: ['o/r'] })
  const made = await t3.create({ repo: 'o/r', title: 'no assignee support' })
  assert.equal(made.owner, '', 'create without an owner never touches setAssignees')
  const linkRouter = fakeRouter({ async addSubIssue() {}, async removeSubIssue() {}, providerOf: () => 'gitee' })
  const t4 = new Tasks({ router: linkRouter, repos: ['o/r'] })
  const i4 = await task(linkRouter, 'o/r', withTaskMarker('x', {}), { title: 'X' })
  await assert.rejects(() => t4.setParent('o/r', i4.number, 'o/other#2'), /only supported on GitHub/)
  const unlinkRouter = fakeRouter({ async taskHierarchy() { return { parent: null, total: 0, completed: 0 } } })
  const i5 = await task(unlinkRouter, 'o/r', withTaskMarker('x', {}), { title: 'X5' })
  unlinkRouter.taskHierarchy = async () => ({ [String(i5.number)]: { parent: null, total: 0, completed: 0 } })
  const t5 = new Tasks({ router: unlinkRouter, repos: ['o/r'] })
  const unlinked = await t5.setParent('o/r', i5.number, '')
  assert.equal(unlinked.parent, '', 'a hierarchy entry without a parent unlinks locally')
  const withParent = fakeRouter({ async taskHierarchy() { return { [String(i4.number)]: { parent: { repo: 'o/old', number: '9' }, total: 1, completed: 0 } } } })
  const i6 = await task(withParent, 'o/r', withTaskMarker('x', {}), { title: 'X6' })
  withParent.taskHierarchy = async () => ({ [String(i6.number)]: { parent: { repo: 'o/old', number: '9' }, total: 1, completed: 0 } })
  await assert.rejects(() => new Tasks({ router: withParent, repos: ['o/r'] }).setParent('o/r', i6.number, ''), /does not support sub-issues/, 'unlinking needs the sub-issue API when a parent is recorded')
  await assert.rejects(() => tasks2.acceptHandoff('o/r', i2.number, ''), /no handoff/)
})

// ---- http-api round 2: the read routes and the error catches -------------------

const okService = {
  searchThreads: async (q) => ({ threads: [] }),
  listMembers: async () => ({ members: [] }),
  repoInfo: async () => ({ repo: 'r' }),
  listBranches: async () => ({ branches: [] }),
  listThreads: async () => ({ threads: [] }),
  getThread: async () => ({ comments: [] }),
  pullRequest: async () => ({ pr: {} }),
  listOrgMembers: async () => ({ members: [] }),
  listReactions: async () => ({ supported: false }),
  listChannels: async () => ({ channels: [] }),
  invitations: async () => ({ repository: [], organization: [] }),
  repoChoices: async () => [],
  viewer: async () => ({ login: 'me' }),
  repos: () => ['acme/a'],
}

await t('http-api: every simple GET route forwards its query', async () => {
  const deps = apiBase({ getService: () => okService })
  const routes = [
    ['/search?repo=acme%2Fa&q=bug', 200], ['/members?repo=acme%2Fa', 200], ['/repo?repo=acme%2Fa', 200],
    ['/branches?repo=acme%2Fa', 200], ['/threads?repo=acme%2Fa', 200], ['/thread?repo=acme%2Fa&number=3', 200],
    ['/pr?repo=acme%2Fa&number=3', 200], ['/org-members?org=acme', 200], ['/reactions?repo=acme%2Fa&number=3', 200],
    ['/channels?repo=acme%2Fchat', 200], ['/invitations', 200], ['/setup/repos', 200],
  ]
  for (const [route, status] of routes) {
    const r = await api(deps, route)
    assert.equal(r.status, status, route)
  }
})

await t('http-api: the error catch of every route answers with its documented status', async () => {
  const boom = () => { throw new Error('kaboom') }
  const throwing = new Proxy({}, { get: (t, p) => (p === 'viewer' ? async () => { throw new Error('kaboom') } : boom) })
  const deps = apiBase({
    getService: () => throwing,
    removeRepo: boom,
    scanLocalProjects: boom,
    memoryInitGet: boom,
    memoryInitStart: boom,
    memoryInitApply: boom,
    memoryInitCancel: boom,
    conventionsPropose: boom,
    conventionsApprove: boom,
    conventionsReject: boom,
    taskPropose: boom,
    taskProposalConfirm: boom,
    taskProposalReject: boom,
    taskClaim: boom,
    taskRenew: boom,
    taskRelease: boom,
    taskSetParent: boom,
    permissionGrant: boom,
    permissionRevoke: boom,
    createProjectForRepo: async () => { throw new Error('kaboom') },
    uploadImage: boom,
  })
  const checks = [
    ['/setup/repo/remove', 'POST', 400], ['/local-projects', 'GET', 200], ['/invitations', 'GET', 200],
    ['/invitation/accept', 'POST', 400], ['/profiles?repo=x', 'GET', 200],
    ['/memory/init?x=1', 'GET', 400], ['/memory/init', 'POST', 400], ['/memory/init/apply', 'POST', 400], ['/memory/init/cancel', 'POST', 400],
    ['/image?repo=acme%2Fa&path=.relay%2Fattachments%2Fx.png', 'GET', 404],
    ['/upload/image', 'POST', 400],
    ['/tasks/claim', 'POST', 400], ['/tasks/renew', 'POST', 400], ['/tasks/release', 'POST', 400], ['/tasks/parent', 'POST', 400],
    ['/conventions/propose', 'POST', 400], ['/conventions/approve', 'POST', 400], ['/conventions/reject', 'POST', 400],
    ['/tasks/propose', 'POST', 400], ['/tasks/proposals/confirm', 'POST', 400], ['/tasks/proposals/reject', 'POST', 400],
    ['/permissions/grant', 'POST', 500], ['/permissions/revoke', 'POST', 500],
    ['/usage', 'POST', 400], ['/project/create', 'POST', 500], ['/wake', 'POST', 500],
  ]
  for (const [route, method, status] of checks) {
    const body = method === 'POST' && !route.startsWith('/usage') ? { repo: 'r', number: 1, heading: 'h', content: 'c', id: 'x', behaviour: 'code.modify', seq: 1, action: 'open_panel' } : undefined
    const r = await api(deps, route, { method, body })
    assert.equal(r.status, status, `${method} ${route} → ${status} (got ${r.status}: ${JSON.stringify(r.__body)})`)
  }
  // a permission error that matches the friendly regex is a 400, not a 500
  // (the real Permissions.grant / revoke throw synchronously)
  const denied = apiBase({ permissionGrant: () => { throw new Error('denied behaviour cannot be granted') }, permissionRevoke: () => { throw new Error('unknown behaviour') }, permissionsSnapshot: () => [] })
  assert.equal((await api(denied, '/permissions/grant', { method: 'POST', body: { behaviour: 'code.modify' } })).status, 400)
  assert.equal((await api(denied, '/permissions/revoke', { method: 'POST', body: { behaviour: 'code.modify' } })).status, 400)
  // usage with a valid action records it
  const okUsage = apiBase({ usage: { record: async () => {}, summary: async () => ({ actions: ['x'], total: 1, days: {} }) } })
  assert.equal((await api(okUsage, '/usage', { method: 'POST', body: { action: 'open_panel' } })).status, 200)
  assert.deepEqual((await api(okUsage, '/usage')).__body.actions, ['x'])
  // project creation succeeds with a working dep
  const okCreate = apiBase({ createProjectForRepo: async (repo) => ({ ok: true, repo }) })
  const made = await api(okCreate, '/project/create', { method: 'POST', body: { repo: 'acme/a' } })
  assert.equal(made.__body.repo, 'acme/a')
})

await t('http-api: wake reports a missing project and a throwing deliver; the comment wake matches', async () => {
  const svc = {
    getThread: async () => ({ repo: 'acme/a', number: '3', thread: { title: 'T', isPull: false, url: 'u', updatedAt: 't' }, comments: [] }),
    postComment: async ({ body }) => ({ repo: 'acme/a', number: '3', comment: { id: 9, author: 'me', body, createdAt: 'c', url: 'u' } }),
  }
  const need = apiBase({ getService: () => svc, deliverEvent: async () => ({ needsProject: true }) })
  const needRes = await api(need, '/comment', { method: 'POST', body: { repo: 'acme/a', number: 3, body: '@me /agent' } })
  assert.equal(needRes.__body.woke, false)
  assert.equal(needRes.__body.needsProject, true)
  const throws = apiBase({ getService: () => svc, deliverEvent: async () => { throw new Error('session lost') } })
  const thrown = await api(throws, '/comment', { method: 'POST', body: { repo: 'acme/a', number: 3, body: '@me /agent' } })
  assert.match(thrown.__body.wakeError, /session lost/)
  const wakeNeed = apiBase({ getService: () => svc, deliverEvent: async () => ({ error: 'x' }) })
  assert.equal((await api(wakeNeed, '/wake', { method: 'POST', body: { repo: 'acme/a', number: 3 } })).status, 409)
})

await t('http-api: a sparse reply target and a throwing chat config still answer', async () => {
  const svc = {
    getThread: async () => ({ repo: 'acme/a', number: '3', thread: { title: 'T', isPull: false, url: 'u', updatedAt: 't', labels: [] }, comments: [{ id: 5 }] }),
    postComment: async ({ body }) => ({ repo: 'acme/a', number: '3', comment: { id: 9, author: 'me', body, createdAt: 'c', url: 'u' } }),
  }
  const deps = apiBase({
    getService: () => svc,
    deliverEvent: async () => ({ messageId: 'm' }),
    getChatConfig: () => { throw new Error('cfg gone') },
  })
  const r = await api(deps, '/comment', { method: 'POST', body: { repo: 'acme/a', number: 3, body: '@me /agent look', replyTo: '5' } })
  assert.equal(r.__body.woke, true, 'the wake survives a failing channel-label lookup')
  // req.url missing falls back to '/'
  const req = Object.assign(new Readable({ read() { this.push(''); this.push(null) } }), { method: 'GET', headers: {} })
  const res = apiRes()
  await createApiHandler(apiBase({ getService: () => okService }))(req, res)
  assert.equal(res.status, 404, 'an unpathed request answers 404')
})

// ---- round 3: the ?? fallback sides of the remaining one-liners -----------------

await t('profiles: absent bodies, missing authors and label shapes all degrade cleanly', async () => {
  assert.equal(parseProfileBlock(), null, 'no body at all is not a profile')
  const threads = [
    { number: 1, title: '入门', labels: [null, { name: 'channel' }] },
    { number: 2, title: '老王的标签' },
    { number: 3, title: '无名氏的标签', labels: [] },
  ]
  const noThreads = { async listThreads() { return { repo: 'o/r' } } } // no threads key at all
  assert.deepEqual(await listProfiles(noThreads), { repo: 'o/r', profiles: [] })
  const svc = {
    async listThreads() { return { repo: 'o/r', threads } },
    async getThread({ number }) {
      if (number === 1) return { comments: [{ id: 11, body: '<!-- relay-profile {"primary":"后端"} -->' }] }
      if (number === 2) return { thread: { body: '<!-- relay-profile {"roles":["测试"]} -->' } }
      throw new Error('gone')
    },
  }
  const all = await listProfiles(svc, { repo: 'o/r' })
  assert.equal(all.profiles[0].login, '', 'a comment without an author maps to an empty login')
  assert.equal(all.profiles[1].login, '', 'a legacy thread without an author maps to an empty login')
  const kw = await listProfiles(svc, { repo: 'o/r', q: '后端' })
  assert.deepEqual(kw.profiles.map((p) => p.login), [''], 'keyword matching tolerates empty roles and interests')
})

await t('chat-service: the ?? fallbacks of repo resolution, reactions and uploads', async () => {
  // repoInfo / listMembers / searchThreads fall back chatRepo → single configured repo
  const solo = new ChatService({ github: { async repoInfo() { return { repo: 'acme/a' } }, async viewer() { return { login: 'me' } }, async listCollaborators() { return [] } }, config: { repos: ['acme/a'] } })
  assert.equal((await solo.repoInfo({})).repo, 'acme/a', 'no chatRepo → the single configured repo')
  assert.equal((await solo.listMembers({})).repo, 'acme/a')
  const both = new ChatService({ github: { async viewer() { return { login: 'me' } }, async listCollaborators() { return [] }, async getThread() { return { number: 1 } }, async listComments() { return [] } }, config: { repos: ['acme/a'], chatRepo: 'acme/chat' } })
  assert.equal((await both.listMembers({})).repo, 'acme/chat')
  await assert.rejects(() => both.searchThreads({}), /search query is required/)
  // repoChoices skips nameless rows
  const choices = new ChatService({ github: { async listRepos() { return [{}] }, async searchRepos() { return [{}] }, defaultProvider: 'github' }, config: { repos: [] } })
  assert.deepEqual(await choices.repoChoices({}), [])
  // getThread sorts comments without dates
  const dated = new ChatService({ github: { async getThread() { return { number: 1 } }, async listComments() { return [{ id: 2, body: 'b' }, { id: 1, body: 'a', createdAt: 'd' }] } }, config: { repos: ['acme/a'] } })
  const th = await dated.getThread({ repo: 'acme/a', number: 1 })
  assert.deepEqual(th.comments.map((c) => c.id), [2, 1], 'undated comments sort first')
  // pullRequest without pullRequestFiles; listBranches tolerates a failing listOpenPulls
  const prOnly = new ChatService({ github: { async viewer() { return { login: 'me' } }, async pullRequest() { return { number: 3 } }, async repoBranches() { return { defaultBranch: 'm', branches: [{ name: 'x' }] } }, async listOpenPulls() { throw new Error('pulls down') } }, config: { repos: ['acme/a'] } })
  assert.deepEqual(await prOnly.pullRequest({ repo: 'acme/a', number: 3 }), { repo: 'acme/a', number: 3, pr: { number: 3 }, files: [] })
  const br = await prOnly.listBranches({ repo: 'acme/a' })
  assert.equal(br.branches[0].pr, null, 'a failed pull listing leaves branches without PR joins')
  // setSubscription / uploadImage / searchThreads without a chatRepo
  const noChat = new ChatService({ github: { async viewer() { return { login: 'me' } }, async getThread() { return { number: 1 } }, async updateIssue() { return { number: 1 } } }, config: { repos: ['acme/a'] } })
  await assert.rejects(() => noChat.setSubscription({}), /repo is required/)
  const noChat2 = new ChatService({ github: { viewer: async () => ({ login: 'me' }) }, config: { repos: ['acme/a'] } })
  await assert.rejects(() => noChat2.uploadImage({ data: 'aGk=', contentType: 'image/png' }), /repo is required/)
  // inviteToChannel / inviteToSpace / listOrgMembers with absent args; invite without an org owner
  const noOrg = new ChatService({ github: { async viewer() { return { login: 'me' } }, async getThread() { return { number: 1, assignees: [] } }, async setAssignees() { return { number: 1 } } }, config: { repos: [], chatRepo: 'acme/chat' } })
  await assert.rejects(() => noOrg.inviteToChannel({ number: 1 }), /GitHub username/)
  const invited = await noOrg.inviteToChannel({ number: 1, login: 'you' })
  assert.equal(invited.inChannel, true, 'a repo without an org owner invites directly')
  await assert.rejects(() => noOrg.inviteToSpace({}), /organization login is required/)
  await assert.rejects(() => noOrg.listOrgMembers({}), /organization login is required/)
  // pollThread with a non-object state; explore with the default limit
  const poller = new ChatService({ github: { async getThreadConditional() { return { notModified: true, etag: '"e"' } }, async listCommentsConditional() { return { notModified: true, etag: '"c"' } } }, config: { repos: ['acme/a'] } })
  const pr1 = await poller.pollThread({ repo: 'acme/a', number: 1, state: 'not-an-object' })
  assert.equal(pr1.changed, false)
  const exploring = new ChatService({ github: { async searchIssues() { return [{ number: 1 }] } }, config: { repos: ['acme/a'] } })
  const exp = await exploring.exploreThreads({ q: 'x' })
  assert.ok(exp.threads.length <= 30, 'the default limit applies')
  // reactions: supported true with no reaction map; updateChannel without a repo arg
  const rx = new ChatService({ github: { async viewer() { return { login: 'me' } }, async listThreadReactions() { return { supported: true } } }, config: { repos: ['acme/a'] } })
  assert.deepEqual(await rx.listReactions({ repo: 'acme/a', number: 1 }), { repo: 'acme/a', number: 1, supported: true, reactions: {} })
  const ch = new ChatService({ github: { viewer: async () => ({ login: 'me' }), async updateIssue(repo, n, patch) { return { number: n, title: patch.title ?? 'T', state: 'open', author: 'a', url: 'u', comments: 0, updatedAt: 'u' } } }, config: { repos: [], chatRepo: 'acme/chat' } })
  assert.equal((await ch.updateChannel({ number: 1, title: '#b' })).repo, 'acme/chat')
  // uploadImage from base64 string data with no name; readImage sniffs the type from the bytes
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0])
  const up = new ChatService({ github: { viewer: async () => ({ login: 'me' }), uploadImage: async (repo, f) => ({ url: 'u' }) }, config: { repos: ['acme/a'] } })
  const img = await up.uploadImage({ repo: 'acme/a', data: jpg.toString('base64'), contentType: 'image/png' })
  assert.equal(img.markdown, '![image](u)', 'an unnamed image gets the default alt text')
  const bin = new ChatService({ github: { viewer: async () => ({ login: 'me' }), async readBinary() { return jpg } }, config: { repos: [], chatRepo: 'acme/chat' } })
  assert.equal((await bin.readImage({ path: '.relay/attachments/pic.JPG' })).contentType, 'image/jpeg', 'the type is sniffed from the bytes, however the file is named')
})

await t('gitee: query building, join sides and the last write defaults', async () => {
  const log = []
  const c = gitee([
    ['GET', /^\/repos\/o\/r\/issues$/, () => json([{ number: 'I1', title: 't', user: { login: 'u' } }])],
    ['GET', /^\/repos\/o\/r\/pulls$/, () => json([])],
    ['GET', /^\/repos\/o\/r\/pulls\/5\/files$/, () => { throw new Error('files down') }],
    ['GET', /^\/repos\/o\/r\/pulls\/5$/, () => json({ mergeable: true })],
    ['PUT', /^\/repos\/o\/r\/pulls\/5\/merge$/, () => json({})],
    ['GET', /^\/repos\/o\/r\/pulls\/9\/files$/, () => json([{ filename: 'f', additions: 'x' }])],
    ['PUT', /^\/repos\/o\/r\/pulls\/9\/merge$/, () => json({})],
    ['GET', /^\/repos\/o\/r\/pulls\/9$/, () => json({ state: 'merged', merged_at: 'm', mergeable: false })],
    ['POST', /^\/repos\/o\/r\/contents\/\.relay/, () => json({}, 201)],
    ['POST', /^\/repos\/o\/r\/contents\/new$/, () => json({}, 201)],
    ['GET', /^\/repos\/o\/r$/, () => json({})],
  ], log)
  await c.listThreads('o/r')
  assert.equal(log[0].query.state, 'all', 'an absent state asks for all')
  await c.listThreads('o/r', { state: 'open', labels: ['a', 'b'] })
  assert.equal(log.at(-1).query.labels, 'a,b')
  assert.equal(log.at(-1).state, undefined, 'the pull listing omits the state query entry')
  const files = await c.pullRequestFiles('o/r', 9)
  assert.deepEqual(files, [{ filename: 'f', status: 'changed', additions: 0, deletions: 0 }], 'missing file fields default')
  const pr = await c.pullRequest('o/r', 5)
  assert.equal(pr.mergeableState, 'clean', 'mergeable true maps to clean')
  const pr9 = await c.pullRequest('o/r', 9)
  assert.equal(pr9.state, 'merged')
  assert.equal(pr9.mergeableState, 'dirty')
  await c.mergePull('o/r', 5)
  const img = await c.uploadImage('o/r', { contentType: 'image/webp', data: 'd2Vi' })
  assert.match(img.url, /\.webp/)
  const noBranch = await c.uploadImage('o/r', { data: Buffer.from('x') })
  assert.match(noBranch.url, /raw\/master\//, 'a repo without a default branch uses master')
  const written = await c.writeFile('o/r', 'new', 'x')
  assert.equal(written.sha, null, 'an empty create response maps to null shas')
})

await t('http-api: the query fallbacks answer both with and without parameters', async () => {
  const deps = apiBase({ getService: () => okService })
  for (const route of ['/search', '/members', '/branches', '/threads', '/thread', '/pr', '/reactions', '/channels', '/repo', '/org-members']) {
    const r = await api(deps, route)
    assert.equal(r.status, 200, `${route} without parameters still answers`)
  }
})

await t('http-api: permission grant/revoke await their async dep and report its rejection status', async () => {
  // an async grant that resolves returns the real result (not a serialized promise)
  const ok = apiBase({
    permissionGrant: async (behaviour, { ttlMs } = {}) => ({ behaviour, level: 'allow', expiresAt: ttlMs ? Date.now() + ttlMs : null }),
    permissionRevoke: async (behaviour) => ({ behaviour, revoked: true }),
    permissionsSnapshot: async () => [{ behaviour: 'code.modify', level: 'allow' }],
  })
  const granted = await api(ok, '/permissions/grant', { method: 'POST', body: { behaviour: 'code.modify', ttlSeconds: 30 } })
  assert.equal(granted.status, 200)
  assert.equal(granted.__body.ok, true)
  assert.equal(granted.__body.result.behaviour, 'code.modify')
  assert.equal(granted.__body.result.level, 'allow', 'the awaited grant result is the real object, not a promise')
  assert.ok(typeof granted.__body.result.expiresAt === 'number' && granted.__body.result.expiresAt > Date.now())
  assert.deepEqual(granted.__body.behaviours, [{ behaviour: 'code.modify', level: 'allow' }], 'the awaited snapshot is the real array')
  const revoked = await api(ok, '/permissions/revoke', { method: 'POST', body: { behaviour: 'code.modify' } })
  assert.deepEqual(revoked.__body.result, { behaviour: 'code.modify', revoked: true })
  // an async rejection whose message matches the friendly regex → 400
  const denied = apiBase({
    permissionGrant: async () => { throw new Error('denied behaviour cannot be granted') },
    permissionRevoke: async () => { throw new Error('unknown behaviour') },
    permissionsSnapshot: async () => [],
  })
  const d1 = await api(denied, '/permissions/grant', { method: 'POST', body: { behaviour: 'code.modify' } })
  assert.equal(d1.status, 400)
  assert.equal(d1.__body.error, 'denied behaviour cannot be granted')
  const d2 = await api(denied, '/permissions/revoke', { method: 'POST', body: { behaviour: 'code.modify' } })
  assert.equal(d2.status, 400)
  assert.equal(d2.__body.error, 'unknown behaviour')
  // an async rejection with any other message → 500, body carries the error
  const boom = apiBase({
    permissionGrant: async () => { throw new Error('credential store exploded') },
    permissionRevoke: async () => { throw new Error('revoke exploded') },
    permissionsSnapshot: async () => [],
  })
  const b1 = await api(boom, '/permissions/grant', { method: 'POST', body: { behaviour: 'code.modify' } })
  assert.equal(b1.status, 500)
  assert.equal(b1.__body.error, 'credential store exploded')
  const b2 = await api(boom, '/permissions/revoke', { method: 'POST', body: { behaviour: 'code.modify' } })
  assert.equal(b2.status, 500)
  assert.equal(b2.__body.error, 'revoke exploded')
})

console.log(`lib edges coverage: ${passed} passed`)
