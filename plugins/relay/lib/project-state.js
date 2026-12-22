/**
 * Project-scoped Relay state shared by every Relay host that serves the same
 * project checkout (the DSH panel, the Codex plugin, CLI helpers, ...).
 *
 * Why the project directory: workspace / channel / thread memory, the request
 * book, task proposals and repo-scoped follow-ups are all keyed by the repo
 * the project checkout belongs to. Keeping them beside the checkout makes the
 * two hosts share one copy without any global shared-state directory, and the
 * state moves with the workspace.
 *
 * The directory is local-only: it must never be committed. `ensureProjectStateDir`
 * drops a `.gitignore` inside `.pair/relay/` (ignoring everything) so a plain
 * `git status` stays clean even when the repository has no ignore rule yet.
 *
 * Host-local files (inbox.json, thread-sessions.json, usage.json, config and
 * tokens) deliberately stay out of here — both hosts keep their own.
 */
import { mkdir, writeFile, access } from 'node:fs/promises'
import { join } from 'node:path'

export const PROJECT_STATE_PARENT = '.pair'
export const PROJECT_STATE_DIRNAME = 'relay'
const IGNORE = '# Relay host state — local only, never commit.\n*\n'

/** `<workspace>/.pair/relay` — no I/O. */
export function projectStateDir(workspaceRoot) {
  if (!workspaceRoot) throw new Error('workspaceRoot is required for project state')
  return join(String(workspaceRoot), PROJECT_STATE_PARENT, PROJECT_STATE_DIRNAME)
}

/** One shared state file inside the project checkout (e.g. 'memory.json'). */
export function projectStateFile(workspaceRoot, name) {
  if (!name || /[\\/]/.test(String(name))) throw new Error('project state file name must be a plain file name')
  return join(projectStateDir(workspaceRoot), String(name))
}

/** Resolve a per-project shared path when the checkout is known; otherwise the host default. */
export function projectStatePathOr(workspaceRoot, name, fallback) {
  return workspaceRoot ? projectStateFile(workspaceRoot, name) : fallback
}

/** Create the directory (0700) and its local-only .gitignore. Idempotent. */
export async function ensureProjectStateDir(workspaceRoot) {
  const dir = projectStateDir(workspaceRoot)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const ignore = join(dir, '.gitignore')
  try { await access(ignore) } catch { await writeFile(ignore, IGNORE, 'utf8') }
  return dir
}
