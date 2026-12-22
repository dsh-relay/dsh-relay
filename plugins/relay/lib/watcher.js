/**
 * Notification watcher: polls GitHub Notifications and turns the reasons the
 * human cares about (mentions, review requests, assignments) into events for
 * the Host to park in the inbox or deliver.
 *
 * Dedupe key is `notification id + updated_at`, so the same unread
 * notification is delivered once; a new comment on the thread bumps
 * updated_at and arrives as a fresh event.
 */

/**
 * Why GitHub says you are being notified. `comment` is a reply on a thread you
 * took part in (你评论过的线程有新回复). `subscribed` (you watch the whole
 * repository) is deliberately NOT here — it is very noisy; add it via
 * config.notifyReasons if you want it.
 */
export const NOTIFY_REASONS = new Set(['mention', 'team_mention', 'review_requested', 'assigned', 'comment'])

/** Turn one GitHub notification into our event shape (null if unusable). */
export function toNotifyEvent(n, reasons = NOTIFY_REASONS) {
  if (!n || !reasons.has(n.reason)) return null
  const repo = String(n.repository?.full_name ?? '')
  const m = /\/(?:issues|pulls)\/(\d+)$/.exec(String(n.subject?.url ?? ''))
  if (!repo || !m) return null
  const number = Number(m[1])
  const title = String(n.subject?.title ?? '')
  return {
    key: `${n.id}:${n.updated_at ?? ''}`,
    notificationId: String(n.id ?? ''),
    reason: String(n.reason),
    repo,
    number,
    type: n.subject?.type === 'PullRequest' ? 'PullRequest' : 'Issue',
    title,
    updatedAt: String(n.updated_at ?? ''),
    url: `https://github.com/${repo}/issues/${number}`,
  }
}

export class Watcher {
  #github
  #onEvent
  #logger
  #reasons
  #pollMs
  #seen = new Set()
  #etag = null
  #timer = null
  #busy = false

  constructor({ github, onEvent, logger, reasons = NOTIFY_REASONS, pollSeconds = 15 }) {
    this.#github = github
    this.#onEvent = onEvent
    this.#logger = logger
    this.#reasons = reasons
    const seconds = Number(pollSeconds)
    this.#pollMs = Math.max(10, (Number.isFinite(seconds) && seconds > 0 ? seconds : 15) * 1000)
  }

  /** Number of dedupe keys remembered (diagnostics/tests). */
  get seenCount() {
    return this.#seen.size
  }

  /** Dedupe keys to persist: a restart must not re-deliver the same notification. */
  seenSnapshot() {
    return [...this.#seen]
  }

  /** Restore dedupe keys saved by seenSnapshot(). */
  restoreSeen(keys) {
    if (!Array.isArray(keys)) return 0
    let added = 0
    for (const key of keys) {
      if (typeof key !== 'string' || !key || this.#seen.has(key)) continue
      this.#seen.add(key); added++
    }
    return added
  }

  /** Start polling immediately and then every pollSeconds. Returns a stop function. */
  start() {
    if (this.#timer) return () => this.stop()
    this.#timer = setInterval(() => { void this.pollOnce() }, this.#pollMs)
    this.#timer.unref?.()
    void this.pollOnce()
    return () => this.stop()
  }

  stop() {
    if (this.#timer) {
      clearInterval(this.#timer)
      this.#timer = null
    }
  }

  /** One poll. Never throws: failures are logged and reported in the result. */
  async pollOnce() {
    if (this.#busy) return { fetched: 0, emitted: 0, busy: true }
    this.#busy = true
    try {
      const res = await this.#github.notifications({ etag: this.#etag ?? undefined })
      if (res.notModified) return { fetched: 0, emitted: 0, notModified: true }
      if (res.etag) this.#etag = res.etag
      let emitted = 0
      for (const n of res.items ?? []) {
        const ev = toNotifyEvent(n, this.#reasons)
        if (!ev || this.#seen.has(ev.key)) continue
        emitted++
        try {
          await this.#onEvent(ev)
          // Mark seen only after the handler accepted the event: a transient
          // failure must be retried on the next poll instead of silently lost.
          this.#seen.add(ev.key)
        } catch (err) {
          this.#logger?.warn?.(`relay event handler failed: ${err?.message ?? err}`)
        }
      }
      if (this.#seen.size > 4000) {
        const it = this.#seen.values()
        for (let i = 0; i < 1000; i++) this.#seen.delete(it.next().value)
      }
      return { fetched: (res.items ?? []).length, emitted, notModified: false }
    } catch (err) {
      this.#logger?.warn?.(`relay poll failed: ${err?.message ?? err}`)
      return { fetched: 0, emitted: 0, error: String(err?.message ?? err) }
    } finally {
      this.#busy = false
    }
  }
}
