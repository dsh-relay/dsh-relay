/**
 * Proactive dependency watch: what in the shared task list changed that the
 * user needs to know about without asking.
 *
 * Three signals, all derived from the task list between two polls:
 *   dependency-done — a task I own was blocked on X, and X is now done
 *   handoff-waiting — someone asked me to take a task (handoffTo = me)
 *   assigned-to-me  — a task's owner became me (claim/handoff accepted elsewhere)
 *
 * Each signal fires once per (task id, signal, trigger). The user is told
 * through the existing inbox (same gate as every other external event) and
 * the digest; nothing is posted to the tracker from here.
 */
export const SIGNALS = ['dependency-done', 'handoff-waiting', 'assigned-to-me']

/** Compare two task snapshots; returns the inbox events to raise now. */
export function diffTasks(prev = [], next = [], { login = '', now = Date.now() } = {}) {
  const me = String(login || '').toLowerCase()
  const refKey = (ref) => String(ref ?? '').trim().toLowerCase().replace(/^(?:github|gitee):/, '')
  const before = new Map(prev.map((t) => [t.id, t]))
  const doneSet = new Set()
  for (const t of next) if (t.status === 'done') {
    doneSet.add(t.id.toLowerCase()); doneSet.add(refKey(t.id))
    if (t.deliverable) { doneSet.add(String(t.deliverable).toLowerCase()); doneSet.add(refKey(t.deliverable)) }
  }
  const wasDone = new Set()
  for (const t of prev) if (t.status === 'done') {
    wasDone.add(t.id.toLowerCase()); wasDone.add(refKey(t.id))
    if (t.deliverable) { wasDone.add(String(t.deliverable).toLowerCase()); wasDone.add(refKey(t.deliverable)) }
  }

  const events = []
  for (const t of next) {
    const p = before.get(t.id)
    const mine = me && (t.owner || '').toLowerCase() === me
    if (t.status === 'done') continue
    // dependency-done: a dependency of a task I own became done since last poll
    if (mine && Array.isArray(t.deps) && t.deps.length) {
      const newlyDone = t.deps.filter((d) => { const raw = String(d).toLowerCase(), bare = refKey(d); return (doneSet.has(raw) || doneSet.has(bare)) && !(wasDone.has(raw) || wasDone.has(bare)) })
      for (const dep of newlyDone) {
        events.push({ signal: 'dependency-done', task: t, dep, title: `依赖已完成：${dep}`, reason: 'task_dependency_done' })
      }
    }
    if (mine && (!p || (p.owner || '').toLowerCase() !== me)) {
      events.push({ signal: 'assigned-to-me', task: t, title: `任务转给了你：${t.title}`, reason: 'task_assigned' })
    }
    if ((t.handoffTo || '').toLowerCase() === me && me && (!p || (p.handoffTo || '').toLowerCase() !== me)) {
      events.push({ signal: 'handoff-waiting', task: t, title: `请求你接手：${t.title}`, reason: 'task_handoff_requested' })
    }
  }
  return events.map((e) => ({ ...e, at: now }))
}

/**
 * Keeps the previous snapshot so the digest of signals is a diff, not a
 * re-announcement. `listTasks` is the Tasks.list of the Host; `notify` lands
 * a row in the inbox (or wherever the Host wants).
 */
export class DependencyWatcher {
  #prev = null
  #seen = new Set()
  #last = 0
  #busy = false

  constructor({ listTasks, notify, login, intervalMs = 5 * 60000, now = Date.now, beforePoll }) {
    this.listTasks = listTasks
    this.notify = notify
    this.login = login
    this.intervalMs = intervalMs
    this.now = now
    // A dependency decision must be made on fresh data: the Host drops its
    // read cache right before each poll (every 5 minutes; one extra list read).
    this.beforePoll = beforePoll
  }

  /** After a restart: take a fresh baseline first, so nothing is re-announced. */
  reset() { this.#prev = null; this.#seen.clear(); this.#last = 0 }

  async tick({ force = false } = {}) {
    if (this.#busy) return []
    const now = this.now()
    if (!force && now - this.#last < this.intervalMs) return []
    this.#busy = true
    try {
      try { this.beforePoll?.() } catch { /* cache drop is best-effort */ }
      const tasks = await this.listTasks()
      // First poll (or after reset): only record the baseline. A dependency
      // that was already done before we started watching is not news.
      if (this.#prev === null) { this.#prev = tasks; this.#last = now; return [] }
      const events = diffTasks(this.#prev, tasks, { login: this.login(), now })
      this.#prev = tasks
      this.#last = now
      const fresh = []
      for (const e of events) {
        const key = `${e.signal}|${e.task.id}|${e.dep || ''}`
        if (this.#seen.has(key)) continue
        this.#seen.add(key)
        fresh.push(e)
      }
      // Keep the dedupe set bounded: oldest first.
      if (this.#seen.size > 2000) this.#seen = new Set([...this.#seen].slice(-1500))
      for (const e of fresh) { try { await this.notify(e) } catch { /* one failed notification must not stop the rest */ } }
      return fresh
    } finally { this.#busy = false }
  }
}
