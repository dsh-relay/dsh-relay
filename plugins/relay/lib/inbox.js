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

/** Stable identity of one notification; empty for manual entries that may repeat. */
export function inboxEntryIdentity(entry = {}) {
  const reason = entry.reason || ''
  if (entry.key) return `key:${entry.key}:${reason}`
  if (entry.notificationId) return `id:${entry.notificationId}:${reason}`
  if (entry.triggerId && entry.repo && entry.number != null) {
    return `trigger:${inboxRepoKey(entry.repo)}#${String(entry.number).trim()}:${String(entry.triggerId)}:${reason}`
  }
  return ''
}

const inboxMergeKey = (entry = {}) => inboxEntryIdentity(entry) || `seq:${entry.seq ?? ''}:${entry.receivedAt ?? ''}`

/**
 * Rebase the local changes between `base` and `local` on top of a fresher
 * snapshot written by another process. Removals stay removed, seen marks only
 * move forward, new entries get a sequence number that does not collide with
 * disk, and entries added elsewhere survive.
 */
export function mergeInboxSnapshots(disk, base, local) {
  const baseEntries = Array.isArray(base?.entries) ? base.entries : []
  const localEntries = Array.isArray(local?.entries) ? local.entries : []
  let entries = (Array.isArray(disk?.entries) ? disk.entries : []).map((entry) => ({ ...entry }))
  const baseByKey = new Map(baseEntries.map((entry) => [inboxMergeKey(entry), entry]))
  const localByKey = new Map(localEntries.map((entry) => [inboxMergeKey(entry), entry]))
  const removed = new Set()
  for (const key of baseByKey.keys()) if (!localByKey.has(key)) removed.add(key)
  if (removed.size) entries = entries.filter((entry) => !removed.has(inboxMergeKey(entry)))
  const seen = new Map()
  const added = []
  for (const [key, entry] of localByKey) {
    const previous = baseByKey.get(key)
    if (!previous) {
      added.push(entry)
    } else if ((Number(entry.seenAt) || 0) > (Number(previous.seenAt) || 0)) {
      seen.set(key, Number(entry.seenAt))
    }
  }
  if (seen.size) {
    for (const entry of entries) {
      const key = inboxMergeKey(entry)
      if (seen.has(key)) entry.seenAt = Math.max(Number(entry.seenAt) || 0, seen.get(key))
    }
  }
  const identities = new Set(entries.map((entry) => inboxMergeKey(entry)))
  const seqs = new Set(entries.map((entry) => entry.seq))
  let nextSeq = Math.max(Number(disk?.nextSeq) || 0, Number(base?.nextSeq) || 0, Number(local?.nextSeq) || 0, 1)
  for (const entry of added) {
    const key = inboxMergeKey(entry)
    if (identities.has(key)) continue
    const copy = { ...entry }
    if (!Number.isInteger(copy.seq) || copy.seq < 1 || seqs.has(copy.seq)) copy.seq = nextSeq
    nextSeq = Math.max(nextSeq, copy.seq + 1)
    seqs.add(copy.seq)
    identities.add(key)
    entries.push(copy)
  }
  return { nextSeq, entries: entries.slice(-INBOX_LIMIT) }
}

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
    const identity = inboxEntryIdentity(event)
    if (identity) {
      const existing = this.#entries.find((entry) => inboxEntryIdentity(entry) === identity)
      if (existing) return existing
    }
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

  /** Mark every unread entry as seen without taking it out of the queue. */
  markAllSeen(at = Date.now()) {
    const marked = []
    for (const entry of this.#entries) {
      if (entry.seenAt) continue
      entry.seenAt = at
      marked.push(entry)
    }
    if (marked.length) this.#onChange?.()
    return marked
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
    const seen = new Set()
    const valid = []
    for (const raw of entries) {
      if (!raw || typeof raw !== 'object' || !Number.isInteger(raw.seq) || raw.seq <= 0) continue
      const entry = { ...raw }
      const identity = inboxEntryIdentity(entry)
      if (identity) {
        if (seen.has(identity)) continue
        seen.add(identity)
      }
      valid.push(entry)
    }
    this.#entries = valid.slice(-INBOX_LIMIT)
    const highest = this.#entries.reduce((m, e) => Math.max(m, e.seq), 0)
    this.#nextSeq = Math.max(highest + 1, Number(snapshot?.nextSeq) || 0, this.#nextSeq)
    this.expireRequests()
    this.#onChange?.()
    return this.#entries.length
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
