/**
 * Shared project conventions: the part of memory that belongs to the project,
 * not to one person.
 *
 * Local memory (lib/memory-store.js) is private by design. A convention is
 * different: the whole team — every member's Agent — must read the same text,
 * so it lives in the repository as `.pair/CONVENTIONS.md` on the default
 * branch. Nothing here is written without the human on this machine approving
 * it first; the Agent only proposes.
 *
 * File format (Markdown, machine-readable boundaries so entries survive
 * hand edits):
 *
 *   # <project> conventions
 *   <!-- relay-conventions v1 -->
 *
 *   <!-- relay-entry id=<id> by=<login> at=<iso> heading="<heading>" -->
 *   <markdown body>
 *   <!-- /relay-entry -->
 *
 * A propose creates an entry with status "proposed" in a LOCAL pending file;
 * approve writes it to the repo (create or update the file through the
 * provider's contents API), recording who approved and when. Rejections never
 * touch the repo.
 */
import { promises as fs } from 'node:fs'
import { dirname } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

export const CONVENTIONS_PATH = '.pair/CONVENTIONS.md'
const FILE_RE = /^<!--\s*relay-conventions\s+v1\s*-->\s*$/m
const ENTRY_RE = /<!--\s*relay-entry\s+id=(\S+)(?:\s+by=(\S+))?(?:\s+at=(\S+))?(?:\s+heading="([^"]*)")?\s*-->\n([\s\S]*?)\n?<!--\s*\/relay-entry\s*-->/g
const attr = (s) => String(s ?? '').replace(/[^\w.@-]/g, '')
const validText = (s, n) => typeof s === 'string' && s.trim().length > 0 && s.length <= n

/** Parse a conventions file into entries; hand-written text outside entries is kept as `preamble`. */
export function parseConventions(text) {
  const src = String(text ?? '')
  if (!FILE_RE.test(src)) return { version: 1, preamble: src.trim(), entries: [] }
  const entries = []
  let m
  ENTRY_RE.lastIndex = 0
  while ((m = ENTRY_RE.exec(src))) {
    entries.push({ id: m[1], by: m[2] || '', at: m[3] || '', heading: m[4] || '', body: m[5] })
  }
  const first = src.search(ENTRY_RE)
  const preamble = (first >= 0 ? src.slice(0, first) : src).replace(FILE_RE, '').replace(/^#.*\n?/, '').trim()
  return { version: 1, preamble, entries }
}

/** Render entries back to file text; `title` is the project name. */
export function renderConventions(title, entries, preamble = '') {
  const head = `# ${title || 'project'} conventions\n<!-- relay-conventions v1 -->\n`
  const pre = preamble.trim() ? '\n' + preamble.trim() + '\n' : ''
  const esc = (t) => String(t ?? '').replace(/"/g, "'")
  const body = entries.map((e) => `\n<!-- relay-entry id=${attr(e.id)} by=${attr(e.by)} at=${attr(e.at)} heading="${esc(e.heading)}" -->\n${String(e.body ?? '').trim()}\n<!-- /relay-entry -->\n`).join('')
  return head + pre + body
}

/** Normalise one proposal; throws with a readable message. */
export function normalizeProposal({ heading, body, source = '', by, repo }) {
  if (!validText(heading, 120)) throw new Error('heading must be 1-120 characters')
  if (/<!--|-->|[\r\n]/.test(heading)) throw new Error('heading must not contain HTML comment markers or newlines')
  if (!validText(body, 4000)) throw new Error('body must be 1-4000 characters')
  if (/<!--|-->/.test(body)) throw new Error('body must not contain HTML comment markers')
  const bareRepo = typeof repo === 'string' ? repo.replace(/^(github|gitee):/i, '') : ''
  if (typeof repo !== 'string' || bareRepo.split('/').length !== 2 || bareRepo.split('/').some((p) => !/^[A-Za-z0-9_.-]+$/.test(p) || p === '.' || p === '..')) throw new Error('invalid repository')
  return { repo, heading: heading.trim(), body: body.trim(), source: String(source ?? '').slice(0, 500), by: attr(by) }
}

/**
 * Pending proposals + the shared file, one object. The proposals live in a
 * local JSON file (one Host owns it); the conventions live in the repo.
 */
export class SharedConventions {
  #pending
  #tail = Promise.resolve()
  #now

  constructor({ file, readFile, writeFile, now = Date.now }) {
    this.file = file
    this.readFile = readFile   // async (repo) => { text, sha } | null
    this.writeFile = writeFile // async (repo, text, message) => { sha }
    this.#now = now
  }

  #run(fn) {
    const work = this.#tail.then(async () => {
      if (!this.#pending) {
        try {
          const data = JSON.parse(await fs.readFile(this.file, 'utf8'))
          if (data.version !== 1 || !Array.isArray(data.items)) throw new Error('unsupported proposals file')
          this.#pending = data.items
        } catch (err) {
          if (err.code === 'ENOENT') this.#pending = []
          else {
            await fs.rename(this.file, `${this.file}.corrupt-${Date.now()}`).catch(() => {})
            this.#pending = []
          }
        }
      }
      const rows = this.#pending.map((p) => ({ ...p }))
      const value = fn(rows)
      if (JSON.stringify(rows) !== JSON.stringify(this.#pending)) {
        await fs.mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
        const tmp = `${this.file}.${randomUUID()}.tmp`
        try {
          await fs.writeFile(tmp, JSON.stringify({ version: 1, items: rows }), { mode: 0o600, flag: 'wx' })
          await fs.rename(tmp, this.file)
        } catch (err) { await fs.unlink(tmp).catch(() => {}); throw err }
        this.#pending = rows
      }
      return structuredClone(value)
    })
    this.#tail = work.catch(() => {})
    return work
  }

  /** The shared conventions as the team sees them. */
  async read(repo) {
    const f = await this.readFile(repo)
    if (!f) return { repo, exists: false, entries: [], preamble: '', sha: null }
    const parsed = parseConventions(f.text)
    return { repo, exists: true, ...parsed, sha: f.sha }
  }

  list(repo) {
    return this.#run((rows) => rows.filter((p) => !repo || p.repo === repo).sort((a, b) => b.createdAt - a.createdAt))
  }

  /** The Agent proposes; nothing reaches the repo. */
  propose(input) {
    return this.#run((rows) => {
      const p = normalizeProposal(input)
      const now = this.#now()
      const id = 'c' + createHash('sha1').update(p.repo + '\n' + p.heading + '\n' + p.body).digest('hex').slice(0, 10)
      if (rows.some((r) => r.id === id && r.status === 'proposed')) return rows.find((r) => r.id === id)
      // A rejected/approved proposal with identical content must be
      // re-proposable: replace the stale row instead of leaving two ids.
      const kept = rows.filter((r) => r.id !== id)
      const row = { ...p, id, status: 'proposed', createdAt: now }
      rows.splice(0, rows.length, ...kept, row)
      if (rows.length > 200) rows.splice(0, rows.length - 200)
      return row
    })
  }

  /** The human approves on this machine: write to the repo with attribution. */
  async approve(id, { by, message } = {}) {
    const row = await this.#run((rows) => {
      const r = rows.find((x) => x.id === id)
      if (!r) throw new Error('unknown proposal')
      if (r.status !== 'proposed') throw new Error(`proposal is already ${r.status}`)
      r.status = 'approving'
      return r
    })
    try {
      const current = await this.read(row.repo)
      const entries = current.entries.filter((e) => e.heading !== row.heading && e.body !== row.body)
      const entry = { id: row.id, by: attr(by) || row.by, at: new Date(this.#now()).toISOString(), heading: row.heading, body: row.body, source: row.source }
      const text = renderConventions(row.repo.split('/').pop(), [...entries, entry], current.preamble)
      const written = await this.writeFile(row.repo, text, message || `conventions: ${row.heading}`)
      return await this.#run((rows) => {
        const r = rows.find((x) => x.id === id)
        if (!r) return null
        r.status = 'approved'; r.approvedBy = attr(by) || row.by; r.approvedAt = this.#now(); r.sha = written?.sha ?? null
        return r
      })
    } catch (err) {
      // A failed write must not leave the proposal permanently stuck in
      // "approving": restore it so the human can retry or reject.
      await this.#run((rows) => {
        const r = rows.find((x) => x.id === id)
        if (r && r.status === 'approving') { r.status = 'proposed'; r.error = String(err?.message ?? err).slice(0, 300) }
        return r
      }).catch(() => {})
      throw err
    }
  }

  reject(id) {
    return this.#run((rows) => {
      const r = rows.find((x) => x.id === id)
      if (!r) throw new Error('unknown proposal')
      if (r.status !== 'proposed') throw new Error(`proposal is already ${r.status}`)
      r.status = 'rejected'; r.rejectedAt = this.#now()
      return r
    })
  }
}
