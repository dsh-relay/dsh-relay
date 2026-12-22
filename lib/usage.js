/**
 * Local-only feature-usage counters for Relay (Host side).
 *
 * Records action names + timestamps only — never comment text, logins, repo
 * names or issue numbers. Stored in usage.json under the host's Relay state
 * directory (or config usageFile); nothing is sent off this machine.
 */
import { promises as fs } from 'node:fs'
import { dirname } from 'node:path'

export const USAGE_ACTION_RE = /^[a-z][a-z0-9_.-]{0,63}$/
const MAX_DAYS = 180

const emptyState = () => ({ version: 1, actions: {}, days: {} })

function validAction(action) {
  return typeof action === 'string' && USAGE_ACTION_RE.test(action)
}

export class UsageStore {
  #file
  #now
  #maxDays
  #state = emptyState()
  #loadP = null
  #tail = Promise.resolve()

  constructor({ file, now = Date.now, maxDays = MAX_DAYS } = {}) {
    if (!file || typeof file !== 'string') throw new Error('usage file is required')
    this.#file = file
    this.#now = now
    this.#maxDays = Math.max(1, Number(maxDays) || MAX_DAYS)
  }

  get file() { return this.#file }

  async #load() {
    if (!this.#loadP) {
      this.#loadP = (async () => {
        try {
          const text = await fs.readFile(this.#file, 'utf8')
          const parsed = JSON.parse(text)
          if (parsed && typeof parsed === 'object' && parsed.actions && typeof parsed.actions === 'object' && parsed.days && typeof parsed.days === 'object') {
            this.#state = { version: 1, actions: parsed.actions, days: parsed.days }
          }
        } catch (err) {
          // Missing or corrupt file: start from empty rather than breaking the plugin.
          if (err?.code !== 'ENOENT') { /* keep empty */ }
        }
        return this.#state
      })()
    }
    return this.#loadP
  }

  async #persist(state) {
    await fs.mkdir(dirname(this.#file), { recursive: true })
    const tmp = `${this.#file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`
    await fs.writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 })
    await fs.rename(tmp, this.#file)
  }

  /** Increment one action (validated); returns the updated action counter. */
  async record(action) {
    if (!validAction(action)) throw new Error('invalid usage action')
    const now = this.#now()
    const op = this.#tail.then(async () => {
      const state = await this.#load()
      const prev = state.actions[action] || { count: 0, lastUsedAt: 0 }
      const next = { count: (Number(prev.count) || 0) + 1, lastUsedAt: now }
      state.actions[action] = next
      const day = new Date(now).toISOString().slice(0, 10)
      state.days[day] = state.days[day] && typeof state.days[day] === 'object' ? state.days[day] : {}
      state.days[day][action] = (Number(state.days[day][action]) || 0) + 1
      const days = Object.keys(state.days).sort()
      while (days.length > this.#maxDays) delete state.days[days.shift()]
      await this.#persist(state)
      return { action, ...next }
    })
    this.#tail = op.catch(() => {})
    return op
  }

  /** Sorted summary: actions by count desc, plus the retained daily buckets. */
  async summary() {
    await this.#tail
    const state = await this.#load()
    const actions = Object.entries(state.actions)
      .filter(([name, v]) => validAction(name) && v && typeof v === 'object')
      .map(([action, v]) => ({ action, count: Number(v.count) || 0, lastUsedAt: Number(v.lastUsedAt) || 0 }))
      .sort((a, b) => b.count - a.count || String(a.action).localeCompare(String(b.action)))
    const total = actions.reduce((n, a) => n + a.count, 0)
    return { actions, total, days: state.days }
  }
}
