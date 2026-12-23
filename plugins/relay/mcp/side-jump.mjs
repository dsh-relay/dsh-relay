import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import http from 'node:http'

const require = createRequire(import.meta.url)

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SIDE_PANEL_TOOLS = new Set([
  'relay_panel',
  'relay_inbox_panel',
  'relay_channel',
  'relay_read',
  'relay_list',
  'relay_pull',
  'relay_inbox',
  'relay_followup',
  'relay_task',
  'relay_comment',
  'relay_memory_draft',
  'relay_workbench',
])
const SIDE_PANEL_SETUP_ACTIONS = new Set([
  'status',
  'repos',
  'local_repos',
  'clone_repo',
  'add_repo',
  'remove_repo',
  'configure',
])

let sideServer = null
let sideServerPromise = null

function codexHome() {
  return process.env.CODEX_HOME || join(homedir(), '.codex')
}

function relayStateDir() {
  if (process.env.CODEX_RELAY_STATE_DIR) return process.env.CODEX_RELAY_STATE_DIR
  if (process.env.CODEX_RELAY_CONFIG) return dirname(process.env.CODEX_RELAY_CONFIG)
  return join(codexHome(), 'relay')
}

function lastThreadFile() {
  return join(relayStateDir(), 'last-thread.json')
}

export function extractThreadIdFromMeta(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null
  const turn = meta['x-codex-turn-metadata'] && typeof meta['x-codex-turn-metadata'] === 'object' ? meta['x-codex-turn-metadata'] : null
  const candidates = [
    meta.threadId,
    meta.thread_id,
    meta.conversationId,
    meta.conversation_id,
    turn?.threadId,
    turn?.thread_id,
  ]
  for (const value of candidates) {
    if (typeof value === 'string' && UUID_RE.test(value)) return value
  }
  return null
}

export function rememberThreadId(threadId) {
  if (typeof threadId !== 'string' || !UUID_RE.test(threadId)) return
  try {
    const file = lastThreadFile()
    mkdirSync(dirname(file), { recursive: true })
    let previous = ''
    try { previous = readFileSync(file, 'utf8') } catch {}
    if (previous.includes(threadId)) return
    writeFileSync(file, JSON.stringify({ threadId, updatedAt: Date.now() }), { mode: 0o600 })
  } catch {}
}

export function readRememberedThreadId() {
  try {
    const parsed = JSON.parse(readFileSync(lastThreadFile(), 'utf8'))
    return typeof parsed?.threadId === 'string' && UUID_RE.test(parsed.threadId) ? parsed.threadId : null
  } catch {
    return null
  }
}

export function conversationIdFromRoute(route) {
  if (typeof route !== 'string') return null
  const match = route.match(/^\/local\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?#]|$)/i)
  return match ? match[1] : null
}

export function conversationIdFromStoredRoute(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null
  let value = raw
  try { value = JSON.parse(raw) } catch {}
  const route = typeof value === 'string' ? value : value?.route
  return conversationIdFromRoute(route)
}

function readLastRouteValue() {
  const dbPath = join(codexHome(), '.codex-global-state.sqlite')
  const query = "select value from settings where key = 'desktop-last-route-v1' limit 1"
  try {
    const output = execFileSync('sqlite3', ['-readonly', dbPath, query], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] })
    return output.trim() || null
  } catch {}
  try {
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const row = db.prepare(query).get()
      return typeof row?.value === 'string' ? row.value : null
    } finally {
      db.close()
    }
  } catch {
    return null
  }
}

export function readLastConversationIdFromState() {
  return conversationIdFromStoredRoute(readLastRouteValue())
}

export function resolveJumpConversationId() {
  return readLastConversationIdFromState() || readRememberedThreadId()
}

export function buildSidePanelDeepLink(conversationId, httpUrl) {
  return `codex://threads/${encodeURIComponent(conversationId)}?browserUrl=${encodeURIComponent(httpUrl)}`
}

export function openExternalUrl(url) {
  return new Promise((resolve) => {
    if (process.env.CODEX_RELAY_NO_OPEN === '1') {
      resolve({ ok: true, skipped: true })
      return
    }
    let command = 'xdg-open'
    let args = [url]
    if (process.platform === 'darwin') {
      command = 'open'
    } else if (process.platform === 'win32') {
      command = 'cmd'
      args = ['/c', 'start', '', url]
    }
    try {
      const child = spawn(command, args, { stdio: 'ignore', detached: true })
      child.once('error', (error) => resolve({ ok: false, error }))
      child.once('spawn', () => {
        child.unref()
        resolve({ ok: true })
      })
    } catch (error) {
      resolve({ ok: false, error })
    }
  })
}

export function isSidePanelToolAllowed(name, args = {}) {
  if (name === 'relay_setup') {
    return SIDE_PANEL_SETUP_ACTIONS.has(String(args?.action || 'status'))
  }
  return typeof name === 'string' && SIDE_PANEL_TOOLS.has(name)
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

function readJsonBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('Request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {})
      } catch {
        reject(new Error('Invalid JSON body'))
      }
    })
    req.on('error', reject)
  })
}

async function startSidePanelServer({ html, callTool }) {
  const token = randomBytes(18).toString('hex')
  const basePath = `/i/${token}/`
  const pagePathFor = (conversationId) => {
    const id = typeof conversationId === 'string' && UUID_RE.test(conversationId) ? conversationId.toLowerCase() : ''
    return id ? `${basePath}c/${id}/` : basePath
  }
  const routeOf = (pathname) => {
    if (!pathname.startsWith(basePath)) return null
    const rest = pathname.slice(basePath.length)
    if (rest === '' || rest === '/') return { page: true, conversationId: '' }
    if (rest === 'rpc' || rest === 'rpc/') return { rpc: true, conversationId: '' }
    const match = /^c\/([0-9a-f-]{36})(?:\/(rpc)?)?\/?$/i.exec(rest)
    if (!match || !UUID_RE.test(match[1])) return null
    if (!match[2] && !rest.endsWith('/')) return null
    return match[2] ? { rpc: true, conversationId: match[1] } : { page: true, conversationId: match[1] }
  }
  const server = http.createServer(async (req, res) => {
    try {
      const requestUrl = new URL(req.url || '/', 'http://127.0.0.1')
      const port = server.address()?.port || 0
      const route = routeOf(requestUrl.pathname)
      if (requestUrl.pathname === '/favicon.ico') {
        res.writeHead(204)
        res.end()
        return
      }
      if (req.method === 'GET' && route?.page) {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
        })
        res.end(html)
        return
      }
      if (req.method === 'POST' && route?.rpc) {
        const origin = req.headers.origin
        if (origin && origin !== `http://127.0.0.1:${port}`) {
          sendJson(res, 403, { isError: true, content: [{ type: 'text', text: 'Forbidden origin' }] })
          return
        }
        if (!String(req.headers['content-type'] || '').toLowerCase().includes('application/json')) {
          sendJson(res, 415, { isError: true, content: [{ type: 'text', text: 'Expected application/json' }] })
          return
        }
        let body
        try {
          body = await readJsonBody(req)
        } catch (error) {
          sendJson(res, 400, { isError: true, content: [{ type: 'text', text: String(error?.message || error) }] })
          return
        }
        const name = typeof body?.name === 'string' ? body.name : ''
        const args = body?.arguments && typeof body.arguments === 'object' && !Array.isArray(body.arguments) ? body.arguments : {}
        if (!isSidePanelToolAllowed(name, args)) {
          sendJson(res, 200, { isError: true, content: [{ type: 'text', text: `工具不可用：${name || '未知工具'}` }] })
          return
        }
        const meta = body?.meta && typeof body.meta === 'object' && !Array.isArray(body.meta) ? body.meta : {}
        // A page opened for one conversation stays bound to it, even if the
        // user switches chats or another conversation becomes the last one.
        const threadId = route.conversationId || extractThreadIdFromMeta(meta) || readRememberedThreadId()
        try {
          const value = await callTool(name, args, { meta: { ...meta, threadId }, threadId })
          sendJson(res, 200, { structuredContent: value })
        } catch (error) {
          sendJson(res, 200, { isError: true, content: [{ type: 'text', text: String(error?.message || error) }] })
        }
        return
      }
      sendJson(res, 404, { error: 'Not found' })
    } catch (error) {
      try {
        sendJson(res, 500, { error: String(error?.message || error) })
      } catch {}
    }
  })
  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(0, '127.0.0.1')
  })
  server.unref()
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  const origin = `http://127.0.0.1:${port}`
  const info = {
    url: `${origin}${basePath}`,
    port,
    pageUrl: (conversationId) => `${origin}${pagePathFor(conversationId)}`,
    close: () => new Promise((resolve) => {
      if (!server.listening) {
        resolve()
        return
      }
      server.close(() => resolve())
      server.closeAllConnections?.()
    }),
  }
  sideServer = info
  return info
}

export function ensureSidePanelServer({ html, callTool }) {
  if (sideServer) return Promise.resolve(sideServer)
  if (sideServerPromise) return sideServerPromise
  sideServerPromise = startSidePanelServer({ html, callTool }).catch((error) => {
    sideServerPromise = null
    throw error
  })
  return sideServerPromise
}

export async function closeSidePanelServer() {
  const current = sideServer
  sideServer = null
  sideServerPromise = null
  if (current) await current.close()
}
