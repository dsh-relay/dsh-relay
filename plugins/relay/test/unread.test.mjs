import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

// The side panel is one inlined script with no module system, so the pure
// verdict is pulled out of its source and exercised on its own. The DSH
// client keeps the same decision; test/client.test.mjs covers that copy.
const panel = readFileSync(new URL('../src/widget/panel.js', import.meta.url), 'utf8')

function functionSource(source, name) {
  const start = source.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `${name} is defined in panel.js`)
  const body = source.indexOf(') {', start)
  assert.ok(body >= 0, `${name} has a body`)
  let depth = 0
  let quote = ''
  for (let index = body + 2; index < source.length; index++) {
    const char = source[index]
    if (quote) {
      if (char === '\\') index++
      else if (char === quote) quote = ''
      continue
    }
    if (char === '\'' || char === '"' || char === '`') { quote = char; continue }
    if (char === '{') depth++
    else if (char === '}' && --depth === 0) return source.slice(start, index + 1)
  }
  throw new Error(`${name} has no closing brace`)
}

const unreadVerdictFromDetail = new Function(`return ${functionSource(panel, 'unreadVerdictFromDetail')}`)()

test('the unread verdict is wired into the sidebar rows', () => {
  assert.match(panel, /scheduleUnreadVerdict\(key, repo \|\| state\.repo, row\.number, row\.updatedAt, seenAt\)/, 'isRowUnread asks for a verdict when a read row moved')
  assert.match(panel, /call\('relay_read', \{ repo, number: String\(number\) \}\)/, 'the verdict reads the thread through the side-panel bridge')
  assert.match(panel, /UNREAD_VERDICTS_KEY/, 'verdicts survive a reload')
})

test('only another person\'s comment after the last read makes a moved row unread', () => {
  const seenAt = Date.parse('2026-12-24T00:35:00+08:00')
  const updatedAt = '2026-12-24T00:36:20+08:00'
  const own = { author: 'whbpt', createdAt: '2026-12-24T00:36:20+08:00' }
  const other = { author: 'yintingchen', createdAt: '2026-12-24T00:33:07+08:00' }
  assert.deepEqual(unreadVerdictFromDetail({ updatedAt, comments: [other, own] }, { seenAt, updatedAt, logins: ['whbpt'] }), { unread: false }, 'the only newer comment is the viewer\'s own agent reply')
  const newer = { author: 'yintingchen', createdAt: '2026-12-24T00:38:00+08:00' }
  assert.deepEqual(unreadVerdictFromDetail({ updatedAt: newer.createdAt, comments: [other, own, newer] }, { seenAt, updatedAt: newer.createdAt, logins: ['whbpt'] }), { unread: true }, 'someone else commented after the read')
  assert.deepEqual(unreadVerdictFromDetail({ updatedAt: '2026-12-24T00:40:00+08:00', comments: [other, own] }, { seenAt, updatedAt: '2026-12-24T00:40:00+08:00', logins: ['whbpt'] }), { unread: false }, 'an edit or label bump with no newer comment is not unread')
  assert.deepEqual(unreadVerdictFromDetail({ updatedAt, comments: [{ author: 'WHBPT', createdAt: own.createdAt }] }, { seenAt, updatedAt, logins: ['ghbpt', 'whbpt'] }), { unread: false }, 'any of the viewer\'s accounts counts as own, ignoring case')
  assert.equal(unreadVerdictFromDetail({ updatedAt: '2026-12-24T00:33:07+08:00', comments: [other] }, { seenAt, updatedAt, logins: ['whbpt'] }), null, 'a cached thread read older than the row cannot answer yet')
  assert.equal(unreadVerdictFromDetail({ updatedAt, comments: [own] }, { seenAt, updatedAt, logins: [] }), null, 'without a login own and others cannot be told apart')
})
