/**
 * Minimal GitHub REST client for dsh-relay.
 *
 * Only the endpoints this plugin needs: the signed-in viewer, notifications,
 * issue/PR threads and their comments. Uses the global fetch; no dependencies.
 */

export class GitHubError extends Error {
  constructor(message, status) {
    super(message)
    this.name = 'GitHubError'
    this.status = status
  }
}

/** Default timeout for upstream requests so a stalled connection cannot wedge polling. */
const REQUEST_TIMEOUT_MS = 30_000

const API_VERSION = '2022-11-28'

/** Validate and normalize an `owner/name` repository slug. */
/** Path segments encoded one by one so a/b.md stays a/b.md. */
const encodePath = (p) => String(p).split('/').map(encodeURIComponent).join('/')

export function normalizeRepo(repo) {
  const s = String(repo ?? '').trim()
  const parts = s.split('/')
  if (parts.length !== 2 || parts.some((p) => !/^[A-Za-z0-9_.-]+$/.test(p) || p === '.' || p === '..')) {
    throw new Error(`invalid repository "${repo}" — expected owner/name`)
  }
  return s
}

/** Validate an issue or PR number. */
export function normalizeNumber(number) {
  const n = Number(number)
  if (!Number.isInteger(n) || n <= 0) throw new Error(`invalid issue/PR number "${number}"`)
  return n
}

/**
 * Provider-neutral issue identifier: GitHub uses numbers, Gitee uses
 * alphanumeric keys like "I9ABCD". Numeric input stays a number so GitHub
 * behaviour and tests are unchanged.
 */
export function normalizeIssueNumber(value) {
  const s = typeof value === 'number' ? String(value) : String(value ?? '').trim()
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(s)) throw new Error(`invalid issue/PR number "${value}"`)
  return /^\d+$/.test(s) ? Number(s) : s
}

/**
 * GitHub names reactions two ways: REST uses `heart`, `+1`, `-1`; the GraphQL
 * `ReactionContent` enum uses `HEART`, `THUMBS_UP`, `THUMBS_DOWN`. The UI keys
 * its emoji table by the REST name, so every value crossing into the app is
 * normalised here. Unknown values pass through untouched (future enum members
 * must not be dropped — they simply have no emoji yet).
 */
const REACTION_CONTENT_TO_REST = {
  THUMBS_UP: '+1', THUMBS_DOWN: '-1', LAUGH: 'laugh', HOORAY: 'hooray',
  HEART: 'heart', ROCKET: 'rocket', EYES: 'eyes', CONFUSED: 'confused',
}
export function normalizeReactionContent(content) {
  const s = String(content ?? '').trim()
  // Only an all-caps token can be a GraphQL enum; a mixed-case value is
  // already a REST name (or an unknown string) and must pass through as-is.
  if (!/^[A-Z][A-Z0-9_]*$/.test(s)) return s
  return REACTION_CONTENT_TO_REST[s] || s
}

/** Normalize the issue/PR object returned by GitHub into our thread shape. */
export function threadFromIssue(issue) {
  return {
    number: issue.number,
    title: String(issue.title ?? ''),
    state: String(issue.state ?? 'open'),
    isPull: Boolean(issue.pull_request),
    author: issue.user?.login ?? 'ghost',
    updatedAt: String(issue.updated_at ?? ''),
    createdAt: String(issue.created_at ?? ''),
    comments: Number(issue.comments ?? 0),
    url: String(issue.html_url ?? ''),
    body: String(issue.body ?? ''),
    // Logins assigned to the issue; the chat panel uses "I am an assignee"
    // as the per-user, server-side subscription marker for a channel.
    assignees: Array.isArray(issue.assignees) ? issue.assignees.map((u) => String(u?.login ?? '')).filter(Boolean) : [],
    labels: Array.isArray(issue.labels) ? issue.labels.map((l) => String(typeof l === 'string' ? l : (l?.name ?? ''))).filter(Boolean) : [],
  }
}

/** Normalize an issue comment from GitHub. */
export function commentFromApi(c) {
  return {
    id: Number(c.id),
    author: c.user?.login ?? 'ghost',
    body: String(c.body ?? ''),
    createdAt: String(c.created_at ?? ''),
    url: String(c.html_url ?? ''),
  }
}

export class GitHubClient {
  #token
  #apiBase
  #fetch

  constructor({ token, apiBase = 'https://api.github.com', fetchImpl = globalThis.fetch } = {}) {
    if (!token) throw new Error('GitHub token is required')
    if (typeof fetchImpl !== 'function') throw new Error('fetch is not available')
    this.#token = String(token)
    this.#apiBase = String(apiBase).replace(/\/+$/, '')
    this.#fetch = fetchImpl
  }

  /** The REST base URL in use (diagnostics/tests). */
  get apiBase() {
    return this.#apiBase
  }

  async #requestRaw(method, path, { body, headers = {} } = {}) {
    const res = await this.#fetch(this.#apiBase + path, {
      method,
      signal: globalThis.AbortSignal?.timeout ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : undefined,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${this.#token}`,
        'X-GitHub-Api-Version': API_VERSION,
        'User-Agent': 'dsh-relay',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    return res
  }

  async #fail(res) {
    let detail = ''
    try {
      const j = await res.json()
      detail = typeof j?.message === 'string' ? j.message : ''
    } catch {
      // not JSON
    }
    throw new GitHubError(`GitHub ${res.status}: ${detail || res.statusText || 'request failed'}`, res.status)
  }

  async #json(method, path, opts) {
    const res = await this.#requestRaw(method, path, opts)
    if (!res.ok) await this.#fail(res)
    if (res.status === 204) return null
    return res.json()
  }

  /** The authenticated GitHub user. */
  async viewer() {
    const u = await this.#json('GET', '/user')
    return { ...(Number.isSafeInteger(u.id) ? { id: u.id } : {}), login: String(u.login ?? ''), name: String(u.name ?? ''), avatarUrl: String(u.avatar_url ?? '') }
  }

  /** Repositories the viewer can act on, most recently pushed first. */
  async listRepos({ limit = 30 } = {}) {
    const list = await this.#json('GET', `/user/repos?sort=pushed&per_page=${Math.min(100, Math.max(1, limit))}&affiliation=owner,collaborator,organization_member`)
    return (Array.isArray(list) ? list : []).map((r) => ({
      name: String(r.full_name ?? ''),
      private: Boolean(r.private),
      pushedAt: String(r.pushed_at ?? r.updated_at ?? ''),
      description: String(r.description ?? ''),
      fork: Boolean(r.fork),
      url: String(r.html_url ?? ''),
    }))
  }

  /** Repository search — fallback for org repos outside the first page of /user/repos. */
  async searchRepos(q, { limit = 30 } = {}) {
    const term = String(q ?? '').trim()
    if (!term) return []
    const data = await this.#json('GET', `/search/repositories?q=${encodeURIComponent(term)}&per_page=${Math.min(100, Math.max(1, limit))}`)
    const list = Array.isArray(data && data.items) ? data.items : []
    return list.map((r) => ({
      name: String(r.full_name ?? ''),
      private: Boolean(r.private),
      pushedAt: String(r.pushed_at ?? r.updated_at ?? ''),
      description: String(r.description ?? ''),
      fork: Boolean(r.fork),
      url: String(r.html_url ?? ''),
    }))
  }

  /**
   * Unread notifications for the viewer.
   * Supports conditional requests: with the previous ETag a 304 is returned
   * as `{ notModified: true }` and costs no rate-limit quota.
   */
  async notifications({ etag, since } = {}) {
    const perPage = 50
    const params = new URLSearchParams({ all: 'false', per_page: String(perPage) })
    if (since) params.set('since', since)
    const headers = {}
    if (etag) headers['If-None-Match'] = etag
    const res = await this.#requestRaw('GET', `/notifications?${params}`, { headers })
    if (res.status === 304) return { notModified: true, etag: etag ?? null, items: [] }
    if (!res.ok) await this.#fail(res)
    const first = await res.json()
    const items = Array.isArray(first) ? [...first] : []
    let nextEtag = res.headers.get('etag')
    // The Notifications API is paginated; an unread backlog larger than one
    // page otherwise leaves older notifications permanently unseen. Follow
    // pages until a short page; a multi-page result skips ETag reuse so a
    // change on a later page is not hidden behind an unchanged first page.
    if (items.length >= perPage) {
      nextEtag = null
      for (let page = 2; page <= 20; page++) {
        const p = new URLSearchParams(params)
        p.set('page', String(page))
        const more = await this.#requestRaw('GET', `/notifications?${p}`)
        if (!more.ok) await this.#fail(more)
        const rows = await more.json()
        const list = Array.isArray(rows) ? rows : []
        items.push(...list)
        if (list.length < perPage) break
      }
    }
    return { notModified: false, etag: nextEtag, items }
  }

  /** Issues and pull requests of a repo, newest activity first. */
  async listThreads(repo, { state = 'all', perPage = 30, labels } = {}) {
    const r = normalizeRepo(repo)
    const params = new URLSearchParams({
      state: ['open', 'closed', 'all'].includes(state) ? state : 'all',
      sort: 'updated',
      direction: 'desc',
      per_page: String(perPage),
    })
    if (labels) params.set('labels', Array.isArray(labels) ? labels.join(',') : String(labels))
    const issues = await this.#json('GET', `/repos/${r}/issues?${params}`)
    return (Array.isArray(issues) ? issues : []).map(threadFromIssue)
  }

  async pullState(repo, number) {
    const pr = await this.#json('GET', `/repos/${normalizeRepo(repo)}/pulls/${normalizeNumber(number)}`)
    if (pr.merged === true || pr.merged_at) return 'merged'
    return pr.state === 'closed' && pr.merged === false ? 'closed' : pr.state === 'open' ? 'open' : 'unavailable'
  }

  /**
   * One pull request for the intent card: what it says it does, how big it is
   * and whether it can land. No diff text — code is the Agent's job.
   */
  async pullRequest(repo, number) {
    const r = normalizeRepo(repo), n = normalizeNumber(number)
    const pr = await this.#json('GET', `/repos/${r}/pulls/${n}`)
    return {
      number: Number(pr.number ?? n),
      title: String(pr.title ?? ''),
      body: String(pr.body ?? ''),
      state: pr.merged || pr.merged_at ? 'merged' : String(pr.state ?? 'open'),
      draft: Boolean(pr.draft),
      merged: Boolean(pr.merged || pr.merged_at),
      mergedAt: String(pr.merged_at ?? ''),
      additions: Number(pr.additions ?? 0),
      deletions: Number(pr.deletions ?? 0),
      changedFiles: Number(pr.changed_files ?? 0),
      mergeable: pr.mergeable === undefined ? null : pr.mergeable,
      mergeableState: String(pr.mergeable_state ?? ''),
      author: String(pr.user?.login ?? ''),
      createdAt: String(pr.created_at ?? ''),
      updatedAt: String(pr.updated_at ?? ''),
      headRef: String(pr.head?.ref ?? ''),
      baseRef: String(pr.base?.ref ?? ''),
      url: String(pr.html_url ?? ''),
    }
  }

  /** The files a PR touches (name, status, +/-). Patches are deliberately not read. */
  async pullRequestFiles(repo, number) {
    return this.#pages(`/repos/${normalizeRepo(repo)}/pulls/${normalizeNumber(number)}/files`, {}, file => {
      if (!file?.filename) throw new Error('missing GitHub filename')
      return [{ filename: file.filename, status: String(file.status ?? 'changed'), additions: Number(file.additions ?? 0), deletions: Number(file.deletions ?? 0) }]
    })
  }

  /** Merge an open pull request. Returns { merged, message }. */
  async mergePull(repo, number, method = 'merge') {
    const r = normalizeRepo(repo), n = normalizeNumber(number)
    const mergeMethod = ['merge', 'squash', 'rebase'].includes(method) ? method : 'merge'
    const res = await this.#requestRaw('PUT', `/repos/${r}/pulls/${n}/merge`, { body: { merge_method: mergeMethod } })
    if (res.status === 405) throw new GitHubError('this pull request cannot be merged right now (conflicts, checks or review)', 405)
    if (res.status === 409) throw new GitHubError('this pull request is not mergeable (conflict or head moved)', 409)
    if (!res.ok) await this.#fail(res)
    const data = await res.json().catch(() => ({}))
    return { merged: Boolean(data.merged), message: String(data.message ?? '') }
  }

  // Build every URL locally. A partial page set is not evidence of no reply or no impact.
  async #pages(path, query, project) {
    const items = []
    for (let page = 1; page <= 30; page++) {
      const params = new URLSearchParams({ ...query, per_page: '100', page: String(page) })
      const res = await this.#requestRaw('GET', `${path}?${params}`)
      if (!res.ok) await this.#fail(res)
      const batch = await res.json()
      if (!Array.isArray(batch)) throw new Error('incomplete GitHub response')
      items.push(...batch.flatMap(project))
      if (!/rel="next"/.test(res.headers.get('link') || '')) {
        if (page === 30 && batch.length === 100) break
        return items
      }
    }
    throw new Error('GitHub pagination limit reached')
  }

  async pullFiles(repo, number) {
    return this.#pages(`/repos/${normalizeRepo(repo)}/pulls/${normalizeNumber(number)}/files`, {}, file => {
      if (!file?.filename) throw new Error('missing GitHub filename')
      return [file.filename, file.previous_filename].filter(Boolean)
    })
  }

  async followupThread(repo, number, { comments, since }) {
    const slug = normalizeRepo(repo), n = normalizeNumber(number)
    const path = `/repos/${slug}/issues/${n}`
    const list = comments ? await this.#pages(`${path}/comments`, { since: new Date(since - 1000).toISOString() }, commentFromApi) : []
    const issue = await this.#json('GET', path)
    if (issue.number !== n || !['open', 'closed'].includes(issue.state) ||
        (issue.repository_url && !new URL(issue.repository_url).pathname.toLowerCase().endsWith(`/repos/${slug.toLowerCase()}`))) {
      throw new Error('GitHub issue moved or unavailable')
    }
    return { thread: threadFromIssue(issue), comments: list }
  }

  /** One issue or pull request, including its body. */
  async getThread(repo, number) {
    const r = normalizeRepo(repo)
    const n = normalizeNumber(number)
    const issue = await this.#json('GET', `/repos/${r}/issues/${n}`)
    return threadFromIssue(issue)
  }

  /**
   * One page of conversation comments, oldest-first for display. With no
   * `page`, follow the `Link` rel="last" header and return the LATEST page.
   * Callers pass the previous page to load earlier history on demand.
   */
  async listCommentsPage(repo, number, { perPage = 100, page } = {}) {
    const r = normalizeRepo(repo)
    const n = normalizeNumber(number)
    const size = Math.max(1, Math.min(100, Number(perPage) || 100))
    const base = `/repos/${r}/issues/${n}/comments?per_page=${size}`
    let currentPage = Number(page)
    let res
    if (Number.isInteger(currentPage) && currentPage > 0) {
      res = await this.#requestRaw('GET', base + '&page=' + currentPage)
      if (!res.ok) await this.#fail(res)
    } else {
      const first = await this.#requestRaw('GET', base + '&page=1')
      if (!first.ok) await this.#fail(first)
      const link = first.headers.get('link') || ''
      const m = /[?&]page=(\d+)[^>]*>;\s*rel="last"/.exec(link)
      currentPage = m ? Math.max(1, Number(m[1])) : 1
      if (currentPage > 1) {
        res = await this.#requestRaw('GET', base + '&page=' + currentPage)
        if (!res.ok) await this.#fail(res)
      } else res = first
    }
    const list = await res.json()
    const comments = (Array.isArray(list) ? list : []).map(commentFromApi)
      .sort((a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0))
    return { comments, page: currentPage, hasEarlier: currentPage > 1 }
  }

  /** The latest page of comments (legacy shape: an array, oldest-first). */
  async listComments(repo, number, { perPage = 100 } = {}) {
    const out = await this.listCommentsPage(repo, number, { perPage })
    return out.comments
  }

  /** One conditional GET: returns { notModified, etag, data }. */
  async #conditional(path, etag) {
    const headers = {}
    if (etag) headers['If-None-Match'] = etag
    const res = await this.#requestRaw('GET', path, { headers })
    if (res.status === 304) return { notModified: true, etag: etag ?? null, data: null }
    if (!res.ok) await this.#fail(res)
    return { notModified: false, etag: res.headers.get('etag') ?? etag ?? null, data: await res.json() }
  }

  /** Conditional issue/PR fetch for the WatchHub poller (304 = unchanged). */
  async getThreadConditional(repo, number, etag) {
    const r = normalizeRepo(repo)
    const n = normalizeNumber(number)
    const res = await this.#conditional(`/repos/${r}/issues/${n}`, etag)
    return { notModified: res.notModified, etag: res.etag, thread: res.notModified ? null : threadFromIssue(res.data) }
  }

  /** Conditional latest-comments fetch for the WatchHub poller (304 = unchanged). */
  async listCommentsConditional(repo, number, etag, { perPage = 100 } = {}) {
    const r = normalizeRepo(repo)
    const n = normalizeNumber(number)
    const params = new URLSearchParams({ per_page: String(perPage) })
    const res = await this.#conditional(`/repos/${r}/issues/${n}/comments?${params}`, etag)
    return {
      notModified: res.notModified,
      etag: res.etag,
      comments: res.notModified ? null : (Array.isArray(res.data) ? res.data : []).map(commentFromApi)
        .sort((a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0)),
    }
  }

  /** Create a new issue (optionally labeled) and return the normalized thread. */
  async createIssue(repo, title, body = '', labels = undefined) {
    const r = normalizeRepo(repo)
    const payload = { title, body }
    if (Array.isArray(labels) && labels.length) payload.labels = labels
    const created = await this.#json('POST', `/repos/${r}/issues`, { body: payload })
    return threadFromIssue(created)
  }

  /**
   * Branches with their latest commit (GraphQL, one request), newest commit
   * first. Each branch: { name, sha, message, author, date, url, isDefault }.
   */
  async repoBranches(repo, { limit = 30 } = {}) {
    const r = normalizeRepo(repo)
    const [owner, name] = r.split('/')
    const take = Math.max(1, Math.min(100, Number(limit) || 30))
    // NOTE: orderBy TAG_COMMIT_DATE on refs was observed NOT to return branches
    // newest-first, so fetch up to 100 heads unordered and sort by committedDate
    // in JS before slicing. (Repos with >100 branches may miss some.)
    const query = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
    refs(refPrefix: "refs/heads/", first: 100) {
      nodes {
        name
        target {
          ... on Commit { oid messageHeadline committedDate author { name user { login } } }
        }
      }
    }
  }
}`
    const data = await this.#json('POST', '/graphql', { body: { query, variables: { owner, name } } })
    if (Array.isArray(data?.errors) && data.errors.length > 0) {
      throw new GitHubError(`GitHub GraphQL: ${data.errors.map((e) => e?.message ?? String(e)).join('; ')}`)
    }
    const repoData = data?.data?.repository
    if (!repoData) throw new GitHubError('GitHub GraphQL: repository not found')
    const defaultBranch = repoData.defaultBranchRef?.name ?? null
    const nodes = repoData.refs?.nodes ?? []
    const branches = nodes
      .filter((n) => n && n.name && n.target)
      .map((n) => ({
        name: String(n.name),
        sha: String(n.target.oid ?? ''),
        message: String(n.target.messageHeadline ?? ''),
        author: n.target.author?.user?.login ?? n.target.author?.name ?? '',
        date: String(n.target.committedDate ?? ''),
        url: `https://github.com/${r}/tree/${encodeURIComponent(String(n.name))}`,
        isDefault: n.name === defaultBranch,
      }))
      .sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0))
      .slice(0, take)
    return { defaultBranch, branches }
  }

  /** Open pull requests reduced to the fields the branch list needs. */
  async listOpenPulls(repo, { perPage = 50 } = {}) {
    const r = normalizeRepo(repo)
    const params = new URLSearchParams({ state: 'open', per_page: String(perPage) })
    const list = await this.#json('GET', `/repos/${r}/pulls?${params}`)
    return (Array.isArray(list) ? list : []).map((p) => ({
      number: p.number,
      title: String(p.title ?? ''),
      head: String(p.head?.ref ?? ''),
      url: String(p.html_url ?? ''),
    }))
  }

  /** Make sure a label exists in a repo (used when creating channels anywhere). */
  /**
   * One text file at a path: { text, sha } | null when the path does not
   * exist. Used for the shared conventions file.
   */
  async readFile(repo, path) {
    const r = normalizeRepo(repo)
    const res = await this.#requestRaw('GET', `/repos/${r}/contents/${encodePath(path)}`)
    if (res.status === 404) return null
    if (!res.ok) await this.#fail(res)
    const j = await res.json()
    if (!j || typeof j.content !== 'string') return null
    return { text: Buffer.from(j.content.replace(/\n/g, ''), 'base64').toString('utf8'), sha: j.sha ?? null }
  }

  /** Create or update a text file; returns { sha }. */
  async writeFile(repo, path, text, message, sha) {
    const r = normalizeRepo(repo)
    const body = { message, content: Buffer.from(String(text ?? ''), 'utf8').toString('base64') }
    if (sha) body.sha = sha
    const res = await this.#requestRaw('PUT', `/repos/${r}/contents/${encodePath(path)}`, { body })
    if (!res.ok) await this.#fail(res)
    const j = await res.json()
    return { sha: j?.content?.sha ?? j?.commit?.sha ?? null, commit: j?.commit?.sha ?? null }
  }

  async ensureLabel(repo, name) {
    const r = normalizeRepo(repo)
    const label = String(name ?? '').trim()
    if (!label) throw new Error('label name is required')
    try {
      await this.#json('GET', `/repos/${r}/labels/${encodeURIComponent(label)}`)
      return
    } catch (err) {
      if (err?.status !== 404) throw err
    }
    try {
      await this.#json('POST', `/repos/${r}/labels`, { body: { name: label, color: '1d76db' } })
    } catch (err) {
      // 422 = already exists (race) — that's fine.
      if (err?.status !== 422) throw err
    }
  }

  /**
   * Repository facts the panel needs to explain its own links: whether the
   * repo is private (a logged-out browser gets 404 on it), its web URL, and
   * whether the viewer may push (GitHub reports this on the repo itself).
   */
  async repoInfo(repo) {
    const r = normalizeRepo(repo)
    const j = await this.#json('GET', `/repos/${r}`)
    const perms = j?.permissions ?? {}
    return {
      repo: r,
      private: Boolean(j?.private),
      url: String(j?.html_url ?? `https://github.com/${r}`),
      viewerCanWrite: Boolean(perms.push || perms.admin),
      // An organization repo can invite by email; a personal one cannot.
      org: j?.owner?.type === 'Organization' ? String(j.owner.login) : null,
      stars: Number(j?.stargazers_count) || 0,
      forks: Number(j?.forks_count) || 0,
      // GitHub's legacy watchers_count aliases stargazers_count; subscribers_count is actual watchers.
      watchers: Number(j?.subscribers_count) || 0,
      openIssues: Number(j?.open_issues_count) || 0,
      language: j?.language ? String(j.language) : '',
      pushedAt: j?.pushed_at ? String(j.pushed_at) : '',
      defaultBranch: j?.default_branch ? String(j.default_branch) : '',
      archived: Boolean(j?.archived),
      isTemplate: Boolean(j?.is_template),
      isFork: Boolean(j?.fork),
    }
  }

  /** Code contributors on the default branch, with anonymous commits aggregated once. */
  async listContributors(repo) {
    const r = normalizeRepo(repo)
    const list = await this.#json('GET', `/repos/${r}/contributors?per_page=100&anon=1`)
    const named = []
    let anonymous = 0
    for (const u of (Array.isArray(list) ? list : [])) {
      if (!u) continue
      const commits = Number(u.contributions) || 0
      if (!u.login) { anonymous += commits; continue }
      named.push({
        login: String(u.login),
        avatarUrl: String(u.avatar_url ?? ''),
        url: String(u.html_url ?? ''),
        commits,
      })
    }
    if (anonymous) named.push({ login: '', avatarUrl: '', url: '', commits: anonymous, anonymous: true })
    return named
  }

  /** Repository collaborators (members of the chat workspace). */
  async listCollaborators(repo) {
    const r = normalizeRepo(repo)
    const list = await this.#json('GET', `/repos/${r}/collaborators?per_page=100`)
    return (Array.isArray(list) ? list : []).map((u) => ({
      login: String(u.login ?? ''),
      avatarUrl: String(u.avatar_url ?? ''),
      role: String(u.role_name ?? (u.permissions?.admin ? 'admin' : u.permissions?.push ? 'write' : 'read')),
      url: String(u.html_url ?? ''),
    }))
  }

  /**
   * Invite a GitHub user to the repository. 201 = invitation sent (the user
   * must accept on GitHub before they can see a private repo); 204 = already a
   * collaborator. Only repo admins can invite; GitHub answers 404 both for an
   * unknown login and for a caller without admin, so the error says so.
   * Email is not accepted here — GitHub's collaborator API resolves logins only.
   */
  async inviteCollaborator(repo, login, permission = 'push') {
    const r = normalizeRepo(repo)
    const who = String(login ?? '').trim().replace(/^@/, '')
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(who)) throw new GitHubError('collaborator login is required (GitHub username, not email)')
    const res = await this.#requestRaw('PUT', `/repos/${r}/collaborators/${encodeURIComponent(who)}`, { body: { permission } })
    if (res.status === 404) {
      throw new GitHubError(`GitHub user @${who} not found, or you are not an admin of ${r} (inviting requires admin)`, 404)
    }
    if (!res.ok) await this.#fail(res)
    if (res.status === 201) return { login: who, invited: true, pending: true }
    return { login: who, invited: false, pending: false }
  }

  /**
   * Email invites exist ONLY at the organization level (GitHub has no email
   * invite for repo collaborators). 201 = invitation pending (GitHub mails the
   * person); 204 = already a member. Once they accept they can see the org's
   * private repos, so a later collaborator add is a no-op.
   */
  async inviteOrgMemberByEmail(org, email) {
    const o = String(org ?? '').trim().replace(/^@/, '')
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(o)) throw new GitHubError('organization login is required')
    const e = String(email ?? '').trim()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new GitHubError('a valid email is required')
    const res = await this.#requestRaw('POST', `/orgs/${encodeURIComponent(o)}/invitations`, { body: { email: e, role: 'direct_member' } })
    if (res.status === 404) throw new GitHubError(`organization ${o} not found, or you are not its admin`, 404)
    if (!res.ok) await this.#fail(res)
    if (res.status === 201) return { email: e, invited: true, pending: true }
    return { email: e, invited: false, pending: false }
  }

  /** Organization invitation by GitHub username (GitHub resolves the login). */
  async inviteOrgMemberByLogin(org, login) {
    const o = String(org ?? '').trim().replace(/^@/, '')
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(o)) throw new GitHubError('organization login is required')
    const who = String(login ?? '').trim().replace(/^@/, '')
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(who)) throw new GitHubError('a GitHub username is required')
    const res = await this.#requestRaw('POST', `/orgs/${encodeURIComponent(o)}/invitations`, { body: { invitee_login: who, role: 'direct_member' } })
    if (res.status === 404) throw new GitHubError(`organization ${o} or user @${who} not found, or you are not its admin`, 404)
    if (!res.ok) await this.#fail(res)
    if (res.status === 201) return { login: who, invited: true, pending: true }
    return { login: who, invited: false, pending: false }
  }

  /** Members of an organization (login + avatar), the candidates for a channel invite. */
  async listOrgMembers(org) {
    const o = String(org ?? '').trim().replace(/^@/, '')
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(o)) throw new GitHubError('organization login is required')
    const list = await this.#json('GET', `/orgs/${encodeURIComponent(o)}/members?per_page=100`)
    return (Array.isArray(list) ? list : []).map((m) => ({
      login: String(m.login ?? ''),
      avatarUrl: String(m.avatar_url ?? ''),
      url: String(m.html_url ?? ''),
    })).filter((m) => m.login)
  }

  /** Is this login an active member of the organization? 204 yes / 404 no. */
  async isOrgMember(org, login) {
    const o = String(org ?? '').trim().replace(/^@/, '')
    const who = String(login ?? '').trim().replace(/^@/, '')
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(o) || !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(who)) return false
    const res = await this.#requestRaw('GET', `/orgs/${encodeURIComponent(o)}/members/${encodeURIComponent(who)}`)
    if (res.status === 204) return true
    if (res.status === 404) return false
    await this.#fail(res)
    return false
  }

  /** The org that owns this repo, or null for a user-owned repo. Decides whether email invites are possible. */
  async repoOwnerOrg(repo) {
    const r = normalizeRepo(repo)
    const res = await this.#requestRaw('GET', `/repos/${r}`)
    if (!res.ok) await this.#fail(res)
    const data = await res.json()
    return data && data.owner && data.owner.type === 'Organization' ? String(data.owner.login) : null
  }

  /** Is this user already a collaborator (accepted)? Pending invites answer 404. */
  async isCollaborator(repo, login) {
    const r = normalizeRepo(repo)
    const who = String(login ?? '').trim().replace(/^@/, '')
    const res = await this.#requestRaw('GET', `/repos/${r}/collaborators/${encodeURIComponent(who)}/permission`)
    return res.status !== 404
  }

  /** Pending organization memberships (invitations) for the authenticated user. */
  async listOrganizationInvitations() {
    const list = await this.#json('GET', '/user/memberships/orgs?state=pending&per_page=100')
    return (Array.isArray(list) ? list : []).filter((m) => m && m.organization && m.organization.login && m.state !== 'active').map((m) => ({
      org: String(m.organization.login),
      role: String(m.role || 'member'),
      state: String(m.state || 'pending'),
      avatarUrl: String(m.organization.avatar_url || ''),
      url: String(m.organization.html_url || `https://github.com/${m.organization.login}`),
    }))
  }

  /** Accept a pending organization invitation by activating the viewer's membership. */
  async acceptOrganizationInvitation(org) {
    const o = String(org ?? '').trim().replace(/^@/, '')
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(o)) throw new GitHubError('organization login is required')
    const res = await this.#requestRaw('PATCH', `/user/memberships/orgs/${encodeURIComponent(o)}`, { body: { state: 'active' } })
    if (!res.ok) await this.#fail(res)
    return { ok: true, org: o }
  }

  /** Pending repository-collaborator invitations for the authenticated user. */
  async listRepositoryInvitations() {
    const list = await this.#json('GET', '/user/repository_invitations?per_page=100')
    return (Array.isArray(list) ? list : []).map((inv) => ({
      id: Number(inv.id),
      repo: String(inv.repository?.full_name ?? ''),
      private: Boolean(inv.repository?.private),
      inviter: String(inv.inviter?.login ?? ''),
      permissions: String(inv.permissions ?? ''),
      createdAt: String(inv.created_at ?? ''),
      url: String(inv.repository?.html_url ?? ''),
    })).filter((inv) => inv.id > 0 && inv.repo)
  }

  /** Accept one pending repository invitation (204). */
  async acceptRepositoryInvitation(id) {
    const n = Number(id)
    if (!Number.isSafeInteger(n) || n <= 0) throw new GitHubError('invalid repository invitation id')
    const res = await this.#requestRaw('PATCH', `/user/repository_invitations/${n}`)
    if (!res.ok) await this.#fail(res)
    return { ok: true, id: n }
  }

  /** Decline one pending repository invitation (204). */
  async declineRepositoryInvitation(id) {
    const n = Number(id)
    if (!Number.isSafeInteger(n) || n <= 0) throw new GitHubError('invalid repository invitation id')
    const res = await this.#requestRaw('DELETE', `/user/repository_invitations/${n}`)
    if (!res.ok) await this.#fail(res)
    return { ok: true, id: n }
  }

  /** Update an issue's title / body / state (a channel is an issue). */
  /**
   * Upload an image as a GitHub user attachment (the URL shape the web editor
   * produces: https://github.com/user-attachments/assets/<uuid>). GitHub has
   * no public attachment API; the web UI's single-request uploads.github.com
   * flow accepts a push-capable token and raw bytes for images/videos, scoped
   * to the repository's visibility. Throws with the server's reason otherwise.
   */
  async uploadImage(repo, { name = 'image.png', contentType = 'image/png', data } = {}) {
    const r = normalizeRepo(repo)
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ''), 'base64')
    if (!bytes.length) throw new GitHubError('image data is required')
    const info = await this.#json('GET', `/repos/${r}`)
    const id = Number(info?.id)
    if (!Number.isSafeInteger(id) || id <= 0) throw new GitHubError('could not resolve the repository id')
    const fileName = String(name || 'image.png').replace(/[\r\n"]/g, '').slice(0, 160) || 'image.png'
    const type = String(contentType || 'image/png').trim() || 'image/png'
    const q = new URLSearchParams({ name: fileName, content_type: type, repository_id: String(id) })
    const res = await this.#fetch(`https://uploads.github.com/user-attachments/assets?${q}`, {
      method: 'POST',
      signal: globalThis.AbortSignal?.timeout ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : undefined,
      headers: {
        Authorization: `Bearer ${this.#token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': type,
        'User-Agent': 'dsh-relay',
      },
      body: bytes,
    })
    if (!res.ok) {
      let detail = ''
      try { const j = await res.json(); detail = j?.message ?? j?.error ?? '' } catch { /* not json */ }
      throw new GitHubError(`GitHub image upload failed (${res.status}): ${detail || res.statusText || 'request failed'}`, res.status)
    }
    const j = await res.json().catch(() => ({}))
    const url = String(j?.url ?? '')
    if (!/^https:\/\/github\.com\/user-attachments\//.test(url)) throw new GitHubError('GitHub image upload returned no attachment URL')
    return { url }
  }

  /**
   * Load a GitHub user attachment with the signed-in account's token. The
   * browser-facing `github.com/user-attachments/...` URL is not publicly
   * readable (it 404s without auth, even for assets in public repos); GitHub
   * answers with a short-lived pre-signed S3 redirect. Never forward our token
   * to that storage host.
   */
  async readUserAttachment(url) {
    let target
    try { target = new URL(String(url || '')) } catch { throw new GitHubError('invalid GitHub attachment URL', 400) }
    const validPath = /^\/user-attachments\/(?:assets|files)\/[A-Za-z0-9._%~/-]+$/.test(target.pathname)
    if (target.protocol !== 'https:' || target.hostname !== 'github.com' || target.port || target.username || target.password || !validPath) {
      throw new GitHubError('unsupported GitHub attachment URL', 400)
    }
    let res = await this.#fetch(target.href, {
      headers: { Authorization: `Bearer ${this.#token}`, Accept: 'image/*', 'User-Agent': 'dsh-relay' },
      redirect: 'manual',
      signal: globalThis.AbortSignal?.timeout ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : undefined,
    })
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location') || ''
      let next
      try { next = new URL(location, target) } catch { throw new GitHubError('GitHub attachment returned an invalid redirect', 502) }
      if (next.protocol !== 'https:' || !(/(^|\.)s3\.amazonaws\.com$/i.test(next.hostname) || /(^|\.)githubusercontent\.com$/i.test(next.hostname))) {
        throw new GitHubError('GitHub attachment redirected to an unsupported host', 502)
      }
      res = await this.#fetch(next.href, {
        headers: { Accept: 'image/*', 'User-Agent': 'dsh-relay' }, redirect: 'error',
        signal: globalThis.AbortSignal?.timeout ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : undefined,
      })
    }
    if (!res.ok) throw new GitHubError(`GitHub attachment download failed (${res.status})`, res.status)
    const contentType = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
    if (!/^image\/(png|jpe?g|gif|webp|bmp)$/.test(contentType)) throw new GitHubError('GitHub attachment is not an image (raster types only)', 415)
    const data = Buffer.from(await res.arrayBuffer())
    if (data.length > 20 * 1024 * 1024) throw new GitHubError('GitHub attachment is too large', 413)
    return { data, contentType }
  }

  async updateIssue(repo, number, patch = {}) {
    const r = normalizeRepo(repo)
    const n = normalizeNumber(number)
    const payload = {}
    if (typeof patch.title === 'string') payload.title = patch.title
    if (typeof patch.body === 'string') payload.body = patch.body
    if (patch.state === 'open' || patch.state === 'closed') payload.state = patch.state
    if (Array.isArray(patch.assignees)) payload.assignees = patch.assignees
    const updated = await this.#json('PATCH', `/repos/${r}/issues/${n}`, { body: payload })
    return threadFromIssue(updated)
  }

  /** Replace the issue's assignee list (logins). Used for channel subscriptions. */
  async setAssignees(repo, number, logins) {
    return this.updateIssue(repo, number, { assignees: logins })
  }

  /**
   * Sub-issue hierarchy for the repo's `relay-task` issues: number →
   * { parent: { repo, number } | null, total, completed }. One GraphQL query
   * per 100 tasks; `parent` may point at an issue in another repo of the same
   * owner (GitHub allows that). Returns {} when the repository is missing.
   */
  async taskHierarchy(repo) {
    const r = normalizeRepo(repo)
    const [owner, name] = r.split('/')
    const query = `query($owner:String!,$name:String!,$cursor:String){
      repository(owner:$owner,name:$name){
        issues(first:100, after:$cursor, states:[OPEN,CLOSED], labels:["relay-task"]){
          pageInfo { hasNextPage endCursor }
          nodes { number subIssuesSummary { total completed } parent { number repository { nameWithOwner } } }
        }
      }
    }`
    const out = {}
    let cursor = null
    for (let page = 0; page < 20; page++) {
      const data = await this.#json('POST', '/graphql', { body: { query, variables: { owner, name, cursor } } })
      if (Array.isArray(data?.errors) && data.errors.length) {
        throw new GitHubError(`GitHub GraphQL: ${data.errors.map((e) => e?.message ?? String(e)).join('; ')}`)
      }
      const repoData = data?.data?.repository
      if (!repoData) throw new GitHubError('GitHub GraphQL: repository not found')
      const conn = repoData.issues
      for (const node of conn?.nodes ?? []) {
        if (!node || node.number == null) continue
        const parent = node.parent && node.parent.number != null && node.parent.repository?.nameWithOwner
          ? { repo: String(node.parent.repository.nameWithOwner), number: String(node.parent.number) }
          : null
        out[String(node.number)] = {
          parent,
          total: Number(node.subIssuesSummary?.total ?? 0) || 0,
          completed: Number(node.subIssuesSummary?.completed ?? 0) || 0,
        }
      }
      if (!conn?.pageInfo?.hasNextPage) break
      cursor = conn.pageInfo.endCursor
      if (!cursor) break
    }
    return out
  }

  /**
   * Add `child` under `parent` as a GitHub sub-issue. The API takes the
   * child's numeric database id (not its issue number); `replace_parent`
   * lets an already-grouped task be moved to another parent.
   */
  async addSubIssue(parentRepo, parentNumber, childRepo, childNumber) {
    const pr = normalizeRepo(parentRepo), cr = normalizeRepo(childRepo)
    const pn = normalizeNumber(parentNumber), cn = normalizeNumber(childNumber)
    if (pr === cr && pn === cn) throw new GitHubError('an issue cannot be its own sub-issue')
    const child = await this.#json('GET', `/repos/${cr}/issues/${cn}`)
    const id = Number(child?.id)
    if (!Number.isSafeInteger(id) || id <= 0) throw new GitHubError('could not resolve the sub-issue id')
    const res = await this.#requestRaw('POST', `/repos/${pr}/issues/${pn}/sub_issues`, { body: { sub_issue_id: id, replace_parent: true } })
    if (!res.ok) await this.#fail(res)
    return { ok: true, parent: { repo: pr, number: pn }, child: { repo: cr, number: cn } }
  }

  /** Remove `child` from `parent`'s sub-issues (DELETE with a JSON body). */
  async removeSubIssue(parentRepo, parentNumber, childRepo, childNumber) {
    const pr = normalizeRepo(parentRepo), cr = normalizeRepo(childRepo)
    const pn = normalizeNumber(parentNumber), cn = normalizeNumber(childNumber)
    const child = await this.#json('GET', `/repos/${cr}/issues/${cn}`)
    const id = Number(child?.id)
    if (!Number.isSafeInteger(id) || id <= 0) throw new GitHubError('could not resolve the sub-issue id')
    const res = await this.#requestRaw('DELETE', `/repos/${pr}/issues/${pn}/sub_issue`, { body: { sub_issue_id: id } })
    if (!res.ok) await this.#fail(res)
    return { ok: true }
  }

  /** Search issues (title/body/comments) within one repo. */
  async searchIssues(repo, query, { perPage = 20 } = {}) {
    const r = normalizeRepo(repo)
    const q = `repo:${r} is:issue ${String(query ?? '').trim()}`.trim()
    const params = new URLSearchParams({ q, per_page: String(perPage) })
    const data = await this.#json('GET', `/search/issues?${params}`)
    return (Array.isArray(data?.items) ? data.items : []).map(threadFromIssue)
  }

  /** Post a comment as the authenticated user. */
  async postComment(repo, number, body) {
    const r = normalizeRepo(repo)
    const n = normalizeNumber(number)
    const created = await this.#json('POST', `/repos/${r}/issues/${n}/comments`, { body: { body } })
    return commentFromApi(created)
  }

  #commentId(commentId) {
    const id = Number(commentId)
    if (!Number.isInteger(id) || id <= 0) throw new Error(`invalid comment id "${commentId}"`)
    return id
  }

  async updateComment(repo, commentId, body) {
    const r = normalizeRepo(repo)
    const id = this.#commentId(commentId)
    const updated = await this.#json('PATCH', `/repos/${r}/issues/comments/${id}`, { body: { body } })
    return commentFromApi(updated)
  }

  async deleteComment(repo, commentId) {
    const r = normalizeRepo(repo)
    const id = this.#commentId(commentId)
    await this.#json('DELETE', `/repos/${r}/issues/comments/${id}`)
    return true
  }

  async listCommentReactions(repo, commentId) {
    const r = normalizeRepo(repo)
    const id = this.#commentId(commentId)
    const list = await this.#json('GET', `/repos/${r}/issues/comments/${id}/reactions?per_page=100`)
    return (Array.isArray(list) ? list : []).map((x) => ({
      id: Number(x?.id), content: normalizeReactionContent(x?.content), author: x?.user?.login ?? 'unknown',
    }))
  }

  /**
   * Reactions for every comment of an issue/PR in ONE GraphQL request
   * (instead of N REST calls — the REST N+1 was ~1.5s for a single comment).
   * Returns { supported: true, reactions: { [commentId]: [{content, count}] } }.
   */
  async listThreadReactions(repo, number) {
    const r = normalizeRepo(repo)
    const n = normalizeNumber(number)
    const [owner, name] = r.split('/')
    const query = `query($owner:String!,$name:String!,$number:Int!){
      repository(owner:$owner,name:$name){
        issueOrPullRequest(number:$number){
          ... on Issue { comments(first:100){ nodes { databaseId reactions(first:100){ nodes { content } } } } }
          ... on PullRequest { comments(first:100){ nodes { databaseId reactions(first:100){ nodes { content } } } } }
        }
      }
    }`
    const data = await this.#json('POST', '/graphql', { body: { query, variables: { owner, name, number: n } } })
    if (Array.isArray(data?.errors) && data.errors.length) {
      throw new GitHubError(`GitHub GraphQL: ${data.errors.map((e) => e?.message ?? String(e)).join('; ')}`)
    }
    const nodes = data?.data?.repository?.issueOrPullRequest?.comments?.nodes ?? []
    // GraphQL uses enum names; the panel/REST use the short REST names.
    // Both this GraphQL path and the REST path normalise through
    // normalizeReactionContent so the UI only ever sees REST names.
    const reactions = {}
    for (const node of nodes) {
      const counts = new Map()
      for (const rx of node?.reactions?.nodes ?? []) {
        const content = normalizeReactionContent(rx?.content)
        if (content) counts.set(content, (counts.get(content) || 0) + 1)
      }
      if (node?.databaseId != null) reactions[node.databaseId] = [...counts.entries()].map(([content, count]) => ({ content, count }))
    }
    return { supported: true, reactions }
  }

  async createCommentReaction(repo, commentId, content) {
    const r = normalizeRepo(repo)
    const id = this.#commentId(commentId)
    const x = await this.#json('POST', `/repos/${r}/issues/comments/${id}/reactions`, { body: { content } })
    return { id: Number(x?.id), content: String(x?.content ?? content), author: x?.user?.login ?? 'unknown' }
  }

  async deleteCommentReaction(repo, commentId, reactionId) {
    const r = normalizeRepo(repo)
    const id = this.#commentId(commentId)
    const rid = this.#commentId(reactionId)
    await this.#json('DELETE', `/repos/${r}/issues/comments/${id}/reactions/${rid}`)
    return true
  }
}
