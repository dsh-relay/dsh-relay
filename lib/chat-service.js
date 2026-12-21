/**
 * Chat service: the single business implementation used by both the panel's
 * HTTP routes and the agent tools. One operation, two callers — no duplicate
 * logic on either side.
 */
import { normalizeRepo, normalizeIssueNumber } from './github.js'
import {
  PROJECT_DOC_LABEL,
  PROJECT_DOC_TITLE,
  advanceChannelDocument,
  isProjectDocumentThread,
  normalizeChannelDocumentHash,
  normalizeChannelDocumentRevision,
  parseChannelDocument,
  publicChannelDocument,
  renderChannelDocument,
  stripLegacyChannelDocument,
  stripLegacyDocProposalComment,
  validateChannelDocumentBody,
} from './channel-doc.js'

/** GitHub issue comments are capped at 65536 characters; stay well below it. */
export const MAX_COMMENT_CHARS = 60_000

/** Sniff a raster image's real content type from its magic bytes ('' when unsupported). */
export function sniffImageType(bytes) {
  const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? [])
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'image/png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length >= 6) {
    const head = b.subarray(0, 6).toString('ascii')
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif'
  }
  if (b.length >= 12 && b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return 'image/bmp'
  return ''
}

/** Public summary of a thread (no body — use getThread for that). */
export function threadSummary(t) {
  return {
    number: t.number,
    title: t.title,
    state: t.state,
    isPull: t.isPull,
    author: t.author,
    updatedAt: t.updatedAt,
    comments: t.comments,
    url: t.url,
    assignees: Array.isArray(t.assignees) ? t.assignees : [],
    labels: Array.isArray(t.labels) ? t.labels : [],
  }
}

const REPLY_MARKER_RE = /\n*<!--\s*dsh-reply-to:(\d+)\s*-->\s*$/
const AGENT_MARKER_RE = /^\s*<!--\s*dsh-agent\s*-->\r?\n?/
// A leading "@login " (optionally followed by more text on the same line).
// Only ever applied to replies — see parseReplyMarker.
const LEADING_MENTION_RE = /^@[A-Za-z0-9][A-Za-z0-9_.-]*[ \t]+/
const plainTopic = (body) => stripLegacyChannelDocument(body).replace(/\s+/g, ' ').trim().slice(0, 140)

/**
 * Slack-like threads are emulated on flat issue comments: a reply appends a
 * hidden HTML comment with the parent's comment id. Reading strips it and
 * exposes `replyTo` so the panel can render the thread tree.
 *
 * A reply also starts with "@author " so GitHub notifies the person being
 * answered (a hidden comment never triggers a notification). The panel shows
 * "回复 @author" from the tree, so reading drops that leading mention — but
 * only on replies: a leading mention on a plain comment is the user's own.
 */
export function parseReplyMarker(comment) {
  const original = String(comment?.body ?? '')
  let body = original
  let changed = false
  const out = { ...comment }
  if (AGENT_MARKER_RE.test(body)) {
    body = body.replace(AGENT_MARKER_RE, '')
    out.agent = true
    changed = true
  }
  const m = REPLY_MARKER_RE.exec(body)
  if (m) {
    body = body.replace(REPLY_MARKER_RE, '')
    out.replyTo = Number(m[1])
    if (LEADING_MENTION_RE.test(body)) body = body.replace(LEADING_MENTION_RE, '')
    changed = true
  }
  if (changed) out.body = body
  return changed ? out : comment
}

function withReplyMarker(body, replyTo, agent) {
  let out = body
  if (agent) out = '<!-- dsh-agent -->\n' + out
  if (replyTo === undefined || replyTo === null || replyTo === '') return out
  const id = String(replyTo).trim()
  if (!/^\d+$/.test(id)) throw new Error('replyTo must be a comment id')
  return out + '\n\n<!-- dsh-reply-to:' + id + ' -->'
}

export class ChatService {
  #github
  #repos
  #chatRepo
  #channelLabel
  #viewers = new Map()
  #docLocks = new Map()

  constructor({ github, config = {} }) {
    this.#github = github
    this.#repos = [...(config.repos ?? [])]
    this.#chatRepo = String(config.chatRepo ?? '').trim()
    this.#channelLabel = String(config.channelLabel ?? 'channel').trim() || 'channel'
  }

  /** The routed client (exposes cache invalidation to the Host). */
  get router() { return this.#github }

  /** Repository facts (privacy, web URL, viewer write permission); falls back to chatRepo. */
  async invitations() {
    const out = { repository: [], organization: [], error: '' }
    try { out.repository = await this.#github.listRepositoryInvitations() }
    catch (e) { out.error = String((e && e.message) || e) }
    try { out.organization = await this.#github.listOrganizationInvitations() }
    catch (e) { if (!out.error) out.error = String((e && e.message) || e) }
    return out
  }
  acceptRepositoryInvitation(id) { return this.#github.acceptRepositoryInvitation(id) }
  acceptOrganizationInvitation(org) { return this.#github.acceptOrganizationInvitation(org) }
  declineRepositoryInvitation(id) { return this.#github.declineRepositoryInvitation(id) }

  async repoInfo({ repo } = {}) {
    // The panel asks about "the repo I am looking at"; without an explicit one
    // that is the channel workspace, then the single configured repo.
    const r = repo ? this.#ref(repo) : (this.#chatRepo || this.#resolveRepo(undefined))
    return this.#github.repoInfo(r)
  }

  async listContributors({ repo } = {}) {
    const r = repo ? this.#ref(repo) : (this.#chatRepo || this.#resolveRepo(undefined))
    const contributors = await this.#github.listContributors(r)
    return { repo: r, contributors }
  }

  /**
    * Repositories the signed-in accounts can act on, for the first-run picker.
    * Each entry carries the `ref` to put in config.repos (Gitee gets its
    * `gitee:` prefix so later calls route correctly) and whether it is
    * already configured.
    */
  async repoChoices({ limit = 30, q = '' } = {}) {
    const configured = new Set(this.#repos)
    const out = []
    for (const p of ['github', 'gitee']) {
      let list = []
      try { list = q ? await this.#github.searchRepos(p, q) : await this.#github.listRepos(p, { limit }) } catch { /* provider not connected or unavailable */ }
      for (const r of list) {
        if (!r.name) continue
        const def = this.#github.defaultProvider || 'github'
        const ref = p === def ? r.name : `${p}:${r.name}`
        out.push({ ...r, provider: p, ref, configured: configured.has(ref) || configured.has(r.name) })
      }
    }
    // Most recently pushed first across providers; undated entries sink.
    out.sort((a, b) => (Date.parse(b.pushedAt) || 0) - (Date.parse(a.pushedAt) || 0))
    return out
  }

  /** Normalize a repo reference; keeps a `github:` / `gitee:` prefix when given. */
  #ref(repo) {
    const s = String(repo ?? '').trim()
    const m = /^(github|gitee):(.+)$/i.exec(s)
    if (m) return m[1].toLowerCase() + ':' + normalizeRepo(m[2])
    return normalizeRepo(s)
  }

  /** Configured repository slugs (owner/name, optionally provider-prefixed). */
  repos() {
    return [...this.#repos]
  }

  /** The dedicated chat workspace repo, if configured. */
  chatRepo() {
    return this.#chatRepo
  }

  /** Label marking channel issues in the chat repo. */
  channelLabel() {
    return this.#channelLabel
  }

  /**
   * Resolve the repo argument. `repos` is the default/pick list, not an
   * allow-list: any `owner/name` the signed-in token can read may be used, so
   * a project's git remote can be followed without editing the config first.
   */
  #resolveRepo(repo) {
    const list = this.#repos
    if (repo) return this.#ref(repo)
    if (list.length === 1) return list[0]
    throw new Error(`repo is required (configured repositories: ${list.join(', ') || 'none'})`)
  }

  /** The authenticated viewer (optionally for a named provider). */
  async viewer({ provider } = {}) {
    return this.#github.viewer(provider)
  }

  /** Cached viewer lookup for the provider owning `repo` (used by reaction toggles). */
  async #viewerFor(repo) {
    const key = typeof this.#github.providerOf === 'function' ? this.#github.providerOf(repo) : 'default'
    if (!this.#viewers.has(key)) {
      this.#viewers.set(key, Promise.resolve(this.#github.viewer(key === 'default' ? undefined : key)))
    }
    try {
      return await this.#viewers.get(key)
    } catch (err) {
      this.#viewers.delete(key)
      throw err
    }
  }

  /** Threads of a repo (issues and PRs), newest activity first. */
  async listThreads({ repo, state = 'all' } = {}) {
    const r = this.#resolveRepo(repo)
    const threads = await this.#github.listThreads(r, { state })
    return { repo: r, threads: threads.map(threadSummary) }
  }

  /** One thread with its conversation comments. */
  async getThread({ repo, number } = {}) {
    const r = this.#resolveRepo(repo)
    const n = normalizeIssueNumber(number)
    // Two independent upstream calls: run them together. Serialised they cost
    // ~1.5s per thread open; in parallel ~0.8s (one round-trip each).
    const [thread, page] = await Promise.all([
      this.#github.getThread(r, n),
      typeof this.#github.listCommentsPage === 'function'
        ? this.#github.listCommentsPage(r, n)
        : this.#github.listComments(r, n).then((comments) => ({ comments, page: 1, hasEarlier: false })),
    ])
    const rawComments = page.comments || []
    const doc = this.#isProjectDocument(thread) ? parseChannelDocument(thread.body, thread) : null
    const cleanThread = doc
      ? { ...thread, body: doc.body }
      : this.#isChannel(thread) ? { ...thread, body: stripLegacyChannelDocument(thread.body) } : thread
    const comments = rawComments.map((comment) => stripLegacyDocProposalComment(parseReplyMarker(comment)))
      // Chat order: oldest at the top, newest at the bottom (top → down).
      .sort((a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0))
    return {
      repo: r,
      number: n,
      thread: cleanThread,
      ...(doc ? { channelDocument: publicChannelDocument(doc) } : {}),
      comments,
      commentsPage: page.page || 1,
      hasEarlier: Boolean(page.hasEarlier),
    }
  }

  #isChannel(thread) {
    return Array.isArray(thread?.labels) && thread.labels.includes(this.#channelLabel)
  }

  #isProjectDocument(thread) {
    return isProjectDocumentThread(thread, this.#channelLabel)
  }

  #withDocLock(repo, number, fn) {
    const key = `${repo}#${number}`
    const previous = this.#docLocks.get(key) || Promise.resolve()
    const run = previous.catch(() => {}).then(fn)
    this.#docLocks.set(key, run)
    return run.finally(() => {
      if (this.#docLocks.get(key) === run) this.#docLocks.delete(key)
    })
  }

  /** Load one earlier page of comments (the page number comes from hasEarlier/commentsPage). */
  async listOlderComments({ repo, number, page } = {}) {
    const r = this.#resolveRepo(repo)
    const n = normalizeIssueNumber(number)
    const p = Number(page)
    if (!Number.isInteger(p) || p < 1) throw new Error('page must be a positive integer')
    if (typeof this.#github.listCommentsPage !== 'function') throw new Error('earlier comments are not supported by this provider')
    const out = await this.#github.listCommentsPage(r, n, { page: p })
    return {
      repo: r, number: n, page: out.page || p, hasEarlier: Boolean(out.hasEarlier),
      comments: (out.comments || []).map((comment) => stripLegacyDocProposalComment(parseReplyMarker(comment)))
        .sort((a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0)),
    }
  }
  /** The PR intent card: says what it does + whether it can land; no diff text. */
  async pullRequest({ repo, number } = {}) {
    const r = repo ? this.#ref(repo) : this.#chatRepo
    if (!r) throw new Error('chatRepo is not configured')
    const n = normalizeIssueNumber(number)
    const [pr, files] = await Promise.all([
      this.#github.pullRequest(r, n),
      typeof this.#github.pullRequestFiles === 'function' ? this.#github.pullRequestFiles(r, n).catch(() => []) : Promise.resolve([]),
    ])
    return { repo: r, number: n, pr, files }
  }

  /** Merge a pull request (the human's decision on the intent). */
  async mergePull({ repo, number, method } = {}) {
    const r = repo ? this.#ref(repo) : this.#chatRepo
    if (!r) throw new Error('chatRepo is not configured')
    const n = normalizeIssueNumber(number)
    const out = await this.#github.mergePull(r, n, method)
    return { repo: r, number: n, ...out }
  }


  /**
   * Read-only branch list: branches (newest commit first) with latest commit
   * info and the matching open pull request, when one exists.
   */
  async listBranches({ repo } = {}) {
    const r = this.#resolveRepo(repo)
    const [{ defaultBranch, branches }, pulls] = await Promise.all([
      this.#github.repoBranches(r),
      this.#github.listOpenPulls(r).catch(() => []),
    ])
    const byHead = new Map(pulls.map((p) => [p.head, p]))
    return {
      repo: r,
      defaultBranch,
      branches: branches.map((b) => {
        const pr = byHead.get(b.name)
        return { ...b, pr: pr ? { number: pr.number, title: pr.title, url: pr.url } : null }
      }),
    }
  }

  /**
   * Slack-like channels: issues in the chat repo carrying the channel label.
   * Each channel is a long-lived issue whose comments are its timeline.
   */
  async listChannels({ repo: repoArg } = {}) {
    const repo = repoArg ? this.#ref(repoArg) : this.#chatRepo
    if (!repo) return { repo: '', label: this.#channelLabel, channels: [] }
    const threads = await this.#github.listThreads(repo, { state: 'all', perPage: 50, labels: this.#channelLabel })
    return {
      repo,
      label: this.#channelLabel,
      channels: threads.map((t) => {
        const doc = this.#isProjectDocument(t) ? parseChannelDocument(t.body, t) : null
        return {
          ...threadSummary(t),
          topic: doc ? doc.topic : plainTopic(t.body),
          isDocument: Boolean(doc),
          ...(doc ? { documentRevision: doc.revision } : {}),
        }
      }),
    }
  }

  /** Create a new channel: an issue in the chat repo with the channel label. */
  async createChannel({ repo: repoArg, title, topic } = {}) {
    const repo = repoArg ? this.#ref(repoArg) : this.#chatRepo
    if (!repo) throw new Error('chatRepo is not configured')
    if (typeof title !== 'string' || title.trim().length === 0) {
      throw new Error('channel name must contain non-whitespace text')
    }
    if (title.trim().length > 100) throw new Error('channel name is too long (max 100 characters)')
    if (topic !== undefined && typeof topic !== 'string') throw new Error('channel topic must be a string')
    const body = topic ?? ''
    if (body.length > MAX_COMMENT_CHARS) throw new Error(`channel topic is too long (max ${MAX_COMMENT_CHARS} characters)`)
    if (typeof this.#github.ensureLabel === 'function') await this.#github.ensureLabel(repo, this.#channelLabel)
    const issue = await this.#github.createIssue(repo, title.trim(), body, [this.#channelLabel])
    // A cached list would hide the channel we just made for up to 30s.
    if (typeof this.#github.invalidateList === 'function') this.#github.invalidateList(repo)
    // The creator is subscribed to the channel they just made.
    const updated = await this.#subscribeSelf(repo, issue, true)
    return { repo, issue: threadSummary(updated) }
  }

  async #projectDocumentThreads(repo) {
    const threads = await this.#github.listThreads(repo, {
      state: 'all', perPage: 50, labels: [this.#channelLabel, PROJECT_DOC_LABEL],
    })
    return (Array.isArray(threads) ? threads : [])
      .filter((thread) => this.#isProjectDocument(thread))
      .sort((a, b) => String(a.number).localeCompare(String(b.number), undefined, { numeric: true }))
  }

  /**
   * Make sure a project has its dedicated text channel. This is idempotent:
   * when one already exists, its current document is returned and nothing is
   * written.
   */
  async ensureProjectDocument({ repo: repoArg } = {}) {
    const repo = this.#resolveRepo(repoArg)
    return this.#withDocLock(repo, 'project-document', async () => {
      if (typeof this.#github.invalidateList === 'function') this.#github.invalidateList(repo)
      const existing = await this.#projectDocumentThreads(repo)
      if (existing.length) {
        const thread = existing[0]
        const document = parseChannelDocument(thread.body, thread)
        return {
          repo,
          issue: threadSummary(thread),
          number: thread.number,
          document: publicChannelDocument(document),
          created: false,
          ...(existing.length > 1 ? { duplicateCount: existing.length } : {}),
        }
      }
      const ensureLabel = typeof this.#github.ensureLabel === 'function' ? this.#github.ensureLabel.bind(this.#github) : null
      if (ensureLabel) {
        await ensureLabel(repo, this.#channelLabel)
        await ensureLabel(repo, PROJECT_DOC_LABEL)
      }
      const me = await this.#viewerFor(repo)
      const login = String(me?.login ?? '')
      const at = new Date().toISOString()
      const initial = {
        revision: 1,
        body: '',
        updatedBy: login,
        updatedAt: at,
        updatedKind: 'human',
        history: [{ revision: 1, by: login, at, kind: 'human', summary: '创建项目文档' }],
      }
      const rendered = renderChannelDocument(initial)
      const issue = await this.#github.createIssue(
        repo, PROJECT_DOC_TITLE, rendered, [this.#channelLabel, PROJECT_DOC_LABEL],
      )
      const document = parseChannelDocument(rendered, { author: login, createdAt: at })
      return {
        repo,
        issue: threadSummary(issue),
        number: issue.number,
        document: publicChannelDocument(document),
        created: true,
      }
    })
  }

  /** Read the project's document, or one explicitly named project document. */
  async readProjectDocument({ repo: repoArg, number } = {}) {
    const repo = this.#resolveRepo(repoArg)
    let thread
    if (number !== undefined && number !== null && String(number).trim() !== '') {
      const n = normalizeIssueNumber(number)
      thread = await this.#github.getThread(repo, n)
      if (!this.#isProjectDocument(thread)) throw new Error('thread is not a project document')
    } else {
      const docs = await this.#projectDocumentThreads(repo)
      if (!docs.length) throw new Error('project document not found; create the project text channel first')
      if (docs.length > 1) throw new Error('multiple project documents found; pass number to choose one')
      thread = docs[0]
    }
    const document = parseChannelDocument(thread.body, thread)
    return {
      repo,
      number: thread.number,
      title: thread.title,
      url: thread.url,
      document: publicChannelDocument(document),
    }
  }

  /**
   * Update the whole Markdown document with an explicit base revision + hash.
   * Writes are serialized per document and never overwrite a newer version.
   */
  async updateProjectDocument({ repo: repoArg, number, baseRevision, baseHash, body, summary = '', kind = 'agent' } = {}) {
    const repo = this.#resolveRepo(repoArg)
    const n = normalizeIssueNumber(number)
    const wantedRevision = normalizeChannelDocumentRevision(baseRevision)
    const wantedHash = normalizeChannelDocumentHash(baseHash)
    if (typeof body !== 'string') throw new Error('document body must be a string')
    return this.#withDocLock(repo, n, async () => {
      if (typeof this.#github.invalidateThread === 'function') this.#github.invalidateThread(repo, n)
      const thread = await this.#github.getThread(repo, n)
      if (!this.#isProjectDocument(thread)) throw new Error('thread is not a project document')
      const doc = parseChannelDocument(thread.body, thread)
      if (wantedRevision !== doc.revision) {
        return {
          repo, number: n, updated: false, conflict: true, reason: 'stale',
          document: publicChannelDocument(doc),
        }
      }
      if (wantedHash !== doc.hash) {
        return {
          repo, number: n, updated: false, conflict: true, reason: 'changed',
          document: publicChannelDocument(doc),
        }
      }
      let nextBody
      let next
      let rendered
      try {
        nextBody = validateChannelDocumentBody(body)
        if (nextBody === doc.body) {
          return {
            repo, number: n, updated: false, conflict: false, unchanged: true,
            document: publicChannelDocument(doc),
            issue: threadSummary(thread),
          }
        }
        next = advanceChannelDocument(doc, {
          body: nextBody,
          by: String((await this.#viewerFor(repo))?.login ?? ''),
          at: new Date().toISOString(),
          kind: kind === 'human' ? 'human' : 'agent',
          summary,
        })
        rendered = renderChannelDocument(next)
      } catch (err) {
        const message = String(err?.message ?? err)
        if (/too long/i.test(message)) {
          return {
            repo, number: n, updated: false, conflict: true, reason: 'too-large',
            error: message, document: publicChannelDocument(doc),
          }
        }
        throw err
      }
      const updated = await this.#github.updateIssue(repo, n, { body: rendered })
      return {
        repo,
        number: n,
        updated: true,
        conflict: false,
        document: publicChannelDocument(next),
        issue: threadSummary(updated),
      }
    })
  }

  /**
   * Add or remove the authenticated viewer from an issue's assignees, leaving
   * every other assignee untouched. "I am an assignee" is the channel
   * subscription marker: per-user, stored on the provider, free to read.
   */
  async #subscribeSelf(repo, thread, on) {
    const me = await this.#viewerFor(repo)
    const login = String(me?.login ?? '')
    if (!login) throw new Error('cannot determine the signed-in user for this provider')
    const current = Array.isArray(thread?.assignees) ? thread.assignees : []
    const next = on ? [...new Set([...current, login])] : current.filter((l) => l !== login)
    if (next.length === current.length && next.every((l, i) => l === current[i])) return thread
    return this.#github.setAssignees(repo, thread.number, next)
  }

  /** Subscribe (on=true) or unsubscribe (on=false) the viewer to one thread. */
  async setSubscription({ repo, number, on } = {}) {
    const r = repo ? this.#ref(repo) : this.#chatRepo
    if (!r) throw new Error('repo is required')
    const n = normalizeIssueNumber(number)
    const thread = await this.#github.getThread(r, n)
    return { repo: r, number: n, subscribed: Boolean(on), thread: threadSummary(await this.#subscribeSelf(r, thread, Boolean(on))) }
  }

  /**
   * Add a Space member to a channel: a channel's members are its assignees
   * (the same marker the subscribe toggle uses). This never invites anyone
   * to a repository or an organization — that is the Space invite's job. A
   * login that is not a member of the organization owning the repo is
   * refused: channel invites draw only from the Space's members.
   */
  async inviteToChannel({ repo, number, login } = {}) {
    const r = repo ? this.#ref(repo) : this.#chatRepo
    if (!r) throw new Error('chatRepo is not configured')
    const n = normalizeIssueNumber(number)
    const who = String(login ?? '').trim().replace(/^@/, '')
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(who)) throw new Error('login must be a GitHub username (not an email)')
    const me = await this.#viewerFor(r)
    if (me && me.login && me.login.toLowerCase() === who.toLowerCase()) throw new Error('cannot invite yourself')
    const org = typeof this.#github.repoOwnerOrg === 'function' ? await this.#github.repoOwnerOrg(r) : null
    if (org && typeof this.#github.isOrgMember === 'function') {
      const member = await this.#github.isOrgMember(r, org, who)
      if (!member) throw new Error('@' + who + ' is not a member of ' + org + ' — invite them to the Space first')
    }
    const thread = await this.#github.getThread(r, n)
    const current = (thread.assignees || []).map((a) => String(a).toLowerCase())
    const logins = (thread.assignees || []).slice()
    if (!current.includes(who.toLowerCase())) logins.push(who)
    const updated = await this.#github.setAssignees(r, n, logins)
    return { repo: r, number: n, login: who, inChannel: true, thread: threadSummary(updated) }
  }

  /**
   * Invite someone into a GitHub organization of a Space: an organization
   * invitation by username or email. Independent of channels — it never adds
   * a channel assignee.
   */
  async inviteToSpace({ org, login, email } = {}) {
    const o = String(org ?? '').trim().replace(/^@/, '')
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(o)) throw new Error('organization login is required')
    // Organization invitations are a GitHub-only capability; route explicitly
    // to GitHub regardless of the default provider.
    const routed = 'github:' + o + '/' + o
    const mail = String(email ?? '').trim()
    if (mail) {
      if (login) throw new Error('pass either login or email, not both')
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) throw new Error('email must be a valid address')
      const out = await this.#github.inviteOrgMemberByEmail(routed, o, mail)
      return { org: o, email: mail, pending: Boolean(out && out.pending) }
    }
    const who = String(login ?? '').trim().replace(/^@/, '')
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(who)) throw new Error('login must be a GitHub username (not an email)')
    const me = await this.#viewerFor(routed)
    if (me && me.login && me.login.toLowerCase() === who.toLowerCase()) throw new Error('cannot invite yourself')
    const out = await this.#github.inviteOrgMemberByLogin(routed, o, who)
    return { org: o, login: who, pending: Boolean(out && out.pending) }
  }

  /** Members of an organization — the candidates for a channel invite. */
  async listOrgMembers({ org } = {}) {
    const o = String(org ?? '').trim().replace(/^@/, '')
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(o)) throw new Error('organization login is required')
    return { org: o, members: await this.#github.listOrgMembers('github:' + o + '/' + o, o) }
  }

  /**
   * WatchHub poll: conditional GETs with the stored ETags so an unchanged
   * thread costs 304 responses (not counted against the GitHub rate limit).
   * `state` is owned by the caller and mutated with the latest ETags/signature.
   * @returns {Promise<{ changed: boolean, state: object }>}
   */
  /** Close / reopen an ordinary issue (PRs are not touched from the panel). */
  async setIssueState({ repo, number, state } = {}) {
    const r = this.#resolveRepo(repo)
    const n = normalizeIssueNumber(number)
    if (state !== 'open' && state !== 'closed') throw new Error('state must be open or closed')
    const issue = await this.#github.updateIssue(r, n, { state })
    return { repo: r, issue: threadSummary(issue) }
  }

  async pollThread({ repo, number, state } = {}) {
    const r = this.#resolveRepo(repo)
    const n = normalizeIssueNumber(number)
    const s = state && typeof state === 'object' ? state : {}
    const t = await this.#github.getThreadConditional(r, n, s.threadEtag)
    const c = await this.#github.listCommentsConditional(r, n, s.commentsEtag)
    // A 200 means this poll already paid for the data: hand it to the router's
    // cache so the refetch our caller is about to do is a memory hit. Both
    // pieces are in the router's own (unparsed) shape, as the reads return them.
    if (typeof this.#github.primeThread === 'function' && (!t.notModified || !c.notModified)) {
      const prev = s.primed || {}
      this.#github.primeThread(r, n, {
        thread: t.notModified ? prev.thread : t.thread,
        comments: c.notModified ? prev.comments : c.comments,
      })
      s.primed = { thread: t.notModified ? prev.thread : t.thread, comments: c.notModified ? prev.comments : c.comments }
    }
    const sig = `${t.etag ?? ''}|${c.etag ?? ''}`
    const changed = s.sig !== undefined && s.sig !== sig
    s.sig = sig
    s.threadEtag = t.etag ?? s.threadEtag ?? null
    s.commentsEtag = c.etag ?? s.commentsEtag ?? null
    return { changed, state: s }
  }

  /**
   * Members of a repository + (optionally) participants of one channel issue.
   * Participants are derived from the issue author and comment authors —
   * GitHub has no per-issue membership, so this means "who spoke here".
   */
  async listMembers({ repo, number } = {}) {
    const r = repo ? this.#ref(repo) : (this.#chatRepo || this.#resolveRepo(undefined))
    const members = await this.#github.listCollaborators(r)
    let participants = null
    if (number !== undefined && number !== null && number !== '') {
      const n = normalizeIssueNumber(number)
      const thread = await this.#github.getThread(r, n)
      const comments = await this.#github.listComments(r, n)
      const counts = new Map()
      const add = (login) => counts.set(login, (counts.get(login) || 0) + 1)
      add(thread.author)
      for (const c of comments) add(c.author)
      participants = [...counts.entries()]
        .map(([login, messages]) => ({ login, messages }))
        .sort((a, b) => b.messages - a.messages)
    }
    return { repo: r, members, participants }
  }

  /**
   * Edit an ordinary channel's name, topic or state. A project document's
   * Markdown is owned by the project Agent and only changes through
   * updateProjectDocument, which carries optimistic-concurrency checks.
   */
  async updateChannel({ repo: repoArg, number, title, topic, state } = {}) {
    const repo = repoArg ? this.#ref(repoArg) : this.#chatRepo
    if (!repo) throw new Error('chatRepo is not configured')
    const n = normalizeIssueNumber(number)
    const applyUpdate = async () => {
      const patch = {}
      if (title !== undefined) {
        if (typeof title !== 'string' || title.trim().length === 0) {
          throw new Error('channel name must contain non-whitespace text')
        }
        if (title.trim().length > 100) throw new Error('channel name is too long (max 100 characters)')
        patch.title = title.trim()
      }
      if (topic !== undefined) {
        if (typeof topic !== 'string') throw new Error('channel topic must be a string')
        if (topic.length > MAX_COMMENT_CHARS) {
          throw new Error(`channel topic is too long (max ${MAX_COMMENT_CHARS} characters)`)
        }
        if (typeof this.#github.invalidateThread === 'function') this.#github.invalidateThread(repo, n)
        const current = await this.#github.getThread(repo, n)
        if (!this.#isChannel(current)) throw new Error('thread is not a channel')
        if (this.#isProjectDocument(current)) {
          throw new Error('project document body is managed by the Agent through relay_document')
        }
        patch.body = topic
      }
      if (state !== undefined) {
        if (state !== 'open' && state !== 'closed') throw new Error('state must be open or closed')
        patch.state = state
      }
      const issue = await this.#github.updateIssue(repo, n, patch)
      return { repo, issue: threadSummary(issue) }
    }
    return topic !== undefined ? this.#withDocLock(repo, n, applyUpdate) : applyUpdate()
  }

  /** Search issues of a repo (GitHub search API). */
  async searchThreads({ repo, q } = {}) {
    const r = repo ? this.#ref(repo) : (this.#chatRepo || this.#resolveRepo(undefined))
    const query = String(q ?? '').trim()
    if (!query) throw new Error('search query is required')
    if (query.length > 200) throw new Error('search query is too long')
    const threads = await this.#github.searchIssues(r, query)
    return { repo: r, query, threads: threads.map(threadSummary) }
  }

  /**
   * Proactive scan: search every configured repo (or an explicit list) for
   * issues matching a query — keywords or qualifiers like label:"good first issue".
   * Read-only. One repo failing (no search on Gitee, rate limit) must not hide others.
   */
  async exploreThreads({ q, repos, limit = 30 } = {}) {
    const query = String(q ?? '').trim()
    if (!query) throw new Error('search query is required')
    const list = (Array.isArray(repos) && repos.length ? repos : this.#repos).map((r) => this.#ref(r)).filter(Boolean)
    if (!list.length) throw new Error('no repositories configured')
    const out = []
    for (const r of list) {
      try {
        const threads = await this.#github.searchIssues(r, query)
        for (const t of threads) out.push({ ...threadSummary(t), repo: r })
      } catch { /* skip this repo, keep scanning the rest */ }
    }
    return { query, repos: list, threads: out.slice(0, Math.max(1, Math.min(100, Number(limit) || 30))) }
  }

  /** Create a new issue in the repository (as the viewer). */
  async createIssue({ repo, title, body } = {}) {
    const r = this.#resolveRepo(repo)
    if (typeof title !== 'string' || title.trim().length === 0) {
      throw new Error('issue title must contain non-whitespace text')
    }
    if (title.length > 256) throw new Error('issue title is too long (max 256 characters)')
    const b = typeof body === 'string' ? body : ''
    if (b.length > MAX_COMMENT_CHARS) {
      throw new Error(`issue body is too long (${b.length} characters; max ${MAX_COMMENT_CHARS})`)
    }
    const issue = await this.#github.createIssue(r, title.trim(), b)
    return { repo: r, issue: threadSummary(issue) }
  }

  /** Edit a comment (must be the viewer's own comment; API enforces it). */
  async updateComment({ repo, commentId, body, replyTo, agent } = {}) {
    const r = this.#resolveRepo(repo)
    if (typeof body !== 'string' || body.trim().length === 0) throw new Error('comment body must contain non-whitespace text')
    if (body.length > MAX_COMMENT_CHARS) throw new Error(`comment is too long (${body.length} characters; max ${MAX_COMMENT_CHARS})`)
    const comment = await this.#github.updateComment(r, commentId, withReplyMarker(body, replyTo, agent))
    return { repo: r, comment: parseReplyMarker(comment) }
  }

  /** Delete a comment (must be the viewer's own comment; API enforces it). */
  async deleteComment({ repo, commentId } = {}) {
    const r = this.#resolveRepo(repo)
    await this.#github.deleteComment(r, commentId)
    return { repo: r, commentId, deleted: true }
  }

  /**
   * Reactions for the thread in ONE provider call (GitHub GraphQL). Gitee has
   * no reactions API and returns supported:false.
   */
  async listReactions({ repo, number } = {}) {
    const r = this.#resolveRepo(repo)
    const n = normalizeIssueNumber(number)
    const out = typeof this.#github.listThreadReactions === 'function'
      ? await this.#github.listThreadReactions(r, n)
      : null
    if (!out || !out.supported) return { repo: r, number: n, supported: false, reactions: {} }
    return { repo: r, number: n, supported: true, reactions: out.reactions || {} }
  }

  /** Toggle one reaction on a comment as the viewer; returns the comment's fresh counts. */
  async toggleReaction({ repo, commentId, content } = {}) {
    const r = this.#resolveRepo(repo)
    const allowed = ['+1', '-1', 'laugh', 'hooray', 'confused', 'heart', 'rocket', 'eyes']
    if (!allowed.includes(content)) throw new Error('unsupported reaction content')
    const viewer = await this.#viewerFor(r)
    const raw = await this.#github.listCommentReactions(r, commentId)
    const mine = raw.find((x) => x.content === content && x.author === viewer.login)
    let next
    if (mine) {
      await this.#github.deleteCommentReaction(r, commentId, mine.id)
      next = raw.filter((x) => x.id !== mine.id)
    } else {
      await this.#github.createCommentReaction(r, commentId, content)
      next = [...raw, { content, author: viewer.login }]
    }
    const counts = new Map()
    for (const x of next) counts.set(x.content, (counts.get(x.content) || 0) + 1)
    return {
      repo: r, commentId, content, toggled: mine ? 'removed' : 'added',
      reactions: [...counts.entries()].map(([c, count]) => ({ content: c, count })),
    }
  }

  /** Upload one image for embedding in a comment body; returns { repo, url, markdown }. */
  async uploadImage({ repo, name, contentType, data } = {}) {
    const r = repo ? this.#ref(repo) : this.#chatRepo
    if (!r) throw new Error('repo is required')
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ''), 'base64')
    if (!bytes.length) throw new Error('image data is required')
    const type = String(contentType ?? '').trim().toLowerCase()
    if (!/^image\/(png|jpe?g|gif|webp|bmp)$/.test(type)) throw new Error('only raster image uploads are supported (png, jpeg, gif, webp, bmp)')
    const actual = sniffImageType(bytes)
    if (!actual) throw new Error('image data is not a supported raster image')
    const out = await this.#github.uploadImage(r, { name: String(name || 'image'), contentType: actual, data: bytes })
    if (!out || !out.url) throw new Error('image upload returned no URL')
    const alt = String(name || 'image').replace(/[\[\]\r\n]/g, ' ').trim().slice(0, 80) || 'image'
    return { repo: r, url: out.url, markdown: `![${alt}](${out.url})` }
  }

  /** Bytes + content type of one Relay-uploaded image (for the same-origin proxy route). */
  async readImage({ repo, path, url } = {}) {
    if (url) {
      if (typeof this.#github.readUserAttachment !== 'function') throw new Error('GitHub image attachment proxy is unavailable')
      const out = await this.#github.readUserAttachment(url)
      const actual = sniffImageType(out?.data)
      if (!actual) throw new Error('unsupported or unsafe image type')
      return { ...out, contentType: actual }
    }
    const r = repo ? this.#ref(repo) : this.#chatRepo
    if (!r) throw new Error('repo is required')
    const rel = String(path ?? '').trim()
    if (!/^\.relay\/attachments\/[A-Za-z0-9._-]+$/.test(rel)) throw new Error('invalid image path')
    const data = await this.#github.readBinary(r, rel)
    const contentType = sniffImageType(data)
    if (!contentType) throw new Error('unsupported or unsafe image type')
    return { data, contentType }
  }

  /** Post a comment as the viewer. */
  async postComment({ repo, number, body, replyTo, agent } = {}) {
    const r = this.#resolveRepo(repo)
    const n = normalizeIssueNumber(number)
    if (typeof body !== 'string' || body.trim().length === 0) {
      throw new Error('comment body must contain non-whitespace text')
    }
    if (body.length > MAX_COMMENT_CHARS) {
      throw new Error(`comment is too long (${body.length} characters; max ${MAX_COMMENT_CHARS})`)
    }
    const comment = await this.#github.postComment(r, n, withReplyMarker(body, replyTo, agent))
    return { repo: r, number: n, comment: parseReplyMarker(comment) }
  }
}
