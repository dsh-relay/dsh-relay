// The Codex plugin is installed as a copy of plugins/relay/ and cannot import
// the repository's lib/, so every module both hosts use is stored twice. This
// fails as soon as the two files of a shared module stop being identical.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CODEX_ONLY, sharedModuleProblems } from '../codex/scripts/shared-modules.mjs'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
let passed = 0
const ok = (m) => { passed++; console.log('  ok  ', m) }
const t = (m, fn) => { try { fn(); ok(m) } catch (e) { console.error('  FAIL', m, '\n', e); process.exitCode = 1 } }

console.log('shared modules')

// The checker, on a throwaway repository that every case lays out afresh: a
// matching pair, a pair in a sub-directory and the listed Codex-only modules.
const repo = mkdtempSync(join(tmpdir(), 'relay-shared-'))
const write = (file, text) => {
  mkdirSync(dirname(join(repo, file)), { recursive: true })
  writeFileSync(join(repo, file), text)
}
const remove = (file) => rmSync(join(repo, file))
const twin = (name) => { write(`lib/${name}`, 'export const same = 1\n'); write(`plugins/relay/lib/${name}`, 'export const same = 1\n') }
const reset = () => {
  for (const dir of ['lib', 'plugins']) rmSync(join(repo, dir), { recursive: true, force: true })
  for (const name of CODEX_ONLY) write(`plugins/relay/lib/${name}`, 'export const codexOnly = 1\n')
  twin('github.js')
  twin('nested/provider.js')
}
const ADVICE = 'delete the copy, or add the name to CODEX_ONLY in codex/scripts/shared-modules.mjs if only the Codex host needs it'
try {
  t('identical twins and the listed Codex-only modules pass', () => {
    reset()
    assert.deepEqual(sharedModuleProblems(repo), [])
  })
  t('a module changed on one side only is named', () => {
    reset()
    write('plugins/relay/lib/github.js', 'export const same = 2\n')
    assert.deepEqual(sharedModuleProblems(repo), [
      'plugins/relay/lib/github.js differs from lib/github.js: make the two files identical — one of them was changed without the other',
    ])
    reset()
    write('lib/nested/provider.js', 'export const same = 2\n')
    assert.deepEqual(sharedModuleProblems(repo), [
      'plugins/relay/lib/nested/provider.js differs from lib/nested/provider.js: make the two files identical — one of them was changed without the other',
    ])
  })
  t('a module without a lib/ twin is named unless it is listed as Codex-only', () => {
    reset()
    write('plugins/relay/lib/inbox.js', 'export const codexOnly = 1\n')
    assert.deepEqual(sharedModuleProblems(repo), [`plugins/relay/lib/inbox.js has no lib/inbox.js: ${ADVICE}`])
    remove('lib/github.js')
    assert.deepEqual(sharedModuleProblems(repo), [
      `plugins/relay/lib/github.js has no lib/github.js: ${ADVICE}`,
      `plugins/relay/lib/inbox.js has no lib/inbox.js: ${ADVICE}`,
    ])
  })
  t('a listed module that gained a lib/ twin must leave the list', () => {
    reset()
    twin('spaces.js')
    assert.deepEqual(sharedModuleProblems(repo), ['CODEX_ONLY lists spaces.js, but lib/spaces.js exists: remove the name so the two files are kept identical'])
  })
  t('a listed module that no longer exists must leave the list', () => {
    reset()
    remove('plugins/relay/lib/notifications.js')
    assert.deepEqual(sharedModuleProblems(repo), ['CODEX_ONLY lists notifications.js, but plugins/relay/lib/notifications.js does not exist: remove the name from the list'])
  })
  t('a checkout without both lib/ directories says so instead of passing', () => {
    assert.deepEqual(sharedModuleProblems(join(repo, 'elsewhere')), ['cannot compare: lib is missing'])
    write('elsewhere/lib/github.js', 'export const same = 1\n')
    assert.deepEqual(sharedModuleProblems(join(repo, 'elsewhere')), ['cannot compare: plugins/relay/lib is missing'])
  })
} finally {
  rmSync(repo, { recursive: true, force: true })
}

t('the Codex plugin in this repository carries the shared modules unchanged', () => {
  assert.deepEqual(sharedModuleProblems(root), [])
})

console.log(`shared modules: ${passed} passed`)
