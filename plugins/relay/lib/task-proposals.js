/**
 * Task proposals: "转为任务" from a chat message, or an Agent's suggestion.
 * Nothing is created in the tracker until the human confirms; a confirmed
 * proposal is created through Tasks.create (same path as the tool).
 */
import { promises as fs } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'

const REPO_RE = /^(?:(?:github|gitee):)?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const DEP_RE = /^(?:(?:github|gitee):)?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[A-Za-z0-9_-]{1,40}$/
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const validRepoSlug = (s) => {
  const parts = String(s ?? '').split('/')
  return parts.length === 2 && parts.every((p) => /^[A-Za-z0-9_.-]+$/.test(p) && p !== '.' && p !== '..')
}

export function normalizeTaskProposal({ repo, number = '', title, owner = '', deps = '', acceptance = '', source, by = '' } = {}) {
  const r = String(repo ?? '').trim()
  if (!REPO_RE.test(r) || !validRepoSlug(r.replace(/^(?:github|gitee):/i, ''))) throw new Error('invalid repository')
  const t = String(title ?? '').trim()
  if (!t || t.length > 160) throw new Error('title must be 1-160 characters')
  const o = String(owner ?? '').trim()
  if (o && !LOGIN_RE.test(o)) throw new Error('invalid owner login')
  const d = String(deps ?? '').split(',').map((x) => x.trim()).filter(Boolean)
  for (const x of d) if (!DEP_RE.test(x) || !validRepoSlug(x.replace(/^(?:github|gitee):/i, '').split('#')[0])) throw new Error('invalid dependency: ' + x)
  const a = String(acceptance ?? '').trim()
  if (a.length > 2000) throw new Error('acceptance is too long (max 2000)')
  let src = null
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    const rawUrl = source.url !== undefined ? String(source.url).trim() : ''
    src = {
      ...(source.id !== undefined ? { id: typeof source.id === 'number' ? source.id : String(source.id).slice(0, 120) } : {}),
      ...(source.author !== undefined ? { author: String(source.author).slice(0, 80) } : {}),
      ...(source.body !== undefined ? { body: String(source.body).slice(0, 4000) } : {}),
      ...(/^https?:\/\//i.test(rawUrl) ? { url: rawUrl.slice(0, 500) } : {}),
    }
  }
  return { repo: r, number: String(number ?? ''), title: t, owner: o, deps: d, acceptance: a, source: src, by: String(by ?? '').slice(0, 80) }
}

export class TaskProposals {
  #rows
  #tail = Promise.resolve()
  #now

  constructor({ file, now = Date.now }) {
    this.file = file
    this.#now = now
  }

  #run(fn) {
    const work = this.#tail.then(async () => {
      if (!this.#rows) {
        try {
          const data = JSON.parse(await fs.readFile(this.file, 'utf8'))
          if (data.version !== 1 || !Array.isArray(data.items)) throw new Error('unsupported proposals file')
          this.#rows = data.items
        } catch (err) {
          if (err.code !== 'ENOENT') throw err
          this.#rows = []
        }
      }
      const rows = this.#rows.map((p) => ({ ...p }))
      const value = fn(rows)
      if (JSON.stringify(rows) !== JSON.stringify(this.#rows)) {
        await fs.mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
        const tmp = `${this.file}.${randomUUID()}.tmp`
        try {
          await fs.writeFile(tmp, JSON.stringify({ version: 1, items: rows }), { mode: 0o600, flag: 'wx' })
          await fs.rename(tmp, this.file)
        } catch (err) { await fs.unlink(tmp).catch(() => {}); throw err }
        this.#rows = rows
      }
      return structuredClone(value)
    })
    this.#tail = work.catch(() => {})
    return work
  }

  list({ repo } = {}) {
    return this.#run((rows) => rows.filter((p) => (!repo || p.repo === repo) && p.status === 'proposed').sort((a, b) => b.createdAt - a.createdAt))
  }

  add(input) {
    const p = normalizeTaskProposal(input)
    return this.#run((rows) => {
      const dup = rows.find((r) => r.status === 'proposed' && r.repo === p.repo && r.title === p.title)
      if (dup) return dup
      if (rows.length >= 200) throw new Error('too many pending task proposals (max 200)')
      const row = { ...p, id: 'p' + randomUUID().replace(/-/g, '').slice(0, 10), status: 'proposed', createdAt: this.#now() }
      rows.push(row)
      return row
    })
  }

  /** The human confirmed: mark confirming, let the caller create, then mark created. */
  async confirm(id, create) {
    const row = await this.#run((rows) => {
      const r = rows.find((x) => x.id === id)
      if (!r) throw new Error('unknown proposal')
      if (r.status !== 'proposed') throw new Error(`proposal is already ${r.status}`)
      r.status = 'confirming'
      return r
    })
    try {
      const task = await create(row)
      return await this.#run((rows) => {
        const r = rows.find((x) => x.id === id)
        if (!r) return null
        r.status = 'created'; r.taskId = task.id
        return r
      })
    } catch (err) {
      // Restore the proposal on create failure so it can be retried/rejected.
      await this.#run((rows) => {
        const r = rows.find((x) => x.id === id)
        if (r && r.status === 'confirming') { r.status = 'proposed'; r.error = String(err?.message ?? err).slice(0, 300) }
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
      r.status = 'rejected'
      return r
    })
  }
}
