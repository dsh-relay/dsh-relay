#!/usr/bin/env node
// Shared modules: the Codex plugin is installed as a copy of plugins/relay/,
// so it cannot import the repository's lib/. Every module both hosts use is
// therefore stored twice — lib/<name>.js and plugins/relay/lib/<name>.js — and
// the two files must stay identical.
//
//   node codex/scripts/shared-modules.mjs
//
// test/shared-modules.test.mjs (run by test/run.sh) and the marketplace
// validator (codex/scripts/validate.mjs) report what this finds.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

// Modules only the Codex host has. Anything else under plugins/relay/lib/
// must be an identical twin of the file of the same name under lib/.
export const CODEX_ONLY = [
  'codex-project.js',
  'local-project.js',
  'notifications.js',
  'spaces.js',
]

const sourceFiles = (dir) => existsSync(dir)
  ? readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) return sourceFiles(path)
      return entry.name.endsWith('.js') ? [path] : []
    })
  : []

/**
 * Compare the Codex plugin's lib/ with the repository's lib/.
 * @returns {string[]} one message per difference; empty when the copies match
 */
export function sharedModuleProblems(root) {
  const shared = join(root, 'lib')
  const codex = join(root, 'plugins', 'relay', 'lib')
  if (!existsSync(shared) || !existsSync(codex)) {
    return [`cannot compare: ${existsSync(shared) ? 'plugins/relay/lib' : 'lib'} is missing`]
  }
  const present = new Set(sourceFiles(codex).map((file) => relative(codex, file).split(sep).join('/')))
  const problems = []
  for (const name of present) {
    if (!existsSync(join(shared, name))) {
      if (!CODEX_ONLY.includes(name)) problems.push(`plugins/relay/lib/${name} has no lib/${name}: delete the copy, or add the name to CODEX_ONLY in codex/scripts/shared-modules.mjs if only the Codex host needs it`)
    } else if (CODEX_ONLY.includes(name)) {
      problems.push(`CODEX_ONLY lists ${name}, but lib/${name} exists: remove the name so the two files are kept identical`)
    } else if (!readFileSync(join(codex, name)).equals(readFileSync(join(shared, name)))) {
      problems.push(`plugins/relay/lib/${name} differs from lib/${name}: make the two files identical — one of them was changed without the other`)
    }
  }
  for (const name of CODEX_ONLY) {
    if (!present.has(name)) problems.push(`CODEX_ONLY lists ${name}, but plugins/relay/lib/${name} does not exist: remove the name from the list`)
  }
  return problems
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
  const problems = sharedModuleProblems(root)
  if (problems.length) {
    console.error(`shared modules: ${problems.length} problem(s)`)
    for (const problem of problems) console.error(`- ${problem}`)
    process.exit(1)
  }
  console.log('shared modules: identical in lib/ and plugins/relay/lib/')
}
