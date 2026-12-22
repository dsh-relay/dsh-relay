/**
 * Provider selection: GitHub (REST + GraphQL) or Gitee (OpenAPI v5).
 * Both clients expose the same method surface consumed by ChatService.
 */
import { GitHubClient, normalizeRepo, normalizeIssueNumber } from './github.js'
import { GiteeClient, GITEE_DEFAULT_BASE } from './gitee.js'

export const GITHUB_DEFAULT_BASE = 'https://api.github.com'
export const PROVIDERS = ['github', 'gitee']

export function defaultApiBase(provider) {
  return provider === 'gitee' ? GITEE_DEFAULT_BASE : GITHUB_DEFAULT_BASE
}

export function createClient({ provider = 'github', token, apiBase, fetchImpl } = {}) {
  const base = apiBase || defaultApiBase(provider)
  return provider === 'gitee'
    ? new GiteeClient({ token, apiBase: base, fetchImpl })
    : new GitHubClient({ token, apiBase: base, fetchImpl })
}


/**
 * Repository references can be provider-qualified so both providers can be
 * used in one install: `github:owner/repo` / `gitee:owner/repo`. A bare
 * `owner/repo` uses the default provider (`config.provider`).
 */
export function parseRepoRef(ref, defaultProvider = 'github') {
  const fallback = defaultProvider === 'gitee' ? 'gitee' : 'github'
  const s = String(ref ?? '').trim()
  const m = /^(github|gitee):(.+)$/i.exec(s)
  if (m) {
    const provider = m[1].toLowerCase()
    const bare = normalizeRepo(m[2])
    return { provider, bare, ref: `${provider}:${bare}` }
  }
  const bare = normalizeRepo(s)
  return { provider: fallback, bare, ref: bare }
}

/** Turn (provider, owner/name) into the ref used by the UI/config for this default provider. */
export function qualifyRepo(provider, bare, defaultProvider = 'github') {
  const p = provider === 'gitee' ? 'gitee' : 'github'
  const b = normalizeRepo(bare)
  return p === (defaultProvider === 'gitee' ? 'gitee' : 'github') ? b : `${p}:${b}`
}

/**
 * A small read-through cache with in-flight dedupe for the router.
 *
 * Every upstream call costs ~800ms of network round-trip. The panel asks for
 * the same lists and threads on every tab switch, so reads are memoized for
 * a TTL and concurrent identical reads share one upstream call. Writes evict
 * what they touch. Entries are keyed by (provider, bare repo, method, args),
 * so a bare `o/r` under a github default and `github:o/r` are one entry.
 *
 * Failures are never stored: a rejected read leaves no entry and clears its
 * in-flight slot so the next reader retries.
 */
export class ReadCache {
  #ttlMs
  #entries = new Map()
  #inflight = new Map()
  #hits = 0
  #misses = 0

  constructor({ ttlMs = 30_000 } = {}) {
    this.#ttlMs = Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : 30_000
  }

  get ttlMs() { return this.#ttlMs }

  /** Memoized read. `produce` runs at most once per key while in flight. */
  async get(key, produce) {
    const hit = this.#entries.get(key)
    if (hit && hit.expires > Date.now()) {
      this.#hits++
      return hit.value
    }
    if (hit) this.#entries.delete(key)
    this.#misses++
    const pending = this.#inflight.get(key)
    if (pending) return pending
    const p = Promise.resolve()
      .then(produce)
      .then((value) => {
        // ttl 0 still dedupes in flight but never memoizes.
        if (this.#ttlMs > 0) this.#entries.set(key, { value, expires: Date.now() + this.#ttlMs })
        return value
      })
      .finally(() => { this.#inflight.delete(key) })
    this.#inflight.set(key, p)
    return p
  }

  /** Drop every entry whose key starts with `prefix`. */
  evictPrefix(prefix) {
    for (const k of this.#entries.keys()) if (k.startsWith(prefix)) this.#entries.delete(k)
  }

  /** Store a value produced elsewhere (e.g. a poll that already fetched it). */
  set(key, value) {
    if (this.#ttlMs <= 0) return
    this.#entries.set(key, { value, expires: Date.now() + this.#ttlMs })
  }

  invalidate() { this.#entries.clear() }

  stats() { return { hits: this.#hits, misses: this.#misses, entries: this.#entries.size } }
}

// Stable serialization of call arguments for the cache key. Strings and
// numbers are inserted raw (with a type tag) so eviction can rebuild the same
// key from a bare number; objects fall back to JSON.
const argKey = (a) => {
  if (a === undefined) return ''
  if (typeof a === 'number') return `n${a}`
  if (typeof a === 'string') return `s${a}`
  try { return JSON.stringify(a) ?? '' } catch { return String(a) }
}

/** Cache-key fragment for one thread number, normalized so 5 and "5" collide. */
const threadKey = (n) => `k${String(normalizeIssueNumber(n))}`

/**
 * Routes the shared ChatService client surface to the GitHub or Gitee client
 * based on the repo reference. The viewer call can name a provider explicitly.
 *
 * Pass `cache: { ttlMs }` to memoize reads (off by default so routing tests
 * keep observing every upstream call).
 */
export class ProviderRouter {
  constructor({ clients = {}, defaultProvider = 'github', cache } = {}) {
    this.clients = clients
    this.defaultProvider = defaultProvider === 'gitee' ? 'gitee' : 'github'
    this.#cache = cache ? new ReadCache({ ttlMs: cache.ttlMs }) : null
  }

  #cache

  providerOf(repo) {
    return parseRepoRef(repo, this.defaultProvider).provider
  }

  #entry(repo) {
    const parsed = parseRepoRef(repo, this.defaultProvider)
    const client = this.clients[parsed.provider]
    if (!client) throw new Error(`${parsed.provider} is not connected: missing token/login for this provider`)
    return { client, bare: parsed.bare }
  }

  #call(repo, method, ...args) {
    const e = this.#entry(repo)
    return e.client[method](e.bare, ...args)
  }

  /** Cache key: provider + bare repo so `github:o/r` and `o/r` collide deliberately. */
  #key(e, method, args) {
    // Trailing `|` so a thread-number prefix (`…|5|`) never matches `…|50|`.
    return `${e.provider}|${e.bare}|${method}|${args.map(argKey).join('|')}|`
  }

  #entryFull(repo) {
    const parsed = parseRepoRef(repo, this.defaultProvider)
    const client = this.clients[parsed.provider]
    if (!client) throw new Error(`${parsed.provider} is not connected: missing token/login for this provider`)
    return { client, bare: parsed.bare, provider: parsed.provider }
  }

  /** A read: memoized when the cache is on. */
  #read(repo, method, ...args) {
    const e = this.#entryFull(repo)
    if (!this.#cache) return e.client[method](e.bare, ...args)
    return this.#cache.get(this.#key(e, method, args), () => e.client[method](e.bare, ...args))
  }

  /**
   * A write: never cached, and evicts what it changes.
   *   thread  — that one thread's detail and comments
   *   list    — the repo's thread/channel lists
   */
  async #write(repo, method, { thread = null, list = false } = {}, ...args) {
    const e = this.#entryFull(repo)
    const out = await e.client[method](e.bare, ...args)
    if (this.#cache) {
      if (thread != null) {
        const n = normalizeIssueNumber(thread)
        for (const m of ['getThread', 'listComments', 'listCommentsPage']) {
          this.#cache.evictPrefix(`${e.provider}|${e.bare}|${m}|${argKey(n)}|`)
        }
      }
      if (list) {
        this.#cache.evictPrefix(`${e.provider}|${e.bare}|listThreads|`)
        this.#cache.evictPrefix(`${e.provider}|${e.bare}|searchIssues|`)
      }
    }
    return out
  }

  /** Evict every cached read for one thread (used by the Host after a comment). */
  /** Drop the cached copy of one file (after it is written). */
  invalidateFile(repo, path) {
    if (!this.#cache) return
    const e = this.#entryFull(repo)
    this.#cache.evictPrefix(`${e.provider}|${e.bare}|readFile|${argKey(path)}|`)
  }

  invalidateThread(repo, number) {
    if (!this.#cache) return
    const e = this.#entryFull(repo)
    for (const method of ['getThread', 'listComments', 'listCommentsPage']) {
      this.#cache.evictPrefix(`${e.provider}|${e.bare}|${method}|`)
    }
  }

  /** Drop cached thread lists for a repository before an existence check. */
  invalidateList(repo) {
    if (!this.#cache) return
    const e = this.#entryFull(repo)
    this.#cache.evictPrefix(`${e.provider}|${e.bare}|listThreads|`)
    this.#cache.evictPrefix(`${e.provider}|${e.bare}|searchIssues|`)
  }

  invalidateAll() { if (this.#cache) this.#cache.invalidate() }
  /** Alias kept for callers that think of it as "the router's cache". */
  invalidate() { this.invalidateAll() }

  /**
    * Prime the cache for one thread from data a poll already fetched, so the
    * refetch a change triggers is served from memory instead of a third call.
    * `thread` and `comments` must already be in the same shape the reads return.
    */
  primeThread(repo, number, { thread, comments } = {}) {
    if (!this.#cache || !thread) return
    const e = this.#entryFull(repo)
    const n = normalizeIssueNumber(number)
    // Build keys exactly as the reads do, including the optional trailing
    // `opts` argument listComments carries, or the hit would miss by a `|`.
    this.#cache.set(this.#key(e, 'getThread', [n]), thread)
    if (Array.isArray(comments)) {
      const listKey = this.#key(e, 'listComments', [n, undefined])
      const pageKey = this.#key(e, 'listCommentsPage', [n, undefined])
      this.#cache.set(listKey, comments)
      // ChatService uses listCommentsPage when the real clients provide it;
      // prime both shapes so a refetch after a poll is a cache hit.
      this.#cache.set(pageKey, { comments, page: 1, hasEarlier: comments.length >= 100 })
    }
  }

  cacheStats() { return this.#cache ? this.#cache.stats() : { hits: 0, misses: 0, entries: 0, enabled: false } }

  async viewer(provider) {
    const p = provider === 'github' || provider === 'gitee' ? provider : this.defaultProvider
    const client = this.clients[p]
    if (!client) throw new Error(`${p} is not connected: missing token/login for this provider`)
    if (!this.#cache) return client.viewer()
    return this.#cache.get(`${p}||viewer|`, () => client.viewer())
  }

  async listOrganizationInvitations() {
    const c = this.clients.github
    if (!c || typeof c.listOrganizationInvitations !== 'function') return []
    return c.listOrganizationInvitations()
  }
  acceptOrganizationInvitation(org) {
    const c = this.clients.github
    if (!c || typeof c.acceptOrganizationInvitation !== 'function') return Promise.reject(new Error('GitHub is not connected'))
    return c.acceptOrganizationInvitation(org)
  }
  async listRepositoryInvitations() {
    const c = this.clients.github
    if (!c || typeof c.listRepositoryInvitations !== 'function') return []
    return c.listRepositoryInvitations()
  }
  acceptRepositoryInvitation(id) {
    const c = this.clients.github
    if (!c || typeof c.acceptRepositoryInvitation !== 'function') return Promise.reject(new Error('GitHub is not connected'))
    return c.acceptRepositoryInvitation(id)
  }
  declineRepositoryInvitation(id) {
    const c = this.clients.github
    if (!c || typeof c.declineRepositoryInvitation !== 'function') return Promise.reject(new Error('GitHub is not connected'))
    return c.declineRepositoryInvitation(id)
  }

  /** Repositories for one connected provider (used by first-run setup). */
  async listRepos(provider, opts) {
    const p = provider === 'github' || provider === 'gitee' ? provider : this.defaultProvider
    const client = this.clients[p]
    if (!client || typeof client.listRepos !== 'function') return []
    return client.listRepos(opts)
  }

  /** Repository search for one connected provider (org repos missing from the first list page). */
  async searchRepos(provider, q) {
    const p = provider === 'github' || provider === 'gitee' ? provider : this.defaultProvider
    const client = this.clients[p]
    if (!client || typeof client.searchRepos !== 'function') return []
    return client.searchRepos(q)
  }

  listThreads(repo, opts) { return this.#read(repo, 'listThreads', opts) }
  getThread(repo, number) { return this.#read(repo, 'getThread', normalizeIssueNumber(number)) }
  listComments(repo, number, opts) { return this.#read(repo, 'listComments', normalizeIssueNumber(number), opts) }
  listCommentsPage(repo, number, opts) { return this.#read(repo, 'listCommentsPage', normalizeIssueNumber(number), opts) }
  postComment(repo, number, body) { return this.#write(repo, 'postComment', { thread: number }, number, body) }
  async updateComment(repo, commentId, body) {
    const e = this.#entryFull(repo)
    const out = await e.client.updateComment(e.bare, commentId, body)
    this.#evictComments(e)
    return out
  }
  async deleteComment(repo, commentId) {
    const e = this.#entryFull(repo)
    const out = await e.client.deleteComment(e.bare, commentId)
    this.#evictComments(e)
    return out
  }
  #evictComments(e) {
    if (!this.#cache) return
    for (const method of ['getThread', 'listComments', 'listCommentsPage']) {
      this.#cache.evictPrefix(`${e.provider}|${e.bare}|${method}|`)
    }
  }
  listThreadReactions(repo, number) {
    const e = this.#entry(repo)
    if (typeof e.client.listThreadReactions !== 'function') return Promise.resolve({ supported: false, reactions: {} })
    return e.client.listThreadReactions(e.bare, number)
  }
  listCommentReactions(repo, commentId) { return this.#call(repo, 'listCommentReactions', commentId) }
  createCommentReaction(repo, commentId, content) { return this.#call(repo, 'createCommentReaction', commentId, content) }
  deleteCommentReaction(repo, commentId, reactionId) { return this.#call(repo, 'deleteCommentReaction', commentId, reactionId) }
  createIssue(repo, title, body, labels) { return this.#write(repo, 'createIssue', { list: true }, title, body, labels) }
  updateIssue(repo, number, patch) { return this.#write(repo, 'updateIssue', { thread: number, list: true }, number, patch) }
  setAssignees(repo, number, logins) {
    const e = this.#entryFull(repo)
    if (typeof e.client.setAssignees !== 'function') return Promise.reject(new Error('this provider does not support assignees'))
    return this.#write(repo, 'setAssignees', { thread: number, list: true }, number, logins)
  }
  listCollaborators(repo) { return this.#read(repo, 'listCollaborators') }
  /** GitHub-only on a personal repo: resolves logins, never email. Gitee has no
   *  collaborator-invite API, so it answers "not supported" rather than pretending. */
  isCollaborator(repo, login) {
    const e = this.#entryFull(repo)
    if (typeof e.client.isCollaborator !== 'function') return Promise.reject(new Error('this provider does not support collaborators'))
    return this.#call(repo, 'isCollaborator', login)
  }
  inviteCollaborator(repo, login, permission) {
    const e = this.#entryFull(repo)
    if (typeof e.client.inviteCollaborator !== 'function') return Promise.reject(new Error('this provider does not support inviting collaborators'))
    return this.#write(repo, 'inviteCollaborator', { list: true }, login, permission)
  }
  repoOwnerOrg(repo) {
    const e = this.#entryFull(repo)
    if (typeof e.client.repoOwnerOrg !== 'function') return Promise.resolve(null)
    return this.#call(repo, 'repoOwnerOrg')
  }
  /** `org` is the organization login (not a repo): this call is not repo-scoped. */
  inviteOrgMemberByEmail(repo, org, email) {
    const e = this.#entryFull(repo)
    if (typeof e.client.inviteOrgMemberByEmail !== 'function') return Promise.reject(new Error('this provider does not support organization invites'))
    return e.client.inviteOrgMemberByEmail(org, email)
  }
  inviteOrgMemberByLogin(repo, org, login) {
    const e = this.#entryFull(repo)
    if (typeof e.client.inviteOrgMemberByLogin !== 'function') return Promise.reject(new Error('this provider does not support organization invites'))
    return e.client.inviteOrgMemberByLogin(org, login)
  }
  listOrgMembers(repo, org) {
    const e = this.#entryFull(repo)
    if (typeof e.client.listOrgMembers !== 'function') return Promise.reject(new Error('this provider does not support organization members'))
    return e.client.listOrgMembers(org)
  }
  isOrgMember(repo, org, login) {
    const e = this.#entryFull(repo)
    if (typeof e.client.isOrgMember !== 'function') return Promise.resolve(false)
    return e.client.isOrgMember(org, login)
  }
  listContributors(repo) {
    const e = this.#entryFull(repo)
    if (typeof e.client.listContributors !== 'function') return Promise.resolve([])
    return this.#read(repo, 'listContributors')
  }
  repoInfo(repo) { return this.#read(repo, 'repoInfo') }
  listOpenPulls(repo) { return this.#read(repo, 'listOpenPulls') }
  pullRequest(repo, number) {
    const e = this.#entryFull(repo)
    if (typeof e.client.pullRequest !== 'function') return Promise.reject(new Error('this provider does not support pull requests'))
    return this.#read(repo, 'pullRequest', number)
  }
  pullRequestFiles(repo, number) {
    const e = this.#entryFull(repo)
    if (typeof e.client.pullRequestFiles !== 'function') return Promise.resolve([])
    return this.#read(repo, 'pullRequestFiles', number)
  }
  mergePull(repo, number, method) {
    const e = this.#entryFull(repo)
    if (typeof e.client.mergePull !== 'function') return Promise.reject(new Error('this provider does not support merging pull requests'))
    return this.#write(repo, 'mergePull', { thread: number, list: true }, number, method)
  }
  searchIssues(repo, query, opts) { return this.#read(repo, 'searchIssues', query, opts) }
  async uploadImage(repo, file) {
    const e = this.#entryFull(repo)
    if (typeof e.client.uploadImage !== 'function') throw new Error('this provider does not support image uploads')
    return e.client.uploadImage(e.bare, file)
  }
  async readBinary(repo, path) {
    const e = this.#entryFull(repo)
    if (typeof e.client.readBinary !== 'function') throw new Error('this provider does not support reading binary files')
    return e.client.readBinary(e.bare, path)
  }
  async readUserAttachment(url) {
    const c = this.clients.github
    if (!c || typeof c.readUserAttachment !== 'function') throw new Error('GitHub is not connected')
    return c.readUserAttachment(url)
  }
  repoBranches(repo, opts) { return this.#read(repo, 'repoBranches', opts) }
  readFile(repo, path) { return this.#read(repo, 'readFile', path) }
  writeFile(repo, path, text, message, sha) { return this.#write(repo, 'writeFile', { thread: null }, path, text, message, sha) }
  ensureLabel(repo, name) {
    const e = this.#entry(repo)
    if (typeof e.client.ensureLabel !== 'function') return Promise.resolve()
    return e.client.ensureLabel(e.bare, name)
  }
  getThreadConditional(repo, number, etag) { return this.#call(repo, 'getThreadConditional', number, etag) }
  listCommentsConditional(repo, number, etag, opts) { return this.#call(repo, 'listCommentsConditional', number, etag, opts) }

  // ---- task sub-issue hierarchy (GitHub only) ------------------------------

  #evictTaskHierarchy(e) {
    if (this.#cache) this.#cache.evictPrefix(`${e.provider}|${e.bare}|taskHierarchy|`)
  }
  /** number -> { parent, total, completed }; null for providers without sub-issues (Gitee). */
  taskHierarchy(repo) {
    const e = this.#entryFull(repo)
    if (typeof e.client.taskHierarchy !== 'function') return Promise.resolve(null)
    return this.#read(repo, 'taskHierarchy')
  }
  async addSubIssue(parentRepo, parentNumber, childRepo, childNumber) {
    const pe = this.#entryFull(parentRepo)
    const ce = this.#entryFull(childRepo)
    if (pe.provider !== 'github' || ce.provider !== 'github') throw new Error('sub-issues are only supported on GitHub')
    if (typeof pe.client.addSubIssue !== 'function') throw new Error('this provider does not support sub-issues')
    const out = await pe.client.addSubIssue(pe.bare, parentNumber, ce.bare, childNumber)
    this.#evictTaskHierarchy(pe)
    if (ce.bare !== pe.bare || ce.provider !== pe.provider) this.#evictTaskHierarchy(ce)
    return out
  }
  async removeSubIssue(parentRepo, parentNumber, childRepo, childNumber) {
    const pe = this.#entryFull(parentRepo)
    const ce = this.#entryFull(childRepo)
    if (pe.provider !== 'github' || ce.provider !== 'github') throw new Error('sub-issues are only supported on GitHub')
    if (typeof pe.client.removeSubIssue !== 'function') throw new Error('this provider does not support sub-issues')
    const out = await pe.client.removeSubIssue(pe.bare, parentNumber, ce.bare, childNumber)
    this.#evictTaskHierarchy(pe)
    if (ce.bare !== pe.bare || ce.provider !== pe.provider) this.#evictTaskHierarchy(ce)
    return out
  }
}
