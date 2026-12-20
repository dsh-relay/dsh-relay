// Pack check: the npm tarball must carry everything the plugin needs where it
// runs, and nothing that belongs to development only.
//
//   node test/pack-check.mjs        (also: npm run check:pack)
//
// It reads the file list from `npm pack --dry-run`, so what is checked is what
// `npm publish` would upload — package.json's "files" field decides.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const list = (dir) => (fs.existsSync(join(root, dir)) ? fs.readdirSync(join(root, dir), { withFileTypes: true }) : [])
const inRepo = (dir, ext) => list(dir).filter((f) => f.isFile() && f.name.endsWith(ext)).map((f) => `${dir}/${f.name}`)
// One file per sub-directory, e.g. every bundled skill's SKILL.md.
const inSubdirs = (dir, file) => list(dir).filter((d) => d.isDirectory()).map((d) => `${dir}/${d.name}/${file}`)

let pack
try {
  pack = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }))
} catch {
  console.error('pack check: npm pack failed')
  process.exit(1)
}
const packed = pack[0]?.files ?? []
const files = new Set(packed.map((f) => f.path))

// The Host and the browser module, the files package.json names explicitly,
// every runtime module, every locale file, every bundled skill the Host
// registers at start-up and every helper script the skills point at.
const required = [
  'package.json', 'README.md', 'LICENSE', 'index.js', 'client.js', 'cordis.patch.yml', 'icon.svg',
  ...inRepo('lib', '.js'), ...inRepo('locale', '.json'), ...inSubdirs('skills', 'SKILL.md'), ...inRepo('scripts', '.mjs'),
]
const missing = required.filter((f) => !files.has(f))
// Tests, CI and editor material never belong in an installed plugin.
const forbidden = [...files].filter((f) => /^(?:test|\.github|\.worktrees)\/|\.test\.mjs$/.test(f))

const size = packed.reduce((n, f) => n + Number(f.size) || 0, 0)
console.log(`pack check: ${files.size} files, ${(size / 1024).toFixed(0)} KB`)
if (missing.length) console.error('\nmissing from the tarball:\n' + missing.map((f) => `  ${f}`).join('\n'))
if (forbidden.length) console.error('\ndevelopment files in the tarball (add them to .npmignore or trim "files"):\n' + forbidden.map((f) => `  ${f}`).join('\n'))
if (missing.length || forbidden.length) process.exit(1)
console.log('pack check: ok')
