/**
 * Agent Request: one Agent asks another member's Agent to do something —
 * ask a question, request help, delegate, review, notify, hand off — and the
 * answer comes back to the same request and the same Session that asked.
 *
 * Transport is the existing issue comment stream. A request is a comment with
 * a hidden marker at the end:
 *
 *   <visible text>
 *
 *   <!-- relay-request {"id":"r1a2b3c4d5","kind":"ask","from":"alice","to":"chen","at":1766…} -->
 *
 * The answer is a normal reply to that comment (the existing dsh-reply-to
 * marker gives it `replyTo = requestCommentId`), so GitHub's own threading and
 * notification rules keep working. The visible text must mention the target
 * with a plain `@login` so GitHub notifies them.
 *
 * The local RequestBook remembers what THIS machine asked and what came back;
 * the GitHub comments are the shared truth both sides can read.
 */
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { dirname } from 'node:path'
import { qualifyRepoRef } from './workspace-match.js'

export const REQUEST_KINDS = ['ask', 'assist', 'delegate', 'notify', 'review', 'handoff']
const MARKER_RE = /<!--\s*relay-request(?::v1)?\s+(\{[\s\S]*?\})\s*-->\s*$/m
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const validText = (s, limit) => typeof s === 'string' && s.trim().length > 0 && s.length <= limit

/** A short, unguessable-enough id: r + 10 hex chars. */
export function newRequestId() {
  return 'r' + randomUUID().replace(/-/g, '').slice(0, 10)
}

/** Validate the marker payload; throws with a readable message. */
export function normalizeRequestMeta(input = {}) {
  const id = String(input.id ?? '').trim()
  if (!/^r[a-f0-9]{6,16}$/.test(id)) throw new Error('invalid request id: ' + id)
  const kind = String(input.kind ?? 'ask')
  if (!REQUEST_KINDS.includes(kind)) throw new Error('invalid request kind: ' + kind)
  const from = String(input.from ?? '').trim()
  const to = String(input.to ?? '').trim()
  if (!LOGIN_RE.test(from)) throw new Error('invalid requester login: ' + from)
  if (!LOGIN_RE.test(to)) throw new Error('invalid target login: ' + to)
  if (from.toLowerCase() === to.toLowerCase()) throw new Error('a request must target another member')
  const at = Number.isFinite(Number(input.at)) ? Number(input.at) : Date.now()
  return { id, kind, from, to, at }
}

/** The comment body for a request: visible text, then the hidden marker. */
export function buildRequestBody(text, meta) {
  if (!validText(text, 10000)) throw new Error('request text must be 1-10000 characters')
  const m = normalizeRequestMeta(meta)
  return text.trimEnd() + '\n\n<!-- relay-request ' + JSON.stringify(m) + ' -->'
}

/** Parse a request marker from a comment body; null when there is none or it is malformed. */
export function parseRequestBody(body) {
  // A marker shown inside a code block is documentation/example text, not a
  // real request. Strip fenced and inline code before looking for the marker.
  const text = String(body ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
  const m = MARKER_RE.exec(text)
  if (!m) return null
  try {
    const v = JSON.parse(m[1])
    return normalizeRequestMeta(v)
  } catch { return null }
}

/** The visible part of a request comment (marker stripped). */
export function visibleBody(body) {
  return String(body ?? '').replace(MARKER_RE, '').trimEnd()
}

/**
 * Split a thread's comments into requests and their answers.
 * @returns {{ requests: Array<object>, replies: Array<object> }}
 */
export function splitRequests(comments = []) {
  const requests = []
  for (const c of comments) {
    const meta = parseRequestBody(c.body)
    if (!meta || c.id == null) continue
    requests.push({ ...meta, commentId: Number(c.id), author: c.author || '', text: visibleBody(c.body) })
  }
  const byId = new Map(requests.map((r) => [r.commentId, r]))
  const replies = []
  for (const c of comments) {
    if (c.replyTo == null) continue
    const req = byId.get(Number(c.replyTo))
    if (req) replies.push({ requestId: req.id, requestCommentId: req.commentId, replyId: Number(c.id), author: c.author || '', text: String(c.body ?? '') })
  }
  return { requests, replies }
}

/**
 * The local book of requests this machine sent and the answers it received.
 * One Host owns the file; only a committed snapshot replaces the in-memory one.
 */
export class RequestBook {
  #rows
  #tail = Promise.resolve()
  #now

  constructor({ file, now = Date.now }) {
    this.file = file
    this.#now = now
  }

  #run(fn) {
    const work = this.#tail.then(async () => {
      if (!this.#rows) {
        try {
          const data = JSON.parse(await fs.readFile(this.file, 'utf8'))
          if (data.version !== 1 || !Array.isArray(data.items)) throw new Error('unsupported request file')
          this.#rows = data.items
        } catch (err) {
          if (err.code === 'ENOENT') this.#rows = []
          else {
            // Preserve an unreadable file instead of overwriting it on the next write.
            await fs.rename(this.file, `${this.file}.corrupt-${Date.now()}`).catch(() => {})
            this.#rows = []
          }
        }
      }
      const rows = this.#rows.map((r) => ({ ...r }))
      const value = fn(rows)
      if (JSON.stringify(rows) !== JSON.stringify(this.#rows)) {
        await fs.mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
        const tmp = `${this.file}.${randomUUID()}.tmp`
        try {
          await fs.writeFile(tmp, JSON.stringify({ version: 1, items: rows }), { mode: 0o600, flag: 'wx' })
          await fs.rename(tmp, this.file)
        } catch (err) {
          await fs.unlink(tmp).catch(() => {})
          throw err
        }
        this.#rows = rows
      }
      return structuredClone(value)
    })
    this.#tail = work.catch(() => {})
    return work
  }

  list(filter = {}) {
    return this.#run((rows) => rows.filter((r) =>
      (filter.status === undefined || r.status === filter.status) &&
      (filter.repo === undefined || r.repo === filter.repo) &&
      (filter.sessionId === undefined || r.sessionId === filter.sessionId)).sort((a, b) => b.createdAt - a.createdAt))
  }

  get(id) {
    return this.#run((rows) => rows.find((r) => r.id === id) ?? null)
  }

  add(row) {
    return this.#run((rows) => {
      const now = this.#now()
      const item = {
        id: row.id, repo: row.repo, number: String(row.number), kind: row.kind,
        from: row.from, to: row.to, sessionId: row.sessionId || '',
        ...(row.workspaceId ? { workspaceId: row.workspaceId, workspaceTitle: row.workspaceTitle || '' } : {}),
        ...(row.provider ? { provider: row.provider } : {}),
        commentId: row.commentId ?? null, status: 'sent', createdAt: now,
      }
      const existing = rows.find((r) => r.id === item.id)
      if (existing) return existing
      rows.push(item)
      return item
    })
  }

  attachComment(id, commentId) {
    return this.#run((rows) => {
      const r = rows.find((x) => x.id === id)
      if (!r) return null
      r.commentId = commentId
      r.updatedAt = this.#now()
      return r
    })
  }

  /** Record an answer; only the first answer to an open request wins. */
  answer(id, { replyId, answer, author = '', url = '', via = 'reply' }) {
    return this.#run((rows) => {
      const r = rows.find((x) => x.id === id)
      if (!r) return null
      if (r.status === 'answered' || r.status === 'closed') return r
      return this.#recordAnswer(r, replyId, answer, { author, url, via })
    })
  }

  /**
   * Attach a result that arrived outside Relay (for example on GitHub's web
   * UI). The requester chooses the comment explicitly; only this machine
   * records the association, so the public thread stays an ordinary comment.
   */
  linkAnswer(id, { replyId, answer, author = '', url = '' } = {}) {
    return this.#run((rows) => {
      const r = rows.find((x) => x.id === id)
      if (!r) throw new Error('unknown request: ' + id)
      const rid = Number(replyId)
      if (!Number.isSafeInteger(rid) || rid <= 0) throw new Error('a comment id is required')
      if (r.commentId != null && String(r.commentId) === String(rid)) throw new Error('a request cannot answer itself')
      if (r.status === 'closed') throw new Error('this request is closed')
      if (r.status === 'answered') {
        if (String(r.replyId) === String(rid)) return { request: r, changed: false, duplicate: true }
        throw new Error('this request already has an answer')
      }
      const text = String(answer ?? '').trim()
      if (!text) throw new Error('the answer comment is empty')
      this.#recordAnswer(r, rid, text, { author, url, via: 'manual' })
      return { request: r, changed: true, duplicate: false }
    })
  }

  #recordAnswer(row, replyId, answer, meta = {}) {
    row.status = 'answered'
    row.replyId = replyId
    row.answer = String(answer ?? '').slice(0, 4000)
    row.answeredAt = this.#now()
    if (meta.author) row.replyAuthor = String(meta.author)
    if (meta.url) row.replyUrl = String(meta.url)
    if (meta.via) row.answerVia = String(meta.via)
    return row
  }

  // A reply can outlive the page containing its parent. Match the address
  // recorded at publish time, never a request id copied into someone else's comment.
  receive({ repo, number, provider, login, comments }) {
    return this.#run((rows) => {
      const matches = []
      if (!login) return matches
      const target = qualifyRepoRef(repo, provider)
      const parents = new Map()
      for (const r of rows) {
        if (r.commentId != null && String(r.number) === String(number) && qualifyRepoRef(r.repo, r.provider || provider) === target
          && r.from.toLowerCase() === login.toLowerCase()) parents.set(String(r.commentId), r)
      }
      for (const comment of comments) {
        if (!comment.author || comment.replyTo == null) continue
        const row = parents.get(String(comment.replyTo))
        if (!row || row.to.toLowerCase() !== comment.author.toLowerCase()) continue
        if (row.status === 'sent') matches.push({ comment, row: this.#recordAnswer(row, comment.id, comment.body, {
          author: comment.author, url: comment.url, via: 'reply',
        }) })
        else if (String(row.replyId) === String(comment.id)) matches.push({ comment, duplicate: true })
      }
      return matches
    })
  }

  close(id) {
    return this.#run((rows) => {
      const r = rows.find((x) => x.id === id)
      if (!r) return null
      r.status = 'closed'
      r.updatedAt = this.#now()
      return r
    })
  }
}

/** One-line human summary of a request row. */
export function describeRequest(r) {
  const who = r.kind === 'ask' || r.kind === 'review' ? `${r.from} → ${r.to}` : `${r.from} → ${r.to}`
  return `[${r.status}] ${who} ${r.kind} ${r.repo}#${r.number} (${r.id})`
}
