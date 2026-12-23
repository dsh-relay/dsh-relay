// Pending notifications must survive a plugin restart: same sequence numbers,
// same seen state, same preview, and a later notification never reuses a seq.
import assert from 'node:assert/strict'
import { Inbox, INBOX_LIMIT, mergeInboxSnapshots } from '../lib/inbox.js'
import { Watcher } from '../lib/watcher.js'

const inbox = new Inbox()
const first = inbox.push({ repo: 'dsh-relay/community', number: 1, title: '#社区', reason: 'mention', preview: { author: 'lei', body: '有意思' }, triggerId: '7883353689' })
const second = inbox.push({ repo: 'dsh-relay/relay', number: 3, title: '大家好呀', reason: 'comment', preview: { author: 'lei', body: '再来一条' } })
inbox.markSeen(first.seq, 123456)
inbox.resolveReplied('github:dsh-relay/community', 1)
const snapshot = JSON.parse(JSON.stringify(inbox.snapshot()))

const restored = new Inbox()
assert.equal(restored.restore(snapshot), 1, 'only still-pending entries come back')
const back = restored.list()[0]
assert.equal(back.seq, second.seq)
assert.equal(back.reason, 'comment')
assert.equal(back.preview.author, 'lei')
assert.equal(back.preview.body, '再来一条')
assert.equal(back.triggerId, undefined)
const next = restored.push({ repo: 'dsh-relay/community', number: 4, title: '另一条', reason: 'mention' })
assert.equal(next.seq, second.seq + 1, 'a restored inbox never reuses a sequence number')

// Mark-all only changes seen state: every entry stays queued, and a second
// click is a no-op.
const bulk = new Inbox()
let bulkChanges = 0
bulk.onChange = () => { bulkChanges += 1 }
bulk.push({ repo: 'o/r', number: 1, reason: 'mention' })
bulk.push({ repo: 'o/r', number: 2, reason: 'assigned' })
bulkChanges = 0
assert.equal(bulk.markAllSeen(777).length, 2)
assert.deepEqual(bulk.list().map((e) => e.seenAt), [777, 777])
assert.equal(bulk.list().length, 2)
assert.equal(bulkChanges, 1)
assert.equal(bulk.markAllSeen(888).length, 0)
assert.equal(bulkChanges, 1, 'an already-seen inbox does not notify again')

// Corrupt / foreign data must not wipe the queue or revive arbitrary objects.
const odd = new Inbox({ entries: [] })
assert.equal(odd.restore(null), 0)
assert.equal(odd.restore({ entries: [{ seq: 'x' }, null, { seq: 4, title: 'ok' }] }), 1)
assert.equal(odd.list()[0].seq, 4)
assert.equal(odd.push({ title: 'next' }).seq, 5)

// The snapshot is bounded like the inbox itself.
const many = new Inbox()
for (let i = 0; i < INBOX_LIMIT + 3; i++) many.push({ repo: 'o/r', number: i, reason: 'mention' })
const huge = new Inbox()
assert.equal(huge.restore(many.snapshot()), INBOX_LIMIT)
assert.equal(huge.list().length, INBOX_LIMIT)

// Notification dedupe survives a restart with the inbox: a processed
// notification must not be delivered a second time just because DSH restarted.
const watcher = new Watcher({ github: {}, onEvent() {}, pollSeconds: 60 })
watcher.restoreSeen(['n-1:2026-12-20T10:00:00Z', 42, 'n-1:2026-12-20T10:00:00Z'])
assert.deepEqual(watcher.seenSnapshot(), ['n-1:2026-12-20T10:00:00Z'])
assert.equal(watcher.restoreSeen(['n-1:2026-12-20T10:00:00Z', 'n-2:2026-12-20T10:01:00Z']), 1, 'restoring is idempotent')
assert.equal(watcher.seenCount, 2)

// Request/answer events expire after a week on restore; mentions do not.
const aged = new Inbox()
aged.push({ repo: 'o/r', number: 1, reason: 'request', requestId: 'rabcdef1234' })
aged.push({ repo: 'o/r', number: 2, reason: 'answered', requestId: 'rabcdef1234' })
aged.push({ repo: 'o/r', number: 3, reason: 'mention', title: 'still here' })
for (const e of aged.list()) e.receivedAt = 1
const restoredAged = new Inbox()
restoredAged.restore(JSON.parse(JSON.stringify(aged.snapshot())))
assert.deepEqual(restoredAged.list().map((e) => e.reason), ['mention'], 'old request/answered dropped; old mention kept')

// Two sessions can see the same notification; it must stay one entry, not two.
const duplicate = new Inbox()
const firstCopy = duplicate.push({
  key: 'repo#1:90', notificationId: 'repo#1:90', reason: 'mention',
  repo: 'acme/demo', number: 1, triggerId: '90',
})
const secondCopy = duplicate.push({
  key: 'repo#1:90', notificationId: 'repo#1:90', reason: 'mention',
  repo: 'acme/demo', number: 1, triggerId: '90',
})
assert.equal(secondCopy.seq, firstCopy.seq)
assert.equal(duplicate.size, 1)
duplicate.push({ key: 'repo#1:91', reason: 'request', repo: 'acme/demo', number: 1, triggerId: '91' })
duplicate.push({ key: 'repo#1:91', reason: 'answered', repo: 'acme/demo', number: 1, triggerId: '91' })
assert.equal(duplicate.size, 3, 'request and answered stay separate even on the same comment')
const restoredDuplicate = new Inbox()
assert.equal(restoredDuplicate.restore({
  nextSeq: 5,
  entries: [
    { seq: 3, key: 'repo#1:90', reason: 'mention', repo: 'acme/demo', number: 1, triggerId: '90' },
    { seq: 4, key: 'repo#1:90', reason: 'mention', repo: 'acme/demo', number: 1, triggerId: '90' },
  ],
}), 1)
assert.deepEqual(restoredDuplicate.list().map((entry) => entry.seq), [3])

// Rebasing local changes over a fresher disk snapshot keeps another
// process's additions, respects local removals, advances seen marks, and
// renumbers a colliding seq instead of losing an entry.
const merged = mergeInboxSnapshots(
  {
    nextSeq: 3,
    entries: [
      { seq: 1, key: 'k1', reason: 'mention', repo: 'o/r', number: 1, seenAt: 50 },
      { seq: 2, key: 'k2', reason: 'mention', repo: 'o/r', number: 2 },
    ],
  },
  {
    nextSeq: 3,
    entries: [
      { seq: 1, key: 'k1', reason: 'mention', repo: 'o/r', number: 1 },
      { seq: 2, key: 'k3', reason: 'mention', repo: 'o/r', number: 3 },
    ],
  },
  {
    nextSeq: 4,
    entries: [
      { seq: 1, key: 'k1', reason: 'mention', repo: 'o/r', number: 1, seenAt: 70 },
      { seq: 3, key: 'k4', reason: 'mention', repo: 'o/r', number: 4 },
    ],
  },
)
assert.deepEqual(merged.entries.map((entry) => entry.key), ['k1', 'k2', 'k4'])
assert.equal(merged.entries[0].seenAt, 70)
assert.equal(merged.nextSeq, 4)
const collided = mergeInboxSnapshots(
  { nextSeq: 2, entries: [{ seq: 1, key: 'a', reason: 'mention', repo: 'o/r', number: 1 }] },
  { nextSeq: 1, entries: [] },
  {
    nextSeq: 2,
    entries: [
      { seq: 1, key: 'b', reason: 'mention', repo: 'o/r', number: 2 },
      { seq: 1, key: 'a', reason: 'mention', repo: 'o/r', number: 1 },
    ],
  },
)
assert.deepEqual(collided.entries.map((entry) => `${entry.key}:${entry.seq}`), ['a:1', 'b:2'])
assert.equal(collided.nextSeq, 3)

console.log('inbox persistence: ok')
