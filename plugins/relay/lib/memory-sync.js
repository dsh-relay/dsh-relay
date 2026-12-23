/**
 * Automatic workspace memory from local project documents.
 *
 * Reads the project's own DESIGN.md / PRODUCT.md / AGENTS.md / README.md and
 * a few conventional docs, extracts four concise workspace slots and writes
 * them to the local MemoryStore when the documents change. No model call is
 * needed, so both hosts can keep memory fresh in the background.
 *
 * Human-written slots are never overwritten automatically; Agent- and
 * auto-written slots refresh with the documents and stay in the revision
 * history. Sync state lives next to memory.json (memory-sync.json), guarded
 * by a file lock so several Codex MCP processes do not write twice.
 */
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'

import { withFileLock } from './memory-store.js'

export const MEMORY_SYNC_SLOTS = ['design_style', 'requirements', 'conventions', 'decisions']
export const MEMORY_SYNC_SLOT_BUDGETS = {
  design_style: 1050,
  requirements: 860,
  conventions: 760,
  decisions: 500,
}
export const MEMORY_SYNC_VERSION = 1

const MAX_DOC_BYTES = 200_000
const MAX_EXTRA_DOC_BYTES = 30_000
const MAX_EXTRA_DOCS = 5

const PRIMARY_FILES = {
  design: ['DESIGN.md', 'docs/DESIGN.md', 'docs/design.md'],
  brand: ['BRAND.md', 'docs/BRAND.md'],
  product: ['PRODUCT.md', 'docs/PRODUCT.md'],
  agents: ['AGENTS.md', 'CLAUDE.md', 'docs/AGENTS.md'],
  contributing: ['CONTRIBUTING.md', 'docs/CONTRIBUTING.md', 'docs/DEV.md', 'docs/DEVELOPMENT.md'],
  decisions: ['DECISIONS.md', 'docs/DECISIONS.md', 'ARCHITECTURE.md', 'docs/ARCHITECTURE.md', 'docs/ADR.md'],
  readme: ['README.md'],
}
const ADR_DIRS = ['docs/adr', 'adr', 'docs/decisions']
const PACKAGE_FILES = [
  'package.json', 'frontend/package.json', 'plugins/trace/package.json', 'plugins/relay/package.json',
  'backend-go/go.mod', 'backend/go.mod', 'go.mod',
]
const EXTRA_DOC_RULES = [
  ['design_style', /design|brand|visual|token|theme/i],
  ['requirements', /product|requirement|scope|vision|prd/i],
  ['conventions', /(^|[-_ ])(ci|contributing|contributor|dev|develop|development|testing|workflow|releasing|deploy)([-_. ]|$)/i],
  ['decisions', /decision|adr|architect|migration|direction|rfc|principle|positioning|strategy/i],
]

const hashText = (text) => createHash('sha256').update(text).digest('hex')

function cleanInline(text) {
  return String(text || '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<\/?(?:br|p|div|span|a|img|code|pre|strong|em|b|i|ul|ol|li|table|thead|tbody|tr|td|th|h[1-6])\b[^>]*>/gi, ' ')
    .replace(/\*\*|__/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

function clip(text, max) {
  const value = String(text || '').trim()
  if (value.length <= max) return value
  const cut = value.slice(0, max)
  const sentence = cut.match(/^(.*[。！？.!?；;])/s)
  const base = sentence && sentence[1].length > max * 0.6 ? sentence[1] : cut.replace(/[，,、；;\s]+\S*$/, '')
  return base.trimEnd() + '…'
}

function splitSentences(text) {
  const out = []
  let buffer = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    buffer += ch
    const end = ch === '。' || ch === '！' || ch === '？'
      || ((ch === '.' || ch === '!' || ch === '?') && (i + 1 >= text.length || /\s/.test(text[i + 1])))
    if (end) {
      if (buffer.trim()) out.push(buffer.trim())
      buffer = ''
    }
  }
  if (buffer.trim()) out.push(buffer.trim())
  return out
}

function splitFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
  return match ? { front: match[1], body: text.slice(match[0].length) } : { front: '', body: text }
}

function frontmatterInfo(front) {
  const pick = (key) => {
    const match = new RegExp(`^${key}:\\s*(.+?)\\s*$`, 'm').exec(front)
    return match ? match[1].replace(/^["']|["']$/g, '').trim() : ''
  }
  return { name: pick('name'), description: pick('description') }
}

function parseItems(lines) {
  const items = []
  let paragraph = []
  let bullet = null
  const flushParagraph = () => {
    const text = cleanInline(paragraph.join(' '))
    paragraph = []
    if (!text) return
    if (text.length <= 280) { items.push({ kind: 'p', text }); return }
    let acc = ''
    for (const sentence of splitSentences(text)) {
      if (acc && acc.length + sentence.length > 260) { items.push({ kind: 'p', text: acc }); acc = '' }
      acc += (acc ? ' ' : '') + sentence
    }
    if (acc) items.push({ kind: 'p', text: acc })
  }
  const flushBullet = () => {
    if (!bullet) return
    const text = cleanInline(bullet.join(' '))
    bullet = null
    if (text) items.push({ kind: 'li', text })
  }
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) { flushParagraph(); flushBullet(); continue }
    if (/^\|/.test(trimmed)) { flushParagraph(); flushBullet(); continue }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed) || /^<!--|^-->/.test(trimmed)) continue
    const bulletMatch = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line)
    if (bulletMatch) { flushParagraph(); flushBullet(); bullet = [bulletMatch[1]]; continue }
    if (bullet && /^\s{2,}\S/.test(line)) { bullet.push(trimmed); continue }
    if (bullet) flushBullet()
    paragraph.push(trimmed)
  }
  flushParagraph()
  flushBullet()
  return items
}

function parseTables(lines) {
  const tables = []
  let current = null
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('|')) { current = null; continue }
    const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cleanInline(cell))
    if (!current) { current = { header: cells, rows: [] }; tables.push(current); continue }
    if (cells.every((cell) => /^:?-+:?$/.test(cell) || cell === '')) continue
    current.rows.push(cells)
  }
  return tables
}

/** Parse one Markdown document into heading sections with paragraphs, bullets, tables and code blocks. */
export function parseMarkdownDoc(text) {
  const { front, body } = splitFrontmatter(String(text || '').replace(/\r\n/g, '\n'))
  const lines = body.split('\n')
  const sections = []
  let current = { heading: '', level: 0, path: [], lines: [] }
  let fence = null
  for (const line of lines) {
    const fenceMatch = /^\s*```(\S*)\s*$/.exec(line)
    if (fenceMatch) {
      if (fence) { (current.code ||= []).push({ lang: fence.lang, text: fence.lines.join('\n') }); fence = null }
      else fence = { lang: fenceMatch[1] || '', lines: [] }
      continue
    }
    if (fence) { fence.lines.push(line); continue }
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (heading) {
      sections.push(current)
      const level = heading[1].length
      const path = current.path.slice(0, Math.max(0, level - 1))
      path[level - 1] = cleanInline(heading[2])
      current = { heading: cleanInline(heading[2]), level, path: path.filter(Boolean), lines: [] }
      continue
    }
    current.lines.push(line)
  }
  sections.push(current)
  for (let i = 0; i < sections.length; i++) {
    let leaf = true
    for (let j = i + 1; j < sections.length; j++) {
      if (sections[j].level <= sections[i].level) break
      leaf = false
      break
    }
    sections[i].leaf = leaf
    sections[i].items = parseItems(sections[i].lines)
    sections[i].tables = parseTables(sections[i].lines)
    sections[i].pathText = sections[i].path.join(' ')
  }
  const title = sections.find((section) => section.level === 1 && section.heading)?.heading || ''
  return { front: frontmatterInfo(front), sections, title }
}

async function readDoc(path) {
  try {
    const info = await fs.stat(path)
    if (!info.isFile() || info.size > MAX_DOC_BYTES) return null
    return await fs.readFile(path, 'utf8')
  } catch {
    return null
  }
}

async function loadProjectDocs(root) {
  const docs = []
  const hashes = []
  const seen = new Set()
  const load = async (rel, kind, extra = false) => {
    const id = rel.toLowerCase()
    if (seen.has(id)) return false
    const full = join(root, rel)
    const text = await readDoc(full)
    if (text == null) return false
    if (extra) {
      const info = await fs.stat(full).catch(() => null)
      if (info && info.size > MAX_EXTRA_DOC_BYTES) return false
    }
    seen.add(id)
    docs.push({ ...parseMarkdownDoc(text), kind, file: rel, extra })
    hashes.push(`${rel}:${hashText(text).slice(0, 16)}`)
    return true
  }
  for (const [kind, list] of Object.entries(PRIMARY_FILES)) {
    for (const rel of list) {
      if (await load(rel, kind)) break
    }
  }
  for (const dir of ADR_DIRS) {
    let names = []
    try { names = (await fs.readdir(join(root, dir))).filter((name) => /\.md$/i.test(name)).sort() } catch { continue }
    for (const name of names.slice(0, 8)) await load(`${dir}/${name}`, 'adr')
  }
  let docNames = []
  try { docNames = (await fs.readdir(join(root, 'docs'))).filter((name) => /\.md$/i.test(name)).sort() } catch { /* no docs dir */ }
  let extras = 0
  for (const name of docNames) {
    if (extras >= MAX_EXTRA_DOCS) break
    const rel = `docs/${name}`
    if (seen.has(rel.toLowerCase())) continue
    const rule = EXTRA_DOC_RULES.find(([, pattern]) => pattern.test(name))
    if (!rule) continue
    if (await load(rel, rule[0] + ':extra', true)) extras += 1
  }
  const packages = []
  for (const rel of PACKAGE_FILES) {
    const text = await readDoc(join(root, rel))
    if (!text) continue
    hashes.push(`${rel}:${hashText(text).slice(0, 16)}`)
    if (rel.endsWith('.json')) {
      try { packages.push({ file: rel, json: JSON.parse(text) }) } catch { /* ignore malformed package.json */ }
    } else {
      const version = /^go\s+(\S+)/m.exec(text)
      if (version) packages.push({ file: rel, go: version[1] })
    }
  }
  return { docs, packages, fingerprint: hashText(hashes.sort().join('\n')) }
}

function isLabelItem(item) {
  const text = String(item?.text || '').replace(/^["“]|["”]$/g, '')
  if (text.length >= 50) return false
  if (/[:：]/.test(text)) return !/[，,。；;！？!?]/.test(text.slice(text.search(/[:：]/) + 1))
  return !/[，,。；;！？!?]/.test(text) && /^[A-Za-z][\w./-]{0,23}\s+\S/.test(text)
}

function take(section, count, length) {
  return section.items.slice(0, count).map((item) => clip(item.text, length))
}

function takeProse(section, count, length) {
  const items = section.items.filter((item) => !isLabelItem(item)).slice(0, count).map((item) => clip(item.text, length))
  if (items.length) return items
  return section.items.slice(0, count).map((item) => clip(item.text, length))
}

function packParts(parts, budget) {
  let total = 0
  const out = []
  for (const part of parts) {
    if (!part) continue
    if (total + part.length + 1 > budget) break
    out.push(part)
    total += part.length + 1
  }
  return out.join('\n')
}

function designSlot(docs) {
  const primary = docs.filter((doc) => doc.kind === 'design')
  const brand = docs.filter((doc) => doc.kind === 'brand' || doc.kind === 'design_style:extra')
  if (!primary.length && !brand.length) return ''
  const doc = primary[0] || brand[0]
  const parts = []
  const used = new Set()
  if (doc.front.description) parts.push(clip(doc.front.description, 240))
  const intro = doc.sections.find((section) => section.items.length && (!section.heading || section.level <= 1 || /overview|intro|pov|概述|简介|设计方向/i.test(section.heading)))
  if (intro) {
    used.add(intro)
    const [first] = takeProse(intro, 1, 230)
    if (first) parts.push(first)
    const bullets = intro.items.filter((item) => item.kind === 'li' && !isLabelItem(item)).slice(0, 2).map((item) => clip(item.text, 95))
    if (bullets.length) parts.push('特点：' + bullets.join('；'))
  }
  const groups = [
    [/token|color|colour|palette|primary|neutral|semantic|色彩|颜色/i, 2, 3, 100],
    [/typograph|font|字体/i, 1, 2, 105],
    [/layout|spacing|grid|布局|间距|留白/i, 1, 2, 115],
    [/shape|radius|圆角/i, 1, 1, 105],
    [/don't|do not|refusal|avoid|禁忌|不要|避免|禁止/i, 2, 2, 85],
    [/elevation|shadow|depth|阴影|层次/i, 1, 1, 95],
    [/motion|动效|动画/i, 1, 1, 90],
    [/imagery|icon|brand|logo|标志|图标|说话人/i, 2, 1, 100],
    [/accessib|可访问|焦点/i, 1, 1, 95],
  ]
  const isColorLeaf = (section) => /^(primary|secondary|neutral|semantic)/i.test(section.heading)
  const labelOf = (section) => {
    const path = section.path.filter((part) => !doc.title || part !== doc.title)
    if (/^(primary|secondary|neutral|semantic|do|don't|do not|hierarchy|tokens?)$/i.test(section.heading) && path.length > 1) return path.slice(-2).join(' / ')
    if (section.heading && section.heading !== doc.title) return section.heading
    return path.slice(-1)[0] || section.heading || ''
  }
  for (const [pattern, maxSections, count, length] of groups) {
    let usedSections = 0
    for (const candidate of [...primary, ...brand]) {
      for (const section of candidate.sections) {
        if (usedSections >= maxSections) break
        if (used.has(section) || !section.items.length) continue
        if (!(pattern.test(section.heading) || pattern.test(section.pathText))) continue
        if (/compat|兼容|assistant workspace/i.test(section.heading)) continue
        const parentHasProse = !section.leaf && section.items.some((item) => item.kind === 'p' && !isLabelItem(item))
        if (!section.leaf && !parentHasProse) continue
        used.add(section)
        const takeCount = /token/i.test(section.heading) ? Math.max(count, 3) : (isColorLeaf(section) ? 1 : count)
        const items = takeProse(section, takeCount, length)
        if (items.length) parts.push(`${labelOf(section)}：${items.join('；')}`)
        usedSections += 1
      }
    }
  }
  return packParts(parts, MEMORY_SYNC_SLOT_BUDGETS.design_style)
}

function requirementsSlot(docs) {
  let doc = docs.find((entry) => entry.kind === 'product')
  const extra = docs.filter((entry) => entry.kind === 'requirements:extra')
  if (!doc) doc = docs.find((entry) => entry.kind === 'readme')
  if (!doc) return ''
  const parts = []
  const used = new Set()
  if (doc.kind === 'readme') {
    const intro = doc.sections.find((section) => section.items.length && (!section.heading || /overview|简介|介绍|about|what/i.test(section.heading)))
    if (intro) { used.add(intro); parts.push(clip(intro.items[0].text, 280)) }
  }
  const plan = [
    [/purpose|目的|是什么|overview|简介/i, 2, 100],
    [/direction|方向|codex-first/i, 2, 95],
    [/users|用户|服务谁|受众/i, 1, 95],
    [/capabilit|constraint|boundar|约束|边界|范围|限制/i, 2, 85],
    [/positioning|定位/i, 1, 85],
    [/principle|原则/i, 2, 75],
    [/success|handoff|交接/i, 3, 90],
    [/什么算成了|成功标准|definition of done/i, 1, 110],
    [/operating|场景|环境/i, 1, 95],
    [/feature|功能|它能做什么|what it does/i, 3, 95],
  ]
  for (const [pattern, count, length] of plan) {
    for (const candidate of [doc, ...extra]) {
      const hit = candidate.sections.find((section) => section.leaf && !used.has(section) && section.items.length && pattern.test(section.heading))
      if (!hit) continue
      used.add(hit)
      parts.push(`${hit.heading}：${take(hit, count, length).join('；')}`)
      break
    }
  }
  return packParts(parts, MEMORY_SYNC_SLOT_BUDGETS.requirements)
}

function commandLines(sections) {
  const out = []
  for (const section of sections) {
    for (const code of section.code || []) {
      for (const line of code.text.split('\n').map((value) => value.trim()).filter((value) => value && !value.startsWith('#'))) out.push(line)
    }
  }
  return out
}

function conventionsSlot(docs, packages) {
  const parts = []
  const agents = docs.filter((doc) => doc.kind === 'agents')
  for (const doc of agents) {
    const rank = (section) => (/convention|约定|style|规范/i.test(section.heading) ? 0
      : /test|run|命令|运行|测试/i.test(section.heading) ? 1
        : /where things|目录|结构|代码|how things/i.test(section.heading) ? 2
          : /read first|read me|find work|contribut/i.test(section.heading) ? 9
            : 3)
    const ordered = doc.sections
      .map((section, index) => ({ section, index }))
      .sort((left, right) => rank(left.section) - rank(right.section) || left.index - right.index)
      .map((entry) => entry.section)
    for (const section of ordered) {
      const weight = rank(section)
      if (weight === 9) continue
      if (!section.items.length && !(section.code || []).length) continue
      if (weight === 1) {
        const commands = commandLines([section, ...doc.sections]).slice(0, 2)
        if (commands.length) parts.push(`${section.heading}：${commands.join('；')}`)
        continue
      }
      const max = weight === 0 ? 7 : weight === 2 ? 6 : 2
      const length = weight === 0 ? 110 : weight === 2 ? 100 : 150
      for (const item of section.items.slice(0, max)) parts.push(clip(item.text, length))
    }
  }
  for (const doc of docs.filter((entry) => entry.kind === 'contributing')) {
    const hits = doc.sections.filter((section) => section.leaf && (section.items.length || (section.tables || []).some((table) => table.rows.length))
      && (/test|build|run|dev|style|convention|开发|测试|约定|规范|贡献|ci|命令|环境/i.test(section.heading) || (section.tables || []).length))
    for (const section of hits.slice(0, 6)) {
      const rows = []
      for (const table of section.tables || []) {
        for (const row of table.rows) {
          const text = row.filter(Boolean).join('：')
          if (/(npm|go |node |bash |yarn |pnpm |make |pytest|cargo )/.test(text)) rows.push(clip(text, 190))
        }
      }
      for (const row of rows.slice(0, 4)) parts.push(`${section.heading}：${row}`)
      if (!rows.length) for (const item of section.items.slice(0, 2)) parts.push(clip(item.text, 190))
    }
  }
  for (const doc of docs.filter((entry) => entry.kind === 'conventions:extra')) {
    for (const section of doc.sections) {
      if (!(section.tables || []).length) continue
      if (!/跑什么|命令|测试|test|command|ci|build/i.test(section.heading) && doc.file !== 'docs/CI.md') continue
      for (const table of section.tables) {
        for (const row of table.rows) {
          const text = row.filter(Boolean).join('：')
          if (/(npm|go |node |bash |yarn |pnpm |make |pytest|cargo )/.test(text)) parts.push(clip(text, 190))
        }
      }
    }
  }
  const readme = docs.find((entry) => entry.kind === 'readme')
  if (readme) {
    const structure = readme.sections.find((section) => /component|结构|目录|组件|codebase|stack/i.test(section.heading) && (section.code || []).length)
      || readme.sections.find((section) => (section.code || []).some((code) => code.text.split('\n').filter((line) => /^[A-Za-z0-9_.-]+\/\s+\S/.test(line.trim())).length >= 3))
    if (structure) {
      const lines = structure.code.map((code) => code.text).join('\n').split('\n').map((line) => line.trim()).filter((line) => /^[A-Za-z0-9_.-]+\/\s+\S/.test(line))
      if (lines.length) parts.push('代码结构：' + clip(lines.slice(0, 12).join('；'), 360))
    }
    const dev = readme.sections.find((section) => section.leaf && section.items.length && /dev|开发|测试|test|run|启动/i.test(section.heading))
    if (dev) for (const item of dev.items.slice(0, 2)) parts.push(clip(item.text, 160))
    const commands = commandLines([readme]).filter((line) => !line.includes('/path/to') && !line.startsWith('codex plugin') && !line.startsWith('npm --prefix'))
    if (commands.length) parts.push('命令：' + clip([...new Set(commands)].slice(0, 4).join('；'), 220))
  }
  for (const pkg of packages) {
    if (pkg.go) { parts.push(`${pkg.file}：Go ${pkg.go}`); continue }
    const scripts = pkg.json.scripts || {}
    const engines = pkg.json.engines ? Object.entries(pkg.json.engines).map(([name, value]) => `${name} ${value}`).join(', ') : ''
    const bits = []
    if (engines) bits.push(engines)
    for (const key of ['test', 'validate', 'typecheck', 'lint']) {
      if (typeof scripts[key] === 'string') bits.push(`${key}: ${clip(scripts[key], 110)}`)
    }
    if (bits.length) parts.push(`${pkg.file}：${bits.join('；')}`)
  }
  return packParts(parts, MEMORY_SYNC_SLOT_BUDGETS.conventions)
}

function decisionsSlot(docs) {
  const parts = []
  const seen = new Set()
  const add = (text) => {
    if (!text) return
    const key = text.slice(0, 50)
    if (seen.has(key)) return
    seen.add(key)
    parts.push(text)
  }
  for (const doc of docs.filter((entry) => entry.kind === 'adr')) {
    const first = doc.sections.find((section) => section.items.length)
    if (first) add(`${doc.file.replace(/\.md$/i, '')}：${clip(first.items[0].text, 190)}`)
  }
  for (const doc of docs.filter((entry) => entry.kind === 'decisions' || entry.kind === 'decisions:extra').slice(0, 2)) {
    const intro = doc.sections.find((section) => section.items.length && (!section.heading || section.level <= 1))
      || doc.sections.find((section) => section.leaf && section.items.length && /一句话|overview|总览|方向|目标/i.test(section.heading))
    if (intro) add(clip(takeProse(intro, 1, 200)[0] || intro.items[0].text, 200))
    const landed = doc.sections.find((section) => section.leaf && section.items.length && /已经落地|现在已|已交付|核心循环|只保留|只定|决定/i.test(section.heading))
    if (landed) for (const item of landed.items.slice(0, 1)) add(clip(item.text, 150))
  }
  const product = docs.find((entry) => entry.kind === 'product')
  if (product) {
    for (const section of product.sections) {
      if (!section.leaf || !section.items.length) continue
      if (!/direction|方向|positioning|定位|commitment|承诺|principle|原则|boundar|边界|decision|决策/i.test(section.heading)) continue
      if (/capabilit|constraint/i.test(section.heading)) continue
      add(`${section.heading}：${take(section, 1, 130).join('；')}`)
    }
  }
  for (const doc of docs.filter((entry) => entry.kind === 'agents')) {
    const hit = doc.sections.find((section) => section.leaf && section.items.length && /what this repository|what is this|架构|architecture|shared|two host|双宿主|概览/i.test(section.heading))
    if (hit) add(clip(hit.items[0].text, 220))
  }
  const readme = docs.find((entry) => entry.kind === 'readme')
  if (readme) {
    const hits = readme.sections.filter((section) => section.leaf && section.items.length && /codex|架构|architecture|decision|方向|差别|difference/i.test(section.heading)).slice(0, 2)
    for (const section of hits) add(clip(section.items[0].text, 150))
  }
  return packParts(parts, MEMORY_SYNC_SLOT_BUDGETS.decisions)
}

/**
 * Read a project directory and build the four workspace memory slots.
 * Deterministic for unchanged documents; returns empty slots when no
 * recognised project document exists.
 */
export async function extractProjectMemory(root) {
  const empty = { fingerprint: '', sources: [], slots: {} }
  if (!root) return empty
  try {
    const info = await fs.stat(root)
    if (!info.isDirectory()) return empty
  } catch {
    return empty
  }
  const { docs, packages, fingerprint } = await loadProjectDocs(root)
  if (!docs.length) return empty
  const slots = {
    design_style: designSlot(docs),
    requirements: requirementsSlot(docs),
    conventions: conventionsSlot(docs, packages),
    decisions: decisionsSlot(docs),
  }
  for (const slot of MEMORY_SYNC_SLOTS) if (!slots[slot]) delete slots[slot]
  return { fingerprint, sources: docs.map((doc) => doc.file), slots }
}

async function readState(file) {
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8'))
    if (parsed && parsed.version === MEMORY_SYNC_VERSION && parsed.repos && typeof parsed.repos === 'object' && !Array.isArray(parsed.repos)) {
      return { version: MEMORY_SYNC_VERSION, repos: parsed.repos }
    }
  } catch { /* first run or unreadable state starts clean */ }
  return { version: MEMORY_SYNC_VERSION, repos: {} }
}

async function writeState(file, state) {
  await fs.mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  await fs.writeFile(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 })
  await fs.rename(tmp, file)
}

function publicRow(row) {
  if (!row) return null
  return {
    status: row.status || 'idle',
    at: row.at || null,
    path: row.path || '',
    sources: Array.isArray(row.sources) ? [...row.sources] : [],
    manual: Array.isArray(row.manual) ? [...row.manual] : [],
    error: row.error || '',
    fingerprint: row.fingerprint || '',
  }
}

export class MemorySync {
  #store
  #stateFile
  #now
  #state = { version: MEMORY_SYNC_VERSION, repos: {} }
  #loaded = false

  constructor({ store, stateFile, now = () => Date.now() } = {}) {
    if (!store) throw new Error('memory sync needs a memory store')
    if (!stateFile) throw new Error('memory sync needs a state file')
    this.#store = store
    this.#stateFile = stateFile
    this.#now = typeof now === 'function' ? now : () => Date.now()
  }

  get stateFile() { return this.#stateFile }

  async load() {
    this.#state = await readState(this.#stateFile)
    this.#loaded = true
    return this
  }

  /** Serializable auto-sync status for one workspace key. */
  info(key) {
    const row = this.#state.repos[key]
    return publicRow(row) || { status: 'idle', at: null, path: '', sources: [], manual: [], error: '', fingerprint: '' }
  }

  snapshot() {
    return JSON.parse(JSON.stringify(this.#state))
  }

  /** Remember that a repo has no local checkout without discarding an earlier good row. */
  markMissing(key, repo = '') {
    if (!key || this.#state.repos[key]) return
    this.#state.repos[key] = { key, repo, status: 'no-path', at: null, path: '', sources: [], manual: [], slots: {} }
  }

  /**
   * Refresh one workspace's memory from its local documents.
   * Returns { status, wrote, kept, sources, at, fingerprint, error? }.
   * `status`: synced | partial | unchanged | no-docs | no-path | busy | error.
   */
  async syncRepo({ key, repo = '', path = '', force = false } = {}) {
    if (!key) throw new Error('memory sync needs a workspace key')
    if (!this.#loaded) await this.load()
    if (!path) {
      this.markMissing(key, repo)
      return { key, repo, status: 'no-path', path: '', wrote: [], kept: [], sources: [], at: null, fingerprint: '' }
    }
    try {
      return await withFileLock(`${this.#stateFile}.lock`, async () => {
        const state = await readState(this.#stateFile)
        const previous = state.repos[key] || null
        const extracted = await extractProjectMemory(path)
        if (!extracted.sources.length) {
          const at = this.#now()
          const row = { key, repo, path, status: 'no-docs', at, fingerprint: '', sources: [], slots: {}, manual: [] }
          if (!previous || previous.status !== 'no-docs' || previous.path !== path) {
            state.repos[key] = row
            await writeState(this.#stateFile, state)
          }
          this.#state = state
          return { key, repo, status: 'no-docs', path, wrote: [], kept: [], sources: [], at, fingerprint: '' }
        }
        if (!force && previous && previous.fingerprint === extracted.fingerprint && previous.status !== 'error') {
          this.#state = state
          return {
            key, repo, status: 'unchanged', path,
            wrote: [], kept: Array.isArray(previous.manual) ? [...previous.manual] : [],
            sources: extracted.sources, at: previous.at || null, fingerprint: extracted.fingerprint,
          }
        }
        if (typeof this.#store.reload === 'function') await this.#store.reload()
        const wrote = []
        const kept = []
        const slots = {}
        const at = this.#now()
        for (const slot of MEMORY_SYNC_SLOTS) {
          const content = extracted.slots[slot] || ''
          if (!content) continue
          const hash = hashText(content).slice(0, 16)
          const current = this.#store.getSlot(key, slot)
          const currentText = current ? String(current.content ?? '') : ''
          if (currentText.trim() === content) {
            slots[slot] = { hash, status: 'auto' }
            continue
          }
          const owned = !currentText.trim() || current?.updatedBy === 'auto' || current?.updatedBy === 'agent'
          if (!owned) {
            kept.push(slot)
            slots[slot] = { hash, status: 'manual' }
            continue
          }
          try {
            await this.#store.write({ key, slot, content, by: 'auto', baseUpdatedAt: current ? current.updatedAt : null })
            wrote.push(slot)
            slots[slot] = { hash, status: 'auto' }
          } catch (error) {
            if (!/changed since/.test(String(error?.message || error))) throw error
            // A human or Agent wrote this slot while the sync was running.
            if (typeof this.#store.reload === 'function') await this.#store.reload()
            const fresh = this.#store.getSlot(key, slot)
            if (fresh && String(fresh.content ?? '').trim() === content) {
              slots[slot] = { hash, status: 'auto' }
            } else {
              kept.push(slot)
              slots[slot] = { hash, status: 'manual' }
            }
          }
        }
        const row = {
          key, repo, path,
          status: kept.length ? 'partial' : 'synced',
          at,
          fingerprint: extracted.fingerprint,
          sources: extracted.sources,
          slots,
          manual: kept,
        }
        state.repos[key] = row
        await writeState(this.#stateFile, state)
        this.#state = state
        return { key, repo, status: row.status, path, wrote, kept, sources: row.sources, at, fingerprint: row.fingerprint }
      }, { timeoutMs: 4000, staleMs: 30_000, label: 'memory sync' })
    } catch (error) {
      const message = String(error?.message || error)
      if (/timed out waiting/.test(message)) {
        return { key, repo, status: 'busy', path, wrote: [], kept: [], sources: [], at: null, fingerprint: '', error: message }
      }
      await this.#recordError(key, repo, path, message).catch(() => {})
      return { key, repo, status: 'error', path, wrote: [], kept: [], sources: [], at: null, fingerprint: '', error: message }
    }
  }

  async #recordError(key, repo, path, message) {
    await withFileLock(`${this.#stateFile}.lock`, async () => {
      const state = await readState(this.#stateFile)
      const previous = state.repos[key] || {}
      state.repos[key] = { ...previous, key, repo, path, status: 'error', error: message, at: this.#now() }
      await writeState(this.#stateFile, state)
      this.#state = state
    }, { timeoutMs: 1000, staleMs: 30_000, label: 'memory sync' })
  }
}
