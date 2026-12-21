// Read-only sandbox for an Agent serving a collaboration request.
import assert from 'node:assert/strict'
import { readOnlyVerdict, externalReadOnlyVerdict, RequestWindows, READONLY_TOOLS } from '../lib/readonly-guard.js'

let passed = 0
const t = async (m, fn) => { try { await fn(); passed++; console.log('  ok  ', m) } catch (e) { console.error('  FAIL', m, '\n', e); process.exitCode = 1 } }

console.log('read-only guard')

await t('verdict: read faces and the request reply pass; everything else is refused with a reason the model can act on', () => {
  for (const n of ['relay_read', 'relay_list', 'read', 'glob', 'grep']) assert.equal(readOnlyVerdict(n, {}), null, n + ' allowed')
  assert.equal(readOnlyVerdict('relay_document', { action: 'read' }), null)
  assert.match(readOnlyVerdict('relay_document', { action: 'update' }), /action "update"/)
  assert.equal(readOnlyVerdict('relay_conventions', { action: 'read' }), null)
  assert.equal(readOnlyVerdict('relay_request', { action: 'reply' }), null)
  assert.equal(readOnlyVerdict('relay_task', { action: 'list' }), null)
  assert.match(readOnlyVerdict('relay_conventions', { action: 'propose' }), /read-only/)
  assert.match(readOnlyVerdict('bash', {}), /read-only.*bash/)
  assert.match(readOnlyVerdict('write', {}), /read-only/)
  assert.match(readOnlyVerdict('relay_reply', {}), /read-only/, 'a public comment is a write')
  assert.match(readOnlyVerdict('relay_task', { action: 'create' }), /action "create"/)
  assert.match(readOnlyVerdict('relay_request', { action: 'ask' }), /action "ask"/)
  assert.ok(READONLY_TOOLS.has('relay_read') && !READONLY_TOOLS.has('bash'))
})

await t('external wakes cannot access the local request book, pending proposals, work summary or personal notes', () => {
  for (const verdict of [readOnlyVerdict, externalReadOnlyVerdict]) {
    for (const name of ['relay_summary', 'relay_request', 'relay_followup', 'relay_memory_read', 'relay_memory_search', 'relay_conventions']) {
      assert.match(verdict(name, { action: 'list' }), /read-only/, name)
    }
  }
})

await t('external mention verdict: public Relay reply allowed, local files and host tools refused', () => {
  for (const n of ['relay_read', 'relay_list', 'relay_reply', 'relay_explore', 'relay_profiles']) assert.equal(externalReadOnlyVerdict(n, {}), null, n + ' allowed')
  assert.equal(externalReadOnlyVerdict('relay_task', { action: 'list' }), null)
  assert.match(externalReadOnlyVerdict('relay_task', { action: 'create' }), /action "create"/)
  assert.match(externalReadOnlyVerdict('read', {}), /not available.*external mention/)
  assert.match(externalReadOnlyVerdict('grep', {}), /external mention/)
  assert.match(externalReadOnlyVerdict('bash', {}), /read-only.*bash/)
})

await t('windows: only human input closes them; time and step limits deny every tool without restoring permissions', () => {
  let now = 0
  const w = new RequestWindows({ maxSteps: 3, maxMs: 1000, now: () => now })
  const g = w.guard()
  const exec = (name, args, id) => ({ name, arguments: args, agent: { id } })
  assert.equal(g(exec('bash', {}, 's1')), undefined, 'no window: untouched')
  w.open('s1')
  assert.equal(w.isOpen('s1'), true)
  assert.match(g(exec('bash', {}, 's1')), /read-only/)
  assert.equal(g(exec('relay_read', {}, 's1')), undefined)
  assert.equal(g(exec('bash', {}, 's2')), undefined, 'another Session is untouched')
  assert.equal(w.step('s1'), true); assert.equal(w.step('s1'), true)
  assert.equal(w.step('s1'), true, 'third step marks the budget spent without lifting the window')
  assert.equal(w.isOpen('s1'), true)
  assert.match(g(exec('relay_read', {}, 's1')), /step budget spent/, 'no tools after the budget, even read-only ones')
  w.open('s1'); w.close('s1'); assert.equal(w.isOpen('s1'), false, 'human input closes it')
  w.open('s1'); now = 5000
  assert.equal(w.isOpen('s1'), true, 'timeout keeps the sandbox attached to this external turn')
  assert.match(g(exec('relay_read', {}, 's1')), /time window ended/)
  assert.match(g(exec('bash', {}, 's1')), /time window ended/)
  w.close('s1')
  assert.equal(g(exec('bash', {}, 's1')), undefined, 'the human restores the Session')
  w.list().forEach((x) => w.close(x.sessionId)); w.open(''); assert.equal(w.list().length, 0, 'no Session id: no window')
  assert.equal(g({ name: 'bash', arguments: {} }), undefined, 'no agent: untouched')
  w.open('s3', { reason: 'mention' })
  assert.equal(g(exec('relay_reply', {}, 's3')), undefined, 'mention wake may reply publicly')
  assert.match(g(exec('read', {}, 's3')), /external mention/, 'mention wake cannot read arbitrary local files')
  assert.match(g(exec('bash', {}, 's3')), /read-only/)
  w.close('s3')
})

await t('project documents can be read on a request or mention wake, never updated', () => {
  for (const verdict of [readOnlyVerdict, externalReadOnlyVerdict]) {
    assert.equal(verdict('relay_document', { action: 'read' }), null)
    assert.match(verdict('relay_document', { action: 'update' }), /read-only/)
  }
})

console.log(`read-only guard: ${passed} passed${process.exitCode ? ' (with failures)' : ''}`)
