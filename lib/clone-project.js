/**
 * Cloning a Relay repository into a brand-new DSH project (workspace).
 *
 * A workspace is a local directory; "create a project for this repo" means
 * choosing a folder, cloning the repo into it, and registering it. This only
 * happens after the human agreed to the prompt — see index.js
 * createProjectForRepo(). Everything here is pure apart from the injected
 * git runner, so the path suggestion and the credential handling are testable
 * without network or disk.
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { parseRepoRef } from './provider.js'

const execFileAsync = promisify(execFile)

/** A filesystem-safe folder name for a repository's last path segment. */
export function projectDirName(repo, defaultProvider = 'github') {
  const parsed = parseRepoRef(repo, defaultProvider)
  const last = String(parsed.bare || '').split('/').pop() || ''
  const safe = last.replace(/[^\w.-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '')
  return safe || 'project'
}

/**
 * Where a new project for `repo` would be cloned: <baseDir>/<name>, with
 * -2, -3 … appended when that path already exists. Nothing is created here.
 * @param {string} repo
 * @param {{defaultProvider?: string, baseDir?: string, exists?: (p: string) => boolean}} [options]
 */
export function suggestProjectPath(repo, { defaultProvider = 'github', baseDir, exists = existsSync } = {}) {
  const docs = join(homedir(), 'Documents')
  const base = baseDir || (exists(docs) ? docs : homedir())
  const name = projectDirName(repo, defaultProvider)
  let candidate = join(base, name)
  for (let i = 2; exists(candidate); i++) candidate = join(base, name + '-' + i)
  return candidate
}

/** The clean, credential-free HTTPS URL a clone's origin remote should keep. */
export function cleanCloneUrl(repo, defaultProvider = 'github') {
  const parsed = parseRepoRef(repo, defaultProvider)
  const host = parsed.provider === 'gitee' ? 'https://gitee.com' : 'https://github.com'
  return host + '/' + parsed.bare + '.git'
}

/**
 * The URL git is given for the initial clone: embeds the provider token we
 * already hold (gh login / GITEE_TOKEN) so private repos clone without a
 * prompt. Never persisted: the caller resets origin to the clean URL after
 * the clone, and errors are redacted before they reach a response.
 * @deprecated Kept for callers/tests that only build URLs. cloneRepo no longer
 * passes credentials in argv; it uses GIT_ASKPASS instead.
 */
export function authenticatedCloneUrl(repo, { defaultProvider = 'github', tokens = {}, giteeLogin = '' } = {}) {
  const parsed = parseRepoRef(repo, defaultProvider)
  const clean = cleanCloneUrl(repo, defaultProvider)
  const token = parsed.provider === 'gitee' ? tokens.gitee : tokens.github
  if (!token) return clean
  const user = parsed.provider === 'gitee'
    ? (giteeLogin ? encodeURIComponent(giteeLogin) : 'oauth2')
    : 'x-access-token'
  return clean.replace('https://', 'https://' + user + ':' + encodeURIComponent(String(token)) + '@')
}

/** Temporary askpass helper — the token travels in the child environment, never argv or .git/config. */
async function makeAskpass() {
  const dir = await mkdtemp(join(tmpdir(), 'relay-git-'))
  const file = join(dir, 'askpass.sh')
  await writeFile(file, [
    '#!/bin/sh',
    'case "$1" in',
    '  *Username*) printf "%s\\n" "${RELAY_GIT_USER:-x-access-token}" ;;',
    '  *) printf "%s\\n" "${RELAY_GIT_TOKEN:-}" ;;',
    'esac',
    '',
  ].join('\n'), { mode: 0o700 })
  return { dir, file }
}

/** Hide a token (raw or URI-encoded) from text that may be shown to a person. */
export function redactToken(text, token) {
  let out = String(text ?? '')
  if (!token) return out
  const raw = String(token)
  out = out.split(raw).join('***')
  const enc = encodeURIComponent(raw)
  if (enc !== raw) out = out.split(enc).join('***')
  return out
}

/**
 * Clone `repo` into `target` and point origin at the clean URL.
 * @param {{repo: string, target: string, defaultProvider?: string, tokens?: object, giteeLogin?: string, runGit?: (args: string[], options: object) => Promise<unknown>}} options
 * @returns {Promise<{path: string, url: string}>}
 */
export async function cloneRepo({ repo, target, defaultProvider = 'github', tokens = {}, giteeLogin = '', runGit }) {
  const run = runGit || ((args, options) => execFileAsync('git', args, options))
  const clean = cleanCloneUrl(repo, defaultProvider)
  const parsed = parseRepoRef(repo, defaultProvider)
  const token = (parsed.provider === 'gitee' ? tokens.gitee : tokens.github) || ''
  const user = parsed.provider === 'gitee' ? (giteeLogin || 'oauth2') : 'x-access-token'
  const askpass = token ? await makeAskpass() : null
  await mkdir(dirname(target), { recursive: true })
  try {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' }
    if (askpass) Object.assign(env, { GIT_ASKPASS: askpass.file, RELAY_GIT_USER: user, RELAY_GIT_TOKEN: String(token) })
    await run(['clone', '--', clean, target], { timeout: 300000, maxBuffer: 4_000_000, env })
  } catch (err) {
    const detail = redactToken(err?.stderr || err?.message || String(err), token).trim().slice(0, 500)
    throw new Error('git clone failed: ' + detail)
  } finally {
    if (askpass) await rm(askpass.dir, { recursive: true, force: true }).catch(() => {})
  }
  try {
    await run(['-C', target, 'remote', 'set-url', 'origin', clean], { timeout: 10000 })
  } catch (err) {
    // The clone URL was already credential-free, but the caller asked for the
    // origin to be explicitly reset; surface a failure instead of hiding it.
    const detail = redactToken(err?.stderr || err?.message || String(err), token).trim().slice(0, 500)
    throw new Error('git clone succeeded but resetting the origin remote failed: ' + detail)
  }
  return { path: target, url: clean }
}
