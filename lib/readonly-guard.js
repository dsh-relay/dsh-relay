/**
 * Read-only sandbox for an Agent that is serving a collaboration request.
 *
 * The permission table (lib/permissions.js) decides whether a request reaches
 * the Agent at all. This module decides what that Agent may DO once woken by
 * one: while a Session is answering a request, only read-only tools run;
 * anything that changes the world is refused with a reason the model can act
 * on ("ask the human"). The mask is enforced per call through DSH's
 * monotonic `ctx.tools.guard()`, so no later listener can undo it.
 *
 * The window opens when the Host delivers a request/answer event into a
 * Session and closes when the human types in that Session again, or after
 * `maxSteps` model steps — whichever comes first. Normal human-initiated
 * work in the same Session is never affected.
 */

/** Tools an Agent may call while serving a request. Anything not listed is refused. */
export const READONLY_TOOLS = new Set([
  // relay read faces + the one write a request legitimately needs (its answer)
  'relay_read', 'relay_list', 'relay_conventions', 'relay_request', 'relay_task',
  // host read-only tools
  'read', 'glob', 'grep', 'web_search', 'web_fetch', 'list_agents', 'wait_agent',
])

/**
 * A public mention / notification wake is also an external trigger, but it is
 * not a scoped Agent Request. It may read the public Relay thread and post its
 * reply, yet must not reach local files or host tools just because the thread
 * session lives in a DSH project.
 */
export const EXTERNAL_READONLY_TOOLS = new Set([
  'relay_read', 'relay_list', 'relay_explore', 'relay_profiles',
  'relay_conventions', 'relay_task', 'relay_reply',
  'web_search', 'web_fetch', 'list_agents', 'wait_agent',
])

/** relay tools whose *action* is read-only even though the tool can write. */
const READONLY_ACTIONS = {
  relay_request: new Set(['reply']),
  relay_task: new Set(['list']),
  relay_conventions: new Set(['read']),
}

/** Is this call read-only under the sandbox? Returns null to allow, or a reason string. */
export function readOnlyVerdict(name, args = {}) {
  if (!READONLY_TOOLS.has(name)) {
    return `read-only: "${name}" changes state. While answering a collaboration request, only read-only tools are allowed; ask the human to run ${name} if it is really needed.`
  }
  const actions = READONLY_ACTIONS[name]
  if (actions && !actions.has(String(args?.action ?? ''))) {
    return `read-only: ${name} action "${args?.action}" changes state. Only ${[...actions].join('/')} are allowed while answering a request; ask the human for the rest.`
  }
  return null
}

/** Stricter read-only verdict for mention / notification wakes (no local file tools). */
export function externalReadOnlyVerdict(name, args = {}) {
  if (!EXTERNAL_READONLY_TOOLS.has(name)) {
    return `read-only: "${name}" is not available while handling an external mention. Only Relay read tools, public web reads and relay_reply are allowed; ask the human to run ${name} in the thread conversation if it is really needed.`
  }
  const actions = READONLY_ACTIONS[name]
  if (actions && !actions.has(String(args?.action ?? ''))) {
    return `read-only: ${name} action "${args?.action}" changes state. Only ${[...actions].join('/')} are allowed while answering an external mention; ask the human for the rest.`
  }
  return null
}

/** Tracks which Sessions are serving a request and for how much longer. */
export class RequestWindows {
  #open = new Map() // sessionId -> { until: number, steps: number, reason }
  #maxSteps
  #maxMs
  #now
  #changed = null

  constructor({ maxSteps = 12, maxMs = 30 * 60000, now = Date.now } = {}) {
    const steps = Number(maxSteps)
    this.#maxSteps = Number.isFinite(steps) && steps > 0 ? Math.floor(steps) : 12
    const ms = Number(maxMs)
    this.#maxMs = Number.isFinite(ms) && ms > 0 ? ms : 30 * 60000
    this.#now = now
  }

  /** Called by the Host when it delivers a request/answer into a Session. */
  open(sessionId, { reason = 'request' } = {}) {
    if (!sessionId) return
    const cur = this.#open.get(sessionId)
    this.#open.set(sessionId, { until: this.#now() + this.#maxMs, steps: cur ? cur.steps : 0, reason })
    this.#changed?.()
  }

  /** A human message in this Session ends the window: the human is back in charge. */
  close(sessionId) {
    if (this.#open.delete(sessionId)) this.#changed?.()
  }

  /** One model step consumed; the window closes when the budget is spent. */
  step(sessionId) {
    const w = this.#open.get(sessionId)
    if (!w) return false
    w.steps++
    if (this.#now() >= w.until) { this.#open.delete(sessionId); this.#changed?.(); return false }
    // Budget exhaustion must not lift the sandbox in the middle of an
    // externally-triggered turn. Keep the window and let the guard deny all
    // further tools; only the human or timeout closes it.
    return true
  }

  isOpen(sessionId) {
    const w = this.#open.get(sessionId)
    return Boolean(w) && this.#now() < w.until
  }

  get(sessionId) { return this.#open.get(sessionId) ?? null }

  list() { return [...this.#open.entries()].map(([sessionId, w]) => ({ sessionId, ...w })) }

  set onChange(fn) { this.#changed = fn }

  /**
   * The guard for `ctx.tools.guard()`: deny state-changing calls while the
   * calling agent's Session has an open window. Agents without a window are
   * not touched.
   */
  /** The `ctx.tools.guard()` callback: `exec.name`, `exec.arguments`, `exec.agent?.id`. */
  guard() {
    return (exec) => {
      const agentId = exec?.agent?.id
      const w = agentId ? this.get(agentId) : null
      if (!w || this.#now() >= w.until) return undefined
      if (w.steps >= this.#maxSteps) return `read-only: step budget spent while handling an external event; ask the human to continue in this conversation.`
      const verdict = w.reason === 'request' || w.reason === 'answered'
        ? readOnlyVerdict(exec.name, exec.arguments)
        : externalReadOnlyVerdict(exec.name, exec.arguments)
      return verdict ?? undefined
    }
  }
}
