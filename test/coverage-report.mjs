// Line-coverage report for the plugin's own sources, from V8 raw coverage
// (NODE_V8_COVERAGE). Zero dependencies: Node's built-in coverage output is
// the only input, so this runs under the same DSH Electron-as-Node runtime
// as the tests themselves.
//
//   bash test/coverage.sh            # run every suite, then report
//   node test/coverage-report.mjs DIR [threshold]
//
// V8 reports byte ranges with execution counts. A line counts as covered
// when any range that starts on it executed at least once; a line with no
// range at all is non-code (blank / comment / brace-only) and is skipped.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const dir = process.argv[2]
const threshold = Number(process.argv[3] ?? 80)
if (!dir) { console.error('usage: coverage-report.mjs <coverage-dir> [threshold]'); process.exit(2) }

// ---- collect per-file ranges -------------------------------------------------
// Per process: abs path -> { hit: Map<line, count>, executable: Set<line> }.
// Merged across processes afterwards (max per line).
const perProcess = new Map() // json name -> Map(path, entry)
const files = new Map() // abs path -> { hit: Map<line, count>, executable: Set<line> }
const srcCache = new Map() // abs path -> line-start offsets, so offset→line is a binary search
const lineStarts = (path) => {
  let s = srcCache.get(path)
  if (s) return s
  const src = readFileSync(path, 'utf8')
  s = [0]
  for (let i = 0; i < src.length; i++) if (src.charCodeAt(i) === 10) s.push(i + 1)
  srcCache.set(path, s)
  return s
}
const lineOf = (starts, offset) => {
  let lo = 0, hi = starts.length - 1
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= offset) lo = mid; else hi = mid - 1 }
  return lo + 1
}
for (const name of readdirSync(dir)) {
  if (!name.endsWith('.json')) continue
  let doc
  try { doc = JSON.parse(readFileSync(join(dir, name), 'utf8')) } catch { continue }
  const mine = new Map()
  perProcess.set(name, mine)
  for (const s of doc.result ?? []) {
    const url = s.url
    // V8 records a sourceURL verbatim: a bare absolute path (what
    // load-client.mjs appends for new Function'd code) or a file:// URL.
    const path = url.startsWith('file://') ? fileURLToPath(url) : url.startsWith('/') ? url : null
    if (!path) continue
    if (!path.startsWith(ROOT) || path.includes('/node_modules/') || path.includes('/test/')) continue
    const entry = mine.get(path) ?? { hit: new Map(), executable: new Set() }
    mine.set(path, entry)
    const lines = entry.hit
    const starts = lineStarts(path)
    for (const fn of s.functions ?? []) {
      for (const r of fn.ranges ?? []) {
        // Every range marks its lines executable (count 0 included), so a
 // declaration line is not penalised merely for not starting a function.
        const from = lineOf(starts, r.startOffset)
        const to = lineOf(starts, Math.max(r.startOffset, r.endOffset - 1))
        for (let l = from; l <= to; l++) entry.executable.add(l)
        // V8 lists ranges outer-first, so a later (inner) range is the
        // authoritative count for its lines: it overwrites, including 0.
        for (let l = from; l <= to; l++) lines.set(l, r.count)
      }
    }
  }
}

// Merge: within a process the inner range already won; across processes a
// line hit anywhere is hit.
for (const mine of perProcess.values()) {
  for (const [path, e] of mine) {
    const agg = files.get(path) ?? { hit: new Map(), executable: new Set() }
    for (const [l, c] of e.hit) agg.hit.set(l, Math.max(agg.hit.get(l) ?? 0, c))
    for (const l of e.executable) agg.executable.add(l)
    files.set(path, agg)
  }
}

// ---- score -------------------------------------------------------------------
const rows = []
let totExec = 0, totCov = 0
const skip = /\.(md|json|yml|yaml|html|svg|txt)$/
const walk = (d) => {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name)
    if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== 'test' && e.name !== 'docs' && !e.name.startsWith('.')) walk(p); continue }
    if (!/\.(js|mjs)$/.test(e.name) || skip.test(e.name)) continue
    const rel = relative(ROOT, p)
    const src = readFileSync(p, 'utf8').split('\n')
    const entry = files.get(p) ?? { hit: new Map(), executable: new Set() }
    const hit = entry.hit
    let exec = 0, cov = 0
    const missed = []
    src.forEach((text, i) => {
      const t = text.trim()
      if (!t || t.startsWith('//') || t.startsWith('/*') || t.startsWith('*') || t === '}' || t === '{' || t === '});' || t === '])' || t === ')') return
      // Only lines V8 considers executable count; a non-blank line with no
      // range at all is structural (import, declaration) and is skipped.
      if (!entry.executable.has(i + 1)) return
      exec++
      if ((hit.get(i + 1) ?? 0) > 0) cov++
      else missed.push(i + 1)
    })
    totExec += exec; totCov += cov
    rows.push({ rel, exec, cov, pct: exec ? (100 * cov) / exec : 100, missed })
  }
}
walk(ROOT)

rows.sort((a, b) => a.pct - b.pct)
for (const r of rows) {
  const flag = r.pct < threshold ? ' <<' : ''
  console.log(`${r.pct.toFixed(1).padStart(5)}%  ${String(r.cov).padStart(4)}/${String(r.exec).padEnd(4)}  ${r.rel}${flag}`)
}
const total = totExec ? (100 * totCov) / totExec : 0
console.log(`${total.toFixed(1).padStart(5)}%  ${String(totCov).padStart(4)}/${String(totExec).padEnd(4)}  TOTAL (threshold ${threshold}%)`)
if (process.env.COVERAGE_MISSED) {
  // COVERAGE_MISSED=1 lists the files below the threshold; a number lists every file below that percentage.
  const listBelow = process.env.COVERAGE_MISSED === '1' ? threshold : Number(process.env.COVERAGE_MISSED)
  console.log(`\nmissed lines (runs, per file below ${listBelow}%):`)
  const runs = (ls) => {
    const out = []
    for (const l of ls) {
      const last = out[out.length - 1]
      if (last && l === last[1] + 1) last[1] = l
      else out.push([l, l])
    }
    return out.map(([a, b]) => (a === b ? String(a) : `${a}-${b}`)).join(' ')
  }
  for (const r of rows.filter((x) => x.pct < listBelow)) console.log(`  ${r.rel} (${r.missed.length}): ${runs(r.missed)}`)
}
process.exit(total >= threshold ? 0 : 1)
