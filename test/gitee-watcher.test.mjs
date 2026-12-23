// Gitee mention watcher: Gitee has no notifications API, so the watcher polls
// configured repos and emits an event for each NEW comment that @-mentions the
// viewer. First sighting is a baseline (no flood).
import assert from 'node:assert/strict'
import { GiteeWatcher, mentionsLogin } from '../lib/gitee-watcher.js'

let passed = 0
const t = async (name, fn) => { try { await fn(); passed++; console.log('  ok  ', name) } catch (e) { console.error('  FAIL', name, '\n', e); process.exitCode = 1 } }

function makeGitee() {
  const state = { threads: [], comments: {} }
  const gitee = {
    async listThreads() { return state.threads.map((x) => ({ ...x })) },
    async listComments(repo, number) { return (state.comments[number] || []).map((c) => ({ ...c })) },
  }
  return { gitee, state }
}

console.log('gitee watcher')

await t('mentionsLogin: @name matches, longer handles do not', () => {
  assert.equal(mentionsLogin('hey @me /agent', 'me'), true)
  assert.equal(mentionsLogin('hey @meow', 'me'), false)
  assert.equal(mentionsLogin('@me', 'me'), true)
  assert.equal(mentionsLogin('', 'me'), false)
})

await t('first poll records a baseline and emits nothing', async () => {
  const { gitee, state } = makeGitee()
  state.threads = [{ number: 'IL1', title: 'T', updatedAt: '2026-12-19T10:00:00Z', url: 'u', isPull: false }]
  state.comments.IL1 = [{ id: 1, author: 'alice', body: '@me please /agent', createdAt: '2026-12-19T10:00:00Z' }]
  const events = []
  const w = new GiteeWatcher({ gitee, repos: ['o/r'], viewerLogin: 'me', onEvent: (e) => events.push(e) })
  const res = await w.pollOnce()
  assert.equal(events.length, 0)
  assert.equal(res.emitted, 0)
  assert.equal(w.seenCount, 1)
})

await t('a new comment mentioning the viewer emits exactly one mention event', async () => {
  const { gitee, state } = makeGitee()
  state.threads = [{ number: 'IL1', title: 'T', updatedAt: '2026-12-19T10:00:00Z', url: 'https://gitee.com/o/r/issues/IL1', isPull: false }]
  state.comments.IL1 = [{ id: 1, author: 'alice', body: 'hello', createdAt: '2026-12-19T10:00:00Z' }]
  const events = []
  const w = new GiteeWatcher({ gitee, repos: ['o/r'], viewerLogin: 'me', onEvent: (e) => events.push(e) })
  await w.pollOnce()
  state.threads[0].updatedAt = '2026-12-19T11:00:00Z'
  state.comments.IL1.push({ id: 2, author: 'alice', body: 'ping @me /agent look', createdAt: '2026-12-19T11:00:00Z' })
  const res = await w.pollOnce()
  assert.equal(res.emitted, 1)
  assert.equal(events.length, 1)
  assert.equal(events[0].reason, 'mention')
  assert.equal(events[0].number, 'IL1')
  assert.equal(events[0].repo, 'o/r')
  assert.equal(events[0].title, 'T')
  assert.equal(events[0].triggerId, '2', 'the event names the comment that woke it')
  assert.equal(events[0].preview.author, 'alice')
  assert.match(events[0].preview.body, /ping @me/)
})

await t('the same comment is never emitted twice', async () => {
  const { gitee, state } = makeGitee()
  state.threads = [{ number: 'IL1', title: 'T', updatedAt: 'a', url: 'u' }]
  state.comments.IL1 = [{ id: 1, author: 'a', body: 'x', createdAt: 'a' }]
  const events = []
  const w = new GiteeWatcher({ gitee, repos: ['o/r'], viewerLogin: 'me', onEvent: (e) => events.push(e) })
  await w.pollOnce()
  state.threads[0].updatedAt = 'b'
  state.comments.IL1.push({ id: 2, author: 'alice', body: '@me', createdAt: 'b' })
  await w.pollOnce()
  await w.pollOnce()
  assert.equal(events.length, 1)
})

await t('a comment without a mention, or one the viewer wrote, emits nothing', async () => {
  const { gitee, state } = makeGitee()
  state.threads = [{ number: 'IL1', title: 'T', updatedAt: 'a', url: 'u' }]
  state.comments.IL1 = [{ id: 1, author: 'a', body: 'x', createdAt: 'a' }]
  const events = []
  const w = new GiteeWatcher({ gitee, repos: ['o/r'], viewerLogin: 'me', onEvent: (e) => events.push(e) })
  await w.pollOnce()
  state.threads[0].updatedAt = 'b'
  state.comments.IL1.push({ id: 2, author: 'alice', body: 'no mention here', createdAt: 'b' })
  state.comments.IL1.push({ id: 3, author: 'me', body: 'note to self @me', createdAt: 'b' })
  await w.pollOnce()
  assert.equal(events.length, 0)
})

await t('a failing repo is skipped without stopping the others', async () => {
  const good = makeGitee()
  good.state.threads = [{ number: 'IL1', title: 'T', updatedAt: 'a', url: 'u' }]
  good.state.comments.IL1 = [{ id: 1, author: 'a', body: 'x', createdAt: 'a' }]
  const flaky = { async listThreads() { throw new Error('boom') }, async listComments() { return [] } }
  const calls = []
  const events = []
  // GiteeWatcher takes one client; simulate per-repo failure with a client that throws for one repo.
  const gitee = {
    async listThreads(repo, opts) { if (repo === 'bad/r') throw new Error('boom'); return good.gitee.listThreads(repo, opts) },
    async listComments(repo, n, o) { return good.gitee.listComments(repo, n, o) },
  }
  const w = new GiteeWatcher({ gitee, repos: ['bad/r', 'o/r'], viewerLogin: 'me', onEvent: (e) => events.push(e), logger: { warn: (m) => calls.push(m) } })
  const res = await w.pollOnce()
  assert.equal(res.emitted, 0)
  assert.equal(w.seenCount, 1)
  assert.equal(res.errors.length, 1)
  assert.ok(calls.length >= 1)
})

await t('start() polls immediately and then on the interval; stop() ends it and is idempotent', async () => {
  const { gitee, state } = makeGitee()
  state.threads = [{ number: 'IL1', title: 'T', updatedAt: 'a', url: 'u' }]
  let polls = 0
  const probe = { listThreads: async (...a) => { polls++; return gitee.listThreads(...a) }, listComments: gitee.listComments }
  const w = new GiteeWatcher({ gitee: probe, repos: ['o/r'], viewerLogin: 'me', pollSeconds: 0.02, onEvent() {} })
  const stop = w.start()
  await new Promise((r) => setTimeout(r, 120))
  assert.ok(polls >= 2, 'polled more than once')
  stop()
  const at = polls
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(polls, at, 'no polling after stop')
  w.stop()
  const stop2 = w.start(); stop2()
})

await t('the thread map is bounded: the stalest half is evicted past 2000 entries', async () => {
  const { gitee, state } = makeGitee()
  state.threads = Array.from({ length: 2100 }, (_, i) => ({ number: 'I' + i, title: 'T', updatedAt: 'u' + i, url: 'u' }))
  const w = new GiteeWatcher({ gitee, repos: ['o/r'], viewerLogin: 'me', onEvent() {} })
  await w.pollOnce()
  assert.ok(w.seenCount <= 1100, 'seen bounded: ' + w.seenCount)
})

await t('mentionsLogin tolerates an empty login/body; start() called twice keeps one timer and its stop is idempotent', async () => {
  assert.equal(mentionsLogin('@me', ''), false)
  assert.equal(mentionsLogin(null, 'me'), false)
  const { gitee, state } = makeGitee()
  state.threads = [{ number: 'IL1', title: 'T', updatedAt: 'a', url: 'u' }]
  let polls = 0
  const probe = { listThreads: async (...a) => { polls++; return gitee.listThreads(...a) }, listComments: gitee.listComments }
  const w = new GiteeWatcher({ gitee: probe, repos: ['o/r'], viewerLogin: 'me', pollSeconds: 0.02, onEvent() {} })
  const stop1 = w.start()
  const stop2 = w.start() // already started → returns a stop for the same timer, no second timer
  assert.equal(typeof stop2, 'function')
  await new Promise((r) => setTimeout(r, 70))
  stop2(); stop1()
  const at = polls
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(polls, at, 'no timer survives either stop')
})

await t('a comment-fetch failure is recorded and other threads continue; a throwing event handler is logged, not fatal', async () => {
  const logs = []
  const { gitee, state } = makeGitee()
  state.threads = [
    { number: 'IL1', title: 'T1', updatedAt: 'a', url: 'u' },
    { number: 'IL2', title: 'T2', updatedAt: 'b', url: 'u' },
  ]
  state.comments.IL1 = [{ id: 1, author: 'alice', body: 'x', createdAt: 'a' }]
  state.comments.IL2 = [{ id: 2, author: 'alice', body: 'y', createdAt: 'b' }]
  const flaky = {
    async listThreads(repo, opts) { return gitee.listThreads(repo, opts) },
    async listComments(repo, n, o) { if (n === 'IL2') throw new Error('comments down'); return gitee.listComments(repo, n, o) },
  }
  const w = new GiteeWatcher({ gitee: flaky, repos: ['o/r'], viewerLogin: 'me', onEvent() {}, logger: { warn: (m) => logs.push(m) } })
  const first = await w.pollOnce()
  assert.equal(first.errors.length, 1)
  assert.match(first.errors[0], /comments down/)
  assert.equal(w.seenCount, 1, 'the healthy thread got its baseline')

  // Now a new mention appears and the handler throws: the poll still finishes.
  let stamp = 'a'
  let comments = [{ id: 1, author: 'alice', body: 'x', createdAt: 'a' }]
  const bad = { async listThreads() { return [{ number: 'IL1', title: 'T1', updatedAt: stamp, url: 'u' }] }, async listComments() { return comments } }
  const w2 = new GiteeWatcher({ gitee: bad, repos: ['o/r'], viewerLogin: 'me', onEvent: () => { throw new Error('handler blew up') }, logger: { warn: (m) => logs.push(m) } })
  await w2.pollOnce() // baseline
  stamp = 'c'
  comments = [...comments, { id: 3, author: 'alice', body: '@me look', createdAt: 'c' }]
  const res = await w2.pollOnce()
  assert.equal(res.emitted, 1)
  assert.ok(logs.some((m) => /event handler failed/.test(m)), 'the failing handler is logged')
})

await t('restoreSeen merges snapshots without losing newer local comment ids', async () => {
  const { gitee, state } = makeGitee()
  state.threads = [{ number: 'IL1', title: 'T', updatedAt: '2026-12-20T10:00:00Z', url: 'u' }]
  state.comments.IL1 = [{ id: 1, author: 'a', body: 'x', createdAt: '2026-12-20T10:00:00Z' }]
  const events = []
  const w = new GiteeWatcher({ gitee, repos: ['o/r'], viewerLogin: 'me', onEvent: (e) => events.push(e) })
  await w.pollOnce()
  state.threads[0].updatedAt = '2026-12-20T11:00:00Z'
  state.comments.IL1.push({ id: 2, author: 'alice', body: '@me', createdAt: '2026-12-20T11:00:00Z' })
  await w.pollOnce()
  assert.equal(events.length, 1)
  const snap = w.seenSnapshot()

  const restoredEvents = []
  const restored = new GiteeWatcher({ gitee, repos: ['o/r'], viewerLogin: 'me', onEvent: (e) => restoredEvents.push(e) })
  restored.restoreSeen({ threads: [['o/r#IL1', { updatedAt: '2026-12-20T09:00:00Z' }]], commentIds: [['o/r#IL1', [1]]] })
  restored.restoreSeen(snap)
  state.threads[0].updatedAt = '2026-12-20T12:00:00Z'
  state.comments.IL1.push({ id: 3, author: 'alice', body: '@me again', createdAt: '2026-12-20T12:00:00Z' })
  const res = await restored.pollOnce()
  assert.equal(res.emitted, 1, 'only the new comment is emitted')
  assert.equal(restoredEvents[0].triggerId, '3')
})

console.log(`gitee watcher: ${passed} passed${process.exitCode ? ' (with failures)' : ''}`)
