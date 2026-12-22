/**
 * Project: several repositories that deliver one product together.
 *
 * A project is not a repository alias: `frontend` and `backend` are two repos,
 * one project. The single-repo case is still a project of one repo.
 *
 * Definitions come from the plugin config (`followupProjects`: [{ name, repos }],
 * the shape follow-up queries already use) and, optionally, from a
 * `.pair/project.json` in a Session's working directory:
 *
 *   { "name": "acme-login", "repos": ["acme/frontend", "acme/api"] }
 *
 * Repo refs may carry a provider prefix (github:/gitee:); membership compares
 * the bare owner/name so a prefixed ref and a bare one still match.
 */

/** `github:o/r` → `o/r`; leaves other strings alone. */
export function bareRepo(ref) {
  return String(ref ?? '').trim().replace(/^(github|gitee):/i, '')
}

/** Same repository regardless of provider prefix / case. */
export function sameRepo(a, b) {
  const x = bareRepo(a).toLowerCase()
  return Boolean(x) && x === bareRepo(b).toLowerCase()
}

/** Parse `.pair/project.json` content; null when it is not a usable project. */
export function readProjectFile(text) {
  let parsed
  try { parsed = JSON.parse(String(text ?? '')) } catch { return null }
  return normalizeProject(parsed)
}

/** Validate and trim one project definition; throws on an invalid shape. */
export function normalizeProject(input) {
  const name = String(input?.name ?? '').trim()
  if (!name || name.length > 80) throw new Error('project name must be 1-80 characters')
  const repos = Array.isArray(input?.repos) ? [...new Set(input.repos.map((r) => String(r).trim()).filter(Boolean))] : []
  if (!repos.length) throw new Error('project needs at least one repository')
  for (const r of repos) {
    const bare = r.replace(/^(?:github|gitee):/i, '')
    const parts = bare.split('/')
    if (!/^(?:(?:github|gitee):)?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r) || parts.some((p) => p === '.' || p === '..')) throw new Error('invalid repository: ' + r)
  }
  const members = Array.isArray(input?.members)
    ? [...new Set(input.members.map((m) => String(m).trim()).filter(Boolean))]
    : []
  return { name, repos, ...(members.length ? { members } : {}) }
}

export class Projects {
  #list = []

  constructor(list = []) {
    for (const p of list ?? []) {
      try { this.#add(normalizeProject(p)) } catch { /* a malformed config entry does not break the others */ }
    }
  }

  #add(project) {
    const i = this.#list.findIndex((p) => p.name === project.name)
    if (i === -1) this.#list.push(project)
    else this.#list[i] = { ...this.#list[i], ...project }
    return project
  }

  /** Add a project defined by a `.pair/project.json` (or duplicate: merge repos). */
  add(input) {
    return this.#add(normalizeProject(input))
  }

  list() {
    return this.#list.map((p) => ({ ...p, repos: [...p.repos] }))
  }

  byName(name) {
    return this.#list.find((p) => p.name === name) ?? null
  }

  /** The project a repo belongs to, or null. */
  of(repo) {
    return this.#list.find((p) => p.repos.some((r) => sameRepo(r, repo))) ?? null
  }

  /** Repositories of a project by name; an unknown name that looks like a repo stays one repo. */
  reposOf(name) {
    const p = this.byName(name) ?? this.of(name)
    if (p) return [...p.repos]
    const raw = String(name ?? '')
    const bare = raw.replace(/^(?:github|gitee):/i, '')
    if (/^(?:(?:github|gitee):)?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw) && !bare.split('/').some((p) => p === '.' || p === '..')) return [raw]
    return []
  }

  /** Repos to query for a workspace: the project's repos when it has one, else the repo itself. */
  scope(repo) {
    const p = this.of(repo)
    return p ? [...p.repos] : repo ? [repo] : []
  }
}
