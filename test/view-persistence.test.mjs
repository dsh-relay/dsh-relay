// Switching inside the Relay tab should hide loaded views, not unmount them.
// Returning to chat (or settings) must keep their state and avoid a refetch.
import assert from 'node:assert/strict'
import { loadClientModule } from './load-client.mjs'

globalThis.window = { __ModuleLoader__: { load() {} }, confirm: () => true }
globalThis.document = {
  addEventListener() {}, removeEventListener() {},
  createElement: () => ({ setAttribute() {}, remove() {}, style: {} }),
  head: { appendChild() {} },
}
globalThis.localStorage = { _d: {}, getItem(k) { return this._d[k] ?? null }, setItem(k, v) { this._d[k] = String(v) }, removeItem(k) { delete this._d[k] } }
globalThis.EventSource = class { constructor() { this.onerror = null } close() {} }
const captured = loadClientModule()

const fetched = []
const ok = (b) => ({ ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) })
const channel = { number: 11, title: '#大厅', state: 'open', assignees: ['me'], comments: 1, updatedAt: '2026-12-20T08:00:00Z', url: 'u' }
const detail = { repo: 'acme/chat', number: 11, thread: { ...channel, author: 'me', body: 'chat topic' }, comments: [{ id: 1, author: 'me', body: 'kept in memory', createdAt: '2026-12-20T08:01:00Z' }] }
globalThis.fetch = async (url) => {
  const u = String(url)
  fetched.push(u)
  if (u.includes('/project?sessionId=')) return ok({ sessionId: 'sess-1', cwd: '/x', repo: 'acme/chat' })
  if (u.includes('/me')) return ok({ connected: true, viewer: { login: 'me' }, repos: ['acme/chat'], chatRepo: 'acme/chat', provider: 'github', viewers: { github: { login: 'me' } } })
  if (u.includes('/channels')) return ok({ channels: [channel] })
  if (u.includes('/threads')) return ok({ threads: [] })
  if (u.includes('/thread?')) return ok(detail)
  if (u.includes('/repo?')) return ok({ repo: 'acme/chat', private: false, viewerCanWrite: true })
  if (u.includes('/members')) return ok({ repo: 'acme/chat', members: [], participants: [] })
  if (u.includes('/reactions')) return ok({ supported: false, reactions: {} })
  if (u.includes('/events')) return { ok: false, status: 503 }
  if (u.includes('/setup/status')) return ok({ github: true, gitee: false, viewers: { github: { login: 'me' } }, repos: ['acme/chat'] })
  if (u.includes('/usage')) return ok({ total: 0, actions: [] })
  if (u.includes('/inbox')) return ok({ entries: [], followups: [] })
  return ok({})
}

// A small recursive React harness: every component path keeps its own hooks,
// and effects for ALL rendered components run after commit.
const instances = new Map()
let rt = null
let queued = []
const setter = (slot) => (v) => { slot.value = typeof v === 'function' ? v(slot.value) : v }
const React = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState(init) {
    const i = rt.cursor++
    if (!(i in rt.hooks)) rt.hooks[i] = { value: typeof init === 'function' ? init() : init }
    return [rt.hooks[i].value, setter(rt.hooks[i])]
  },
  useEffect(fn, deps) {
    const i = rt.cursor++
    const h = (rt.hooks[i] ??= { first: true })
    const same = !h.first && Array.isArray(deps) && Array.isArray(h.deps) && deps.length === h.deps.length && deps.every((d, k) => Object.is(d, h.deps[k]))
    if (!same) { h.first = false; h.deps = deps; queued.push({ h, fn }) }
  },
  useCallback(fn) { rt.cursor++; return fn },
  useRef(v) { const i = rt.cursor++; if (!(i in rt.hooks)) rt.hooks[i] = { current: v }; return rt.hooks[i] },
}
const mod = captured.factory((name) => {
  if (name === 'react') return React
  if (name === '@deepseek-ai/dsh-client-ui-sidebar' || name === '@deepseek-ai/dsh-client-ui-layout') return {}
  throw new Error('unexpected require: ' + name)
})
mod.repoStore.set({ repo: 'acme/chat', repoSource: 'project', projectRepo: 'acme/chat', chatRepo: 'acme/chat' })

function renderNode(node, path) {
  if (node == null || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map((c, i) => renderNode(c, path + '.' + i))
  if (typeof node.type === 'function') {
    // Key by component identity too: a different component at the same tree path must not inherit its hook slots.
    const ikey = path + '|' + (node.type.name || 'anon')
    const inst = instances.get(ikey) || { hooks: [] }
    instances.set(ikey, inst)
    const prev = rt
    rt = { hooks: inst.hooks, cursor: 0 }
    let out
    try { out = node.type(node.props) } finally { rt = prev }
    return renderNode(out, path)
  }
  return { ...node, children: (node.children ?? []).map((c, i) => renderNode(c, path + '.' + i)) }
}
async function paint(rounds = 16) {
  let tree
  for (let i = 0; i < rounds; i++) {
    queued = []
    tree = renderNode({ type: mod.RelayShell, props: { sessionId: 'sess-1' } }, 'root')
    const fx = queued.splice(0)
    for (const { h, fn } of fx) {
      if (h.cleanup) { try { h.cleanup() } catch { /* ignore */ } }
      h.cleanup = fn()
    }
    await new Promise((r) => setTimeout(r, 8))
  }
  queued = []
  tree = renderNode({ type: mod.RelayShell, props: { sessionId: 'sess-1' } }, 'root')
  return tree
}
const visibleAll = (node, pred, out = []) => {
  if (node == null || typeof node !== 'object') return out
  if (Array.isArray(node)) { node.forEach((c) => visibleAll(c, pred, out)); return out }
  if (node.props?.hidden === true) return out
  if (pred(node)) out.push(node)
  visibleAll(node.children, pred, out)
  return out
}
const text = (node) => {
  if (node == null) return ''
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(text).join('')
  return text(node.children)
}
const visibleText = (tree) => visibleAll(tree, () => true).map((n) => typeof n.type === 'string' ? text(n.children) : '').join(' ')
const click = (tree, pred) => {
  const b = visibleAll(tree, (n) => n.type === 'button' && pred(n))[0]
  assert.ok(b, 'button exists')
  b.props.onClick({ stopPropagation() {}, preventDefault() {} })
}
const countUrl = (part) => fetched.filter((u) => u.includes(part)).length

let tree = await paint()
assert.ok(/大厅/.test(visibleText(tree)), 'chat view loaded its channel')
assert.ok(/kept in memory/.test(visibleText(tree)), 'chat thread loaded')
const chatMe = countUrl('/me')
const chatChannels = countUrl('/channels?repo=acme%2Fchat')

click(tree, (n) => /rl-settings-gear/.test(String(n.props.className || '')))
tree = await paint()
assert.ok(/设置/.test(visibleText(tree)) && /语言/.test(visibleText(tree)), 'settings opened')
assert.ok(!visibleAll(tree, (n) => n.props?.hidden === true).some((n) => /rl-shell/.test(String(n.props?.className || ''))), 'the active pane is not hidden')
const settingsStatus = countUrl('/setup/status')

click(tree, (n) => n.props['aria-label'] === '回到聊天')
tree = await paint(4)
assert.ok(/kept in memory/.test(visibleText(tree)), 'the already rendered chat is shown again')
assert.equal(countUrl('/me'), chatMe, 'returning to chat does not reload /me')
assert.equal(countUrl('/channels?repo=acme%2Fchat'), chatChannels, 'returning to chat does not reload its channels')
assert.ok(!/正在连接/.test(visibleText(tree)), 'returning shows no connecting/loading state')

click(tree, (n) => /rl-settings-gear/.test(String(n.props.className || '')))
tree = await paint(4)
assert.equal(countUrl('/setup/status'), settingsStatus, 'returning to settings does not refetch its data')

console.log('view persistence: ok')
process.exit(0)
