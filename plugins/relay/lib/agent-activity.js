/**
 * In-process audit feed for work the Agent does on the user's behalf:
 * replies posted through relay_reply and threads the Agent was woken for.
 * Bounded and newest-first. Nothing here is sent to a model.
 */
export const AGENT_ACTIVITY_LIMIT = 200

export class AgentActivity {
  #entries = []
  #nextId = 1
  #limit

  constructor({ limit = AGENT_ACTIVITY_LIMIT } = {}) {
    this.#limit = Math.max(1, Number(limit) || AGENT_ACTIVITY_LIMIT)
  }

  record(entry = {}) {
    const item = {
      id: this.#nextId++,
      kind: entry.kind === 'wake' ? 'wake' : entry.kind === 'memory' ? 'memory' : 'reply',
      repo: String(entry.repo ?? ''),
      number: String(entry.number ?? ''),
      commentId: entry.commentId == null ? null : entry.commentId,
      replyTo: entry.replyTo == null ? null : String(entry.replyTo),
      author: String(entry.author ?? ''),
      title: String(entry.title ?? ''),
      reason: String(entry.reason ?? ''),
      scope: String(entry.scope ?? ''),
      slot: String(entry.slot ?? ''),
      url: String(entry.url ?? ''),
      body: String(entry.body ?? ''),
      at: Number.isFinite(Number(entry.at)) ? Number(entry.at) : Date.now(),
    }
    this.#entries.unshift(item)
    while (this.#entries.length > this.#limit) this.#entries.pop()
    return { ...item }
  }

  /** Newest first. */
  list() {
    return this.#entries.map((e) => ({ ...e }))
  }

  forget(id) {
    const i = this.#entries.findIndex((e) => e.id === Number(id))
    if (i === -1) return false
    this.#entries.splice(i, 1)
    return true
  }

  clear() {
    this.#entries = []
  }
}
