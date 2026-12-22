/**
 * Local Agent memory store: fixed slots per scope, Markdown content,
 * revision history, atomic JSON persistence. Local-only by design.
 */
import { promises as fs } from 'node:fs'
import { dirname } from 'node:path'

export const MAX_SLOT_CHARS = 4000
export const REVISION_LIMIT = 20
export const TASK_CONTEXT_TTL_DAYS = { channel: 30, thread: 14 }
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
    // Migrate the early v1 workspace slot `background` → `requirements`.
    for (const [key, val] of Object.entries(parsed.scopes)) {
      if (!key.startsWith('workspace:')) continue
      const slots = val && val.slots
      if (slots && slots.background && !slots.requirements) {
        slots.requirements = slots.background
        delete slots.background
      }
    }
    this.#data = { version: 1, scopes: parsed.scopes }
    this.#loaded = true
    return this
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

  async #persist() {
    const dir = dirname(this.#file)
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    const tmp = this.#file + '.tmp-' + process.pid + '-' + (++this.#tmpCounter)
    await fs.writeFile(tmp, JSON.stringify(this.#data, null, 2), { mode: 0o600 })
    await fs.rename(tmp, this.#file)
  }

  write(args = {}) {
    return this.#enqueue(() => this.#writeNow(args))
  }

  async #writeNow({ key, slot, content, by = 'human', baseUpdatedAt } = {}) {
      if (this.#readOnlyReason) throw new Error('memory store is read-only: ' + this.#readOnlyReason)
      this.#checkScopeSlot(key, slot)
      if (typeof content !== 'string') throw new Error('memory content must be a string')
      if (content.length > MAX_SLOT_CHARS) throw new Error(`memory slot is too long (${content.length}; max ${MAX_SLOT_CHARS})`)
      const now = Date.now()
      const author = by === 'agent' ? 'agent' : 'human'
      const scopes = this.#data.scopes
      const oldScope = scopes[key]
      const oldRec = oldScope?.slots?.[slot]
      if (baseUpdatedAt !== undefined && (oldRec ? oldRec.updatedAt : null) !== baseUpdatedAt) {
        throw new Error(`memory slot changed since ${baseUpdatedAt}`)
      }
      const previous = oldRec ? clone(oldRec) : null
      const prevScopeExists = Boolean(oldScope)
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
      try {
        await this.#persist()
      } catch (err) {
        if (previous) {
          if (!this.#data.scopes[key]) this.#data.scopes[key] = { slots: {} }
          this.#data.scopes[key].slots[slot] = previous
        } else {
          if (this.#data.scopes[key]?.slots) delete this.#data.scopes[key].slots[slot]
          if (!prevScopeExists && this.#data.scopes[key] && Object.keys(this.#data.scopes[key].slots || {}).length === 0) delete this.#data.scopes[key]
        }
        throw err
      }
      try { await this.#mirrorScope(key) } catch { /* human-readable mirror is best-effort */ }
      return { slot, content, updatedAt: now, updatedBy: author, chars: content.length }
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
    const tmp = file + '.tmp-' + process.pid + '-' + (++this.#tmpCounter)
    await fs.writeFile(tmp, lines.join('\n'), { mode: 0o600 })
    await fs.rename(tmp, file)
  }

  restore({ key, slot, index, by = 'human' } = {}) {
    return this.#enqueue(async () => {
      this.#checkScopeSlot(key, slot)
      const rec = this.#data.scopes[key]?.slots?.[slot]
      const rev = rec && Array.isArray(rec.revisions) ? rec.revisions[Number(index)] : null
      if (!rev) throw new Error('memory revision not found')
      return this.#writeNow({ key, slot, content: String(rev.content ?? ''), by })
    })
  }
}
