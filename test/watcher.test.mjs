// Watcher unit tests: reason filtering, dedupe, ETag/304, error handling, timer.
import assert from 'node:assert/strict'
import { Watcher, toNotifyEvent, NOTIFY_REASONS } from '../lib/watcher.js'

let passed = 0
const ok = (m) => { passed++; console.log('  ok  ', m) }
const t = async (m, fn) => { try { await fn(); ok(m) } catch (e) { console.error('  FAIL', m, '\n', e); process.exitCode = 1 } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const notif = (over = {}) => ({
  id: 'n1', reason: 'mention', updated_at: '2026-12-19T10:00:00Z',
  subject: { title: 'thread T', url: 'https://api.github.com/repos/acme/x/issues/7', type: 'Issue' },
  repository: { full_name: 'acme/x' },
  ...over,
})

console.log('watcher')

await t('toNotifyEvent: reasons, issue and PR URLs, repo/title fields', () => {
  const ev = toNotifyEvent(notif())
  assert.equal(ev.reason, 'mention')
  assert.equal(ev.repo, 'acme/x')
  assert.equal(ev.number, 7)
  assert.equal(ev.title, 'thread T')
  assert.equal(ev.url, 'https://github.com/acme/x/issues/7')
  assert.equal(ev.type, 'Issue')

  assert.equal(toNotifyEvent(notif({ reason: 'subscribed' })), null)
  assert.equal(toNotifyEvent(notif({ reason: 'state_change' })), null)
  // A reply on a thread you took part in arrives as reason 'comment'.
  assert.equal(toNotifyEvent(notif({ reason: 'comment' })).reason, 'comment')

  const pr = toNotifyEvent(notif({
    reason: 'review_requested',
    subject: { title: 'PR T', url: 'https://api.github.com/repos/acme/x/pulls/9', type: 'PullRequest' },
  }))
  assert.equal(pr.type, 'PullRequest')
  assert.equal(pr.number, 9)

  assert.equal(toNotifyEvent(notif({ subject: { title: 'x', url: 'https://api.github.com/repos/acme/x/milestones/1' } })), null)
  assert.equal(NOTIFY_REASONS.has('team_mention'), true)
  assert.equal(NOTIFY_REASONS.has('assigned'), true)
  assert.equal(NOTIFY_REASONS.has('comment'), true)
})

await t('emits the inbox reasons (mention / team / review / assigned / comment), once per notification+updated_at', async () => {
  const items = [
    notif({ id: 'a', reason: 'mention' }),
    notif({ id: 'b', reason: 'subscribed' }),
    notif({ id: 'c', reason: 'assigned' }),
    notif({ id: 'd', reason: 'review_requested' }),
    notif({ id: 'e', reason: 'team_mention' }),
    notif({ id: 'f', reason: 'comment' }),
  ]
  const events = []
  let calls = 0
  const github = { async notifications() { calls++; return { notModified: false, etag: '"e1"', items } } }
  const w = new Watcher({ github, onEvent: (ev) => events.push(ev), pollSeconds: 3600 })
  const r1 = await w.pollOnce()
  assert.equal(r1.emitted, 5)
  assert.equal(events.length, 5)
  assert.deepEqual(events.map((e) => e.notificationId).sort(), ['a', 'c', 'd', 'e', 'f'])
  assert.equal(events.find((e) => e.notificationId === 'f').reason, 'comment')

  const r2 = await w.pollOnce()
  assert.equal(r2.emitted, 0)
  assert.equal(events.length, 5)
  assert.equal(calls, 2)
})

await t('a custom reasons set replaces the default: e.g. subscribed-only or comment-only', async () => {
  const items = [notif({ id: 'x', reason: 'subscribed' }), notif({ id: 'y', reason: 'comment' })]
  const events = []
  const github = { async notifications() { return { notModified: false, etag: null, items } } }
  const w1 = new Watcher({ github, onEvent: (ev) => events.push(ev), pollSeconds: 3600, reasons: new Set(['subscribed']) })
  await w1.pollOnce()
  assert.deepEqual(events.map((e) => e.notificationId), ['x'])
  const events2 = []
  const w2 = new Watcher({ github, onEvent: (ev) => events2.push(ev), pollSeconds: 3600, reasons: new Set(['comment']) })
  await w2.pollOnce()
  assert.deepEqual(events2.map((e) => e.notificationId), ['y'])
})

await t('new updated_at on the same notification is a fresh event', async () => {
  const events = []
  let items = [notif({ id: 'a' })]
  const github = { async notifications() { return { notModified: false, etag: null, items } } }
  const w = new Watcher({ github, onEvent: (ev) => events.push(ev), pollSeconds: 3600 })
  await w.pollOnce()
  await w.pollOnce()
  assert.equal(events.length, 1)
  items = [notif({ id: 'a', updated_at: '2026-12-19T11:00:00Z' })]
  const r = await w.pollOnce()
  assert.equal(r.emitted, 1)
  assert.equal(events.length, 2)
})

await t('304 notModified emits nothing', async () => {
  const events = []
  let lastOpts = null
  const github = { async notifications(opts) { lastOpts = opts; return { notModified: true, etag: '"e"', items: [] } } }
  const w = new Watcher({ github, onEvent: (ev) => events.push(ev), pollSeconds: 3600 })
  const r = await w.pollOnce()
  assert.equal(r.notModified, true)
  assert.equal(events.length, 0)
  assert.equal(lastOpts.etag, undefined)
})

await t('a throwing github does not throw out of pollOnce', async () => {
  const warnings = []
  const github = { async notifications() { throw new Error('boom') } }
  const w = new Watcher({ github, onEvent: () => {}, pollSeconds: 3600, logger: { warn: (...a) => warnings.push(a.join(' ')) } })
  const r = await w.pollOnce()
  assert.match(r.error, /boom/)
  assert.equal(warnings.length, 1)
})

await t('start polls immediately, repeats on the interval, stop ends it', async () => {
  let calls = 0
  const github = { async notifications() { calls++; return { notModified: false, etag: null, items: [] } } }
  const w = new Watcher({ github, onEvent: () => {}, pollSeconds: 0.02 })
  const stop = w.start()
  await sleep(70)
  stop()
  const atStop = calls
  assert.ok(atStop >= 2, `expected repeated polls, got ${atStop}`)
  await sleep(60)
  assert.equal(calls, atStop)
})


await t('toNotifyEvent tolerates a notification without subject/updated_at and yields empty strings', () => {
  const bare = toNotifyEvent({ id: 'n9', reason: 'mention', repository: { full_name: 'acme/x' } })
  assert.equal(bare, null, 'no subject URL means no thread number')
  assert.equal(toNotifyEvent({ reason: 'mention', subject: { url: '/issues/1' } }), null, 'no repo means unusable')
  const noTitle = toNotifyEvent({ id: 9, reason: 'assigned', repository: { full_name: 'acme/x' }, subject: { url: 'https://api.github.com/repos/acme/x/issues/12' } })
  assert.equal(noTitle.title, '')
  assert.equal(noTitle.updatedAt, '')
  assert.equal(noTitle.key, '9:')
  assert.equal(noTitle.notificationId, '9')
  assert.equal(noTitle.type, 'Issue')
  assert.equal(noTitle.url, 'https://github.com/acme/x/issues/12')
})

await t('an event handler that throws is logged and the remaining notifications still emit', async () => {
  const warnings = []
  const events = []
  let first = true
  const github = { async notifications() { return { notModified: false, items: [notif({ id: 'a' }), notif({ id: 'b' })] } } }
  const w = new Watcher({ github, onEvent: (ev) => { if (first) { first = false; throw new Error('handler blew up') } events.push(ev) }, pollSeconds: 3600, logger: { warn: (...a) => warnings.push(a.join(' ')) } })
  const r = await w.pollOnce()
  assert.equal(r.fetched, 2)
  assert.equal(r.emitted, 2, 'both were counted as seen before the handler ran')
  assert.equal(events.length, 1, 'the second one was still delivered')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /relay event handler failed: handler blew up/)
  assert.equal(r.notModified, false)
})

await t('a failing handler does not mark the notification seen: the next poll retries it', async () => {
  let fail = true
  const events = []
  const github = { async notifications() { return { notModified: false, items: [notif({ id: 'retry' })] } } }
  const w = new Watcher({ github, onEvent: (ev) => { if (fail) { fail = false; throw new Error('temporary') } events.push(ev) }, pollSeconds: 3600, logger: { warn() {} } })
  const first = await w.pollOnce()
  assert.equal(first.emitted, 1)
  assert.equal(events.length, 0)
  assert.equal(w.seenCount, 0, 'not marked seen after a failed delivery')
  const second = await w.pollOnce()
  assert.equal(second.emitted, 1)
  assert.equal(events.length, 1, 'retried and delivered on the next poll')
  assert.equal(w.seenCount, 1)
})

await t('start() is idempotent: a second start does not install a second timer', async () => {
  let calls = 0
  const github = { async notifications() { calls++; return { notModified: false, etag: null, items: [] } } }
  const w = new Watcher({ github, onEvent: () => {}, pollSeconds: 0.02 })
  const stop1 = w.start()
  const stop2 = w.start()
  await sleep(60)
  stop2()
  const atStop = calls
  await sleep(50)
  assert.equal(calls, atStop, 'stop2 really stopped the single timer')
  assert.equal(typeof stop1, 'function')
})

await t('the seen-key set is pruned once it grows past 4000 entries', async () => {
  let batches = 0
  const items = Array.from({ length: 4001 }, (_, i) => notif({ id: 'n' + i }))
  const github = { async notifications() { batches++; return { notModified: false, etag: null, items: batches === 1 ? items : [] } } }
  const w = new Watcher({ github, onEvent: () => {}, pollSeconds: 3600 })
  const r = await w.pollOnce()
  assert.equal(r.fetched, 4001)
  assert.equal(r.emitted, 4001)
  assert.equal(w.seenCount, 3001, '1000 oldest keys were dropped to cap the set')
  // an id that was just pruned is treated as new again
  const again = new Watcher({ github: { async notifications() { return { notModified: false, etag: null, items: [notif({ id: 'n0' })] } } }, onEvent: () => {}, pollSeconds: 3600 })
  assert.equal((await again.pollOnce()).emitted, 1)
})

console.log(`watcher: ${passed} passed${process.exitCode ? ' (with failures)' : ''}`)
