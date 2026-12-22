// The JSON list file behind the local stores (follow-ups, requests, task
// proposals): a missing file is an empty list, a file this version cannot
// read is an error, and a write replaces the file whole or not at all.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readList, writeList } from '../lib/list-file.js'

let passed = 0
const t = async (m, fn) => { try { await fn(); passed++; console.log('  ok  ', m) } catch (e) { console.error('  FAIL', m, '\n', e); process.exitCode = 1 } }

console.log('list file')

const tmp = () => mkdtempSync(join(tmpdir(), 'relay-list-'))

await t('a missing file reads as an empty list and stays missing', async () => {
  const dir = tmp()
  try {
    const file = join(dir, 'nested', 'list.json')
    assert.deepEqual(await readList(file), [])
    assert.deepEqual(readdirSync(dir), [], 'a read never creates anything')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

await t('a written list reads back whole, private to the user, with no temporary file left behind', async () => {
  const dir = tmp()
  try {
    const file = join(dir, 'nested', 'list.json')
    await writeList(file, [{ id: 'a' }, { id: 'b' }])
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: 1, items: [{ id: 'a' }, { id: 'b' }] })
    assert.equal(statSync(file).mode & 0o777, 0o600, 'the file is private')
    assert.equal(statSync(join(dir, 'nested')).mode & 0o777, 0o700, 'the directory it needed is private')
    assert.deepEqual(readdirSync(join(dir, 'nested')), ['list.json'])
    assert.deepEqual(await readList(file), [{ id: 'a' }, { id: 'b' }])
    await writeList(file, [{ id: 'a' }])
    assert.deepEqual(await readList(file), [{ id: 'a' }], 'a second write replaces the list')
    assert.deepEqual(readdirSync(join(dir, 'nested')), ['list.json'], 'still no temporary file')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

await t('a file this version cannot read is an error, never an empty list', async () => {
  const dir = tmp()
  try {
    const file = join(dir, 'list.json')
    writeFileSync(file, JSON.stringify({ version: 2, items: [] }))
    await assert.rejects(readList(file, { what: 'demo' }), /unsupported demo file/)
    writeFileSync(file, JSON.stringify({ version: 1, items: 'nope' }))
    await assert.rejects(readList(file, { what: 'demo' }), /unsupported demo file/)
    writeFileSync(file, '{not json')
    await assert.rejects(readList(file, { what: 'demo' }), SyntaxError)
    writeFileSync(file, JSON.stringify({ version: 1, items: [{ id: 'a' }] }))
    const strict = (items) => { if (items.some((x) => x.id !== 'ok')) throw new Error('unsupported demo file: bad rows') }
    await assert.rejects(readList(file, { what: 'demo', validate: strict }), /unsupported demo file: bad rows/)
    assert.deepEqual(await readList(join(dir, 'missing.json'), { what: 'demo', validate: strict }), [], 'a missing file does not go through validate')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

await t('a write that cannot finish leaves the previous state and no temporary file', async () => {
  const dir = tmp()
  try {
    // A directory cannot be replaced by a file: the rename step fails.
    const file = join(dir, 'list.json')
    mkdirSync(file)
    writeFileSync(join(file, 'keep.txt'), 'x')
    await assert.rejects(writeList(file, [{ id: 'a' }]))
    assert.deepEqual(readdirSync(dir), ['list.json'], 'the temporary file is removed')
    assert.deepEqual(readdirSync(file), ['keep.txt'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

console.log(`list file: ${passed} passed${process.exitCode ? ', with failures' : ''}`)
