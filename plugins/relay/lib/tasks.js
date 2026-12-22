/**
 * Shared Task: an issue in the project's tracker that carries the `relay-task`
 * label and a small JSON block in its body. The issue IS the task — title and
 * state stay native (state closed = done, owner = assignee), the block holds
 * what GitHub has no field for: executor (which Agent), dependencies, the
 * acceptance condition and the deliverable.
 *
 * The block is an HTML comment, so it never shows on GitHub:
 *
 *   <!-- relay-task {"owner":"chen","executor":"chen-agent","status":"in_progress",
 *                    "deps":["acme/api#12"],"acceptance":"...","deliverable":"acme/frontend#42"} -->
 */

export const TASK_LABEL = 'relay-task'
export const TASK_STATUSES = ['todo', 'in_progress', 'waiting', 'done']
/** Default claim lease: a day — short enough to release abandoned work, long enough for a real session. */
export const DEFAULT_TASK_LEASE_MS = 24 * 60 * 60 * 1000
const MARKER_RE = /<!--\s*relay-task(?::v1)?\s+(\{[\s\S]*?\})\s*-->\s*/m
const BRIEF_RE = /<!--\s*relay-handoff\s*-->[\s\S]*?<!--\s*\/relay-handoff\s*-->\s*/m
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const DEP_RE = /^(?:(?:github|gitee):)?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[A-Za-z0-9_-]{1,40}$/
const validRepoSlug = (s) => {
  const parts = String(s ?? '').split('/')
  return parts.length === 2 && parts.every((p) => /^[A-Za-z0-9_.-]+$/.test(p) && p !== '.' && p !== '..')
}

/**
 * Normalise a parent reference: `owner/name#12` (optionally provider-prefixed)
 * or, within the task's own repo, `#12` / `12`. Returns null for an empty
 * value (meaning "no parent" / unlink). Pure, so callers can validate before
 * creating anything.
 */
export function normalizeTaskParent(ref, defaultRepo = '') {
  const raw = String(ref ?? '').trim()
  if (!raw) return null
  const full = /^((?:github|gitee):)?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([A-Za-z0-9_-]{1,40})$/i.exec(raw)
  if (full) {
    const repo = (full[1] ? full[1].toLowerCase() : '') + full[2]
    if (!validRepoSlug(full[2])) throw new Error('invalid parent reference: ' + raw)
    return { repo, number: String(full[3]), ref: `${repo}#${full[3]}` }
  }
  if (/^#?[A-Za-z0-9_-]{1,40}$/.test(raw)) {
    const repo = String(defaultRepo ?? '').trim()
    if (!repo) throw new Error('parent repository is required')
    if (!validRepoSlug(repo.replace(/^(?:github|gitee):/i, ''))) throw new Error('invalid parent reference: ' + raw)
    const num = raw.replace(/^#/, '')
    return { repo, number: num, ref: `${repo}#${num}` }
  }
  throw new Error('invalid parent reference: ' + raw)
}

/** The JSON block of a task body, or null when the body carries none / a broken one. */
export function parseTaskMeta(body) {
  const m = MARKER_RE.exec(String(body ?? ''))
  if (!m) return null
  try {
    const v = JSON.parse(m[1])
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null
  } catch { return null }
}

/**
 * A short, human-readable handoff block. The JSON marker carries state for
 * Relay; a GitHub-only reader still needs to see what counts as finished.
 */
function taskBrief(meta = {}) {
  const rows = []
  const clean = (value) => String(value ?? '').trim().replace(/<!--/g, '&lt;!--')
  if (clean(meta.acceptance)) rows.push('- 验收：' + clean(meta.acceptance))
  if (clean(meta.deliverable)) rows.push('- 交付：' + clean(meta.deliverable))
  if (!rows.length) return ''
  return '<!-- relay-handoff -->\n**交接条件**\n\n' + rows.join('\n') + '\n<!-- /relay-handoff -->'
}

/** Body text with the task block and visible handoff fields set to `meta`. */
export function withTaskMarker(body, meta) {
  const text = String(body ?? '').replace(MARKER_RE, '').replace(BRIEF_RE, '').trimEnd()
  const brief = taskBrief(meta)
  const marker = '<!-- relay-task ' + JSON.stringify(meta ?? {}) + ' -->'
  return [text, brief, marker].filter(Boolean).join('\n\n')
}

/** Turn a discussion comment into the visible starting point of a task. */
export function taskBodyFromSource(source) {
  if (!source || typeof source !== 'object') return ''
  const author = String(source.author ?? '').trim()
  const url = String(source.url ?? '').trim()
  const commentId = source.id == null || source.id === '' ? '' : String(source.id)
  const where = url
    ? `[原评论${commentId ? ' #' + commentId : ''}](${url})`
    : (commentId ? `原评论 #${commentId}` : '')
  const who = author ? `@${author}` : ''
  const from = [who ? '来自 ' + who : '', where].filter(Boolean).join(' · ')
  const quote = String(source.body ?? '').trim()
    .split(/\r?\n/)
    .map((line) => '> ' + line.replace(/<!--/g, '&lt;!--'))
    .join('\n')
  return ['**从哪里接着做**', from, quote].filter(Boolean).join('\n\n')
}

/** Keep only well-formed fields; unknown keys are dropped. */
export function cleanTaskMeta(input = {}) {
  const out = {}
  for (const k of ['owner', 'executor', 'handoffTo']) {
    if (typeof input[k] === 'string' && input[k].trim()) {
      const v = input[k].trim()
      if (!LOGIN_RE.test(v)) throw new Error(`invalid ${k}: ${v}`)
      out[k] = v
    }
  }
  if (input.status !== undefined) {
    if (!TASK_STATUSES.includes(input.status)) throw new Error('invalid task status: ' + input.status)
    out.status = input.status
  }
  // Lease timestamps (ms epoch). 0 / empty means "no claim".
  for (const k of ['claimedAt', 'leaseUntil']) {
    if (input[k] !== undefined) {
      const n = Number(input[k])
      if (!Number.isFinite(n) || n < 0) throw new Error(`invalid ${k}: ${input[k]}`)
      if (n > 0) out[k] = Math.trunc(n)
    }
  }
  if (input.deps !== undefined) {
    const deps = Array.isArray(input.deps) ? [...new Set(input.deps.map((d) => String(d).trim()).filter(Boolean))] : []
    if (deps.length > 20) throw new Error('too many dependencies (max 20)')
    for (const d of deps) if (!DEP_RE.test(d) || !validRepoSlug(d.replace(/^(?:github|gitee):/i, '').split('#')[0])) throw new Error('invalid dependency: ' + d)
    out.deps = deps
  }
  for (const [k, limit] of [['acceptance', 2000], ['deliverable', 500]]) {
    if (typeof input[k] === 'string') {
      const v = input[k].trim()
      if (v.length > limit) throw new Error(`${k} is too long (max ${limit})`)
      if (v) out[k] = v
    }
  }
  if (input.handoffAt !== undefined && Number.isFinite(Number(input.handoffAt))) out.handoffAt = Number(input.handoffAt)
  return out
}

/** One task from a thread-shaped issue (works on GitHub and Gitee thread objects). */
const labelNames = (labels) => (Array.isArray(labels) ? labels : []).map((l) => String(typeof l === 'string' ? l : (l?.name ?? '')))

export function taskFromIssue({ repo, number, title, state, body, labels = [], assignees = [], url = '' }) {
  if (!labelNames(labels).includes(TASK_LABEL)) return null
  const meta = parseTaskMeta(body) ?? {}
  const owner = meta.owner || (Array.isArray(assignees) && assignees.length ? String(assignees[0]) : '')
  const closed = state === 'closed'
  return {
    id: `${repo}#${number}`,
    repo,
    number: String(number),
    title: String(title ?? ''),
    state: String(state ?? 'open'),
    url: String(url ?? ''),
    owner,
    executor: meta.executor || '',
    status: closed ? 'done' : (meta.status && meta.status !== 'done' ? meta.status : 'todo'),
    deps: Array.isArray(meta.deps) ? meta.deps : [],
    acceptance: meta.acceptance || '',
    deliverable: meta.deliverable || '',
    handoffTo: meta.handoffTo || '',
    claimedAt: Number(meta.claimedAt) > 0 ? Number(meta.claimedAt) : 0,
    leaseUntil: Number(meta.leaseUntil) > 0 ? Number(meta.leaseUntil) : 0,
    leaseExpired: false,
    // Hierarchy is GitHub's native sub-issue relation, not part of the JSON
    // block: list() fills these from taskHierarchy(); elsewhere they stay empty.
    parent: '',
    subIssues: { total: 0, completed: 0 },
  }
}

/** Tasks whose dependencies are not all done — the blocked list for the digest. */
export function blockedTasks(tasks, isDone) {
  return tasks.filter((t) => t.status !== 'done' && Array.isArray(t.deps) && t.deps.some((d) => !isDone(d)))
}

/**
 * Task operations on a ProviderRouter. Every write goes straight to the
 * tracker (no local copy): the issue is the shared truth, the local machine
 * only caches what it just read.
 */
export class Tasks {
  constructor({ router, projects, repos = [], leaseMs = DEFAULT_TASK_LEASE_MS, now = Date.now }) {
    this.router = router
    this.projects = projects
    this.repos = repos
    const ms = Number(leaseMs)
    this.leaseMs = Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_TASK_LEASE_MS
    this.now = typeof now === 'function' ? now : Date.now
  }

  /** Repos to scan: a project's repos, or the project of one repo, or the repo alone. */
  #repos({ repo, project } = {}) {
    if (project) return this.projects?.reposOf(project) ?? []
    if (repo) return this.projects?.scope(repo) ?? [repo]
    const fromProjects = this.projects?.list().flatMap((p) => p.repos) ?? []
    // No project and no repo: the configured repositories (and chatRepo) are
    // the workspace; without this a plain single-repo setup would list nothing.
    return [...new Set([...fromProjects, ...this.repos])].filter(Boolean)
  }

  /** List task issues; `includeDone` keeps closed ones (default true). */
  async list({ repo, project, repos, includeDone = true, status } = {}) {
    const out = []
    const now = this.now()
    let attempted = 0
    const failures = []
    // A DSH workspace supplies its exact checkouts. Even [] is an explicit scope.
    for (const r of repos ?? this.#repos({ repo, project })) {
      attempted++
      let threads = []
      try { threads = await this.router.listThreads(r, { state: 'all', perPage: 100 }) } catch (err) { failures.push(`${r}: ${String(err?.message ?? err)}`); continue }
      // Parent links and progress come from GitHub's sub-issue API. Providers
      // without it (Gitee, or a failed lookup) simply stay flat.
      let hierarchy = null
      if (typeof this.router.taskHierarchy === 'function') {
        try { hierarchy = await this.router.taskHierarchy(r) } catch { hierarchy = null }
      }
      for (const t of Array.isArray(threads) ? threads : []) {
        const task = taskFromIssue({ ...t, repo: r })
        if (!task) continue
        const rel = hierarchy && hierarchy[String(task.number)]
        if (rel) {
          task.parent = rel.parent && rel.parent.repo && rel.parent.number != null
            ? `${rel.parent.repo}#${rel.parent.number}` : ''
          task.subIssues = { total: Number(rel.total) || 0, completed: Number(rel.completed) || 0 }
        }
        task.leaseExpired = Boolean(task.owner && task.leaseUntil > 0 && task.leaseUntil <= now)
        if (!includeDone && task.status === 'done') continue
        if (status && task.status !== status) continue
        out.push(task)
      }
    }
    if (attempted > 0 && failures.length === attempted) {
      throw new Error('could not list tasks: ' + failures.join('; '))
    }
    return out
  }

  async #read(repo, number) {
    const t = await this.router.getThread(repo, number)
    const task = taskFromIssue({ ...t, repo })
    if (!task) throw new Error(`${repo}#${number} is not a relay task`)
    return { task, thread: t }
  }

  async #write(repo, number, thread, meta) {
    if (this.router.ensureLabel) await this.router.ensureLabel(repo, TASK_LABEL)
    const body = withTaskMarker(thread.body, meta)
    await this.router.updateIssue(repo, number, { body })
    return taskFromIssue({ ...thread, repo, body, labels: [...new Set([...(thread.labels || []), TASK_LABEL])] })
  }

  async create({ repo, title, body = '', owner = '', executor = '', deps = [], acceptance = '', deliverable = '', parent = '' } = {}) {
    if (!repo) throw new Error('repo is required')
    if (typeof title !== 'string' || !title.trim()) throw new Error('title is required')
    const meta = cleanTaskMeta({ owner, executor, deps, acceptance, deliverable, status: 'todo' })
    const parentRef = normalizeTaskParent(parent, repo)
    // Refuse before creating anything when the hierarchy cannot be linked.
    if (parentRef) {
      if (typeof this.router.addSubIssue !== 'function') throw new Error('this provider does not support sub-issues (GitHub only)')
      if (typeof this.router.providerOf === 'function'
        && (this.router.providerOf(parentRef.repo) !== 'github' || this.router.providerOf(repo) !== 'github')) {
        throw new Error('sub-issues are only supported on GitHub')
      }
    }
    if (this.router.ensureLabel) await this.router.ensureLabel(repo, TASK_LABEL)
    const issue = await this.router.createIssue(repo, title.trim(), withTaskMarker(body, meta), [TASK_LABEL])
    const n = issue.number
    if (owner) await this.router.setAssignees(repo, n, [owner])
    const task = taskFromIssue({ ...issue, repo, body: withTaskMarker(body, meta), labels: [...new Set([...(issue.labels || []), TASK_LABEL])], assignees: owner ? [owner] : (issue.assignees || []) })
    if (!parentRef) return task
    await this.router.addSubIssue(parentRef.repo, parentRef.number, repo, String(n))
    return { ...task, parent: parentRef.ref }
  }

  /**
   * Put this task under a parent issue (native GitHub sub-issue), or unlink it
   * when `parent` is empty. `parent` may be `owner/name#12` or `#12` in the
   * same repo. Existing issues can be grouped this way without re-creating them.
   */
  async setParent(repo, number, parent) {
    const { task } = await this.#read(repo, number)
    const raw = String(parent ?? '').trim()
    if (!raw) {
      let hierarchy = null
      if (typeof this.router.taskHierarchy === 'function') {
        try { hierarchy = await this.router.taskHierarchy(repo) } catch { hierarchy = null }
      }
      const rel = hierarchy && hierarchy[String(task.number)]
      if (!rel || !rel.parent) return { ...task, parent: '' }
      if (typeof this.router.removeSubIssue !== 'function') throw new Error('this provider does not support sub-issues (GitHub only)')
      await this.router.removeSubIssue(rel.parent.repo, rel.parent.number, repo, task.number)
      return { ...task, parent: '' }
    }
    const p = normalizeTaskParent(raw, repo)
    if (p.repo === repo && String(p.number) === String(task.number)) throw new Error('a task cannot be its own parent')
    if (typeof this.router.addSubIssue !== 'function') throw new Error('this provider does not support sub-issues (GitHub only)')
    if (typeof this.router.providerOf === 'function'
      && (this.router.providerOf(p.repo) !== 'github' || this.router.providerOf(repo) !== 'github')) {
      throw new Error('sub-issues are only supported on GitHub')
    }
    await this.router.addSubIssue(p.repo, p.number, repo, task.number)
    return { ...task, parent: p.ref }
  }

  async update(repo, number, patch = {}) {
    const { thread } = await this.#read(repo, number)
    const meta = cleanTaskMeta({ ...parseTaskMeta(thread.body), ...patch })
    return this.#write(repo, number, thread, meta)
  }

  /**
   * Claim the task: owner + executor + in_progress plus a short lease.
   * A live claim held by someone else is refused; an expired one may be
   * taken over; the current owner claiming again renews the lease.
   */
  async claim(repo, number, login) {
    if (!LOGIN_RE.test(String(login ?? ''))) throw new Error('login is required to claim a task')
    this.router.invalidateThread?.(repo, number)
    const { task, thread } = await this.#read(repo, number)
    if (task.status === 'done') throw new Error('a done task cannot be claimed')
    const now = this.now()
    const holder = String(task.owner || '').toLowerCase()
    const isOwner = holder === String(login).toLowerCase()
    if (holder && !isOwner && Number(task.leaseUntil) > now) {
      throw new Error(`任务已被 @${task.owner} 认领，租期至 ${new Date(task.leaseUntil).toISOString()}（到期未续会自动释放）`)
    }
    const meta = cleanTaskMeta({
      ...parseTaskMeta(thread.body),
      owner: login, executor: login, status: 'in_progress', handoffTo: '', handoffAt: undefined,
      claimedAt: isOwner && Number(task.leaseUntil) > now && task.claimedAt ? task.claimedAt : now,
      leaseUntil: now + this.leaseMs,
    })
    await this.router.setAssignees(repo, number, [login])
    return this.#write(repo, number, { ...thread, assignees: [login] }, meta)
  }

  /** Extend the owner's lease by another leaseMs; only the current owner can do it. */
  async renew(repo, number, login) {
    if (!LOGIN_RE.test(String(login ?? ''))) throw new Error('login is required')
    this.router.invalidateThread?.(repo, number)
    const { task, thread } = await this.#read(repo, number)
    if (task.status === 'done') throw new Error('a done task cannot be renewed')
    if (!task.owner) throw new Error('task is not claimed')
    if (String(task.owner).toLowerCase() !== String(login).toLowerCase()) {
      throw new Error(`任务由 @${task.owner} 认领，只有负责人可以续期`)
    }
    const now = this.now()
    if (Number(task.leaseUntil) > 0 && Number(task.leaseUntil) <= now) throw new Error('认领已过期，请重新认领')
    const meta = cleanTaskMeta({ ...parseTaskMeta(thread.body), claimedAt: task.claimedAt || now, leaseUntil: now + this.leaseMs })
    return this.#write(repo, number, thread, meta)
  }

  /** Give the claim back (owner only): owner/executor cleared, back to todo, assignee removed. */
  async release(repo, number, login) {
    if (!LOGIN_RE.test(String(login ?? ''))) throw new Error('login is required')
    this.router.invalidateThread?.(repo, number)
    const { task, thread } = await this.#read(repo, number)
    if (!task.owner) throw new Error('task is not claimed')
    if (String(task.owner).toLowerCase() !== String(login).toLowerCase()) {
      throw new Error(`任务由 @${task.owner} 认领，只有负责人可以释放`)
    }
    return this.#releaseClaim(repo, number, thread, task)
  }

  async #releaseClaim(repo, number, thread, task) {
    const nextThread = { ...thread, assignees: [] }
    if (this.router.setAssignees) await this.router.setAssignees(repo, number, [])
    const meta = cleanTaskMeta({
      ...parseTaskMeta(thread.body),
      owner: '', executor: '', status: task.status === 'done' ? 'done' : 'todo',
      claimedAt: 0, leaseUntil: 0, handoffTo: '', handoffAt: undefined,
    })
    return this.#write(repo, number, nextThread, meta)
  }

  /**
   * Auto-release every claim whose short lease ran out (no activity/renewal
   * within leaseMs). Returns the released tasks with `previousOwner` so the
   * Host can leave a visible note in the thread. Fresh / done claims stay.
   */
  async releaseExpired() {
    const now = this.now()
    let listed = []
    try { listed = await this.list({}) } catch { return [] }
    const released = []
    for (const t of listed) {
      if (!t.owner || t.status === 'done') continue
      if (!(Number(t.leaseUntil) > 0) || Number(t.leaseUntil) > now) continue
      try {
        this.router.invalidateThread?.(t.repo, t.number)
        const { task, thread } = await this.#read(t.repo, t.number)
        if (!task.owner || task.status === 'done') continue
        if (!(Number(task.leaseUntil) > 0) || Number(task.leaseUntil) > now) continue
        const previousOwner = task.owner
        const out = await this.#releaseClaim(t.repo, t.number, thread, task)
        released.push({ ...out, previousOwner })
      } catch { /* retry on the next sweep */ }
    }
    return released
  }

  /** Ask another member to take the task; the owner only changes when they accept. */
  async requestHandoff(repo, number, to) {
    if (!LOGIN_RE.test(String(to ?? ''))) throw new Error('handoff target login is required')
    const { task, thread } = await this.#read(repo, number)
    if (task.owner && task.owner.toLowerCase() === to.toLowerCase()) throw new Error('handoff target already owns the task')
    const meta = cleanTaskMeta({ ...parseTaskMeta(thread.body), owner: task.owner, handoffTo: to, handoffAt: Date.now() })
    return this.#write(repo, number, thread, meta)
  }

  /** The target accepts: only then does the owner change. */
  async acceptHandoff(repo, number, login) {
    this.router.invalidateThread?.(repo, number)
    const { thread } = await this.#read(repo, number)
    const meta = parseTaskMeta(thread.body) ?? {}
    if (!meta.handoffTo || String(meta.handoffTo).toLowerCase() !== String(login ?? '').toLowerCase()) {
      throw new Error(`no handoff of ${repo}#${number} is waiting for ${login || 'you'}`)
    }
    await this.router.setAssignees(repo, number, [login])
    const now = this.now()
    // Taking over is also a (short) claim: it expires unless the new owner renews.
    const next = cleanTaskMeta({ ...meta, owner: login, executor: meta.executor || login, handoffTo: '', handoffAt: undefined, claimedAt: now, leaseUntil: now + this.leaseMs })
    delete next.handoffAt
    return this.#write(repo, number, { ...thread, assignees: [login] }, next)
  }
}
