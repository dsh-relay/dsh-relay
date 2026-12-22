// Pending notifications must survive a plugin restart: same sequence numbers,
// same seen state, same preview, and a later notification never reuses a seq.
import assert from 'node:assert/strict'
import { Inbox, INBOX_LIMIT } from '../lib/inbox.js'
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

console.log('inbox persistence: ok')
