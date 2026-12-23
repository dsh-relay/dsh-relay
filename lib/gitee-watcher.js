/**
 * Gitee mention watcher.
 *
 * Gitee has no notifications API (`GET /notifications` is 404 on gitee.com),
 * so the GitHub Notifications polling cannot be reused. This watcher polls the
 * configured Gitee repositories' issue lists and looks for NEW comments that
 * @-mention the signed-in user. The first time it sees a thread it records a
 * baseline and emits nothing (no flood on start); afterwards each unseen
 * comment id is inspected once.
 *
 * Events have the same shape as the GitHub Watcher's so they flow through the
 * same inbox / wake path: { reason: 'mention', repo, number, title, url, ... }.
 */

/** Does `body` mention `login`? Mirrors lib/mentions.js: not part of a longer handle. */
export function mentionsLogin(body, login) {
  const who = String(login || '').trim()
  if (!who) return false
  const esc = who.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // Ignore mentions that only appear inside code fences/inline code.
  const text = String(body ?? '').replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ')
  return new RegExp('(^|[^A-Za-z0-9_-])@' + esc + '(?![A-Za-z0-9_-])', 'i').test(text)
}

/** Merge watcher baselines from several processes without dropping newer marks. */
export function mergeGiteeSeen(...snapshots) {
  const threads = new Map()
  const commentIds = new Map()
  for (const saved of snapshots) {
    if (!saved || typeof saved !== 'object') continue
    for (const [key, val] of Array.isArray(saved.threads) ? saved.threads : []) {
      if (typeof key !== 'string' || !val || typeof val !== 'object') continue
      const incoming = String(val.updatedAt || '')
      const existing = threads.get(key)
      if (!existing) {
        threads.set(key, { updatedAt: incoming })
      } else if ((Date.parse(incoming) || 0) > (Date.parse(existing.updatedAt) || 0)) {
        existing.updatedAt = incoming
      }
    }
    for (const [key, ids] of Array.isArray(saved.commentIds) ? saved.commentIds : []) {
      if (typeof key !== 'string' || !Array.isArray(ids)) continue
      const existing = commentIds.get(key) || new Set()
      for (const id of ids) existing.add(String(id))
      commentIds.set(key, existing)
    }
  }
  return {
    threads: [...threads.entries()].map(([key, val]) => [key, { updatedAt: val.updatedAt }]),
    commentIds: [...commentIds.entries()].map(([key, ids]) => [key, [...ids]]),
  }
}

export class GiteeWatcher {
  #gitee
  #repos
  #viewer
  #onEvent
  #logger
  #pollMs
  #timer = null
  #busy = false
  /** key `${repo}#${number}` → { updatedAt } */
  #threads = new Map()
  /** key → Set of comment ids already inspected */
  #commentIds = new Map()
  /** repos added at runtime (the human opened them): skip the baseline and look for a mention right away */
  #catchUp = new Set()

  constructor({ gitee, repos = [], viewerLogin = '', onEvent, logger, pollSeconds = 30 }) {
    this.#gitee = gitee
    this.#repos = [...new Set((repos ?? []).map((r) => String(r || '').trim()).filter(Boolean))]
    this.#viewer = String(viewerLogin || '').trim()
    this.#onEvent = onEvent
    this.#logger = logger
    const seconds = Number(pollSeconds)
    this.#pollMs = Math.max(15, (Number.isFinite(seconds) && seconds > 0 ? seconds : 30) * 1000)
  }

  /** Start watching a repo discovered at runtime (e.g. the human switched to it in the panel). */
  addRepo(repo, { catchUp = false } = {}) {
    const r = String(repo || '').trim().replace(/^gitee:/i, '')
    if (!r) return false
    if (catchUp) this.#catchUp.add(r)
    if (this.#repos.includes(r)) return false
    this.#repos.push(r)
    return true
  }

  /** Number of threads whose baseline has been recorded (diagnostics/tests). */
  get seenCount() {
    return this.#threads.size
  }

  /** Restart-safe baseline so mentions posted while DSH was closed are not skipped. */
  seenSnapshot() {
    return {
      threads: [...this.#threads.entries()],
      commentIds: [...this.#commentIds.entries()].map(([k, set]) => [k, [...set]]),
    }
  }

  restoreSeen(saved) {
    if (!saved || typeof saved !== 'object') return 0
    const before = this.#threads.size
    const merged = mergeGiteeSeen(this.seenSnapshot(), saved)
    this.#threads = new Map(merged.threads.map(([key, val]) => [key, { updatedAt: val.updatedAt }]))
    this.#commentIds = new Map(merged.commentIds.map(([key, ids]) => [key, new Set(ids)]))
    return this.#threads.size - before
  }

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
    if (this.#busy) return { fetched: 0, emitted: 0, errors: [], busy: true }
    this.#busy = true
    try {
      return await this.#pollOnce()
    } finally {
      this.#busy = false
    }
  }

  async #pollOnce() {
    let fetched = 0
    let emitted = 0
    const errors = []
    for (const repo of this.#repos) {
      let threads
      try {
        threads = await this.#gitee.listThreads(repo, { state: 'all', perPage: 20 })
      } catch (err) {
        errors.push(String(err?.message ?? err))
        this.#logger?.warn?.(`relay: Gitee mention poll failed for ${repo}: ${err?.message ?? err}`)
        continue
      }
      // Newest activity first so the 20 fetched are the ones that can change.
      const list = [...(Array.isArray(threads) ? threads : [])]
        .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
      fetched += list.length
      for (const t of list) {
        const key = `${repo}#${t.number}`
        const prev = this.#threads.get(key)
        if (prev && prev.updatedAt === t.updatedAt) continue
        let comments
        try {
          comments = await this.#gitee.listComments(repo, t.number, { perPage: 100 })
        } catch (err) {
          errors.push(String(err?.message ?? err))
          continue
        }
        const known = this.#commentIds.get(key) || new Set()
        const baseline = !prev && !this.#catchUp.has(repo)
        let failed = false
        for (const c of comments) {
          const id = String(c.id)
          if (known.has(id)) continue
          if (baseline || (this.#viewer && c.author === this.#viewer) || !mentionsLogin(c.body, this.#viewer)) {
            known.add(id)
            continue
          }
          emitted++
          try {
            await this.#onEvent?.({
              key: `${key}:${id}`,
              notificationId: `${key}:${id}`,
              reason: 'mention',
              repo,
              number: t.number,
              type: t.isPull ? 'PullRequest' : 'Issue',
              title: t.title,
              updatedAt: c.createdAt || t.updatedAt,
              url: t.url,
              triggerId: id,
              preview: {
                author: String(c.author || ''),
                body: String(c.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 120),
              },
            })
            known.add(id)
          } catch (err) {
            failed = true
            this.#logger?.warn?.(`relay Gitee event handler failed: ${err?.message ?? err}`)
          }
        }
        this.#commentIds.set(key, known)
        // On handler failure keep the old baseline so the next poll retries.
        if (!failed) this.#threads.set(key, { updatedAt: t.updatedAt })
      }
      if (this.#catchUp.has(repo)) this.#catchUp.delete(repo)
    }
    // Bound memory: drop the stalest half when the map gets large.
    if (this.#threads.size > 2000) {
      const it = this.#threads.keys()
      for (let i = 0; i < 1000; i++) {
        const k = it.next().value
        this.#threads.delete(k)
        this.#commentIds.delete(k)
      }
    }
    return { fetched, emitted, errors }
  }
}
