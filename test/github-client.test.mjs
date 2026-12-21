// GitHub REST client unit tests with a fake fetch.
import assert from 'node:assert/strict'
import { GitHubClient, GitHubError, normalizeRepo, normalizeNumber, normalizeReactionContent, threadFromIssue, commentFromApi } from '../lib/github.js'

let passed = 0
const ok = (m) => { passed++; console.log('  ok  ', m) }
const t = async (m, fn) => { try { await fn(); ok(m) } catch (e) { console.error('  FAIL', m, '\n', e); process.exitCode = 1 } }

const json = (data, init = {}) => new Response(JSON.stringify(data), {
  status: 200,
  headers: { 'content-type': 'application/json', ...(init.headers || {}) },
  ...init,
})

function makeClient(handler) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return handler(url, init, calls.length)
  }
  const client = new GitHubClient({ token: 'test-token', apiBase: 'https://api.example/', fetchImpl })
  return { client, calls }
}

const issue = (over = {}) => ({
  number: 12, title: 'thread title', state: 'open',
  user: { login: 'xiaoli' }, comments: 2,
  created_at: '2026-12-18T10:00:00Z', updated_at: '2026-12-19T10:00:00Z',
  html_url: 'https://github.com/acme/pair-mesh/issues/12', body: 'hello body',
  ...over,
})

console.log('github client')

await t('follow-ups read all pages since approval and verify the current issue, not its cached state', async () => {
  const { client, calls } = makeClient((url) => {
    const { pathname, searchParams } = new URL(url)
    if (pathname === '/user') return json({ login: 'alice', id: 81 })
    if (pathname.endsWith('/12')) return json(issue({ state: 'closed' }))
    assert.equal(pathname, '/repos/acme/pair-mesh/issues/12/comments')
    assert.ok(searchParams.get('since').startsWith('2026-12-19T'))
    const page = Number(searchParams.get('page'))
    return json([{ id: page, user: { login: 'chen' }, body: 'comment ' + page }],
      page === 1 ? { headers: { link: '<https://api.example/x?page=2>; rel="next"' } } : {})
  })
  assert.equal((await client.viewer()).id, 81)
  const result = await client.followupThread('acme/pair-mesh', 12, { comments: true, since: Date.parse('2026-12-19T10:00:00Z') })
  assert.equal(result.thread.state, 'closed')
  assert.deepEqual(result.comments.map(x => x.id), [1, 2])
  assert.equal(calls.length, 4)
})

await t('never assumes missing issue state is open and never follows a transferred issue', async () => {
  for (const data of [issue({ state: undefined }), issue({ number: 9 }), issue({ repository_url: 'https://api.example/repos/other/name' })]) {
    const { client } = makeClient(() => json(data))
    await assert.rejects(client.followupThread('acme/pair-mesh', 12, {}))
  }
})

await t('impact includes renamed paths from every page and never returns patches', async () => {
  const { client } = makeClient((url, _, count) => {
    assert.ok(url.includes('/repos/acme/api/pulls/42/files?'))
    return count === 1 ? json([{ filename: 'src/new', previous_filename: 'src/old', patch: 'secret' }], { headers: { link: '<https://api.example/x?page=2>; rel="next"' } })
      : json([{ filename: 'docs/api' }])
  })
  assert.deepEqual(await client.pullFiles('acme/api', 42), ['src/new', 'src/old', 'docs/api'])
})

// ---- reaction content names (GraphQL vs REST) -----------------------------
// GitHub's GraphQL `ReactionContent` enum is UPPERCASE (`HEART`, `THUMBS_UP`)
// while REST uses lowercase / symbol names (`heart`, `+1`). The UI keys its
// emoji table by the REST name, so GraphQL values must be normalised here —
// otherwise a pill renders the enum text "HEART 1" instead of "❤️ 1".
await t('normalizeReactionContent maps GraphQL enum names to REST names and passes REST names through', () => {
  assert.equal(normalizeReactionContent('HEART'), 'heart')
  assert.equal(normalizeReactionContent('THUMBS_UP'), '+1')
  assert.equal(normalizeReactionContent('THUMBS_DOWN'), '-1')
  assert.equal(normalizeReactionContent('LAUGH'), 'laugh')
  assert.equal(normalizeReactionContent('HOORAY'), 'hooray')
  assert.equal(normalizeReactionContent('CONFUSED'), 'confused')
  assert.equal(normalizeReactionContent('ROCKET'), 'rocket')
  assert.equal(normalizeReactionContent('EYES'), 'eyes')
  assert.equal(normalizeReactionContent('heart'), 'heart', 'REST name is already canonical')
  assert.equal(normalizeReactionContent('+1'), '+1')
  assert.equal(normalizeReactionContent('UNKNOWN_FUTURE'), 'UNKNOWN_FUTURE', 'unknown values pass through untouched')
  assert.equal(normalizeReactionContent(undefined), '', 'missing → empty string')
})
await t('listThreadReactions normalises GraphQL enum content so every pill has a REST name', async () => {
  const graphql = {
    data: { repository: { issueOrPullRequest: { comments: { nodes: [
      { databaseId: 1, reactions: { nodes: [{ content: 'HEART' }, { content: 'HEART' }, { content: 'THUMBS_UP' }] } },
      { databaseId: 2, reactions: { nodes: [] } },
    ] } } } },
  }
  const { client, calls } = makeClient(() => json(graphql))
  const out = await client.listThreadReactions('acme/chat', 7)
  assert.equal(out.supported, true)
  assert.equal(calls.length, 1)
  assert.ok(String(calls[0].url).endsWith('/graphql'), 'one GraphQL round trip')
  assert.deepEqual(out.reactions, {
    1: [{ content: 'heart', count: 2 }, { content: '+1', count: 1 }],
    2: [],
  })
})

await t('normalizeRepo accepts owner/name and rejects junk', () => {
  assert.equal(normalizeRepo('acme/pair-mesh'), 'acme/pair-mesh')
  assert.equal(normalizeRepo('  a.b/c_d-e  '), 'a.b/c_d-e')
  assert.throws(() => normalizeRepo('acme'), /expected owner\/name/)
  assert.throws(() => normalizeRepo('acme/a/b'), /expected owner\/name/)
  assert.throws(() => normalizeRepo(''), /expected owner\/name/)
  assert.throws(() => normalizeRepo('a/..'), /expected owner\/name/)
  assert.throws(() => normalizeRepo('../..'), /expected owner\/name/)
  assert.throws(() => normalizeRepo('./b'), /expected owner\/name/)
})

await t('normalizeNumber accepts positive integers only', () => {
  assert.equal(normalizeNumber('12'), 12)
  assert.throws(() => normalizeNumber('0'), /invalid/)
  assert.throws(() => normalizeNumber('abc'), /invalid/)
  assert.throws(() => normalizeNumber(1.5), /invalid/)
})

await t('threadFromIssue maps fields and detects pull requests', () => {
  const a = threadFromIssue(issue())
  assert.equal(a.number, 12)
  assert.equal(a.isPull, false)
  assert.equal(a.author, 'xiaoli')
  assert.equal(a.body, 'hello body')
  const p = threadFromIssue(issue({ number: 5, pull_request: { url: 'x' } }))
  assert.equal(p.isPull, true)
})

await t('commentFromApi maps fields', () => {
  const c = commentFromApi({ id: 9, user: { login: 'me' }, body: 'hi', created_at: 't', html_url: 'u' })
  assert.deepEqual(c, { id: 9, author: 'me', body: 'hi', createdAt: 't', url: 'u' })
})

await t('viewer sends bearer token and reads /user', async () => {
  const { client, calls } = makeClient(() => json({ login: 'me', name: 'Me', avatar_url: 'http://a' }))
  const v = await client.viewer()
  assert.deepEqual(v, { login: 'me', name: 'Me', avatarUrl: 'http://a' })
  assert.equal(calls[0].url, 'https://api.example/user')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer test-token')
  assert.equal(calls[0].init.headers.Accept, 'application/vnd.github+json')
})

await t('notifications: ETag is stored and sent as If-None-Match; 304 short-circuits', async () => {
  const { client, calls } = makeClient((_url, init, n) => {
    if (n === 1) return new Response(JSON.stringify([{ id: 'n1' }]), { status: 200, headers: { etag: '"e1"' } })
    return new Response(null, { status: 304 })
  })
  const r1 = await client.notifications()
  assert.equal(r1.notModified, false)
  assert.equal(r1.etag, '"e1"')
  assert.equal(r1.items.length, 1)
  assert.match(calls[0].url, /\/notifications\?all=false&per_page=50/)

  const r2 = await client.notifications({ etag: r1.etag })
  assert.equal(r2.notModified, true)
  assert.equal(calls[1].init.headers['If-None-Match'], '"e1"')
})

await t('notifications: follows every page so an unread backlog beyond 50 is not lost', async () => {
  const page1 = Array.from({ length: 50 }, (_, i) => ({ id: 'p1-' + i }))
  const page2 = [{ id: 'p2-last' }]
  const { client, calls } = makeClient((url) => {
    const page = new URL(url).searchParams.get('page') || '1'
    return json(page === '2' ? page2 : page1)
  })
  const r = await client.notifications()
  assert.equal(r.items.length, 51)
  assert.equal(r.items.at(-1).id, 'p2-last')
  assert.equal(calls.length, 2)
  assert.match(calls[1].url, /page=2/)
  assert.equal(r.etag, null, 'multi-page results do not reuse a first-page ETag')
})

await t('listCommentsConditional returns oldest-first without unsupported sort/direction params', async () => {
  const rows = [
    { id: 1, user: { login: 'a' }, body: 'first', created_at: '2026-01-01T00:00:00Z', html_url: 'u' },
    { id: 2, user: { login: 'b' }, body: 'second', created_at: '2026-01-02T00:00:00Z', html_url: 'u' },
  ]
  const { client, calls } = makeClient(() => json(rows))
  const r = await client.listCommentsConditional('acme/pair-mesh', 12, null)
  assert.deepEqual(r.comments.map((c) => c.id), [1, 2])
  assert.doesNotMatch(calls[0].url, /sort=|direction=/)
})

await t('listThreads queries issues and returns PRs too', async () => {
  const { client, calls } = makeClient(() => json([issue(), issue({ number: 5, pull_request: {} })]))
  const list = await client.listThreads('acme/pair-mesh', { state: 'open' })
  assert.equal(list.length, 2)
  assert.equal(list[0].isPull, false)
  assert.equal(list[1].isPull, true)
  assert.match(calls[0].url, /\/repos\/acme\/pair-mesh\/issues\?state=open&sort=updated&direction=desc&per_page=30/)
})

await t('getThread, listComments and postComment hit the right endpoints', async () => {
  const { client, calls } = makeClient((_url, init) => {
    if (init.method === 'POST') {
      const body = JSON.parse(init.body)
      return new Response(JSON.stringify({ id: 900, user: { login: 'me' }, body: body.body, created_at: 't', html_url: 'u' }), { status: 201 })
    }
    if (String(calls.length) && calls[calls.length - 1].url.includes('/comments')) {
      return json([{ id: 501, user: { login: 'xiaoli' }, body: 'hi', created_at: 't', html_url: 'u' }])
    }
    return json(issue())
  })
  const th = await client.getThread('acme/pair-mesh', 12)
  assert.equal(th.title, 'thread title')
  assert.equal(th.body, 'hello body')
  assert.equal(calls[0].url, 'https://api.example/repos/acme/pair-mesh/issues/12')

  const cs = await client.listComments('acme/pair-mesh', 12)
  assert.equal(cs.length, 1)
  assert.equal(cs[0].author, 'xiaoli')
  assert.match(calls[1].url, /\/repos\/acme\/pair-mesh\/issues\/12\/comments\?per_page=100&page=1/)

  const posted = await client.postComment('acme/pair-mesh', 12, 'a reply')
  assert.equal(posted.id, 900)
  assert.equal(posted.body, 'a reply')
  assert.equal(calls[2].url, 'https://api.example/repos/acme/pair-mesh/issues/12/comments')
  assert.equal(calls[2].init.method, 'POST')
  assert.deepEqual(JSON.parse(calls[2].init.body), { body: 'a reply' })
})

await t('createIssue POSTs title and body to the issues endpoint', async () => {
  const { client, calls } = makeClient((_url, init) => new Response(JSON.stringify({
    number: 13, title: 'New issue', state: 'open', user: { login: 'me' }, comments: 0,
    created_at: 't', updated_at: 't', html_url: 'https://github.com/acme/pair-mesh/issues/13',
    body: 'hello body',
  }), { status: 201 }))
  const th = await client.createIssue('acme/pair-mesh', 'New issue', 'hello body')
  assert.equal(th.number, 13)
  assert.equal(th.title, 'New issue')
  assert.equal(th.body, 'hello body')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].url, 'https://api.example/repos/acme/pair-mesh/issues')
  assert.deepEqual(JSON.parse(calls[0].init.body), { title: 'New issue', body: 'hello body' })
})

await t('repoBranches parses GraphQL branch heads, last commits and the default flag', async () => {
  const { client, calls } = makeClient(() => json({
    data: { repository: {
      defaultBranchRef: { name: 'main' },
      refs: { nodes: [
        { name: 'main', target: { oid: 'aaa', messageHeadline: 'init', committedDate: '2026-12-18T00:00:00Z', author: { name: 'X', user: { login: 'xiaoli' } } } },
        { name: 'feat/x', target: { oid: 'bbb', messageHeadline: 'feat', committedDate: '2026-12-19T00:00:00Z', author: { name: 'Y', user: null } } },
      ] },
    } },
  }))
  const r = await client.repoBranches('acme/pair-mesh')
  assert.equal(r.defaultBranch, 'main')
  assert.equal(r.branches.length, 2)
  // sorted newest commit first, regardless of the connection's node order
  assert.equal(r.branches[0].name, 'feat/x')
  assert.equal(r.branches[0].author, 'Y')
  assert.equal(r.branches[0].isDefault, false)
  assert.equal(r.branches[0].url, 'https://github.com/acme/pair-mesh/tree/feat%2Fx')
  const main = r.branches.find((b) => b.name === 'main')
  assert.equal(main.isDefault, true)
  assert.equal(main.sha, 'aaa')
  assert.equal(main.author, 'xiaoli')
  assert.equal(calls[0].url, 'https://api.example/graphql')
  assert.equal(calls[0].init.method, 'POST')
  assert.ok(JSON.parse(calls[0].init.body).query.includes('refs'))
})

await t('repoBranches surfaces GraphQL errors', async () => {
  const { client } = makeClient(() => json({ errors: [{ message: 'Could not resolve to a Repository' }] }))
  await assert.rejects(() => client.repoBranches('acme/missing'), /GraphQL: Could not resolve/)
})

await t('listOpenPulls returns number, title, head branch and url', async () => {
  const { client, calls } = makeClient(() => json([
    { number: 5, title: 'feature PR', html_url: 'https://github.com/acme/pair-mesh/pull/5', head: { ref: 'feat/x' } },
  ]))
  const list = await client.listOpenPulls('acme/pair-mesh')
  assert.deepEqual(list, [{ number: 5, title: 'feature PR', head: 'feat/x', url: 'https://github.com/acme/pair-mesh/pull/5' }])
  assert.match(calls[0].url, /\/repos\/acme\/pair-mesh\/pulls\?state=open&per_page=50/)
})

await t('listThreads passes a labels filter; createIssue can send labels', async () => {
  const { client, calls } = makeClient((url, init) => {
    if (init.method === 'POST') return new Response(JSON.stringify({
      number: 21, title: '#产品', state: 'open', user: { login: 'me' }, comments: 0,
      created_at: 't', updated_at: 't', html_url: 'u', body: 'topic',
    }), { status: 201 })
    return json([issue()])
  })
  await client.listThreads('acme/chat', { labels: 'channel' })
  assert.match(calls[0].url, /labels=channel/)
  await client.createIssue('acme/chat', '#产品', 'topic', ['channel'])
  assert.deepEqual(JSON.parse(calls[1].init.body).labels, ['channel'])
})

await t('listCollaborators maps login/avatar/role', async () => {
  const { client, calls } = makeClient(() => json([
    { login: 'alice', avatar_url: 'http://a', role_name: 'admin', html_url: 'u-a' },
    { login: 'bob', avatar_url: 'http://b', permissions: { push: true } },
  ]))
  const ms = await client.listCollaborators('acme/chat')
  assert.equal(ms.length, 2)
  assert.equal(ms[0].role, 'admin')
  assert.equal(ms[0].avatarUrl, 'http://a')
  assert.equal(ms[1].role, 'write')
  assert.match(calls[0].url, /\/repos\/acme\/chat\/collaborators\?per_page=100/)
})

await t('repoInfo maps stars/forks/watchers/open items and contributors aggregate anonymous commits', async () => {
  const { client, calls } = makeClient((url) => {
    if (url.includes('/contributors')) {
      return json([
        { login: 'alice', avatar_url: 'http://a', html_url: 'u-a', contributions: 5 },
        { name: 'Anonymous One', email: 'hidden@example.com', contributions: 2 },
        { name: 'Anonymous Two', email: 'hidden2@example.com', contributions: 1 },
      ])
    }
    return json({
      private: false, html_url: 'https://github.com/acme/app', permissions: { push: true },
      owner: { type: 'Organization', login: 'acme' }, stargazers_count: 12, forks_count: 3,
      subscribers_count: 4, watchers_count: 12, open_issues_count: 8, language: 'JavaScript',
      pushed_at: '2026-12-20T10:00:00Z', default_branch: 'main', archived: false,
      is_template: true, fork: true,
    })
  })
  const info = await client.repoInfo('acme/app')
  assert.equal(info.stars, 12)
  assert.equal(info.forks, 3)
  assert.equal(info.watchers, 4, 'watchers is subscribers_count, never the legacy watchers_count alias of stars')
  assert.equal(info.openIssues, 8)
  assert.equal(info.language, 'JavaScript')
  assert.equal(info.pushedAt, '2026-12-20T10:00:00Z')
  assert.equal(info.defaultBranch, 'main')
  assert.equal(info.archived, false)
  assert.equal(info.isTemplate, true)
  assert.equal(info.isFork, true)
  assert.equal(info.org, 'acme')

  const people = await client.listContributors('acme/app')
  assert.deepEqual(people, [
    { login: 'alice', avatarUrl: 'http://a', url: 'u-a', commits: 5 },
    { login: '', avatarUrl: '', url: '', commits: 3, anonymous: true },
  ])
  assert.match(calls[1].url, /\/repos\/acme\/app\/contributors\?per_page=100&anon=1$/)
})

await t('updateIssue PATCHes title/body/state and returns the normalized thread', async () => {
  const { client, calls } = makeClient(() => json(issue({ title: 'renamed', state: 'closed' })))
  const th = await client.updateIssue('acme/chat', 11, { title: 'renamed', body: 'topic', state: 'closed' })
  assert.equal(th.title, 'renamed')
  assert.equal(th.state, 'closed')
  assert.equal(calls[0].init.method, 'PATCH')
  assert.equal(calls[0].url, 'https://api.example/repos/acme/chat/issues/11')
  assert.deepEqual(JSON.parse(calls[0].init.body), { title: 'renamed', body: 'topic', state: 'closed' })
})

await t('setAssignees PATCHes the login list and the thread reports assignees', async () => {
  const { client, calls } = makeClient(() => json(issue({ assignees: [{ login: 'alice' }, { login: 'me' }] })))
  const th = await client.setAssignees('acme/chat', 11, ['alice', 'me'])
  assert.equal(calls[0].init.method, 'PATCH')
  assert.deepEqual(JSON.parse(calls[0].init.body), { assignees: ['alice', 'me'] })
  assert.deepEqual(th.assignees, ['alice', 'me'])
})

await t('searchIssues queries /search/issues with repo + is:issue and maps items', async () => {
  const { client, calls } = makeClient(() => json({ items: [issue()] }))
  const list = await client.searchIssues('acme/chat', '部署 问题')
  assert.equal(list.length, 1)
  assert.equal(list[0].title, 'thread title')
  assert.match(calls[0].url, /\/search\/issues\?/)
  assert.equal(new URL(calls[0].url).searchParams.get('q'), 'repo:acme/chat is:issue 部署 问题')
})

await t('non-OK responses throw GitHubError with status and message', async () => {
  const { client } = makeClient(() => json({ message: 'Not Found' }, { status: 404 }))
  await assert.rejects(() => client.getThread('acme/pair-mesh', 999), (e) => {
    assert.ok(e instanceof GitHubError)
    assert.equal(e.status, 404)
    assert.match(e.message, /Not Found/)
    return true
  })
})

await t('ensureLabel GETs the label and POSTs it when missing', async () => {
  const { client, calls } = makeClient((url, init) => {
    if (init.method === 'GET') return json({ message: 'Not Found' }, { status: 404 })
    return json({ name: 'channel', color: '1d76db' })
  })
  await client.ensureLabel('acme/chat', 'channel')
  assert.equal(calls.length, 2)
  assert.equal(calls[0].init.method, 'GET')
  assert.match(calls[0].url, /\/repos\/acme\/chat\/labels\/channel$/)
  assert.equal(calls[1].init.method, 'POST')
  assert.match(calls[1].url, /\/repos\/acme\/chat\/labels$/)
  assert.deepEqual(JSON.parse(calls[1].init.body), { name: 'channel', color: '1d76db' })
})

await t('ensureLabel returns early when the label already exists', async () => {
  const { client, calls } = makeClient(() => json({ name: 'channel' }))
  await client.ensureLabel('acme/chat', 'channel')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].init.method, 'GET')
})

await t('updateComment / deleteComment / reactions use per-comment endpoints', async () => {
  const calls = []
  const { client } = makeClient((url, init) => {
    calls.push({ url, method: init.method, body: init.body })
    if (init.method === 'DELETE') return new Response(null, { status: 204 })
    if (url.includes('/reactions')) {
      if (init.method === 'POST') return json({ id: 9, content: 'heart', user: { login: 'me' } })
      return json([{ id: 7, content: '+1', user: { login: 'me' } }, { id: 8, content: '+1', user: { login: 'x' } }])
    }
    if (init.method === 'PATCH') return json({ id: 5, body: 'edited', user: { login: 'me' }, created_at: 't', updated_at: 't2', html_url: 'u' })
    return json({})
  })
  const updated = await client.updateComment('acme/chat', 5, 'edited')
  assert.equal(updated.body, 'edited')
  await client.deleteComment('acme/chat', 5)
  const rs = await client.listCommentReactions('acme/chat', 5)
  assert.deepEqual(rs, [{ id: 7, content: '+1', author: 'me' }, { id: 8, content: '+1', author: 'x' }])
  const added = await client.createCommentReaction('acme/chat', 5, 'heart')
  assert.equal(added.id, 9)
  await client.deleteCommentReaction('acme/chat', 5, 7)
  assert.ok(calls.some((c) => c.method === 'PATCH' && c.url.endsWith('/repos/acme/chat/issues/comments/5')))
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.includes('/repos/acme/chat/issues/comments/5')))
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/repos/acme/chat/issues/comments/5/reactions/7')))
  assert.deepEqual(JSON.parse(calls.find((c) => c.url.includes('/reactions') && c.method === 'POST').body), { content: 'heart' })
})


await t('listRepos maps /user/repos to {name, private, pushedAt, description, url} newest-pushed first', async () => {
  const { client, calls } = makeClient(() => json([
    { full_name: 'me/b', private: true, pushed_at: '2026-12-19T10:00:00Z', updated_at: '2026-12-19T10:00:00Z', description: 'B', html_url: 'https://github.com/me/b', fork: false },
    { full_name: 'me/a', private: false, pushed_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-02T10:00:00Z', description: null, html_url: 'https://github.com/me/a', fork: true },
  ]))
  const list = await client.listRepos({ limit: 10 })
  assert.equal(calls[0].url, 'https://api.example/user/repos?sort=pushed&per_page=10&affiliation=owner,collaborator,organization_member')
  assert.deepEqual(list, [
    { name: 'me/b', private: true, pushedAt: '2026-12-19T10:00:00Z', description: 'B', fork: false, url: 'https://github.com/me/b' },
    { name: 'me/a', private: false, pushedAt: '2026-12-01T10:00:00Z', description: '', fork: true, url: 'https://github.com/me/a' },
  ])
})
await t('inviteCollaborator: PUTs /collaborators/{login} and reports pending vs already-in; 404 means no such user or no admin', async () => {
  // GitHub returns 201 when an invitation is created, 204 when the user is already a collaborator.
  {
    const { client, calls } = makeClient((url, init) => new Response(null, { status: 201, headers: { 'content-type': 'application/json' } }))
    const r = await client.inviteCollaborator('acme/chat', 'mira', 'push')
    assert.deepEqual(r, { login: 'mira', invited: true, pending: true })
    assert.equal(calls[0].init.method, 'PUT')
    assert.ok(calls[0].url.endsWith('/repos/acme/chat/collaborators/mira'), calls[0].url)
    assert.equal(JSON.parse(calls[0].init.body).permission, 'push')
  }
  {
    const { client } = makeClient(() => new Response(null, { status: 204 }))
    assert.deepEqual(await client.inviteCollaborator('acme/chat', 'mira'), { login: 'mira', invited: false, pending: false }, '204 → already a collaborator')
  }
  {
    const { client } = makeClient(() => new Response(JSON.stringify({ message: 'Not Found' }), { status: 404, headers: { 'content-type': 'application/json' } }))
    await assert.rejects(() => client.inviteCollaborator('acme/chat', 'ghost-user-xyz'), /no such GitHub user|not found|admin|404/i)
  }
  await assert.rejects(() => new GitHubClient({ token: 't', apiBase: 'https://api.example/', fetchImpl: async () => new Response() }).inviteCollaborator('acme/chat', ''), /login/i)
})

await t('isCollaborator: GET /collaborators/{login}/permission → true/false; pending invites are not yet collaborators', async () => {
  let status = 204
  const { client } = makeClient(() => new Response(null, { status }))
  assert.equal(await client.isCollaborator('acme/chat', 'mira'), true)
  status = 404
  assert.equal(await client.isCollaborator('acme/chat', 'ghost'), false)
})

await t('inviteOrgMemberByEmail: POST /orgs/{org}/invitations {email,role}; 201 created, 204 already a member; email is required', async () => {
  {
    const { client, calls } = makeClient(() => new Response(JSON.stringify({ id: 7, login: null, email: 'new@example.com', role: 'direct_member', state: 'pending' }), { status: 201, headers: { 'content-type': 'application/json' } }))
    const r = await client.inviteOrgMemberByEmail('dsh-relay', 'new@example.com')
    assert.deepEqual(r, { email: 'new@example.com', invited: true, pending: true })
    assert.equal(calls[0].init.method, 'POST')
    assert.ok(calls[0].url.endsWith('/orgs/dsh-relay/invitations'), calls[0].url)
    assert.equal(JSON.parse(calls[0].init.body).role, 'direct_member')
    assert.equal(JSON.parse(calls[0].init.body).email, 'new@example.com')
  }
  {
    const { client } = makeClient(() => new Response(null, { status: 204 }))
    assert.deepEqual(await client.inviteOrgMemberByEmail('dsh-relay', 'already@example.com'), { email: 'already@example.com', invited: false, pending: false }, '204 → already in the org')
  }
  await assert.rejects(() => new GitHubClient({ token: 't', apiBase: 'https://api.example/', fetchImpl: async () => new Response() }).inviteOrgMemberByEmail('dsh-relay', 'not-an-email'), /email/i)
  await assert.rejects(() => new GitHubClient({ token: 't', apiBase: 'https://api.example/', fetchImpl: async () => new Response() }).inviteOrgMemberByEmail('', 'a@b.c'), /org/i)
})

await t('repoOwnerOrg: returns the org login when the repo belongs to an organization, null for a user-owned repo', async () => {
  {
    const { client } = makeClient(() => new Response(JSON.stringify({ owner: { login: 'dsh-relay', type: 'Organization' } }), { status: 200, headers: { 'content-type': 'application/json' } }))
    assert.equal(await client.repoOwnerOrg('dsh-relay/dsh-chat'), 'dsh-relay')
  }
  {
    const { client } = makeClient(() => new Response(JSON.stringify({ owner: { login: 'octocat', type: 'User' } }), { status: 200, headers: { 'content-type': 'application/json' } }))
    assert.equal(await client.repoOwnerOrg('octocat/dsh-chat'), null, 'personal repo → no org, email invites unavailable')
  }
})


await t('invitations: list repo + org (pending only), accept/decline repo, accept org, and their error paths', async () => {
  const { client, calls } = makeClient((url, init) => {
    const u = new URL(url)
    const method = init.method
    if (u.pathname === '/user/repository_invitations' && method === 'GET') {
      assert.equal(u.searchParams.get('per_page'), '100')
      return json([
        { id: 42, repository: { full_name: 'acme/chat', private: true, html_url: 'https://github.com/acme/chat' }, inviter: { login: 'alice' }, permissions: 'write', created_at: '2026-01-01T00:00:00Z' },
        { id: 0, repository: { full_name: 'acme/bad' } },        // dropped: no usable id
        { id: 43, repository: {} },                              // dropped: no repo name
      ])
    }
    if (u.pathname === '/user/memberships/orgs' && method === 'GET') {
      assert.equal(u.searchParams.get('state'), 'pending')
      return json([
        { organization: { login: 'dsh-relay', avatar_url: 'https://a/o.png', html_url: 'https://github.com/dsh-relay' }, role: 'member', state: 'pending' },
        { organization: { login: 'already' }, role: 'member', state: 'active' },  // not a pending invite
      ])
    }
    if (/^\/user\/repository_invitations\/\d+$/.test(u.pathname)) {
      if (u.pathname.endsWith('/999')) return json({ message: 'Not Found' }, { status: 404 })
      assert.ok(method === 'PATCH' || method === 'DELETE', 'only accept/decline reach this path')
      return new Response(null, { status: 204 })
    }
    if (u.pathname === '/user/memberships/orgs/dsh-relay' && method === 'PATCH') {
      assert.deepEqual(JSON.parse(init.body), { state: 'active' })
      return json({ state: 'active', role: 'member' })
    }
    if (u.pathname === '/user/memberships/orgs/forbidden') {
      return json({ message: 'Must have admin rights' }, { status: 403 })
    }
    return json({ message: 'Not Found' }, { status: 404 })
  })

  const repoInvites = await client.listRepositoryInvitations()
  assert.deepEqual(repoInvites, [{ id: 42, repo: 'acme/chat', private: true, inviter: 'alice', permissions: 'write', createdAt: '2026-01-01T00:00:00Z', url: 'https://github.com/acme/chat' }])

  const orgInvites = await client.listOrganizationInvitations()
  assert.deepEqual(orgInvites, [{ org: 'dsh-relay', role: 'member', state: 'pending', avatarUrl: 'https://a/o.png', url: 'https://github.com/dsh-relay' }])

  assert.deepEqual(await client.acceptRepositoryInvitation(42), { ok: true, id: 42 })
  assert.deepEqual(await client.declineRepositoryInvitation(42), { ok: true, id: 42 })
  assert.deepEqual(await client.acceptOrganizationInvitation('@dsh-relay'), { ok: true, org: 'dsh-relay' })
  // invalid ids never reach the network
  await assert.rejects(client.acceptRepositoryInvitation('nope'), /invalid repository invitation id/)
  await assert.rejects(client.declineRepositoryInvitation(0), /invalid repository invitation id/)
  await assert.rejects(client.acceptOrganizationInvitation('bad org'), /organization login is required/)
  // upstream failures surface as GitHubError with status
  await assert.rejects(client.acceptOrganizationInvitation('forbidden'), (e) => e.name === 'GitHubError' && e.status === 403 && /admin rights/.test(e.message))
  await assert.rejects(client.acceptRepositoryInvitation(999), /GitHub 404/)
  const methods = calls.map((c) => c.init.method + ' ' + new URL(c.url).pathname)
  assert.ok(methods.includes('GET /user/repository_invitations'))
  assert.ok(methods.includes('GET /user/memberships/orgs'))
  assert.ok(methods.includes('PATCH /user/repository_invitations/42'))
  assert.ok(methods.includes('DELETE /user/repository_invitations/42'))
  assert.ok(methods.includes('PATCH /user/memberships/orgs/dsh-relay'))
})

await t('collaborators: invite by login (201 pending / 204 already), org email invite (201/204), org detection, isCollaborator', async () => {
  const { client } = makeClient((url, init) => {
    const u = new URL(url)
    const m = init.method
    if (u.pathname === '/repos/acme/chat/collaborators/alice' && m === 'PUT') {
      assert.deepEqual(JSON.parse(init.body), { permission: 'push' })
      return json({ id: 1, login: 'alice' }, { status: 201 })
    }
    if (u.pathname === '/repos/acme/chat/collaborators/bob' && m === 'PUT') return new Response(null, { status: 204 })
    if (u.pathname === '/repos/acme/chat/collaborators/ghost' && m === 'PUT') return json({ message: 'Not Found' }, { status: 404 })
    if (u.pathname === '/orgs/dsh-relay/invitations' && m === 'POST') {
      assert.deepEqual(JSON.parse(init.body), { email: 'x@y.z', role: 'direct_member' })
      return json({ id: 1 }, { status: 201 })
    }
    if (u.pathname === '/orgs/already/invitations') return new Response(null, { status: 204 })
    if (u.pathname === '/orgs/forbidden/invitations') return json({ message: 'Must be an admin' }, { status: 403 })
    if (u.pathname === '/repos/acme/chat') return json({ owner: { type: 'Organization', login: 'dsh-relay' } })
    if (u.pathname === '/repos/me/mine') return json({ owner: { type: 'User', login: 'me' } })
    if (u.pathname === '/repos/acme/chat/collaborators/alice/permission') return new Response(null, { status: 204 })
    if (u.pathname === '/repos/acme/chat/collaborators/ghost/permission') return json({ message: 'Not Found' }, { status: 404 })
    return json({ message: 'unexpected ' + url }, { status: 500 })
  })
  assert.deepEqual(await client.inviteCollaborator('acme/chat', '@alice'), { login: 'alice', invited: true, pending: true })
  assert.deepEqual(await client.inviteCollaborator('acme/chat', 'bob', 'admin'), { login: 'bob', invited: false, pending: false })
  await assert.rejects(client.inviteCollaborator('acme/chat', 'ghost'), /GitHub user @ghost not found/)
  await assert.rejects(client.inviteCollaborator('acme/chat', 'not an email@x'), /collaborator login is required/)
  assert.deepEqual(await client.inviteOrgMemberByEmail('dsh-relay', 'x@y.z'), { email: 'x@y.z', invited: true, pending: true })
  assert.deepEqual(await client.inviteOrgMemberByEmail('already', 'x@y.z'), { email: 'x@y.z', invited: false, pending: false })
  await assert.rejects(client.inviteOrgMemberByEmail('dsh-relay', 'not-an-email'), /a valid email is required/)
  await assert.rejects(client.inviteOrgMemberByEmail('bad org', 'x@y.z'), /organization login is required/)
  await assert.rejects(client.inviteOrgMemberByEmail('forbidden', 'x@y.z'), /Must be an admin/)
  assert.equal(await client.repoOwnerOrg('acme/chat'), 'dsh-relay')
  assert.equal(await client.repoOwnerOrg('me/mine'), null)
  assert.equal(await client.isCollaborator('acme/chat', 'alice'), true)
  assert.equal(await client.isCollaborator('acme/chat', 'ghost'), false)
})

await t('org membership: isOrgMember 204/404 + malformed inputs, listOrgMembers maps login/avatar/url, inviteOrgMemberByLogin posts invitee_login', async () => {
  const { client, calls } = makeClient((url, init) => {
    const u = new URL(url)
    if (u.pathname === '/orgs/dsh-relay/members/alice' && init.method === 'GET') return new Response(null, { status: 204 })
    if (u.pathname === '/orgs/dsh-relay/members/ghost') return json({ message: 'Not Found' }, { status: 404 })
    if (u.pathname === '/orgs/dsh-relay/members/broken') return json({ message: 'boom' }, { status: 500 })
    if (u.pathname === '/orgs/dsh-relay/members') {
      assert.equal(u.searchParams.get('per_page'), '100')
      return json([
        { login: 'alice', avatar_url: 'https://a/a.png', html_url: 'https://github.com/alice' },
        { login: '', avatar_url: '', html_url: '' }, // dropped: no login
      ])
    }
    if (u.pathname === '/orgs/dsh-relay/invitations' && init.method === 'POST') {
      assert.deepEqual(JSON.parse(init.body), { invitee_login: 'bob', role: 'direct_member' })
      return json({ id: 1 }, { status: 201 })
    }
    if (u.pathname === '/orgs/dsh-relay2/invitations' && init.method === 'POST') return new Response(null, { status: 204 })
    if (u.pathname === '/orgs/ghost-org/invitations') return json({ message: 'Not Found' }, { status: 404 })
    if (u.pathname === '/orgs/dsh-relay3/invitations') return json({ message: 'Must be an admin' }, { status: 403 })
    return json({ message: 'unexpected ' + url }, { status: 500 })
  })
  assert.equal(await client.isOrgMember('@dsh-relay', '@alice'), true, '204 → member')
  assert.equal(await client.isOrgMember('dsh-relay', 'ghost'), false, '404 → not a member')
  assert.equal(await client.isOrgMember('bad org', 'alice'), false, 'malformed org never reaches the network')
  assert.equal(await client.isOrgMember('dsh-relay', 'bad login!'), false, 'malformed login never reaches the network')
  await assert.rejects(() => client.isOrgMember('dsh-relay', 'broken'), /boom/, 'other statuses surface as GitHubError')

  assert.deepEqual(await client.listOrgMembers('@dsh-relay'), [{ login: 'alice', avatarUrl: 'https://a/a.png', url: 'https://github.com/alice' }])
  await assert.rejects(() => client.listOrgMembers('bad org'), /organization login is required/)

  assert.deepEqual(await client.inviteOrgMemberByLogin('dsh-relay', '@bob'), { login: 'bob', invited: true, pending: true })
  assert.deepEqual(await client.inviteOrgMemberByLogin('dsh-relay2', 'bob'), { login: 'bob', invited: false, pending: false })
  await assert.rejects(() => client.inviteOrgMemberByLogin('ghost-org', 'bob'), /not found|admin/i)
  await assert.rejects(() => client.inviteOrgMemberByLogin('dsh-relay3', 'bob'), /Must be an admin/)
  await assert.rejects(() => client.inviteOrgMemberByLogin('bad org', 'bob'), /organization login is required/)
  await assert.rejects(() => client.inviteOrgMemberByLogin('dsh-relay', 'bad login!'), /GitHub username is required/)
  assert.ok(calls.some((c) => new URL(c.url).pathname === '/orgs/dsh-relay/invitations'), 'invited by login')
})

console.log(`github client: ${passed} passed${process.exitCode ? ' (with failures)' : ''}`)

await t('pullRequest: normalizes the intent (description, size, mergeability) — no diff text', async () => {
  const { client } = makeClient((url) => {
    assert.equal(new URL(url).pathname, '/repos/acme/pair-mesh/pulls/12')
    return json({ number: 12, title: 'T', body: '这次做意图卡', state: 'open', draft: false, merged: false,
      additions: 10, deletions: 3, changed_files: 2, mergeable: true, mergeable_state: 'clean',
      user: { login: 'mira' }, created_at: 'c', updated_at: 'u', head: { ref: 'feat' }, base: { ref: 'main' }, html_url: 'h' })
  })
  const pr = await client.pullRequest('acme/pair-mesh', 12)
  assert.equal(pr.body, '这次做意图卡')
  assert.equal(pr.additions, 10); assert.equal(pr.deletions, 3); assert.equal(pr.changedFiles, 2)
  assert.equal(pr.mergeable, true); assert.equal(pr.merged, false); assert.equal(pr.author, 'mira')
  assert.equal(pr.headRef, 'feat'); assert.equal(pr.baseRef, 'main')
  assert.ok(!('patch' in pr), 'no diff text in the intent shape')
})

await t('pullRequestFiles: name/status/line counts only (patches dropped)', async () => {
  const { client } = makeClient(() => json([{ filename: 'client.js', status: 'modified', additions: 3, deletions: 1, patch: '@@ secret @@' }]))
  assert.deepEqual(await client.pullRequestFiles('acme/pair-mesh', 12), [{ filename: 'client.js', status: 'modified', additions: 3, deletions: 1 }])
})

await t('mergePull: PUT /pulls/{n}/merge {merge_method}; 405/409 become readable errors', async () => {
  const { client, calls } = makeClient((url, init) => {
    assert.equal(init.method, 'PUT'); assert.ok(String(url).endsWith('/pulls/12/merge'))
    assert.equal(JSON.parse(init.body).merge_method, 'merge')
    return json({ merged: true, message: 'Pull Request successfully merged' })
  })
  assert.deepEqual(await client.mergePull('acme/pair-mesh', 12), { merged: true, message: 'Pull Request successfully merged' })
  assert.equal(calls.length, 1)
  const conflict = makeClient(() => new Response('{}', { status: 405 })).client
  await assert.rejects(() => conflict.mergePull('acme/pair-mesh', 12), /cannot be merged|conflict/i)
  const notMergeable = makeClient(() => new Response('{}', { status: 409 })).client
  await assert.rejects(() => notMergeable.mergePull('acme/pair-mesh', 12), /not mergeable|conflict/i)
})

await t('searchRepos: an org repo outside the first /user/repos page is found by GitHub repository search', async () => {
  const { client } = makeClient((url) => {
    const u = new URL(url)
    assert.ok(u.pathname === '/search/repositories', 'uses the repositories search endpoint')
    assert.equal(u.searchParams.get('q'), 'dsh-relay')
    return json({ items: [{ full_name: 'acme-org/dsh-relay', private: false, pushed_at: 'p', description: 'd', fork: false, html_url: 'u' }] })
  })
  const out = await client.searchRepos('dsh-relay')
  assert.deepEqual(out.map((r) => r.name), ['acme-org/dsh-relay'])
  assert.deepEqual(await client.searchRepos('  '), [])
})

await t('taskHierarchy parses parent + subIssuesSummary across GraphQL pages', async () => {
  const { client, calls } = makeClient((url, init) => {
    const body = JSON.parse(init.body)
    assert.equal(new URL(url).pathname, '/graphql')
    assert.deepEqual(body.variables, { owner: 'acme', name: 'pair-mesh', cursor: calls.length === 1 ? null : 'c1' })
    if (calls.length === 1) return json({ data: { repository: { issues: { pageInfo: { hasNextPage: true, endCursor: 'c1' }, nodes: [
      { number: 12, subIssuesSummary: { total: 2, completed: 1 }, parent: null },
      { number: 13, subIssuesSummary: { total: 0, completed: 0 }, parent: { number: 12, repository: { nameWithOwner: 'acme/pair-mesh' } } },
    ] } } } })
    return json({ data: { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: 'c2' }, nodes: [
      { number: 14, subIssuesSummary: { total: 0, completed: 0 }, parent: { number: 5, repository: { nameWithOwner: 'acme/other' } } },
    ] } } } })
  })
  const h = await client.taskHierarchy('acme/pair-mesh')
  assert.equal(calls.length, 2)
  assert.deepEqual(h['12'], { parent: null, total: 2, completed: 1 })
  assert.deepEqual(h['13'].parent, { repo: 'acme/pair-mesh', number: '12' })
  assert.deepEqual(h['14'].parent, { repo: 'acme/other', number: '5' })
})

await t('addSubIssue / removeSubIssue resolve the database id then call the REST sub-issue endpoints', async () => {
  const seen = []
  const { client } = makeClient((url, init) => {
    const u = new URL(url)
    seen.push({ method: init.method, pathname: u.pathname, body: init.body !== undefined && init.body !== null ? JSON.parse(init.body) : null })
    if (u.pathname === '/repos/acme/child/issues/7') return json({ id: 12345, number: 7 })
    if (u.pathname === '/repos/acme/parent/issues/3/sub_issues' && init.method === 'POST') return json({ number: 3 })
    if (u.pathname === '/repos/acme/parent/issues/3/sub_issue' && init.method === 'DELETE') return json({})
    return json({ message: 'unexpected ' + u.pathname }, { status: 500 })
  })
  const r = await client.addSubIssue('acme/parent', 3, 'acme/child', 7)
  assert.equal(r.ok, true)
  assert.deepEqual(seen[0], { method: 'GET', pathname: '/repos/acme/child/issues/7', body: null })
  assert.equal(seen[1].method, 'POST')
  assert.equal(seen[1].pathname, '/repos/acme/parent/issues/3/sub_issues')
  assert.deepEqual(seen[1].body, { sub_issue_id: 12345, replace_parent: true })
  await client.removeSubIssue('acme/parent', 3, 'acme/child', 7)
  assert.equal(seen[3].method, 'DELETE')
  assert.equal(seen[3].pathname, '/repos/acme/parent/issues/3/sub_issue')
  assert.deepEqual(seen[3].body, { sub_issue_id: 12345 })
  await assert.rejects(() => client.addSubIssue('acme/parent', 3, 'acme/parent', 3), /own sub-issue/)
})

await t('uploadImage posts raw bytes to uploads.github.com user-attachments with repository id + bearer token', async () => {
  const seen = []
  const { client } = makeClient(async (url, init) => {
    const u = new URL(url)
    seen.push({ host: u.hostname, path: u.pathname, q: u.searchParams, method: init.method, headers: init.headers, body: init.body })
    if (u.hostname === 'api.example') return json({ id: 4242 })
    if (u.hostname === 'uploads.github.com') return json({ url: 'https://github.com/user-attachments/assets/abc-123' }, { status: 201 })
    return json({ message: 'unexpected ' + u.hostname }, { status: 500 })
  })
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47])
  const out = await client.uploadImage('acme/pair-mesh', { name: 'shot.png', contentType: 'image/png', data: png })
  assert.deepEqual(out, { url: 'https://github.com/user-attachments/assets/abc-123' })
  assert.equal(seen[0].host, 'api.example'); assert.equal(seen[0].path, '/repos/acme/pair-mesh')
  const up = seen[1]
  assert.equal(up.host, 'uploads.github.com'); assert.equal(up.path, '/user-attachments/assets')
  assert.equal(up.method, 'POST')
  assert.equal(up.q.get('name'), 'shot.png'); assert.equal(up.q.get('content_type'), 'image/png'); assert.equal(up.q.get('repository_id'), '4242')
  assert.equal(up.headers.Authorization, 'Bearer test-token'); assert.equal(up.headers['Content-Type'], 'image/png')
  assert.deepEqual(up.body, png)
  // rejection from the upload endpoint surfaces the server's message
  const bad = makeClient((url) => new URL(url).hostname === 'api.example'
    ? json({ id: 1 })
    : json({ message: 'content_type is not included in the list' }, { status: 422 }))
  await assert.rejects(() => bad.client.uploadImage('acme/pair-mesh', { contentType: 'text/html', data: Buffer.from('x') }), /GitHub image upload failed \(422\): content_type is not included/)
})
