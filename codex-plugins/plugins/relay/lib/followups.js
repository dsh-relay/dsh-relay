import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { dirname } from 'node:path'

const HOUR = 3600000
const POLL = 5 * 60000
const ref = /^(github|gitee):[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/
const validText = (s, limit) => typeof s === 'string' && s.trim() && s.length <= limit
const teamNote = kind => ['decision', 'claim', 'handoff'].includes(kind)
const publicAction = kind => kind === 'ask' || kind === 'share' || teamNote(kind)
const hasPeer = kind => ['ask', 'share', 'handoff'].includes(kind)
const hasText = kind => kind === 'share' || teamNote(kind)
const question = login => `@${login} 这条现在进展如何？`
const preview = ({ kind, peer, answer }) => ({ ask: question(peer), share: `@${peer} ${answer}`,
  decision: `决定：${answer}`, claim: `我来负责：${answer}`, handoff: `@${peer} 请接手：${answer}` })[kind]
const sameUser = (a, b) => Boolean(a && b && a.toLowerCase() === b.toLowerCase())
const ready = (row, reason, now) => Object.assign(row, { status: 'ready', reason, updated: now })

function timestamp(at, now) {
  const match = /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.exec(at)
  const due = Date.parse(at)
  if (!match || !Number.isFinite(due) || due <= now || new Date(match[1]).toISOString().slice(0, 10) !== match[1]) {
    throw new Error('at must be a future ISO timestamp with timezone')
  }
  return due
}

function normalize({ kind = 'remind', title, sessionId = '', workspaceId, repo = '', number = '', at, peer = '', answer = '', paths = '' }, now) {
  if (!['remind', 'merge'].includes(kind) && !publicAction(kind)) throw new Error('invalid follow-up kind')
  if (!validText(title, 160)) throw new Error('title must be 1-160 characters')
  if ((repo || kind !== 'remind') && (!ref.test(repo) || /(^|[:/])\.{1,2}(\/|$)/.test(repo))) throw new Error('invalid repository')
  if ((number || kind !== 'remind') && (!repo || !/^[a-zA-Z0-9_-]{1,40}$/.test(number))) throw new Error('invalid issue number')
  if (kind !== 'remind' && (!repo.startsWith('github:') || !/^[1-9]\d*$/.test(number) || !Number.isSafeInteger(Number(number)))) throw new Error('GitHub issue/PR number required')
  if (hasPeer(kind) && (typeof peer !== 'string' || !/^[a-z0-9][a-z0-9-]{0,38}$/i.test(peer))) throw new Error('invalid GitHub login')
  if (hasText(kind) && (!validText(answer, 300) || /<!--|[\r\n]|\/agent\b|:robot:|\u{1f916}/iu.test(answer))) {
    throw new Error('answer must be 1-300 characters on one line without Agent commands')
  }
  const watch = paths ? paths.split(',').map(p => p.trim()) : []
  if (watch.length && (kind !== 'merge' || watch.length > 20 || watch.some(p => !validText(p, 240) || /(^\/|\\|(^|\/)\.{1,2}(\/|$)|[\r\n])/.test(p)))) {
    throw new Error('invalid watch paths: use repository-relative files or directories')
  }
  const due = kind === 'merge' ? 0 : teamNote(kind) ? now + 24 * HOUR : timestamp(at, now)
  return { kind, title: title.trim(), repo, number: String(number), sessionId, ...(workspaceId ? { workspaceId } : {}), at: due,
    ...(watch.length ? { paths: watch } : {}), peer: hasPeer(kind) ? peer : '', answer: hasText(kind) ? answer.trim() : '' }
}

function validRecord(r) {
  if (!r?.id || !Number.isFinite(r.updated) || !Number.isFinite(r.at) || typeof r.repo !== 'string' ||
      !['approval', 'waiting', 'posting', 'sent', 'ready'].includes(r.status)) return false
  try {
    const item = normalize({ ...r, at: new Date(r.at).toISOString(), paths: r.paths?.join(',') }, 0)
    if (!publicAction(r.kind)) return r.status === 'waiting' || r.status === 'ready'
    if (!r.login || typeof r.login !== 'string' || r.preview !== preview(item)) return false
    return r.status !== 'sent' || (r.kind === 'ask' && Number.isSafeInteger(r.commentId) && r.commentId > 0)
  } catch { return false }
}

/** A single Host owns the file. Only commit a new in-memory snapshot after rename. */
export class Followups {
  #rows
  #tail = Promise.resolve()
  #checking = new Set()
  #disposed = false

  constructor({ file, now = Date.now, checkPull, files, readThread, post, login, identity = () => '' }) {
    this.file = file
    this.now = now
    this.checkPull = checkPull
    this.files = files
    this.readThread = readThread
    this.post = post
    this.login = login
    this.identity = identity
  }

  #matchesAccount(r) {
    return sameUser(r.login, this.login()) && (r.identity ?? '') === this.identity()
  }

  dispose() {
    this.#disposed = true
    return this.#tail
  }

  #run(fn) {
    const work = this.#tail.then(async () => {
      if (!this.#rows) {
        try {
          const data = JSON.parse(await fs.readFile(this.file, 'utf8'))
          if (data.version !== 1 || !Array.isArray(data.items) || !data.items.every(validRecord) ||
              new Set(data.items.map(r => r.id)).size !== data.items.length) throw new Error('unsupported follow-up file')
          this.#rows = data.items
        } catch (err) {
          if (err.code !== 'ENOENT') throw err
          this.#rows = []
        }
      }
      const rows = this.#rows.map(item => ({ ...item }))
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

  list(repo) {
    return this.#run(rows => rows.filter(r => repo === undefined || r.repo === repo || sameUser(r.repo, repo))
      .map(r => ({ ...r, attention: r.status === 'approval' || (r.status === 'ready' && !(r.snooze > this.now())) ||
        (r.status === 'sent' && r.reason === 'unavailable' && this.now() >= r.updated + 24 * HOUR) }))
      .sort((a, b) => Number(b.attention) - Number(a.attention) || b.updated - a.updated))
  }

  add(input, sourceMessageId) {
    return this.#run(rows => {
      const now = this.now()
      const item = normalize(input, now)
      const same = rows.find(r => {
        if (r.repo.toLowerCase() !== item.repo.toLowerCase() || r.kind !== item.kind || r.number !== item.number) return false
        if (sourceMessageId && sourceMessageId === r.sourceMessageId && r.sessionId === item.sessionId) return true
        if (r.workspaceId !== item.workspaceId) return false
        if (!teamNote(r.kind) && r.at !== item.at) return false
        if (!publicAction(r.kind)) return r.title === item.title && String(r.paths) === String(item.paths)
        return this.#matchesAccount(r) && (!hasPeer(r.kind) || sameUser(r.peer, item.peer)) && (!hasText(r.kind) || r.answer === item.answer)
      })
      if (same) return same
      if (rows.length >= 200) throw new Error('请先结束部分跟进事项（上限 200 条）')
      const row = { ...item, id: randomUUID(), status: 'waiting', updated: now }
      if (sourceMessageId) row.sourceMessageId = sourceMessageId
      if (publicAction(item.kind)) {
        row.login = this.login()
        row.identity = this.identity()
        if (!row.login || sameUser(row.login, item.peer)) throw new Error('GitHub login required; choose another person')
        row.status = 'approval'
        row.preview = preview(item)
      }
      rows.push(row)
      return row
    })
  }

  act(id, action) {
    return this.#run(rows => {
      const r = rows.find(r => r.id === id)
      if (!r) throw new Error('unknown follow-up')
      const now = this.now()
      if (r.status === 'posting') throw new Error('正在提交评论，请稍后再试')
      if (action === 'cancel' || action === 'done') rows.splice(rows.indexOf(r), 1)
      else if (action === 'snooze' && r.status === 'ready') r.snooze = now + HOUR
      else if (action === 'approve' && r.status === 'approval' && now < r.at) {
        if (!this.#matchesAccount(r)) throw new Error('GitHub 账号已切换，请重新登记')
        if (rows.some(x => x.kind === r.kind && x.status !== 'approval' && x.status !== 'ready' &&
          sameUser(x.repo, r.repo) && x.number === r.number && sameUser(x.peer, r.peer))) throw new Error('这条 Issue 上已有相同的跟进')
        r.status = 'waiting'
      } else throw new Error('invalid follow-up action or expired approval')
      r.updated = now
      return { ok: true }
    })
  }

  async tick() {
    if (this.#disposed) return
    const jobs = await this.#run(rows => {
      const now = this.now(), jobs = []
      for (const r of rows) {
        if (this.#checking.has(r.id) || r.status === 'ready') continue
        if (r.status === 'posting') ready(r, 'failed', now) // interrupted POST: never retry blindly
        else if (r.status === 'approval') {
          if (now >= r.at) ready(r, 'expired', now)
        } else if (r.kind === 'remind') {
          if (now >= r.at) ready(r, 'due', now)
        } else if ((r.kind === 'share' || teamNote(r.kind)) && now >= r.at) ready(r, 'expired', now)
        else if (r.kind === 'ask' && r.status === 'waiting' && now >= r.at + HOUR) ready(r, 'expired', now)
        else if (!(r.next > now) && (r.kind !== 'ask' || now >= r.at)) jobs.push(r)
      }
      // Time-limited sends first, then the oldest overdue read, including never-checked rows.
      const send = r => r.status === 'waiting' && (r.kind === 'ask' || teamNote(r.kind))
      return jobs.sort((a, b) => Number(send(b)) - Number(send(a)) || (a.next || 0) - (b.next || 0)).slice(0, 5)
    })
    await Promise.all(jobs.map(async r => {
      if (this.#disposed || this.#checking.has(r.id)) return
      this.#checking.add(r.id)
      try {
        await this.#check(r)
      } finally { this.#checking.delete(r.id) }
    }))
  }

  async #check(r) {
    const { repo, number } = r
    let pull, detail, affected = null
    try {
      if (r.kind === 'merge') {
        pull = await this.checkPull(repo, number)
        if (pull === 'merged' && r.paths) {
          const files = await this.files(repo, number)
          affected = files.filter(f => r.paths.some(p => p.endsWith('/') ? f.startsWith(p) : f === p))
        }
      } else if (this.#matchesAccount(r)) {
        detail = await this.readThread({ repo, number, since: r.updated, comments: r.kind === 'share' || r.status === 'sent' })
      }
    } catch { /* retry reads, never an ambiguous write */ }
    if (this.#disposed) return
    const publish = await this.#run(rows => {
      const row = rows.find(x => x.id === r.id && x.status === r.status)
      if (!row) return false // revoked while reading
      const now = this.now()
      row.next = now + (r.kind === 'merge' ? POLL : 120000)
      if (r.kind === 'merge') {
        if (pull === 'merged' && r.paths) {
          row.affected = affected?.slice(0, 20) ?? null
          row.affectedCount = affected?.length ?? null
        }
        if (pull === 'merged' || pull === 'closed') ready(row, pull, now)
        else row.reason = pull === 'open' ? 'open' : 'unavailable'
        return false
      }
      if (this.login() && !this.#matchesAccount(row)) { ready(row, 'account', now); return false }
      if (!detail?.thread || !Array.isArray(detail.comments) || !['open', 'closed'].includes(detail.thread.state) ||
          (detail.thread.number != null && String(detail.thread.number) !== number)) {
        row.reason = 'unavailable'; return false
      }
      row.reason = ''
      const comments = detail.comments.filter(c => sameUser(c.author, r.peer) && Number.isSafeInteger(c.id) && c.id > 0)
      if (r.status === 'sent') {
        const deadline = r.updated + 24 * HOUR
        const reply = comments.find(c => c.replyTo === r.commentId && c.id > r.commentId &&
          Date.parse(c.createdAt) >= Math.floor(r.updated / 1000) * 1000 && Date.parse(c.createdAt) <= deadline)
        if (reply) {
          row.answer = reply.body.slice(0, 1000)
          row.replyId = reply.id
          ready(row, 'answered', now)
        } else if (now >= deadline) ready(row, 'timeout', now)
        return false
      }
      if (detail.thread.state !== 'open') { ready(row, 'issueClosed', now); return false }
      if (now >= r.at + (r.kind === 'ask' ? HOUR : 0)) { ready(row, 'expired', now); return false }
      if (r.kind === 'share') {
        const request = comments.find(c => c.agent && !c.replyTo && Date.parse(c.createdAt) > r.updated &&
          c.body.toLowerCase() === question(r.login).toLowerCase())
        if (!request) return false
        row.requestId = request.id
      }
      // Persist the claim first. A crash between POST and receipt cannot send twice.
      row.status = 'posting'
      return { repo, number, body: r.preview, agent: true, replyTo: row.requestId }
    })
    if (!publish || this.#disposed) return
    let comment
    try {
      if (this.#matchesAccount(r) && this.now() < r.at + (r.kind === 'ask' ? HOUR : 0)) ({ comment } = await this.post(publish))
    } catch { /* the server may have received it */ }
    if (this.#disposed) return
    await this.#run(rows => {
      const row = rows.find(x => x.id === r.id)
      if (!row) return
      if (!Number.isSafeInteger(comment?.id) || comment.id <= 0 || !sameUser(comment.author, r.login)) {
        ready(row, 'failed', this.now()); return
      }
      row.commentId = comment.id
      row.updated = this.now()
      if (r.kind === 'ask') row.status = 'sent'
      else ready(row, teamNote(r.kind) ? 'published' : 'shared', row.updated)
    })
  }
}
