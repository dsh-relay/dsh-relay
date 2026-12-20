// i18n audit: find the Chinese UI literals that the client's own translation
// leaves in Chinese when the interface runs in English, and refuse new ones.
//
//   node test/i18n-audit.mjs                     fail when a literal without English is not in the baseline
//   node test/i18n-audit.mjs --update-baseline   set the baseline to what is missing now
//
// The audit reuses client.js's real translation (the EN map, the RULES regexes
// and translateString itself), so it never disagrees with what the panel shows.
// It reads string literals in the source: it sees every literal on its own,
// but not a sentence assembled at run time from several pieces
// ("需要你处理" + " · " + count). Those only show up on a page rendered in
// English (docs/preview/views.html?lang=en).
//
// The baseline is a ratchet, not a whitelist: a literal in it is a known gap,
// a literal outside it is a regression. Fixing entries is encouraged — the
// script then asks for --update-baseline so the bar stays where it is.
//
// Some literals are not interface copy and never get an English entry: text
// the client carries as data (a mirrored recruiting post) and pieces of a
// prompt it assembles for the Agent at run time. Those are listed under
// `content` in the baseline file; --update-baseline keeps that list, minus
// entries that have disappeared from the source.
import fs from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ABOUT = 'Chinese literals in client.js that had no English when the ratchet was introduced. Shrink it; do not grow it.'
const CONTENT_ABOUT = 'Text carried as data rather than interface copy — a mirrored post, a prompt assembled at run time — shown as written in either language, so no English entry is expected.'
const here = dirname(fileURLToPath(import.meta.url))
const clientFile = join(here, '..', 'client.js')
const baselineFile = join(here, 'i18n-baseline.json')
const update = process.argv.includes('--update-baseline')

const src = fs.readFileSync(clientFile, 'utf8')

/** The source from `startMarker` through `endMarker`, both included; throws when the shape of client.js changed. */
function between(startMarker, endMarker, what) {
  const s = src.indexOf(startMarker)
  if (s < 0) throw new Error(`i18n audit: cannot find "${startMarker}" in client.js (${what})`)
  const e = src.indexOf(endMarker, s + startMarker.length)
  if (e < 0) throw new Error(`i18n audit: cannot find the end of ${what} in client.js`)
  return { text: src.slice(s, e + endMarker.length), end: e + endMarker.length }
}

const en = between('const EN = {', '\n}\n', 'the EN map')
const EN = new Function('return ' + en.text.slice('const EN = '.length))()
const RULES = new Function('return ' + between('const RULES = [', '\n    ]\n', 'the RULES array').text.slice('const RULES = '.length))()
const fn = between('function translateString(str) {', '\n    }\n', 'translateString')
const translateString = new Function('EN', 'RULES', 'activeLang', fn.text + '\nreturn translateString')(EN, RULES, () => 'en')
if (!EN || typeof EN !== 'object' || Object.keys(EN).length < 100) throw new Error('i18n audit: the EN map came out empty; client.js changed shape')
if (!Array.isArray(RULES) || RULES.length < 10) throw new Error('i18n audit: RULES came out empty; client.js changed shape')

const CJK = /[\u4e00-\u9fff]/
const STRING = /'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\$\n]|\\.)*)`/g
const missing = new Map() // literal -> first line it appears on
const firstLine = src.slice(0, fn.end).split('\n').length
src.slice(fn.end).split('\n').forEach((line, index) => {
  const text = line.trim()
  if (text.startsWith('//') || text.startsWith('*') || text.startsWith('/*')) return
  STRING.lastIndex = 0
  for (let m; (m = STRING.exec(line));) {
    const literal = (m[1] ?? m[2] ?? m[3]).replace(/\\n/g, '\n')
    if (!CJK.test(literal) || !CJK.test(translateString(literal))) continue
    if (!missing.has(literal)) missing.set(literal, firstLine + index)
  }
})

const baseline = fs.existsSync(baselineFile) ? JSON.parse(fs.readFileSync(baselineFile, 'utf8')) : { strings: [] }
const content = baseline.content || []
const known = new Set([...baseline.strings, ...content])
const current = [...missing.keys()].sort()
const added = current.filter((s) => !known.has(s))
const fixed = baseline.strings.filter((s) => !missing.has(s))

if (update) {
  const kept = content.filter((s) => missing.has(s))
  fs.writeFileSync(baselineFile, JSON.stringify({ about: baseline.about || ABOUT, contentAbout: CONTENT_ABOUT, content: kept, strings: current.filter((s) => !kept.includes(s)) }, null, 2) + '\n')
  console.log(`i18n audit: baseline set to ${current.length - kept.length} literals without English (${kept.length} listed as content)`)
  process.exit(0)
}

console.log(`i18n audit: ${current.length} Chinese literals have no English (${baseline.strings.length} in the baseline)`)
if (added.length) {
  console.log(`\n${added.length} new literal(s) would show in Chinese in the English interface. Add them to the EN map in client.js (or a RULES pattern). If the literal is never shown to a user, add it to the baseline with --update-baseline:`)
  for (const s of added) console.log(`  client.js:${missing.get(s)}  ${JSON.stringify(s).slice(0, 80)}`)
  process.exit(1)
}
if (fixed.length) console.log(`${fixed.length} baseline literal(s) are translated now: run "node test/i18n-audit.mjs --update-baseline" to lower the bar.`)
