/**
 * Local Agent memory store: fixed slots per scope, Markdown content,
 * revision history, atomic JSON persistence. Local-only by design.
 *
 * Several Codex MCP processes (one per conversation, plus background work)
 * can write the same file, so every write re-reads the file under a lock and
 * changes only its own slot instead of persisting a stale in-memory copy.
 */
import { promises as fs } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'

export const MAX_SLOT_CHARS = 4000
export const REVISION_LIMIT = 20
export const TASK_CONTEXT_TTL_DAYS = { channel: 30, thread: 14 }
export const MEMORY_AUTHORS = ['human', 'agent', 'auto']
const DAY_MS = 24 * 60 * 60 * 1000

/** Expiry for one stored slot; temporary contexts expire, long-term contexts do not. */
export function slotExpiresAt(scope, rec) {
  if (!rec || !String(rec.content ?? '').trim()) return null
  if (Number.isFinite(rec.expiresAt)) return rec.expiresAt
  const days = TASK_CONTEXT_TTL_DAYS[scope]
  return days && Number.isFinite(rec.updatedAt) ? rec.updatedAt + days * DAY_MS : null
}

export const SCOPE_LABELS = {
  personal: '我的工作方式',
  workspace: '项目上下文',
  channel: '频道上下文',
  thread: '任务上下文',
}

export const SCOPE_SLOTS = {
  personal: {
    reply_style: '回复风格',
    collab_rules: '协作规则',
    common_background: '常用背景',
  },
  workspace: {
    design_style: '设计风格与思路',
    requirements: '需求与边界',
    conventions: '约定',
    decisions: '关键决策',
  },
  channel: {
    purpose: '频道职责',
    standing_context: '常驻背景',
    decisions: '已定决议',
  },
  thread: {
    goal: '目标',
    status: '当前状态',
    open_questions: '未决问题',
    next_steps: '下一步',
  },
}

const clone = (v) => JSON.parse(JSON.stringify(v))
const safeName = (v) => String(v || '').replace(/[^A-Za-z0-9_.-]+/g, '_') || '_'
const normalizeAuthor = (by) => (by === 'agent' ? 'agent' : by === 'auto' ? 'auto' : 'human')

/**
 * Short-lived directory lock shared by memory stores, sync state and other
 * local JSON files. A stale lock is removed after `staleMs` so a crashed
 * process cannot block writes forever.
 */
export async function withFileLock(lockPath, task, { timeoutMs = 5000, staleMs = 10_000, label = 'memory' } = {}) {
  await fs.mkdir(dirname(lockPath), { recursive: true, mode: 0o700 })
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      await fs.mkdir(lockPath, { mode: 0o700 })
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      try {
        const info = await fs.stat(lockPath)
        if (Date.now() - info.mtimeMs > staleMs) {
          await fs.rmdir(lockPath).catch(() => {})
          continue
        }
      } catch {
        continue
      }
      if (Date.now() >= deadline) throw new Error(`timed out waiting for the ${label} lock`)
      await new Promise((resolve) => setTimeout(resolve, 10 + Math.floor(Math.random() * 20)))
    }
  }
  try {
    return await task()
  } finally {
    await fs.rmdir(lockPath).catch(() => {})
  }
}

/** Path of the human-readable Markdown mirror for one scope key. */
export function mirrorPath(root, key) {
  const parts = String(key || '').split(':')
  const scope = parts.shift()
  const provider = safeName(parts.shift() || 'github')
  let rest = parts.join(':')
  if (scope === 'personal') {
    const dir = [root, 'personal', provider].join('/')
    return { dir, file: dir + '/' + safeName(rest) + '.md' }
  }
  const hash = rest.lastIndexOf('#')
  const repo = hash >= 0 ? rest.slice(0, hash) : rest
  const [owner, name] = repo.split('/')
  const base = [root, 'workspaces', provider, safeName(owner), safeName(name)].join('/')
  if (scope === 'workspace') return { dir: base, file: base + '/MEMORY.md' }
  const numRoot = hash >= 0 ? rest.slice(hash + 1) : ''
  if (scope === 'channel') return { dir: base + '/channels', file: base + '/channels/' + safeName(numRoot) + '.md' }
  const [num, rootId] = numRoot.split('/')
  const leaf = safeName(num) + (rootId ? '-' + safeName(rootId) : '') + '.md'
  return { dir: base + '/threads', file: base + '/threads/' + leaf }
}

export function scopeKey({ scope, provider = 'github', login = '', repo = '', number = '', rootCommentId = '' } = {}) {
  if (!Object.prototype.hasOwnProperty.call(SCOPE_SLOTS, scope)) throw new Error('unknown memory scope: ' + String(scope))
  let prov = String(provider || 'github').toLowerCase()
  let ref = String(repo || '').trim()
  const pref = /^(github|gitee):/i.exec(ref)
  if (pref) { prov = pref[1].toLowerCase(); ref = ref.slice(pref[0].length) }
  ref = ref.replace(/^\/+|\/+$/g, '')
  const num = String(number ?? '').trim()
  const loginStr = String(login ?? '').trim()
  const root = String(rootCommentId ?? '').trim()
  if (scope === 'personal') {
    if (!loginStr) throw new Error('login is required for personal memory')
    return `personal:${prov}:${loginStr}`
  }
  if (!ref) throw new Error(`repo is required for ${scope} memory`)
  if (scope === 'workspace') return `workspace:${prov}:${ref}`
  if (!num) throw new Error(`number is required for ${scope} memory`)
  if (scope === 'channel') return `channel:${prov}:${ref}#${num}`
  return `thread:${prov}:${ref}#${num}` + (root ? '/' + root : '')
}

function scopeOfKey(key) {
  const i = String(key || '').indexOf(':')
  return i > 0 ? String(key).slice(0, i) : ''
}

function migrateScopes(scopes) {
  for (const [key, val] of Object.entries(scopes)) {
    if (!key.startsWith('workspace:')) continue
    const slots = val && val.slots
    if (slots && slots.background && !slots.requirements) {
      slots.requirements = slots.background
      delete slots.background
    }
  }
  return scopes
}

export class MemoryStore {
  #file
  #data = { version: 1, scopes: {} }
  #loaded = false
  #queue = Promise.resolve()
  #readOnlyReason = ''
  #tmpCounter = 0
  #mirrorDir

  constructor({ file, mirrorDir = '' } = {}) {
    if (!file) throw new Error('memory file path is required')
    this.#file = file
    this.#mirrorDir = String(mirrorDir || '').trim()
  }

  get file() { return this.#file }
  get readOnlyReason() { return this.#readOnlyReason }

  /** Read the JSON file. Corrupt JSON is parked aside; other failures make the store read-only. */
  async load() {
    let text
    try {
      text = await fs.readFile(this.#file, 'utf8')
    } catch (err) {
      if (err && err.code === 'ENOENT') { this.#loaded = true; return this }
      this.#readOnlyReason = String((err && err.message) || err)
      this.#loaded = true
      return this
    }
    if (!text.trim()) { this.#loaded = true; return this }
    let parsed
    try { parsed = JSON.parse(text) } catch {
      const parked = this.#file + '.corrupt-' + Date.now()
      try { await fs.rename(this.#file, parked) } catch { /* ignore */ }
      this.#data = { version: 1, scopes: {} }
      this.#loaded = true
      return this
    }
    if (!parsed || parsed.version !== 1 || typeof parsed.scopes !== 'object' || parsed.scopes === null) {
      this.#readOnlyReason = 'unsupported memory store version'
      this.#loaded = true
      return this
    }
    this.#data = { version: 1, scopes: migrateScopes(parsed.scopes) }
    this.#loaded = true
    return this
  }

  /** Re-read the file so a long-lived process sees writes from other processes. */
  reload() {
    return this.#enqueue(async () => {
      if (this.#readOnlyReason) return this
      try {
        this.#data = await this.#readDisk()
      } catch (err) {
        if (!this.#readOnlyReason) this.#readOnlyReason = String((err && err.message) || err)
      }
      this.#loaded = true
      return this
    })
  }

  snapshot() {
    return clone({ version: 1, scopes: this.#data.scopes })
  }

  getSlot(key, slot) {
    this.#checkSlot(slot)
    const rec = this.#data.scopes[key]?.slots?.[slot]
    return rec ? clone(rec) : null
  }

  /** All fixed slots of a scope, including empty ones, in definition order. */
  listScope(key) {
    const scope = scopeOfKey(key)
    const defs = SCOPE_SLOTS[scope]
    if (!defs) return []
    const slots = this.#data.scopes[key]?.slots || {}
    return Object.entries(defs).map(([slot, label]) => {
      const rec = slots[slot]
      return {
        slot, label,
        content: rec ? String(rec.content ?? '') : '',
        updatedAt: rec ? rec.updatedAt : null,
        updatedBy: rec ? rec.updatedBy : '',
        expiresAt: slotExpiresAt(scope, rec),
        revisions: rec && Array.isArray(rec.revisions) ? clone(rec.revisions) : [],
      }
    })
  }

  #checkSlot(slot) {
    // Slot names repeat across scopes; validity is checked with the scope in write.
    if (!Object.values(SCOPE_SLOTS).some((defs) => Object.prototype.hasOwnProperty.call(defs, slot))) {
      throw new Error('unknown memory slot: ' + String(slot))
    }
  }

  #checkScopeSlot(key, slot) {
    const scope = scopeOfKey(key)
    const defs = SCOPE_SLOTS[scope]
    if (!defs) throw new Error('unknown memory scope in key: ' + String(key))
    if (!Object.prototype.hasOwnProperty.call(defs, slot)) throw new Error(`unknown memory slot for ${scope}: ${String(slot)}`)
  }

  #enqueue(fn) {
    const run = this.#queue.then(fn, fn)
    this.#queue = run.catch(() => {})
    return run
  }

  /** Read and validate the JSON file. A corrupt file is parked aside, like load(). */
  async #readDisk() {
    let text
    try {
      text = await fs.readFile(this.#file, 'utf8')
    } catch (err) {
      if (err && err.code === 'ENOENT') return { version: 1, scopes: {} }
      throw err
    }
    if (!text.trim()) return { version: 1, scopes: {} }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      const parked = this.#file + '.corrupt-' + Date.now()
      try { await fs.rename(this.#file, parked) } catch { /* ignore */ }
      return { version: 1, scopes: {} }
    }
    if (!parsed || parsed.version !== 1 || typeof parsed.scopes !== 'object' || parsed.scopes === null) {
      this.#readOnlyReason = 'unsupported memory store version'
      throw new Error('memory store is read-only: ' + this.#readOnlyReason)
    }
    return { version: 1, scopes: migrateScopes(parsed.scopes) }
  }

  async #persistData(data) {
    const dir = dirname(this.#file)
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    const tmp = this.#file + '.tmp-' + process.pid + '-' + (++this.#tmpCounter)
    try {
      await fs.writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
      await fs.rename(tmp, this.#file)
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {})
      throw err
    }
  }

  /** Serialize one read-merge-write across every process sharing this file. */
  async #mutate(fn) {
    if (this.#readOnlyReason) throw new Error('memory store is read-only: ' + this.#readOnlyReason)
    return withFileLock(this.#file + '.lock', async () => {
      const disk = await this.#readDisk()
      const outcome = fn(disk.scopes, Date.now())
      await this.#persistData(disk)
      this.#data = disk
      try { await this.#mirrorScope(outcome.key) } catch { /* human-readable mirror is best-effort */ }
      return outcome.result
    }, { timeoutMs: 5000, staleMs: 10_000, label: 'memory store' })
  }

  #applyWrite(scopes, { key, slot, content, by, baseUpdatedAt }, now) {
    this.#checkScopeSlot(key, slot)
    if (typeof content !== 'string') throw new Error('memory content must be a string')
    if (content.length > MAX_SLOT_CHARS) throw new Error(`memory slot is too long (${content.length}; max ${MAX_SLOT_CHARS})`)
    const author = normalizeAuthor(by)
    const oldRec = scopes[key]?.slots?.[slot]
    if (baseUpdatedAt !== undefined && (oldRec ? oldRec.updatedAt : null) !== baseUpdatedAt) {
      throw new Error(`memory slot changed since ${baseUpdatedAt}`)
    }
    const revisions = oldRec && Array.isArray(oldRec.revisions) ? clone(oldRec.revisions) : []
    if (oldRec) {
      revisions.push({ content: String(oldRec.content ?? ''), at: oldRec.updatedAt || now, by: oldRec.updatedBy || 'human' })
      while (revisions.length > REVISION_LIMIT) revisions.shift()
    }
    const expiresAt = slotExpiresAt(scopeOfKey(key), { content, updatedAt: now })
    const next = { content, updatedAt: now, updatedBy: author, revisions, ...(expiresAt ? { expiresAt } : {}) }
    if (!scopes[key]) scopes[key] = { slots: {} }
    if (!scopes[key].slots) scopes[key].slots = {}
    scopes[key].slots[slot] = next
    return { slot, content, updatedAt: now, updatedBy: author, chars: content.length }
  }

  write(args = {}) {
    return this.#enqueue(() => this.#mutate((scopes, now) => {
      const result = this.#applyWrite(scopes, { key: args.key, slot: args.slot, content: args.content, by: args.by, baseUpdatedAt: args.baseUpdatedAt }, now)
      return { key: args.key, result }
    }))
  }

  restore({ key, slot, index, by = 'human' } = {}) {
    return this.#enqueue(() => this.#mutate((scopes, now) => {
      this.#checkScopeSlot(key, slot)
      const rec = scopes[key]?.slots?.[slot]
      const rev = rec && Array.isArray(rec.revisions) ? rec.revisions[Number(index)] : null
      if (!rev) throw new Error('memory revision not found')
      const result = this.#applyWrite(scopes, { key, slot, content: String(rev.content ?? ''), by }, now)
      return { key, result }
    }))
  }

  /** Write a human-readable Markdown mirror of one scope under mirrorDir (best-effort). */
  async #mirrorScope(key) {
    if (!this.#mirrorDir) return
    const { dir, file } = mirrorPath(this.#mirrorDir, key)
    const scope = scopeOfKey(key)
    const defs = SCOPE_SLOTS[scope]
    if (!defs) return
    const slots = this.listScope(key)
    const lines = [`# ${SCOPE_LABELS[scope] || scope}`, '', `<!-- ${key} -->`, '']
    for (const slot of slots) {
      lines.push(`## ${slot.label}`, '', slot.content || '（空）', '')
    }
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    const tmp = file + '.tmp-' + process.pid + '-' + (++this.#tmpCounter) + '-' + randomUUID().slice(0, 8)
    await fs.writeFile(tmp, lines.join('\n'), { mode: 0o600 })
    await fs.rename(tmp, file)
  }
}
