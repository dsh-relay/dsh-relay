/**
 * Local checkouts and cloning for Relay projects.
 *
 * DSH knows every registered workspace directory. Codex does not expose that
 * registry to MCP servers, so the plugin scans configured workspace roots for
 * Git checkouts with a GitHub/Gitee remote and can clone a new repository into
 * the first available root. Credentials travel through GIT_ASKPASS and never
 * appear in argv or .git/config.
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'

import { parseRepoRef } from './provider.js'

const execFileAsync = promisify(execFile)

const LOCAL_SCAN_SKIP = new Set([
  'node_modules', 'vendor', 'dist', 'build', 'out', 'coverage', 'target',
  '.next', '.nuxt', '.cache', '.venv', 'venv', '__pycache__', 'Library',
])

function stripGitSuffix(name) {
  return name.replace(/\.git$/i, '').replace(/\/+$/, '')
}

export function parseGiteeRemote(url) {
  const value = String(url ?? '').trim()
  if (!value) return null
  let match = /^(?:https?|ssh|git):\/\/(?:[^@/\s]+@)?gitee\.com(?::\d+)?\/([^\s/]+)\/([^\s/]+?)\/?$/.exec(value)
  if (match) return `${match[1]}/${stripGitSuffix(match[2])}`
  match = /^(?:[^@/\s]+@)?gitee\.com:([^\s/]+)\/([^\s/]+?)\/?$/.exec(value)
  if (match) return `${match[1]}/${stripGitSuffix(match[2])}`
  return null
}

export function parseGitHubRemote(url) {
  const value = String(url ?? '').trim()
  if (!value) return null
  let match = /^(?:https?|ssh|git):\/\/(?:[^@/\s]+@)?github\.com(?::\d+)?\/([^\s/]+)\/([^\s/]+?)\/?$/.exec(value)
  if (match) return `${match[1]}/${stripGitSuffix(match[2])}`
  match = /^(?:[^@/\s]+@)?github\.com:([^\s/]+)\/([^\s/]+?)\/?$/.exec(value)
  if (match) return `${match[1]}/${stripGitSuffix(match[2])}`
  return null
}

async function remotesOf(cwd) {
  if (typeof cwd !== 'string' || !cwd) return []
  let stdout
  try {
    const out = await execFileAsync('git', ['-C', cwd, 'remote', '-v'], { timeout: 5000, maxBuffer: 200_000 })
    stdout = out.stdout
  } catch {
    return []
  }
  const entries = []
  for (const line of String(stdout).split('\n')) {
    const match = /^(\S+)\s+(\S+)\s+\(fetch\)\s*$/.exec(line.trim())
    if (match) entries.push({ name: match[1], url: match[2] })
  }
  return [...entries.filter((entry) => entry.name === 'origin'), ...entries.filter((entry) => entry.name !== 'origin')]
}

export async function detectGitHubRepo(cwd) {
  for (const entry of await remotesOf(cwd)) {
    const repo = parseGitHubRemote(entry.url)
    if (repo) return repo
  }
  return null
}

export async function detectGiteeRepo(cwd) {
  for (const entry of await remotesOf(cwd)) {
    const repo = parseGiteeRemote(entry.url)
    if (repo) return repo
  }
  return null
}

export async function detectRepoRef(cwd, defaultProvider = 'github') {
  const fallback = defaultProvider === 'gitee' ? 'gitee' : 'github'
  for (const entry of await remotesOf(cwd)) {
    const github = parseGitHubRemote(entry.url)
    if (github) return fallback === 'github' ? github : `github:${github}`
    const gitee = parseGiteeRemote(entry.url)
    if (gitee) return fallback === 'gitee' ? gitee : `gitee:${gitee}`
  }
  return null
}

export async function scanLocalRepos(cwd, { defaultProvider = 'github', maxDepth = 2, maxRepos = 30 } = {}) {
  if (typeof cwd !== 'string' || !cwd) return []
  const found = []
  const seen = new Set()
  let visited = 0

  async function hasGit(dir) {
    try {
      await stat(join(dir, '.git'))
      return true
    } catch {
      return false
    }
  }

  async function consider(dir) {
    const repo = await detectRepoRef(dir, defaultProvider)
    if (!repo) return
    const key = repo.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    found.push({ repo, path: dir, name: basename(dir) })
  }

  async function walk(dir, depth) {
    if (found.length >= maxRepos || visited > 300) return
    visited += 1
    if (await hasGit(dir)) await consider(dir)
    if (depth <= 0 || found.length >= maxRepos) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      if (entry.name.startsWith('.') || LOCAL_SCAN_SKIP.has(entry.name)) continue
      await walk(join(dir, entry.name), depth - 1)
      if (found.length >= maxRepos) return
    }
  }

  await walk(cwd, Math.max(0, Number(maxDepth) || 0))
  return found.sort((a, b) => a.repo.localeCompare(b.repo) || a.path.localeCompare(b.path))
}

export function expandHomePath(value, home = homedir()) {
  const raw = String(value ?? '').trim()
  if (!raw) return ''
  if (raw === '~') return home
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(home, raw.slice(2))
  return raw
}

export function defaultWorkspaceRoots({ home = homedir(), exists = existsSync } = {}) {
  return ['Documents', 'Projects', 'Developer', 'code', 'github']
    .map((name) => join(home, name))
    .filter((path) => exists(path))
}

export function normalizeWorkspaceRoots(roots, { home = homedir() } = {}) {
  if (!Array.isArray(roots) || !roots.length) return defaultWorkspaceRoots({ home })
  const out = []
  for (const item of roots) {
    const expanded = expandHomePath(item, home)
    if (!expanded) continue
    if (!isAbsolute(expanded)) throw new Error(`workspaceRoots entries must be absolute paths or start with ~: ${item}`)
    const full = resolve(expanded)
    if (!out.includes(full)) out.push(full)
  }
  return out
}

export function projectDirName(repo, defaultProvider = 'github') {
  const parsed = parseRepoRef(repo, defaultProvider)
  const last = String(parsed.bare || '').split('/').pop() || ''
  const safe = last.replace(/[^\w.-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '')
  return safe || 'project'
}

export function suggestProjectPath(repo, { defaultProvider = 'github', baseDir, exists = existsSync } = {}) {
  const docs = join(homedir(), 'Documents')
  const base = baseDir || (exists(docs) ? docs : homedir())
  const name = projectDirName(repo, defaultProvider)
  let candidate = join(base, name)
  for (let index = 2; exists(candidate); index += 1) candidate = join(base, `${name}-${index}`)
  return candidate
}

export function cleanCloneUrl(repo, defaultProvider = 'github') {
  const parsed = parseRepoRef(repo, defaultProvider)
  const host = parsed.provider === 'gitee' ? 'https://gitee.com' : 'https://github.com'
  return `${host}/${parsed.bare}.git`
}

export function redactToken(text, token) {
  let out = String(text ?? '')
  if (!token) return out
  const raw = String(token)
  out = out.split(raw).join('***')
  const encoded = encodeURIComponent(raw)
  if (encoded !== raw) out = out.split(encoded).join('***')
  return out
}

async function makeAskpass() {
  const directory = await mkdtemp(join(tmpdir(), 'relay-git-'))
  const file = join(directory, 'askpass.sh')
  await writeFile(file, [
    '#!/bin/sh',
    'case "$1" in',
    '  *Username*) printf "%s\\n" "${RELAY_GIT_USER:-x-access-token}" ;;',
    '  *) printf "%s\\n" "${RELAY_GIT_TOKEN:-}" ;;',
    'esac',
    '',
  ].join('\n'), { mode: 0o700 })
  return { directory, file }
}

export async function cloneRepo({
  repo,
  target,
  defaultProvider = 'github',
  tokens = {},
  giteeLogin = '',
  runGit,
  env: baseEnv = process.env,
} = {}) {
  const run = runGit || ((args, options) => execFileAsync('git', args, options))
  const clean = cleanCloneUrl(repo, defaultProvider)
  const parsed = parseRepoRef(repo, defaultProvider)
  const token = (parsed.provider === 'gitee' ? tokens.gitee : tokens.github) || ''
  const user = parsed.provider === 'gitee' ? (giteeLogin || 'oauth2') : 'x-access-token'
  const askpass = token ? await makeAskpass() : null
  await mkdir(dirname(target), { recursive: true })
  try {
    const env = { ...baseEnv, GIT_TERMINAL_PROMPT: '0' }
    if (askpass) Object.assign(env, { GIT_ASKPASS: askpass.file, RELAY_GIT_USER: user, RELAY_GIT_TOKEN: String(token) })
    await run(['clone', '--', clean, target], { timeout: 300000, maxBuffer: 4_000_000, env })
  } catch (error) {
    const detail = redactToken(error?.stderr || error?.message || String(error), token).trim().slice(0, 500)
    throw new Error(`git clone failed: ${detail}`)
  } finally {
    if (askpass) await rm(askpass.directory, { recursive: true, force: true }).catch(() => {})
  }
  try {
    await run(['-C', target, 'remote', 'set-url', 'origin', clean], { timeout: 10000, env: baseEnv })
  } catch (error) {
    const detail = redactToken(error?.stderr || error?.message || String(error), token).trim().slice(0, 500)
    throw new Error(`git clone succeeded but resetting the origin remote failed: ${detail}`)
  }
  return { path: target, url: clean }
}
