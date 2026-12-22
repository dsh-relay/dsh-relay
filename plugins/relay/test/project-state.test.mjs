import assert from 'node:assert/strict'
import { mkdtemp, readFile, stat, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectStateDir, projectStateFile, projectStatePathOr, ensureProjectStateDir } from '../lib/project-state.js'

let passed = 0
const ok = (m) => { passed++; console.log('  ok  ', m) }
const t = async (m, fn) => { try { await fn(); ok(m) } catch (e) { console.error('  FAIL', m, '\n', e); process.exitCode = 1 } }

console.log('project state')
await t('paths live under the project checkout at .pair/relay', () => {
  assert.equal(projectStateDir('/w/app'), '/w/app/.pair/relay')
  assert.equal(projectStateFile('/w/app', 'memory.json'), '/w/app/.pair/relay/memory.json')
  assert.throws(() => projectStateDir(''), /workspaceRoot/)
  assert.throws(() => projectStateFile('/w/app', '../escape'), /plain file name/)
})
await t('falls back to the host default when the workspace is unknown', () => {
  assert.equal(projectStatePathOr('/w/app', 'memory.json', '/home/u/.dsh/relay/memory.json'), '/w/app/.pair/relay/memory.json')
  assert.equal(projectStatePathOr('', 'memory.json', '/home/u/.dsh/relay/memory.json'), '/home/u/.dsh/relay/memory.json')
})
await t('ensureProjectStateDir creates 0700 dir with a self-ignoring .gitignore, idempotently', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relay-project-state-'))
  try {
    const dir = await ensureProjectStateDir(root)
    assert.equal(dir, join(root, '.pair', 'relay'))
    const mode = (await stat(dir)).mode & 0o777
    assert.equal(mode, 0o700)
    const ignore = await readFile(join(dir, '.gitignore'), 'utf8')
    assert.match(ignore, /^\*$/m, 'ignores its own contents')
    await writeFile(join(dir, 'memory.json'), '{}')
    await ensureProjectStateDir(root) // does not overwrite the existing ignore file
    assert.equal(await readFile(join(dir, '.gitignore'), 'utf8'), ignore)
  } finally { await rm(root, { recursive: true, force: true }) }
})
console.log(`project state: ${passed} passed`)
