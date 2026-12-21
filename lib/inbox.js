/**
 * Inbound mailbox: GitHub notifications wait here until a human admits them
 * into a Session. Nothing in the mailbox ever reaches a model on its own.
 *
 * Entries are bounded and persisted by the Host (inbox.json next to memory);
 * a restart restores pending notifications and their sequence numbers.
 */

/** Upper bound on pending entries; the oldest are dropped first. */
export const INBOX_LIMIT = 50

/** Request / answer events are only useful for a week; mentions stay until handled. */
export const REQUEST_INBOX_TTL_MS = 7 * 24 * 60 * 60 * 1000

/**
 * @typedef {object} InboxEntry
 * @property {number} seq
 * @property {string} repo
 * @property {number} number
 * @property {string} title
 * @property {string} reason
 * @property {string} [type]
 * @property {string} [url]
 * @property {string} [updatedAt]
 * @property {{ author: string, body: string }} [preview]  the post that triggered the notification
 * @property {string} [triggerId]  id of that post in the thread (when known)
 * @property {number} [seenAt]     when the human first opened it; still pending
 * @property {number} receivedAt
 */

/** The repo identity used to match an inbox entry with an outgoing reply. */
const inboxRepoKey = (repo) => String(repo ?? '').trim().toLowerCase().replace(/^github:/, '')

/** Notification reasons whose question is answered by posting in the thread. */
export const REPLY_RESOLVES_REASONS = new Set(['mention', 'team_mention', 'comment'])

export class Inbox {
  /** @type {InboxEntry[]} */
  #entries = []
  #nextSeq = 1
  #onChange = null

  /** Called after the pending set changes. */
  set onChange(fn) {
    this.#onChange = fn
  }

  /** Pending entries, oldest first. */
  list() {
    return [...this.#entries]
  }

  /** Number of pending entries. */
  get size() {
    return this.#entries.length
  }

  /**
   * Park one event. Returns the entry with its assigned sequence number.
   * @param {object} event
   * @returns {InboxEntry}
   */
  push(event) {
    const entry = { ...event, seq: this.#nextSeq++, receivedAt: Date.now() }
    this.#entries.push(entry)
    while (this.#entries.length > INBOX_LIMIT) this.#entries.shift()
    this.#onChange?.()
    return entry
  }

  /** Take an entry out by its sequence number. */
  take(seq) {
    const i = this.#entries.findIndex((e) => e.seq === seq)
    if (i === -1) return null
    const [entry] = this.#entries.splice(i, 1)
    this.#onChange?.()
    return entry
  }

  /**
   * A human opened the notification: it is seen, not handled. It remains in
   * the pending list until they reply (or hand it to the Agent) or ignore it.
   */
  markSeen(seq, at = Date.now()) {
    const entry = this.#entries.find((e) => e.seq === seq)
    if (!entry) return null
    if (!entry.seenAt) {
      entry.seenAt = at
      this.#onChange?.()
    }
    return entry
  }

  /**
   * Serializable snapshot for surviving a DSH / plugin restart. Keeps the
   * sequence counter so a restored entry and a later notification never
   * collide.
   */
  snapshot() {
    return { nextSeq: this.#nextSeq, entries: this.#entries.map((e) => ({ ...e })) }
  }

  /** Restore a snapshot. Returns how many entries were accepted. */
  restore(snapshot) {
    const entries = Array.isArray(snapshot?.entries) ? snapshot.entries : Array.isArray(snapshot) ? snapshot : []
    const valid = entries
      .filter((e) => e && typeof e === 'object' && Number.isInteger(e.seq) && e.seq > 0)
      .slice(-INBOX_LIMIT)
      .map((e) => ({ ...e }))
    this.#entries = valid
    const highest = valid.reduce((m, e) => Math.max(m, e.seq), 0)
    this.#nextSeq = Math.max(highest + 1, Number(snapshot?.nextSeq) || 0, this.#nextSeq)
    this.expireRequests()
    this.#onChange?.()
    return valid.length
  }

  /** Drop request/answered entries older than a week; other kinds are never aged out. */
  expireRequests(now = Date.now(), ttlMs = REQUEST_INBOX_TTL_MS) {
    const before = this.#entries.length
    this.#entries = this.#entries.filter((e) =>
      !(e.reason === 'request' || e.reason === 'answered') || !Number.isFinite(e.receivedAt) || now - e.receivedAt < ttlMs)
    const removed = before - this.#entries.length
    if (removed) this.#onChange?.()
    return removed
  }

  /**
   * Someone (the human or their Agent) posted a reply in this thread. Any
   * pending "you were mentioned / there is a new comment" notification for the
   * same thread has been handled by that reply and must not linger in the
   * queue. Review requests, assignments and other kinds stay pending.
   * @returns {InboxEntry[]} the entries removed as handled
   */
  resolveReplied(repo, number) {
    const key = inboxRepoKey(repo)
    const n = String(number ?? '').trim()
    if (!key || !n) return []
    const removed = []
    this.#entries = this.#entries.filter((e) => {
      const match = REPLY_RESOLVES_REASONS.has(e.reason) && inboxRepoKey(e.repo) === key && String(e.number ?? '').trim() === n
      if (match) removed.push(e)
      return !match
    })
    if (removed.length) this.#onChange?.()
    return removed
  }

  /** Drop everything (plugin unload). */
  clear() {
    this.#entries = []
    this.#onChange?.()
  }
}

/** One line per entry, as `/relay-inbox` prints it. */
export function formatEntry(entry) {
  const ref = entry.repo ? `${entry.repo}#${entry.number}` : ''
  const title = entry.title ? ` ${entry.title}` : ''
  return `[${entry.seq}] ${ref}${title} (${entry.reason ?? 'notification'})`
}
