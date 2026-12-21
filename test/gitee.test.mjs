// GiteeClient adapter tests with a fake fetch (OpenAPI v5 shapes).
import assert from 'node:assert/strict'
import { GiteeClient } from '../lib/gitee.js'
import { createClient, defaultApiBase, GITHUB_DEFAULT_BASE } from '../lib/provider.js'
import { GitHubClient } from '../lib/github.js'

let passed = 0
const ok = (m) => { passed++; console.log('  ok  ', m) }
const t = async (m, fn) => { try { await fn(); ok(m) } catch (e) { console.error('  FAIL', m, '\n', e); process.exitCode = 1 } }

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })
const user = { login: 'giteeuser', name: 'G', avatar_url: 'http://a' }
const issue = { number: 'I9ABCD', title: 'Gitee issue', state: 'open', body: 'hello', user, comments: 2,
  created_at: '2026-12-18T00:00:00Z', updated_at: '2026-12-19T00:00:00Z', html_url: 'https://gitee.com/o/r/issues/I9ABCD' }
const comment = { id: 501, body: 'hi', user, created_at: '2026-12-19T01:00:00Z' }

function makeGitee(handler) {
  const calls = []
  const fetchImpl = async (url, init) => {
    const u = new URL(url)
    calls.push({ url, path: u.pathname.replace(/^\/api\/v5/, ''), query: u.searchParams, init })
    return handler(u, init)
  }
  const client = new GiteeClient({ token: 'gitee-token', apiBase: 'https://gitee.example/api/v5', fetchImpl })
  return { client, calls }
}

console.log('gitee adapter')

await t('provider factory picks the client and defaults per provider', () => {
  assert.equal(defaultApiBase('gitee'), 'https://gitee.com/api/v5')
  assert.equal(defaultApiBase('github'), GITHUB_DEFAULT_BASE)
  assert.ok(createClient({ provider: 'gitee', token: 'x' }) instanceof GiteeClient)
  assert.ok(createClient({ provider: 'github', token: 'x' }) instanceof GitHubClient)
  assert.throws(() => new GiteeClient({}), /access token is required/)
})

await t('viewer + access_token query param', async () => {
  const { client, calls } = makeGitee(() => json(user))
  const v = await client.viewer()
  assert.deepEqual(v, { login: 'giteeuser', name: 'G', avatarUrl: 'http://a' })
  assert.equal(calls[0].path, '/user')
  assert.equal(calls[0].query.get('access_token'), 'gitee-token')
})

await t('listThreads maps Gitee string issue numbers and state/labels params', async () => {
  const { client, calls } = makeGitee(() => json([issue]))
  const list = await client.listThreads('o/r', { state: 'all', labels: 'channel' })
  assert.equal(list.length, 1)
  assert.equal(list[0].number, 'I9ABCD')
  assert.equal(list[0].title, 'Gitee issue')
  assert.equal(list[0].author, 'giteeuser')
  assert.equal(list[0].comments, 2)
  assert.equal(list[0].isPull, false)
  assert.equal(calls[0].path, '/repos/o/r/issues')
  assert.equal(calls[0].query.get('state'), 'all')
  assert.equal(calls[0].query.get('labels'), 'channel')
  await client.listThreads('o/r', { state: 'open' })
  assert.equal(calls[1].query.get('state'), 'open')
})

await t('get/listComments/postComment/createIssue/updateIssue use the issue key in the path', async () => {
  const { client, calls } = makeGitee((u, init) => {
    if (init.method === 'GET' && u.pathname.endsWith('/comments')) return json([comment])
    if (init.method === 'POST' && u.pathname.endsWith('/comments')) return json({ ...comment, id: 900 })
    if (init.method === 'POST') return json(issue)
    if (init.method === 'PATCH') return json({ ...issue, title: 'renamed', state: 'closed' })
    return json(issue)
  })
  const th = await client.getThread('o/r', 'I9ABCD')
  assert.equal(th.number, 'I9ABCD')
  assert.equal(calls[0].path, '/repos/o/r/issues/I9ABCD')

  const cs = await client.listComments('o/r', 'I9ABCD')
  assert.equal(cs[0].id, 501)
  assert.equal(cs[0].author, 'giteeuser')

  const posted = await client.postComment('o/r', 'I9ABCD', 'reply')
  assert.equal(posted.id, 900)
  assert.equal(calls[2].init.method, 'POST')
  assert.match(calls[2].init.headers['Content-Type'], /x-www-form-urlencoded/)
  assert.equal(new URLSearchParams(calls[2].init.body).get('body'), 'reply')

  const created = await client.createIssue('o/r', '#新频道', 'topic', ['channel'])
  assert.equal(created.number, 'I9ABCD')
  assert.equal(calls[3].path, '/repos/o/issues')
  const cf = new URLSearchParams(calls[3].init.body)
  assert.equal(cf.get('repo'), 'r')
  assert.equal(cf.get('title'), '#新频道')
  assert.equal(cf.get('body'), 'topic')
  assert.equal(cf.get('labels'), 'channel')

  const updated = await client.updateIssue('o/r', 'I9ABCD', { title: 'renamed', state: 'closed' })
  assert.equal(updated.title, 'renamed')
  assert.equal(updated.state, 'closed')
  assert.equal(calls[4].init.method, 'PATCH')
  assert.equal(calls[4].path, '/repos/o/issues/I9ABCD')
  const uf = new URLSearchParams(calls[4].init.body)
  assert.equal(uf.get('repo'), 'r')
  assert.equal(uf.get('title'), 'renamed')
  assert.equal(uf.get('state'), 'closed')
})

await t('collaborators / search / branches map to the shared shapes', async () => {
  const { client, calls } = makeGitee((u) => {
    if (u.pathname.endsWith('/collaborators')) return json([
      { ...user, permissions: { pull: true, push: true, admin: true } },
      { ...user, login: 'writer', name: 'Writer', permissions: { pull: true, push: true, admin: false } },
      { ...user, login: 'reader', name: 'Reader', permissions: { pull: true, push: false, admin: false } },
    ])
    if (u.pathname.endsWith('/repos/o/r/issues')) return json([issue])
    if (u.pathname.endsWith('/branches')) return json([{ name: 'master', commit: { sha: 'aaa' } }])
    return json(issue)
  })
  const ms = await client.listCollaborators('o/r')
  assert.equal(ms[0].login, 'giteeuser')
  assert.equal(ms[0].role, 'admin')
  assert.equal(ms[1].role, 'write')
  assert.equal(ms[2].role, 'read')
  assert.equal(ms[0].name, 'G')
  assert.equal(calls[0].query.get('per_page'), '100')

  const sr = await client.searchIssues('o/r', '部署')
  assert.equal(sr.length, 1)
  assert.equal(sr[0].number, 'I9ABCD')
  const sc = calls[1]
  assert.equal(sc.path, '/repos/o/r/issues')
  assert.equal(sc.query.get('q'), '部署')
  assert.equal(sc.query.get('state'), 'all')
  assert.equal(sc.query.get('per_page'), '20')

  const br = await client.repoBranches('o/r')
  assert.equal(br.branches[0].name, 'master')
  assert.equal(br.branches[0].sha, 'aaa')
  assert.equal((await client.listOpenPulls('o/r')).length, 0)
})

await t('repoBranches reads default_branch from the repo and flags that branch (Gitee leaves it off the branch list)', async () => {
  const { client } = makeGitee((u) => {
    if (u.pathname.endsWith('/branches')) return json([{ name: 'dev', commit: { sha: 'b' } }, { name: 'main', commit: { sha: 'a' } }])
    if (u.pathname.endsWith('/repos/o/r')) return json({ default_branch: 'main' })
    return json(issue)
  })
  const br = await client.repoBranches('o/r')
  assert.equal(br.defaultBranch, 'main')
  assert.deepEqual(br.branches.map((b) => [b.name, b.isDefault]), [['dev', false], ['main', true]])
})

await t('repoInfo maps Gitee stars/forks/watchers/open items and repository facts', async () => {
  const { client } = makeGitee(() => json({
    private: false, public: true, html_url: 'https://gitee.com/o/r', permission: { pull: true },
    stargazers_count: 9, forks_count: 2, watches_count: 5, open_issues_count: 4,
    language: 'Go', pushed_at: '2026-12-20T11:00:00Z', default_branch: 'master', archived: false, fork: true,
  }))
  const info = await client.repoInfo('o/r')
  assert.equal(info.stars, 9)
  assert.equal(info.forks, 2)
  assert.equal(info.watchers, 5)
  assert.equal(info.openIssues, 4)
  assert.equal(info.language, 'Go')
  assert.equal(info.pushedAt, '2026-12-20T11:00:00Z')
  assert.equal(info.defaultBranch, 'master')
  assert.equal(info.isFork, true)
  assert.equal(info.isTemplate, false)
})

await t('listComments synthesizes #note_<id> URLs because the Gitee API sends no html_url', async () => {
  const { client } = makeGitee(() => json([comment]))
  const cs = await client.listComments('o/r', 'I9ABCD')
  assert.equal(cs[0].url, 'https://gitee.com/o/r/issues/I9ABCD#note_501')
})

await t('listOpenPulls maps Gitee pulls to the shared branch-list shape', async () => {
  const { client, calls } = makeGitee(() => json([{ number: 3, title: 'Fix it', html_url: 'https://gitee.com/o/r/pulls/3', head: { ref: 'dev' } }]))
  const ps = await client.listOpenPulls('o/r')
  assert.equal(calls[0].path, '/repos/o/r/pulls')
  assert.equal(calls[0].query.get('state'), 'open')
  assert.deepEqual(ps, [{ number: 3, title: 'Fix it', head: 'dev', url: 'https://gitee.com/o/r/pulls/3' }])
})

await t('repoBranches enriches each branch with its commit from the branch detail endpoint', async () => {
  const { client } = makeGitee((u) => {
    if (u.pathname.endsWith('/branches')) return json([{ name: 'main', commit: { sha: 'aaa' } }])
    if (u.pathname.endsWith('/branches/main')) return json({ name: 'main', commit: { sha: 'aaa', commit: { message: 'first line\nsecond', author: { name: 'Li', date: '2026-06-08T10:24:41+08:00' } } } })
    if (u.pathname.endsWith('/repos/o/r')) return json({ default_branch: 'main' })
    return json(issue)
  })
  const br = await client.repoBranches('o/r')
  assert.equal(br.branches[0].message, 'first line')
  assert.equal(br.branches[0].author, 'Li')
  assert.equal(br.branches[0].date, '2026-06-08T10:24:41+08:00')
  assert.equal(br.branches[0].isDefault, true)
})

await t('conditional helpers synthesize an ETag from the payload', async () => {
  const { client } = makeGitee((u) => u.pathname.endsWith('/comments') ? json([comment]) : json(issue))
  const a = await client.getThreadConditional('o/r', 'I9ABCD', undefined)
  assert.equal(a.notModified, false)
  assert.ok(a.etag)
  const b = await client.getThreadConditional('o/r', 'I9ABCD', a.etag)
  assert.equal(b.notModified, true)
  assert.equal(b.thread, null)
  const c = await client.listCommentsConditional('o/r', 'I9ABCD', undefined)
  assert.equal(c.notModified, false)
  assert.equal((await client.listCommentsConditional('o/r', 'I9ABCD', c.etag)).notModified, true)
})

await t('non-OK responses throw with status and Gitee message', async () => {
  const { client } = makeGitee(() => json({ message: 'Not Found' }, 404))
  await assert.rejects(() => client.getThread('o/r', 'I9ABCD'), /Gitee 404: Not Found/)
})

await t('ensureLabel checks then creates the Gitee label via form-urlencoded POST', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    const u = new URL(url)
    calls.push({ method: init.method, path: u.pathname.replace(/^\/api\/v5/, ''), body: init.body })
    if (init.method === 'GET') return json({ message: 'Not Found' }, 404)
    return json({ name: 'channel', color: '#1d76db' })
  }
  const c = new GiteeClient({ token: 't', apiBase: 'https://gitee.example/api/v5', fetchImpl })
  await c.ensureLabel('o/r', 'channel')
  assert.equal(calls.length, 2)
  assert.equal(calls[0].method, 'GET')
  assert.equal(calls[0].path, '/repos/o/r/labels/channel')
  assert.equal(calls[1].method, 'POST')
  assert.equal(calls[1].path, '/repos/o/r/labels')
  const f = new URLSearchParams(calls[1].body)
  assert.equal(f.get('name'), 'channel')
  assert.ok(f.get('color'))
})

await t('ensureLabel returns early when the Gitee label exists', async () => {
  let n = 0
  const fetchImpl = async () => { n++; return json({ name: 'channel' }) }
  const c = new GiteeClient({ token: 't', apiBase: 'https://gitee.example/api/v5', fetchImpl })
  await c.ensureLabel('o/r', 'channel')
  assert.equal(n, 1)
})

await t('updateComment / deleteComment use the Gitee issue-comment endpoints', async () => {
  const { client, calls } = makeGitee((u, init) => init.method === 'DELETE' ? new Response(null, { status: 204 }) : json({ ...comment, body: 'edited' }))
  const updated = await client.updateComment('o/r', 501, 'edited')
  assert.equal(updated.body, 'edited')
  await client.deleteComment('o/r', 501)
  assert.equal(calls[0].init.method, 'PATCH')
  assert.equal(calls[0].path, '/repos/o/r/issues/comments/501')
  assert.equal(new URLSearchParams(calls[0].init.body).get('body'), 'edited')
  assert.equal(calls[1].init.method, 'DELETE')
  assert.equal(calls[1].path, '/repos/o/r/issues/comments/501')
})

await t('setAssignees sends logins as a comma-joined form field; threads report assignees', async () => {
  const { client, calls } = makeGitee((u, init) => init.method === 'PATCH'
    ? json({ ...issue, assignees: [{ login: 'alice' }, { name: 'me' }] })
    : json(issue))
  const th = await client.setAssignees('o/r', 'I9ABCD', ['alice', 'me'])
  const patch = calls.find((c) => c.init.method === 'PATCH')
  assert.ok(patch, 'a PATCH was sent')
  assert.match(patch.init.body, /(^|&)assignees=alice%2Cme(&|$)/)
  assert.deepEqual(th.assignees, ['alice', 'me'])
})


await t('listRepos reads /user/repos with per_page only (Gitee rejects sort) and maps the same shape', async () => {
  const { client, calls } = makeGitee((u) => json([{ full_name: 'org/r', private: true, pushed_at: '2026-06-23T19:02:29+08:00', description: 'd', html_url: 'https://gitee.com/org/r.git' }]))
  const list = await client.listRepos({ limit: 5 })
  assert.equal(calls[0].path, '/user/repos')
  assert.equal(calls[0].query.get('per_page'), '5')
  assert.equal(calls[0].query.get('sort'), null, 'no sort param: Gitee answers 400 to it')
  assert.deepEqual(list, [{ name: 'org/r', private: true, pushedAt: '2026-06-23T19:02:29+08:00', description: 'd', fork: false, url: 'https://gitee.com/org/r' }])
})
await t('contents: readFile decodes base64 (object or array payload); directories and missing files are null', async () => {
  const file = { type: 'file', encoding: 'base64', sha: 'abc123', content: Buffer.from('# 约定\n时间字段').toString('base64') }
  const { client, calls } = makeGitee((u) => {
    if (u.pathname.endsWith('/README.md')) return json(file)
    if (u.pathname.endsWith('/wrapped.md')) return json([file])
    if (u.pathname.endsWith('/dir')) return json([{ type: 'dir', name: 'x' }])
    return json([])
  })
  assert.deepEqual(await client.readFile('o/r', 'README.md'), { text: '# 约定\n时间字段', sha: 'abc123' })
  assert.equal(calls[0].path, '/repos/o/r/contents/README.md')
  assert.equal((await client.readFile('o/r', 'wrapped.md')).text, '# 约定\n时间字段')
  assert.equal(await client.readFile('o/r', 'dir'), null)
  assert.equal(await client.readFile('o/r', 'missing.md'), null)
})

await t('writeFile creates via POST without sha and updates via PUT with sha (base64 form), returning content/commit sha', async () => {
  const { client, calls } = makeGitee(() => json({ content: { sha: 's2' }, commit: { sha: 'c2' } }))
  const created = await client.writeFile('o/r', '.pair/CONVENTIONS.md', 'hello', 'add file')
  assert.deepEqual(created, { sha: 's2', commit: 'c2' })
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].path, '/repos/o/r/contents/.pair/CONVENTIONS.md')
  const p0 = new URLSearchParams(calls[0].init.body)
  assert.equal(p0.get('message'), 'add file')
  assert.equal(Buffer.from(p0.get('content'), 'base64').toString('utf8'), 'hello')
  assert.equal(p0.get('sha'), null)
  const updated = await client.writeFile('o/r', '.pair/CONVENTIONS.md', 'hello2', 'update', 'oldsha')
  assert.deepEqual(updated, { sha: 's2', commit: 'c2' })
  assert.equal(calls[1].init.method, 'PUT')
  const p1 = new URLSearchParams(calls[1].init.body)
  assert.equal(p1.get('sha'), 'oldsha')
  assert.equal(Buffer.from(p1.get('content'), 'base64').toString('utf8'), 'hello2')
})

await t('searchRepos maps Gitee repository search results to the shared shape', async () => {
  const { client, calls } = makeGitee(() => json([{ full_name: 'org/r', private: false, pushed_at: 'p', description: 'd', html_url: 'https://gitee.com/org/r' }]))
  const out = await client.searchRepos('relay', { limit: 5 })
  assert.equal(calls[0].path, '/search/repositories')
  assert.equal(calls[0].query.get('q'), 'relay')
  assert.equal(calls[0].query.get('per_page'), '5')
  assert.deepEqual(out, [{ name: 'org/r', private: false, pushedAt: 'p', description: 'd', fork: false, url: 'https://gitee.com/org/r' }])
})

const pullFixture = { number: 12, title: '加登录', body: '意图描述', state: 'open', draft: false, merged_at: null, mergeable: true, user,
  created_at: '2026-12-18T00:00:00Z', updated_at: '2026-12-19T00:00:00Z', html_url: 'https://gitee.com/o/r/pulls/12', head: 'me:feat/login', base: 'main' }

await t('Gitee PRs join listThreads unless a label filter is used; merged PRs read as closed, isPull and numeric', async () => {
  const { client, calls } = makeGitee((u) => {
    if (u.pathname.endsWith('/pulls')) return json([{ ...pullFixture, state: 'merged', merged_at: '2026-12-20T00:00:00Z' }])
    return json([issue])
  })
  const all = await client.listThreads('o/r', { state: 'all' })
  assert.deepEqual(all.map((t) => t.number), ['I9ABCD', '12'])
  const pr = all.find((t) => t.number === '12')
  assert.equal(pr.isPull, true)
  assert.equal(pr.state, 'closed')
  assert.equal(pr.author, 'giteeuser')
  assert.equal(pr.url, 'https://gitee.com/o/r/pulls/12')
  assert.ok(calls.some((c) => c.path === '/repos/o/r/pulls'), 'pulls fetched for the project-thread list')
  calls.length = 0
  const chan = await client.listThreads('o/r', { labels: 'channel' })
  assert.equal(chan.length, 1)
  assert.ok(!calls.some((c) => c.path.endsWith('/pulls')), 'channel listing skips pulls')
})

await t('Gitee PR detail/files map to the intent card shape (counts from files, mergeable→dirty/clean, no patch text)', async () => {
  const { client, calls } = makeGitee((u) => {
    if (u.pathname.endsWith('/pulls/12/files')) return json([
      { filename: 'a.js', status: 'modified', additions: '10', deletions: '3', patch: 'secret diff' },
      { filename: 'b.js', status: 'added', additions: '2', deletions: '0' },
    ])
    return json({ ...pullFixture, mergeable: false })
  })
  const pr = await client.pullRequest('o/r', 12)
  assert.equal(pr.number, 12)
  assert.equal(pr.state, 'open')
  assert.equal(pr.merged, false)
  assert.equal(pr.draft, false)
  assert.equal(pr.additions, 12)
  assert.equal(pr.deletions, 3)
  assert.equal(pr.changedFiles, 2)
  assert.equal(pr.mergeable, false)
  assert.equal(pr.mergeableState, 'dirty')
  assert.equal(pr.headRef, 'me:feat/login')
  assert.equal(pr.baseRef, 'main')
  assert.equal(pr.author, 'giteeuser')
  assert.equal(pr.body, '意图描述')
  assert.ok(calls.some((c) => c.path === '/repos/o/r/pulls/12/files'))
  const files = await client.pullRequestFiles('o/r', 12)
  assert.deepEqual(files, [
    { filename: 'a.js', status: 'modified', additions: 10, deletions: 3 },
    { filename: 'b.js', status: 'added', additions: 2, deletions: 0 },
  ])
  assert.equal(JSON.stringify(files).includes('secret diff'), false, 'patches are dropped')
})

await t('Gitee mergePull PUTs merge_method as a form field and verifies merged state', async () => {
  let state = 'open'
  const { client, calls } = makeGitee((u, init) => {
    if (u.pathname.endsWith('/pulls/12/merge') && init.method === 'PUT') { state = 'merged'; return json({}) }
    return json({ ...pullFixture, state, merged_at: state === 'merged' ? '2026-12-20T00:00:00Z' : null })
  })
  const r = await client.mergePull('o/r', 12, 'squash')
  assert.deepEqual(r, { merged: true, message: '' })
  const put = calls.find((c) => c.init.method === 'PUT')
  assert.equal(put.path, '/repos/o/r/pulls/12/merge')
  assert.equal(new URLSearchParams(put.init.body).get('merge_method'), 'squash')
  // still open after the call → not merged (reported, not assumed)
  const again = await client.mergePull('o/r', 12, 'bogus')
  assert.equal(again.merged, true, 'already merged')
  assert.equal(JSON.stringify(calls).includes('bogus'), false, 'unknown merge method falls back to merge')
})

await t('Gitee PR threads fetch detail/comments from pulls endpoints; comments post to pulls, edits fall back from issues to pulls', async () => {
  const { client, calls } = makeGitee((u, init) => {
    const p = u.pathname.replace(/^\/api\/v5/, '')
    if (p.includes('/issues/12')) return json({ message: 'Not Found' }, 404)
    if (p === '/repos/o/r/pulls/12') return json(pullFixture)
    if (p === '/repos/o/r/pulls/12/comments' && init.method === 'POST') return json({ ...comment, id: 701 })
    if (p === '/repos/o/r/pulls/12/comments') return json([{ ...comment, id: 700 }])
    if (p.startsWith('/repos/o/r/issues/comments/')) return json({ message: 'Not Found' }, 404)
    if (p === '/repos/o/r/pulls/comments/700' && init.method === 'PATCH') return json({ ...comment, id: 700, body: 'edited' })
    if (p === '/repos/o/r/pulls/comments/700' && init.method === 'DELETE') return json({})
    return json({ message: 'unexpected ' + p }, 404)
  })
  const th = await client.getThread('o/r', 12)
  assert.equal(th.isPull, true)
  assert.equal(th.number, '12')
  assert.equal(calls[0].path, '/repos/o/r/pulls/12')
  const cs = await client.listComments('o/r', 12)
  assert.equal(cs[0].id, 700)
  const posted = await client.postComment('o/r', 12, 'hi')
  assert.equal(posted.id, 701)
  assert.equal(calls.find((c) => c.init.method === 'POST').path, '/repos/o/r/pulls/12/comments')
  const edited = await client.updateComment('o/r', 700, 'edited')
  assert.equal(edited.body, 'edited')
  await client.deleteComment('o/r', 700)
  assert.ok(calls.some((c) => c.path === '/repos/o/r/issues/comments/700'), 'issue endpoint tried first')
  assert.ok(calls.some((c) => c.path === '/repos/o/r/pulls/comments/700' && c.init.method === 'DELETE'), 'pull fallback used')
})

await t('uploadImage commits the image under .relay/attachments (default branch) and returns a raw URL', async () => {
  const calls = []
  const { client } = makeGitee((u, init) => {
    const p = u.pathname.replace(/^\/api\/v5/, '')
    calls.push({ p, method: init.method, body: init.body, q: u.searchParams })
    if (p === '/repos/o/r' && init.method === 'GET') return json({ default_branch: 'main' })
    if (init.method === 'POST' && p.startsWith('/repos/o/r/contents/.relay/attachments/')) return json({ content: { sha: 's' }, commit: { sha: 'c' } })
    return json({ message: 'unexpected ' + p }, { status: 404 })
  })
  const bytes = Buffer.from([1, 2, 3])
  const out = await client.uploadImage('o/r', { name: 'shot.png', contentType: 'image/png', data: bytes })
  assert.match(out.url, /^https:\/\/gitee\.com\/o\/r\/raw\/main\/\.relay\/attachments\/[a-z0-9]+-[0-9a-f]{8}\.png$/)
  const post = calls.find((c) => c.method === 'POST')
  assert.ok(post, 'contents POST sent')
  const rel = new URL(out.url).pathname.split('/raw/main/')[1]
  assert.equal(post.p, '/repos/o/r/contents/' + rel)
  const form = new URLSearchParams(post.body)
  assert.equal(form.get('content'), bytes.toString('base64'))
  assert.equal(form.get('branch'), 'main')
  assert.match(form.get('message'), /relay: attach shot\.png/)
})
await t('readBinary returns the raw bytes of an uploaded attachment from the contents API', async () => {
  const png = Buffer.from([1, 2, 3])
  const { client, calls } = makeGitee(() => json([{ type: 'file', encoding: 'base64', content: png.toString('base64') }]))
  const out = await client.readBinary('o/r', '.relay/attachments/x.png')
  assert.deepEqual(out, png)
  assert.equal(calls[0].path, '/repos/o/r/contents/.relay/attachments/x.png')
})

console.log(`gitee adapter: ${passed} passed${process.exitCode ? ' (with failures)' : ''}`)
