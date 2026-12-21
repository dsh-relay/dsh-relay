/**
 * Gitee OpenAPI v5 adapter. Duck-types the GitHubClient surface used by
 * ChatService: GitHub numbers are integers, Gitee issue keys are strings like
 * "I9ABCD"; auth is an access_token query parameter (not the gh CLI).
 */
import { createHash, randomBytes } from 'node:crypto'
import { normalizeRepo } from './github.js'

export const GITEE_DEFAULT_BASE = 'https://gitee.com/api/v5'
const REQUEST_TIMEOUT_MS = 30_000

export class GiteeError extends Error {
  constructor(message, status) {
    super(message)
    this.name = 'GiteeError'
    this.status = status
  }
}

function asThread(i, repo) {
  const number = String(i?.number ?? '')
  return {
    number,
    title: String(i?.title ?? ''),
    state: String(i?.state ?? 'open'),
    isPull: Boolean(i?.pull_request),
    author: i?.user?.login ?? i?.user?.name ?? 'unknown',
    updatedAt: String(i?.updated_at ?? i?.created_at ?? ''),
    createdAt: String(i?.created_at ?? ''),
    comments: Number(i?.comments ?? 0),
    url: String(i?.html_url ?? `https://gitee.com/${repo}/issues/${encodeURIComponent(number)}`),
    body: String(i?.body ?? ''),
    // Gitee returns `assignees` on issues too; same subscription semantics as GitHub.
    assignees: Array.isArray(i?.assignees) ? i.assignees.map((u) => String(u?.login ?? u?.name ?? '')).filter(Boolean) : [],
    labels: Array.isArray(i?.labels) ? i.labels.map((l) => String(typeof l === 'string' ? l : (l?.name ?? ''))).filter(Boolean) : [],
  }
}

function asComment(c) {
  return {
    id: Number(c?.id),
    author: c?.user?.login ?? c?.user?.name ?? 'unknown',
    body: String(c?.body ?? ''),
    createdAt: String(c?.created_at ?? ''),
    url: String(c?.html_url ?? ''),
  }
}

/** Gitee pull requests use numeric ordinals; issue keys look like I9ABCD. */
const isPullNumber = (number) => /^\d+$/.test(String(number ?? '').trim())

/** One Gitee pull request in the thread shape the chat panel already renders. */
function asPullThread(p, repo) {
  const raw = String(p?.state ?? 'open').toLowerCase()
  const merged = raw === 'merged' || Boolean(p?.merged_at)
  const number = String(p?.number ?? '')
  return {
    number,
    title: String(p?.title ?? ''),
    state: merged ? 'closed' : (raw === 'open' ? 'open' : 'closed'),
    isPull: true,
    author: p?.user?.login ?? p?.user?.name ?? 'unknown',
    updatedAt: String(p?.updated_at ?? p?.created_at ?? ''),
    createdAt: String(p?.created_at ?? ''),
    comments: Number(p?.comments ?? 0) || 0,
    url: String(p?.html_url ?? `https://gitee.com/${repo}/pulls/${encodeURIComponent(number)}`),
    body: String(p?.body ?? ''),
    assignees: Array.isArray(p?.assignees) ? p.assignees.map((u) => String(u?.login ?? u?.name ?? '')).filter(Boolean) : [],
    labels: Array.isArray(p?.labels) ? p.labels.map((l) => String(typeof l === 'string' ? l : (l?.name ?? ''))).filter(Boolean) : [],
  }
}

export class GiteeClient {
  #token
  #apiBase
  #fetch

  constructor({ token, apiBase = GITEE_DEFAULT_BASE, fetchImpl = globalThis.fetch } = {}) {
    if (!token) throw new Error('Gitee access token is required (config.token or GITEE_TOKEN)')
    if (typeof fetchImpl !== 'function') throw new Error('fetch is not available')
    this.#token = String(token)
    this.#apiBase = String(apiBase).replace(/\/+$/, '')
    this.#fetch = fetchImpl
  }

  #url(path, query = {}) {
    const p = new URLSearchParams()
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v))
    p.set('access_token', this.#token)
    return `${this.#apiBase}${path}?${p}`
  }

  #id(number) {
    const s = String(number ?? '').trim()
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(s)) throw new Error(`invalid issue/PR number "${number}"`)
    return encodeURIComponent(s)
  }

  #pair(repo) {
    const r = normalizeRepo(repo)
    const [owner, name] = r.split('/')
    return { r, owner, name }
  }

  async #json(method, path, { query = {}, form } = {}) {
    // Gitee v5 write endpoints take formData (application/x-www-form-urlencoded),
    // not a JSON body (per the official OpenAPI doc).
    const res = await this.#fetch(this.#url(path, query), {
      method,
      signal: globalThis.AbortSignal?.timeout ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : undefined,
      headers: { Accept: 'application/json', ...(form !== undefined ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
      body: form !== undefined ? new URLSearchParams(form).toString() : undefined,
    })
    if (!res.ok) {
      let detail = ''
      try { const j = await res.json(); detail = j?.message ?? j?.error ?? '' } catch { /* not JSON */ }
      throw new GiteeError(`Gitee ${res.status}: ${detail || res.statusText || 'request failed'}`, res.status)
    }
    if (res.status === 204) return null
    const text = await res.text()
    return text ? JSON.parse(text) : null
  }

  async viewer() {
    const u = await this.#json('GET', '/user')
    return { login: String(u.login ?? u.name ?? ''), name: String(u.name ?? ''), avatarUrl: String(u.avatar_url ?? '') }
  }

  /** Repositories the token can see. Gitee has no server-side push sort; order as returned. */
  async listRepos({ limit = 30 } = {}) {
    const list = await this.#json('GET', '/user/repos', { query: { per_page: Math.min(100, Math.max(1, limit)) } })
    return (Array.isArray(list) ? list : []).map((r) => ({
      name: String(r.full_name ?? ''),
      private: Boolean(r.private),
      pushedAt: String(r.pushed_at ?? r.updated_at ?? ''),
      description: String(r.description ?? ''),
      fork: false,
      url: String(r.html_url ?? '').replace(/\.git$/, ''),
    }))
  }

  async listThreads(repo, { state = 'all', perPage = 30, labels } = {}) {
    const { r, owner, name } = this.#pair(repo)
    // Gitee defaults to state=open when omitted, so send `all` explicitly.
    const query = { per_page: perPage, page: 1, state: state || 'all' }
    if (labels) query.labels = Array.isArray(labels) ? labels.join(',') : String(labels)
    const [list, pulls] = await Promise.all([
      this.#json('GET', `/repos/${owner}/${name}/issues`, { query }),
      // Gitee keeps pull requests out of the issues endpoint. Project threads
      // should show them too (same as GitHub), but a label listing (channels)
      // must stay issues-only.
      labels
        ? Promise.resolve([])
        : this.#json('GET', `/repos/${owner}/${name}/pulls`, { query: { per_page: perPage, page: 1, state: state === 'open' ? 'open' : 'all' } }).catch(() => []),
    ])
    const threads = (Array.isArray(list) ? list : []).map((i) => asThread(i, r))
    if (Array.isArray(pulls)) threads.push(...pulls.map((p) => asPullThread(p, r)))
    return threads
  }

  async getThread(repo, number) {
    const { r, owner, name } = this.#pair(repo)
    if (isPullNumber(number)) {
      try {
        return asPullThread(await this.#json('GET', `/repos/${owner}/${name}/pulls/${this.#id(number)}`), r)
      } catch (err) {
        if (err?.status !== 404) throw err
      }
    }
    return asThread(await this.#json('GET', `/repos/${owner}/${name}/issues/${this.#id(number)}`), r)
  }

  async listCommentsPage(repo, number, { perPage = 100, page = 1 } = {}) {
    const { owner, name } = this.#pair(repo)
    // order=desc gets the LATEST comments first; reverse for oldest-first display.
    const kind = isPullNumber(number) ? 'pulls' : 'issues'
    const currentPage = Math.max(1, Number.parseInt(String(page), 10) || 1)
    const list = await this.#json('GET', `/repos/${owner}/${name}/${kind}/${this.#id(number)}/comments`, { query: { per_page: perPage, page: currentPage, order: 'desc' } })
    // Gitee's comment payload has no html_url; its web UI anchors a comment at
    // `#note_<id>` on the issue page, so compose that from what we do have.
    const base = `https://gitee.com/${owner}/${name}/${kind}/${encodeURIComponent(String(number))}`
    const rows = Array.isArray(list) ? list : []
    const comments = rows.map(asComment).reverse()
      .map((c) => (c.url ? c : { ...c, url: `${base}#note_${c.id}` }))
    return { comments, page: currentPage, hasEarlier: rows.length >= perPage }
  }

  async listComments(repo, number, { perPage = 100 } = {}) {
    return (await this.listCommentsPage(repo, number, { perPage })).comments
  }

  async postComment(repo, number, body) {
    const { owner, name } = this.#pair(repo)
    const kind = isPullNumber(number) ? 'pulls' : 'issues'
    const c = await this.#json('POST', `/repos/${owner}/${name}/${kind}/${this.#id(number)}/comments`, { form: { body } })
    return asComment(c)
  }

  #commentId(id) {
    const s = String(id ?? '').trim()
    if (!/^\d+$/.test(s)) throw new Error(`invalid comment id "${id}"`)
    return s
  }

  async updateComment(repo, commentId, body) {
    const { owner, name } = this.#pair(repo)
    const id = this.#commentId(commentId)
    try {
      return asComment(await this.#json('PATCH', `/repos/${owner}/${name}/issues/comments/${id}`, { form: { body } }))
    } catch (err) {
      if (err?.status !== 404) throw err
      // Gitee keeps PR comments on their own endpoint; the caller only hands us the id.
      return asComment(await this.#json('PATCH', `/repos/${owner}/${name}/pulls/comments/${id}`, { form: { body } }))
    }
  }

  async deleteComment(repo, commentId) {
    const { owner, name } = this.#pair(repo)
    const id = this.#commentId(commentId)
    try {
      await this.#json('DELETE', `/repos/${owner}/${name}/issues/comments/${id}`)
    } catch (err) {
      if (err?.status !== 404) throw err
      await this.#json('DELETE', `/repos/${owner}/${name}/pulls/comments/${id}`)
    }
    return true
  }

  /** Gitee: POST /repos/{owner}/issues with repo as a form field. */
  async createIssue(repo, title, body = '', labels = undefined) {
    const { r, owner, name } = this.#pair(repo)
    const form = { repo: name, title, body }
    if (Array.isArray(labels) && labels.length) form.labels = labels.join(',')
    return asThread(await this.#json('POST', `/repos/${owner}/issues`, { form }), r)
  }

  /** Gitee: PATCH /repos/{owner}/issues/{number} with repo as a form field. */
  async updateIssue(repo, number, patch = {}) {
    const { r, owner, name } = this.#pair(repo)
    const form = { repo: name }
    if (typeof patch.title === 'string') form.title = patch.title
    if (typeof patch.body === 'string') form.body = patch.body
    if (patch.state === 'open' || patch.state === 'closed') form.state = patch.state
    if (Array.isArray(patch.assignees)) form.assignees = patch.assignees.join(',')
    return asThread(await this.#json('PATCH', `/repos/${owner}/issues/${this.#id(number)}`, { form }), r)
  }

  /** Replace the issue's assignee list (logins). Used for channel subscriptions. */
  async setAssignees(repo, number, logins) {
    return this.updateIssue(repo, number, { assignees: logins })
  }

  /** Gitee counterpart of repoInfo: `private` flag, web URL, viewer push permission. */
  async repoInfo(repo) {
    const { r, owner, name } = this.#pair(repo)
    const j = await this.#json('GET', `/repos/${owner}/${name}`)
    // Gitee: `private: true` or `public: false` both mean not public; the
    // viewer's ability is in `permission` (push/admin) or `$permissions`.
    const perm = j?.permission ?? j?.$permissions ?? {}
    return {
      repo: r,
      private: Boolean(j?.private) || j?.public === false,
      url: String(j?.html_url ?? `https://gitee.com/${r}`).replace(/\.git$/, ''),
      viewerCanWrite: Boolean(perm.push || perm.admin),
      stars: Number(j?.stargazers_count) || 0,
      forks: Number(j?.forks_count) || 0,
      watchers: Number(j?.watches_count ?? j?.watchers_count) || 0,
      openIssues: Number(j?.open_issues_count) || 0,
      language: j?.language ? String(j.language) : '',
      pushedAt: j?.pushed_at ? String(j.pushed_at) : '',
      defaultBranch: j?.default_branch ? String(j.default_branch) : '',
      archived: Boolean(j?.archived),
      isTemplate: false,
      isFork: Boolean(j?.fork),
    }
  }

  async listCollaborators(repo) {
    const { owner, name } = this.#pair(repo)
    const list = await this.#json('GET', `/repos/${owner}/${name}/collaborators`, { query: { per_page: 100 } })
    return (Array.isArray(list) ? list : []).map((u) => {
      // Gitee v5 returns a `permissions` object ({ pull, push, admin }) — not
      // `permission`/`role_name` like GitHub. Map it to our role vocabulary.
      const perms = u.permissions ?? {}
      const role = perms.admin ? 'admin' : perms.push ? 'write' : perms.pull ? 'read'
        : String(u.permission ?? u.role_name ?? 'member')
      return {
        login: String(u.login ?? u.name ?? ''),
        name: String(u.name ?? ''),
        avatarUrl: String(u.avatar_url ?? ''),
        role,
        url: String(u.html_url ?? ''),
      }
    })
  }

  /**
   * Read a repository file through Gitee's contents API. Gitee answers an
   * object for a file and [] / an array for a directory or a missing path.
   */
  async readFile(repo, path) {
    const { owner, name } = this.#pair(repo)
    const encoded = String(path ?? '').split('/').map(encodeURIComponent).join('/')
    let j
    try {
      j = await this.#json('GET', `/repos/${owner}/${name}/contents/${encoded}`)
    } catch (err) {
      if (err?.status === 404) return null
      throw err
    }
    const file = Array.isArray(j) ? j.find((x) => x && x.type !== 'dir' && typeof x.content === 'string') : j
    if (!file || typeof file.content !== 'string') return null
    const raw = file.content.replace(/\n/g, '')
    const text = file.encoding === 'base64' || !file.encoding ? Buffer.from(raw, 'base64').toString('utf8') : raw
    return { text, sha: file.sha ?? null }
  }

  /** Raw bytes of one repository file (used to proxy uploaded images to the panel). */
  async readBinary(repo, path) {
    const { owner, name } = this.#pair(repo)
    const encoded = String(path ?? '').split('/').map(encodeURIComponent).join('/')
    const j = await this.#json('GET', `/repos/${owner}/${name}/contents/${encoded}`)
    const file = Array.isArray(j) ? j.find((x) => x && x.type !== 'dir' && typeof x.content === 'string') : j
    if (!file || typeof file.content !== 'string') throw new Error('file not found: ' + path)
    return Buffer.from(file.content.replace(/\n/g, ''), file.encoding === 'base64' || !file.encoding ? 'base64' : 'utf8')
  }

  /** Create (POST, no sha) or update (PUT, with sha) a text file; returns { sha, commit }. */
  async writeFile(repo, path, text, message, sha) {
    const { owner, name } = this.#pair(repo)
    const encoded = String(path ?? '').split('/').map(encodeURIComponent).join('/')
    const form = { content: Buffer.from(String(text ?? ''), 'utf8').toString('base64'), message: String(message ?? 'update file') }
    if (sha) form.sha = String(sha)
    const j = await this.#json(sha ? 'PUT' : 'POST', `/repos/${owner}/${name}/contents/${encoded}`, { form })
    return { sha: j?.content?.sha ?? j?.commit?.sha ?? null, commit: j?.commit?.sha ?? null }
  }

  /** Repository search for the setup picker (same shape as the GitHub client). */
  async searchRepos(q, { limit = 30 } = {}) {
    const term = String(q ?? '').trim()
    if (!term) return []
    const list = await this.#json('GET', '/search/repositories', { query: { q: term, per_page: Math.min(100, Math.max(1, limit)) } })
    return (Array.isArray(list) ? list : []).map((r) => ({
      name: String(r.full_name ?? r.human_name ?? r.name ?? ''),
      private: Boolean(r.private) || r.public === false,
      pushedAt: String(r.pushed_at ?? r.updated_at ?? ''),
      description: String(r.description ?? ''),
      fork: Boolean(r.fork),
      url: String(r.html_url ?? r.url ?? '').replace(/\.git$/, ''),
    }))
  }

  /**
   * Gitee has no attachment/upload API, so an image is committed under
   * .relay/attachments/ (default branch) and referenced by its raw URL. Works
   * for public repositories; private repositories may need a Gitee login to
   * view the image. Returns { url }.
   */
  async uploadImage(repo, { name = 'image.png', contentType = 'image/png', data } = {}) {
    const { owner, name: repoName } = this.#pair(repo)
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ''), 'base64')
    if (!bytes.length) throw new Error('image data is required')
    const ext = ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/bmp': 'bmp' })[String(contentType || '').toLowerCase()]
    if (!ext) throw new Error('only raster image uploads are supported (png, jpeg, gif, webp, bmp)')
    const info = await this.#json('GET', `/repos/${owner}/${repoName}`)
    const branch = String(info?.default_branch ?? 'master') || 'master'
    const file = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}.${ext}`
    const path = `.relay/attachments/${file}`
    const encoded = path.split('/').map(encodeURIComponent).join('/')
    await this.#json('POST', `/repos/${owner}/${repoName}/contents/${encoded}`, {
      form: { content: bytes.toString('base64'), message: `relay: attach ${String(name || file).slice(0, 80)}`, branch },
    })
    return { url: `https://gitee.com/${owner}/${repoName}/raw/${encodeURIComponent(branch)}/${encoded}` }
  }

  /** Make sure a label exists in a repo (Gitee labels API, form-urlencoded). */
  async ensureLabel(repo, name) {
    const { owner, name: repoName } = this.#pair(repo)
    const label = String(name ?? '').trim()
    if (!label) throw new Error('label name is required')
    try {
      await this.#json('GET', `/repos/${owner}/${repoName}/labels/${encodeURIComponent(label)}`)
      return
    } catch (err) {
      if (err?.status !== 404) throw err
    }
    try {
      // Gitee wants a 6-digit hex without '#' (with '#' -> 400 Color请输入正确的16进制颜色值).
      await this.#json('POST', `/repos/${owner}/${repoName}/labels`, { form: { name: label, color: '1d76db' } })
    } catch (err) {
      if (err?.status !== 422) throw err
    }
  }

  /** Open pull requests for the branch list (same shape as the GitHub client). */
  async listOpenPulls(repo, { perPage = 50 } = {}) {
    const { owner, name } = this.#pair(repo)
    const list = await this.#json('GET', `/repos/${owner}/${name}/pulls`, { query: { state: 'open', per_page: perPage } })
    return (Array.isArray(list) ? list : []).map((p) => ({
      number: p.number,
      title: String(p.title ?? ''),
      head: String(p.head?.ref ?? ''),
      url: String(p.html_url ?? ''),
    }))
  }

  /**
   * Gitee's global /search/issues requires an extra token scope (we saw 403 with
   * a repo-level token). The repository issue list has a `q` keyword filter and
   * works with the normal projects scope, so use that instead.
   */
  async searchIssues(repo, query, { perPage = 20 } = {}) {
    const { r, owner, name } = this.#pair(repo)
    const list = await this.#json('GET', `/repos/${owner}/${name}/issues`, {
      query: { q: query, state: 'all', per_page: perPage },
    })
    return (Array.isArray(list) ? list : []).map((i) => asThread(i, r))
  }

  /**
   * REST only (Gitee has no GraphQL): the branch list carries just a sha, so
   * each branch's detail endpoint supplies its last commit. The repo object
   * names the default branch, which the branch list does not mark.
   */
  async repoBranches(repo, { limit = 30 } = {}) {
    const { r, owner, name } = this.#pair(repo)
    const [list, info] = await Promise.all([
      this.#json('GET', `/repos/${owner}/${name}/branches`, { query: { per_page: 100 } }),
      this.#json('GET', `/repos/${owner}/${name}`).catch(() => null),
    ])
    const defaultBranch = info?.default_branch ? String(info.default_branch) : null
    const raw = (Array.isArray(list) ? list : []).slice(0, limit)
    const branches = await Promise.all(raw.map(async (b) => {
      const branch = String(b.name ?? '')
      let detail = null
      try { detail = await this.#json('GET', `/repos/${owner}/${name}/branches/${encodeURIComponent(branch)}`) } catch { /* list data is enough */ }
      const c = detail?.commit ?? b.commit ?? {}
      const meta = c.commit ?? {}
      return {
        name: branch,
        sha: String(c.sha ?? ''),
        message: String(meta.message ?? '').split('\n')[0].slice(0, 200),
        author: String(meta.author?.name ?? c.author?.login ?? ''),
        date: String(meta.author?.date ?? ''),
        url: `https://gitee.com/${r}/tree/${encodeURIComponent(branch)}`,
        isDefault: Boolean(defaultBranch) && branch === defaultBranch,
      }
    }))
    branches.sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0))
    return { defaultBranch, branches }
  }

  /**
   * One pull request for the intent card. Gitee's pull payload has no
   * additions/deletions/changed_files, so the counts come from the files list
   * (patches are dropped, like GitHub). mergeable maps to dirty/clean.
   */
  async pullRequest(repo, number) {
    const { owner, name } = this.#pair(repo)
    const key = this.#id(number)
    const [pr, files] = await Promise.all([
      this.#json('GET', `/repos/${owner}/${name}/pulls/${key}`),
      this.pullRequestFiles(repo, number).catch(() => []),
    ])
    const raw = String(pr?.state ?? 'open').toLowerCase()
    const merged = raw === 'merged' || Boolean(pr?.merged_at)
    const num = Number(pr?.number ?? number)
    return {
      number: Number.isFinite(num) ? num : String(number),
      title: String(pr?.title ?? ''),
      body: String(pr?.body ?? ''),
      state: merged ? 'merged' : (raw === 'open' ? 'open' : 'closed'),
      draft: Boolean(pr?.draft),
      merged,
      mergedAt: String(pr?.merged_at ?? ''),
      additions: files.reduce((sum, f) => sum + (Number(f.additions) || 0), 0),
      deletions: files.reduce((sum, f) => sum + (Number(f.deletions) || 0), 0),
      changedFiles: files.length,
      mergeable: pr?.mergeable === undefined ? null : Boolean(pr.mergeable),
      mergeableState: pr?.mergeable === false ? 'dirty' : (pr?.mergeable === true ? 'clean' : ''),
      author: String(pr?.user?.login ?? pr?.user?.name ?? ''),
      createdAt: String(pr?.created_at ?? ''),
      updatedAt: String(pr?.updated_at ?? ''),
      headRef: String(pr?.head ?? ''),
      baseRef: String(pr?.base ?? ''),
      url: String(pr?.html_url ?? ''),
    }
  }

  /** Files a PR touches (name, status, +/-); patches are deliberately not read. */
  async pullRequestFiles(repo, number) {
    const { owner, name } = this.#pair(repo)
    const list = await this.#json('GET', `/repos/${owner}/${name}/pulls/${this.#id(number)}/files`, { query: { per_page: 100 } })
    return (Array.isArray(list) ? list : [])
      .filter((f) => f && f.filename)
      .map((f) => ({ filename: String(f.filename), status: String(f.status ?? 'changed'), additions: Number(f.additions ?? 0) || 0, deletions: Number(f.deletions ?? 0) || 0 }))
  }

  /** Merge a pull request (form merge_method) and verify the resulting state. */
  async mergePull(repo, number, method = 'merge') {
    const { owner, name } = this.#pair(repo)
    const key = this.#id(number)
    const mergeMethod = ['merge', 'squash', 'rebase'].includes(method) ? method : 'merge'
    await this.#json('PUT', `/repos/${owner}/${name}/pulls/${key}/merge`, { form: { merge_method: mergeMethod } })
    // Gitee's merge endpoint documents no body; re-read the PR to report truth.
    try {
      const p = await this.#json('GET', `/repos/${owner}/${name}/pulls/${key}`)
      const merged = String(p?.state ?? '').toLowerCase() === 'merged' || Boolean(p?.merged_at)
      return { merged, message: merged ? '' : 'Gitee did not merge the pull request' }
    } catch {
      return { merged: true, message: '' }
    }
  }

  /** Gitee notification payloads differ; the polling watcher is disabled for gitee in the Host. */
  async notifications() { return { notModified: true, etag: null, items: [] } }

  #etag(value) { return '"' + createHash('sha1').update(JSON.stringify(value)).digest('hex') + '"' }

  async getThreadConditional(repo, number, etag) {
    const thread = await this.getThread(repo, number)
    const e = this.#etag(thread)
    return { notModified: e === etag, etag: e, thread: e === etag ? null : thread }
  }

  async listCommentsConditional(repo, number, etag, { perPage = 100 } = {}) {
    const comments = await this.listComments(repo, number, { perPage })
    const e = this.#etag(comments)
    return { notModified: e === etag, etag: e, comments: e === etag ? null : comments }
  }
}
