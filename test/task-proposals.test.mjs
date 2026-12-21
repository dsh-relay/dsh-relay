// Task proposals: "转为任务" from a chat message or an Agent suggestion.
// Nothing reaches the tracker until the human confirms; the store is a local
// JSON file written atomically, like the request book and follow-ups.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { TaskProposals, normalizeTaskProposal } from '../lib/task-proposals.js'

const proposal = { repo: 'acme/frontend', title: '登录页', owner: 'alice', deps: 'acme/api#12', acceptance: '登录成功', by: 'me' }

async function setup(t, { file = 'proposals.json', now } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'relay-proposals-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, file)
  const store = new TaskProposals({ file: path, ...(now ? { now } : {}) })
  return { dir, path, store }
}

test('normalizeTaskProposal validates repo, title, owner, deps and acceptance', () => {
  const p = normalizeTaskProposal(proposal)
  assert.deepEqual(p.deps, ['acme/api#12'])
  assert.equal(p.number, '')
  assert.equal(p.source, null)
  assert.equal(p.by, 'me')
  assert.equal(normalizeTaskProposal({ ...proposal, number: 7 }).number, '7')
  assert.deepEqual(normalizeTaskProposal({ ...proposal, deps: ' a/b#1 , c/d#2,,' }).deps, ['a/b#1', 'c/d#2'])
  assert.deepEqual(normalizeTaskProposal({ ...proposal, deps: '' }).deps, [])
  assert.equal(normalizeTaskProposal({ ...proposal, source: { id: 5 } }).source.id, 5)
  assert.equal(normalizeTaskProposal({ ...proposal, source: { url: 'https://github.com/a/b/issues/1#issuecomment-2' } }).source.url, 'https://github.com/a/b/issues/1#issuecomment-2')
  assert.equal(normalizeTaskProposal({ ...proposal, source: { url: 'javascript:alert(1)' } }).source.url, undefined)
  assert.equal(normalizeTaskProposal({ ...proposal, source: 'not-an-object' }).source, null)
  // provider-qualified repos and deps pass both forms
  assert.equal(normalizeTaskProposal({ ...proposal, repo: 'gitee:acme/frontend' }).repo, 'gitee:acme/frontend')
  assert.deepEqual(normalizeTaskProposal({ ...proposal, deps: 'github:acme/api#12' }).deps, ['github:acme/api#12'])
  assert.throws(() => normalizeTaskProposal({ ...proposal, repo: 'nope' }), /invalid repository/)
  assert.throws(() => normalizeTaskProposal({ ...proposal, title: '' }), /title must be 1-160/)
  assert.throws(() => normalizeTaskProposal({ ...proposal, title: 'x'.repeat(161) }), /title must be 1-160/)
  assert.throws(() => normalizeTaskProposal({ ...proposal, owner: '-bad' }), /invalid owner login/)
  assert.throws(() => normalizeTaskProposal({ ...proposal, deps: 'acme/api#bad#ref' }), /invalid dependency: acme\/api#bad#ref/)
  assert.throws(() => normalizeTaskProposal({ ...proposal, acceptance: 'x'.repeat(2001) }), /acceptance is too long/)
  // an empty owner is fine; default args survive a missing object
  assert.equal(normalizeTaskProposal({ ...proposal, owner: '' }).owner, '')
  assert.throws(() => normalizeTaskProposal(), /invalid repository/)
})

test('add persists atomically, dedupes an identical open proposal, and list only shows proposed rows', async (t) => {
  let clock = 1000
  const { path, store } = await setup(t, { now: () => clock })
  const a = await store.add(proposal)
  assert.match(a.id, /^p[0-9a-f]{10}$/)
  assert.equal(a.status, 'proposed')
  assert.equal(a.createdAt, 1000)
  const onDisk = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(onDisk.version, 1)
  assert.equal(onDisk.items.length, 1)
  assert.equal(onDisk.items[0].title, '登录页')
  // same repo + title while still proposed → the existing row comes back, nothing new is written
  clock = 2000
  const dup = await store.add(proposal)
  assert.equal(dup.id, a.id)
  assert.equal((await store.list()).length, 1)
  // a different repo is a different proposal
  clock = 3000
  const b = await store.add({ ...proposal, repo: 'acme/api', title: '验证码' })
  assert.notEqual(b.id, a.id)
  const listed = await store.list()
  assert.deepEqual(listed.map((p) => p.id), [b.id, a.id], 'newest first')
  assert.deepEqual((await store.list({ repo: 'acme/api' })).map((p) => p.id), [b.id])
  assert.deepEqual(await store.list({ repo: 'acme/none' }), [])
})

test('a fresh store reads an existing file, and a corrupt file fails loudly instead of wiping it', async (t) => {
  const { path, store, dir } = await setup(t)
  await writeFile(path, JSON.stringify({ version: 1, items: [{ id: 'pexisting', status: 'proposed', repo: 'acme/frontend', title: '旧的', owner: '', deps: [], acceptance: '', source: null, by: 'me', createdAt: 5 }] }))
  assert.equal((await store.list())[0].id, 'pexisting')
  const broken = new TaskProposals({ file: join(dir, 'broken.json') })
  await writeFile(join(dir, 'broken.json'), '{ not json')
  await assert.rejects(broken.list(), SyntaxError)
  const unsupported = new TaskProposals({ file: join(dir, 'v2.json') })
  await writeFile(join(dir, 'v2.json'), JSON.stringify({ version: 2, items: [] }))
  await assert.rejects(unsupported.list(), /unsupported proposals file/)
})

test('confirm creates the task exactly once through the caller and then hides the proposal', async (t) => {
  const { store } = await setup(t)
  const p = await store.add(proposal)
  let created = 0
  const row = await store.confirm(p.id, async (r) => { created++; assert.equal(r.title, '登录页'); assert.deepEqual(r.deps, ['acme/api#12']); return { id: 'acme/frontend#31' } })
  assert.equal(created, 1)
  assert.equal(row.status, 'created')
  assert.equal(row.taskId, 'acme/frontend#31')
  assert.deepEqual(await store.list(), [], 'a created proposal leaves the pending list')
  // a second confirm on the same row is refused
  await assert.rejects(store.confirm(p.id, async () => ({ id: 'x' })), /already created/)
  await assert.rejects(store.confirm('pmissing', async () => ({ id: 'x' })), /unknown proposal/)
})

test('reject drops a proposal and refuses to reject one that already moved on', async (t) => {
  const { store } = await setup(t)
  const p = await store.add({ ...proposal, title: '丢弃我' })
  const r = await store.reject(p.id)
  assert.equal(r.status, 'rejected')
  assert.deepEqual(await store.list(), [])
  await assert.rejects(store.reject(p.id), /already rejected/)
  await assert.rejects(store.reject('pmissing'), /unknown proposal/)
})

test('concurrent adds are serialized and every row survives', async (t) => {
  const { store } = await setup(t)
  const rows = await Promise.all(Array.from({ length: 8 }, (_, i) => store.add({ ...proposal, title: '任务 ' + i })))
  assert.equal(new Set(rows.map((r) => r.id)).size, 8)
  assert.equal((await store.list()).length, 8)
})
