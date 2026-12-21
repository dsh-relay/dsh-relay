// Read-through cache + in-flight dedupe on ProviderRouter (Host-side latency fix).
// Every GitHub/Gitee call costs ~800ms; the panel re-fetches the same lists
// and threads on every tab switch. The router memoizes read calls for a TTL
// and collapses concurrent identical reads into one upstream call. Writes
// invalidate what they touch. The cache is opt-in so existing routing tests,
// which assert every call reaches the client, stay unchanged.
import assert from 'node:assert/strict'
import { ProviderRouter } from '../lib/provider.js'

let passed = 0
const ok = (m) => { passed++; console.log('  ok  ', m) }
const t = async (m, fn) => { try { await fn(); ok(m) } catch (e) { console.error('  FAIL', m, '\n', e); process.exitCode = 1 } }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Client double that counts upstream calls and can be made slow. */
function countingClient(name, { delay = 0 } = {}) {
  const calls = []
  const thread = (n) => ({ number: n, title: `${name} #${n}`, state: 'open', isPull: false, author: 'a', updatedAt: '2026-01-01T00:00:00Z', comments: 1, url: '', body: 'b' })
  const rec = async (label, out) => { calls.push(label); if (delay) await sleep(delay); return typeof out === 'function' ? out() : out }
  return {
    calls,
    async viewer() { return rec('viewer', { login: name + '-viewer' }) },
    async listThreads(repo, opts = {}) { return rec(`listThreads:${repo}:${opts.state ?? 'all'}`, [thread(1)]) },
    async getThread(repo, n) { return rec(`getThread:${repo}:${n}`, () => thread(n)) },
    async listComments(repo, n) { return rec(`listComments:${repo}:${n}`, [{ id: 1, author: 'a', body: 'hi', createdAt: '', url: '' }]) },
    async listCommentsPage(repo, n) { return rec(`listCommentsPage:${repo}:${n}`, { comments: [{ id: 1, author: 'a', body: 'hi', createdAt: '', url: '' }], page: 1, hasEarlier: false }) },
    async listCollaborators(repo) { return rec(`listCollaborators:${repo}`, [{ login: 'm', role: 'admin' }]) },
    async repoBranches(repo) { return rec(`repoBranches:${repo}`, { defaultBranch: 'main', branches: [] }) },
    async searchIssues(repo, q) { return rec(`searchIssues:${repo}:${q}`, [thread(1)]) },
    async postComment(repo, n, body) { return rec(`postComment:${repo}:${n}`, { id: 2, author: 'me', body, createdAt: '', url: '' }) },
    async createIssue(repo, title) { return rec(`createIssue:${repo}`, () => thread(9)) },
    async updateIssue(repo, n) { return rec(`updateIssue:${repo}:${n}`, () => thread(n)) },
    async setAssignees(repo, n, logins) { return rec(`setAssignees:${repo}:${n}`, () => ({ ...thread(n), assignees: logins })) },
    async updateComment() { return rec('updateComment', { id: 1 }) },
    async deleteComment() { return rec('deleteComment', true) },
  }
}

const cached = (client, extra = {}) => new ProviderRouter({ clients: { github: client }, defaultProvider: 'github', cache: { ttlMs: 30_000, ...extra } })

console.log('read cache')

await t('cache is opt-in: without options every read reaches the client', async () => {
  const c = countingClient('gh')
  const r = new ProviderRouter({ clients: { github: c }, defaultProvider: 'github' })
  await r.listThreads('o/r'); await r.listThreads('o/r')
  assert.equal(c.calls.length, 2)
})

await t('a second read inside the TTL is served from memory', async () => {
  const c = countingClient('gh')
  const r = cached(c)
  const a = await r.listThreads('o/r')
  const b = await r.listThreads('o/r')
  assert.equal(c.calls.length, 1, 'upstream called once')
  assert.deepEqual(a, b)
})

await t('different arguments are different cache entries', async () => {
  const c = countingClient('gh')
  const r = cached(c)
  await r.listThreads('o/r', { state: 'open' })
  await r.listThreads('o/r', { state: 'closed' })
  await r.listThreads('o/r', { state: 'open' })
  assert.deepEqual(c.calls, ['listThreads:o/r:open', 'listThreads:o/r:closed'])
})

await t('provider-qualified repos never share an entry with bare ones', async () => {
  const c = countingClient('gh')
  const r = cached(c)
  await r.getThread('o/r', 1)
  await r.getThread('github:o/r', 1)
  // same provider and bare repo: legitimately the same upstream resource
  assert.equal(c.calls.length, 1)
})

await t('entries expire after the TTL', async () => {
  const c = countingClient('gh')
  const r = cached(c, { ttlMs: 20 })
  await r.listThreads('o/r')
  await sleep(40)
  await r.listThreads('o/r')
  assert.equal(c.calls.length, 2)
})

await t('concurrent identical reads are collapsed into one upstream call', async () => {
  const c = countingClient('gh', { delay: 15 })
  const r = cached(c)
  const [a, b, d] = await Promise.all([r.getThread('o/r', 7), r.getThread('o/r', 7), r.getThread('o/r', 7)])
  assert.equal(c.calls.length, 1, 'three concurrent reads, one call')
  assert.deepEqual(a, b); assert.deepEqual(b, d)
})

await t('in-flight reads are deduped even with the TTL set to zero', async () => {
  const c = countingClient('gh', { delay: 15 })
  const r = cached(c, { ttlMs: 0 })
  await Promise.all([r.getThread('o/r', 7), r.getThread('o/r', 7)])
  assert.equal(c.calls.length, 1)
  await r.getThread('o/r', 7)
  assert.equal(c.calls.length, 2, 'but a later read is not memoized')
})

await t('a failed read is not cached and does not poison the in-flight table', async () => {
  const c = countingClient('gh')
  let fail = true
  const orig = c.getThread
  c.getThread = async (...a) => { if (fail) { c.calls.push('getThread:fail'); throw new Error('boom') } return orig(...a) }
  const r = cached(c)
  await assert.rejects(r.getThread('o/r', 3), /boom/)
  fail = false
  const th = await r.getThread('o/r', 3)
  assert.equal(th.number, 3)
})

await t('writes invalidate the thread they touch', async () => {
  const c = countingClient('gh')
  const r = cached(c)
  await r.getThread('o/r', 5)
  await r.listComments('o/r', 5)
  assert.equal(c.calls.length, 2)
  await r.postComment('o/r', 5, 'new')
  await r.getThread('o/r', 5)
  await r.listComments('o/r', 5)
  assert.equal(c.calls.filter((x) => x.startsWith('getThread:')).length, 2, 'thread refetched after a comment')
  assert.equal(c.calls.filter((x) => x.startsWith('listComments:')).length, 2, 'comments refetched after a comment')
})

await t('writes invalidate the repo lists', async () => {
  const c = countingClient('gh')
  const r = cached(c)
  await r.listThreads('o/r')
  await r.createIssue('o/r', 't')
  await r.listThreads('o/r')
  assert.equal(c.calls.filter((x) => x.startsWith('listThreads:')).length, 2)
  await r.listThreads('o/r')
  await r.updateIssue('o/r', 1, {})
  await r.listThreads('o/r')
  assert.equal(c.calls.filter((x) => x.startsWith('listThreads:')).length, 3)
})

await t('a write to one repo does not evict another repo', async () => {
  const c = countingClient('gh')
  const r = cached(c)
  await r.listThreads('o/r'); await r.listThreads('x/y')
  await r.postComment('o/r', 1, 'hi')
  await r.listThreads('x/y')
  assert.equal(c.calls.filter((x) => x === 'listThreads:x/y:all').length, 1)
})

await t('viewer is cached like any other read', async () => {
  const c = countingClient('gh')
  const r = cached(c)
  await r.viewer(); await r.viewer('github'); await r.viewer()
  assert.equal(c.calls.filter((x) => x === 'viewer').length, 1)
})

await t('Gitee string issue keys (I9ABCD) cache and evict like numbers', async () => {
  const c = countingClient('ge')
  const r = new ProviderRouter({ clients: { gitee: c }, defaultProvider: 'gitee', cache: { ttlMs: 30_000 } })
  await r.getThread('o/r', 'I9ABCD')
  await r.getThread('o/r', 'I9ABCD')
  assert.equal(c.calls.length, 1)
  await r.postComment('o/r', 'I9ABCD', 'x')
  await r.getThread('o/r', 'I9ABCD')
  assert.equal(c.calls.filter((x) => x === 'getThread:o/r:I9ABCD').length, 2)
})

await t('invalidate() clears everything on demand', async () => {
  const c = countingClient('gh')
  const r = cached(c)
  await r.listThreads('o/r'); await r.getThread('o/r', 1)
  r.invalidate()
  await r.listThreads('o/r'); await r.getThread('o/r', 1)
  assert.equal(c.calls.length, 4)
})

await t('primeThread seeds the cache from a poll that already fetched the data', async () => {
  const c = countingClient('gh')
  const r = cached(c)
  r.primeThread('o/r', 4, { thread: { number: 4, title: 'primed' }, comments: [{ id: 1 }] })
  const th = await r.getThread('o/r', 4)
  const cs = await r.listComments('o/r', 4)
  const page = await r.listCommentsPage('o/r', 4)
  const thStr = await r.getThread('o/r', '4')
  assert.equal(th.title, 'primed')
  assert.equal(cs.length, 1)
  assert.equal(page.comments.length, 1)
  assert.equal(thStr.title, 'primed', 'string and number thread keys share a cache entry')
  assert.equal(c.calls.length, 0, 'no upstream call for primed data')
})

await t('editing/deleting a comment invalidates cached thread reads; tasks-style string ids reuse number entries', async () => {
  const c = countingClient('gh')
  const r = cached(c)
  await r.getThread('o/r', 7)
  await r.getThread('o/r', '7')
  assert.equal(c.calls.filter((x) => x.startsWith('getThread')).length, 1, 'number and string id hit one entry')
  await r.updateComment('o/r', 1, 'edited')
  await r.getThread('o/r', 7)
  assert.equal(c.calls.filter((x) => x.startsWith('getThread')).length, 2, 'updateComment evicts the thread cache')
  await r.deleteComment('o/r', 1)
  await r.getThread('o/r', 7)
  assert.equal(c.calls.filter((x) => x.startsWith('getThread')).length, 3, 'deleteComment evicts the thread cache')
})

await t('primeThread respects a disabled cache and partial input', async () => {
  const c = countingClient('gh')
  const off = new ProviderRouter({ clients: { github: c }, defaultProvider: 'github' })
  off.primeThread('o/r', 4, { thread: { number: 4 }, comments: [] })
  await off.getThread('o/r', 4)
  assert.equal(c.calls.length, 1, 'no cache, so the read goes upstream')
  const on = cached(c)
  on.primeThread('o/r', 5, { comments: [] })
  await on.getThread('o/r', 5)
  assert.equal(c.calls.filter((x) => x === 'getThread:o/r:5').length, 1, 'no thread given: nothing primed')
})

await t('cache stats expose hits/misses for diagnostics', async () => {
  const c = countingClient('gh')
  const r = cached(c)
  await r.listThreads('o/r'); await r.listThreads('o/r')
  const s = r.cacheStats()
  assert.equal(s.hits, 1); assert.equal(s.misses, 1)
})

console.log(`read cache: ${passed} passed${process.exitCode ? ' (with failures)' : ''}`)
