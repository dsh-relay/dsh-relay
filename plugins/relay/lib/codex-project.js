/**
 * Project context for a Codex thread.
 *
 * Codex does not expose a workspace registry to MCP servers and the plugin
 * process runs from its cache directory. The thread id comes from MCP call
 * metadata; the only reliable local anchor is the session_meta line at the
 * top of that thread's rollout file. Read a small prefix only, verify the id
 * inside the payload, and never scan the rest of the conversation.
 */
import { execFile } from 'node:child_process'
import { open, readdir } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const DEFAULT_TIMEOUT_MS = 1200
const DEFAULT_MAX_FILES = 240
const DEFAULT_MAX_DEPTH = 8
const FIRST_LINE_BYTES = 128 * 1024
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi

async function readFirstLine(file) {
  let handle
  try {
    handle = await open(file, 'r')
    const buffer = Buffer.allocUnsafe(FIRST_LINE_BYTES)
    const { bytesRead } = await handle.read(buffer, 0, FIRST_LINE_BYTES, 0)
    if (!bytesRead) return ''
    const text = buffer.subarray(0, bytesRead).toString('utf8')
    const newline = text.indexOf('\n')
    return (newline >= 0 ? text.slice(0, newline) : text).replace(/\r$/, '')
  } catch {
    return ''
  } finally {
    if (handle) {
      try {
        await handle.close()
      } catch {
        /* ignore */
      }
    }
  }
}

function parseSessionMeta(line, threadId, file) {
  if (!line) return null
  let row
  try {
    row = JSON.parse(line)
  } catch {
    return null
  }
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null
  if (row.type !== 'session_meta') return null
  const payload = row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload) ? row.payload : null
  if (!payload) return null
  const wanted = threadId.toLowerCase()
  const ids = [payload.id, payload.session_id, payload.sessionId]
    .filter((value) => typeof value === 'string' && value.trim())
    .map((value) => value.trim().toLowerCase())
  // Rollout files for a forked or continued thread can carry two UUIDs:
  // rollout-<time>-<session id>_<thread id>.jsonl. The header still names the
  // original session id, so the suffix in the file name is valid evidence for
  // the newer thread id.
  const nameIds = (basename(String(file || '')).match(UUID_PATTERN) || [])
    .map((value) => value.toLowerCase())
  const fork = nameIds.length === 2 && ids.includes(nameIds[0]) && nameIds[1] === wanted
  if (!ids.includes(wanted) && !fork) return null
  const rawCwd = typeof payload.cwd === 'string' ? payload.cwd.trim() : ''
  const cwd = rawCwd && isAbsolute(rawCwd) ? resolve(rawCwd) : ''
  const roots = Array.isArray(payload.runtime_workspace_roots)
    ? payload.runtime_workspace_roots
      .filter((value) => typeof value === 'string' && value.trim() && isAbsolute(value.trim()))
      .map((value) => resolve(value.trim()))
    : []
  const title = [payload.title, payload.session_title, payload.thread_name]
    .find((value) => typeof value === 'string' && value.trim())?.trim() || ''
  return { threadId, cwd, workspaceRoots: [...new Set(roots)], title, file }
}

export async function findRolloutMeta({
  codexHome = '',
  threadId = '',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxFiles = DEFAULT_MAX_FILES,
  maxDepth = DEFAULT_MAX_DEPTH,
  now = () => Date.now(),
} = {}) {
  const wanted = typeof threadId === 'string' ? threadId.trim() : ''
  if (!wanted || typeof codexHome !== 'string' || !codexHome) return null
  const roots = [join(codexHome, 'sessions'), join(codexHome, 'archived_sessions')]
  const budget = Math.max(0, Number(timeoutMs) || 0)
  const deadline = now() + budget
  const fileLimit = Number.isFinite(Number(maxFiles)) ? Math.max(0, Math.floor(Number(maxFiles))) : DEFAULT_MAX_FILES
  const depthLimit = Number.isFinite(Number(maxDepth)) ? Math.max(0, Math.floor(Number(maxDepth))) : DEFAULT_MAX_DEPTH
  const candidates = []
  let visitedDirs = 0
  let readFiles = 0
  const wantedLower = wanted.toLowerCase()
  const expired = () => now() >= deadline

  async function consider(file) {
    if (expired() || readFiles >= fileLimit) return null
    readFiles += 1
    const meta = parseSessionMeta(await readFirstLine(file), wanted, file)
    return meta
  }

  async function walk(directory, depth) {
    if (expired()) return null
    visitedDirs += 1
    if (visitedDirs > fileLimit * 4) return null
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      return null
    }
    entries.sort((left, right) => right.name.localeCompare(left.name))
    for (const entry of entries) {
      if (expired()) return null
      const full = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (depth < depthLimit) {
          const found = await walk(full, depth + 1)
          if (found) return found
        }
        continue
      }
      if (!entry.isFile()) continue
      const lower = entry.name.toLowerCase()
      if (!lower.startsWith('rollout-') || !lower.endsWith('.jsonl')) continue
      if (lower.includes(wantedLower)) {
        const found = await consider(full)
        if (found) return found
        continue
      }
      if (candidates.length < fileLimit) candidates.push(full)
    }
    return null
  }

  for (const root of roots) {
    if (expired()) break
    const found = await walk(root, 0)
    if (found) return found
  }
  for (const file of candidates) {
    if (expired() || readFiles >= fileLimit) break
    const found = await consider(file)
    if (found) return found
  }
  return null
}

export async function gitTopLevel(cwd) {
  if (typeof cwd !== 'string' || !cwd) return ''
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
      timeout: 3000,
      maxBuffer: 64 * 1024,
    })
    const path = String(stdout || '').trim()
    return path && isAbsolute(path) ? resolve(path) : ''
  } catch {
    return ''
  }
}

export function checkoutName(path) {
  return basename(String(path || '')) || String(path || '')
}
