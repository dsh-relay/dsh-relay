// Switching between a project and Space channels must not throw away the
// page the reader already has: no stale repo rows, no collapsing project,
// and no blank/skeleton thread when its content is already cached.
import assert from 'node:assert/strict'
import { loadClientModule } from './load-client.mjs'

globalThis.window = { __ModuleLoader__: { load() {} } }
globalThis.document = {
  addEventListener() {}, removeEventListener() {},
  createElement: () => ({ setAttribute() {}, remove() {}, style: {} }),
  head: { appendChild() {} },
}
const captured = loadClientModule()

const me = {
  connected: true, viewer: { login: 'me' }, provider: 'github',
  viewers: { github: { login: 'me' } },
  repos: ['proj/app', 'acme/chat', 'acme/community'],
  chatRepo: 'acme/chat',
  spaces: [{ name: '团队', orgs: ['acme'] }],
}
const channel = (number, title, minute) => ({
  number, title, state: 'open', assignees: ['me'], comments: 0,
  updatedAt: '2026-12-20T08:' + String(minute).padStart(2, '0') + ':00Z', url: 'https://example/' + number,
})
const projectChannels = [channel(21, '#项目频道', 10)]
const chatChannels = [channel(11, '#大厅', 11), channel(12, '#产品', 12)]
const communityChannels = [channel(1, '#社区', 13), channel(2, '#入门', 14)]
const projectIssue = { number: 4, title: 'Project issue', state: 'open', author: 'you', comments: 0, updatedAt: '2026-12-20T08:15:00Z' }
const projectDetail = { repo: 'proj/app', number: 4, thread: projectIssue, comments: [{ id: 44, author: 'you', body: 'Project detail body', createdAt: '2026-12-20T08:16:00Z' }] }
const entryThread = { number: 2, title: '#入门', state: 'open', author: 'me', comments: 0 }
const entryDetail = { repo: 'acme/community', number: 2, thread: entryThread, comments: [] }

let deferCommunity = false
let pendingCommunity = []
let deferProjectDetail = false
let pendingProjectDetail = []
globalThis.fetch = async (url) => {
  const u = String(url)
  const j = (b) => ({ ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) })
  if (u.includes('/project?sessionId=')) return j({ sessionId: 'sess-1', cwd: '/x', repo: 'proj/app' })
  if (u.includes('/channels?repo=proj%2Fapp')) return j({ channels: projectChannels })
  if (u.includes('/channels?repo=acme%2Fchat')) return j({ channels: chatChannels })
  if (u.includes('/channels?repo=acme%2Fcommunity')) {
    if (deferCommunity) return new Promise((resolve) => pendingCommunity.push(() => resolve(j({ channels: communityChannels }))))
    return j({ channels: communityChannels })
  }
  if (u.includes('/threads?repo=proj%2Fapp')) return j({ threads: [projectIssue] })
  if (u.includes('/threads')) return j({ threads: [] })
  if (u.includes('/thread?repo=proj%2Fapp&number=4')) {
    if (deferProjectDetail) return new Promise((resolve) => pendingProjectDetail.push(() => resolve(j(projectDetail))))
    return j(projectDetail)
  }
  if (u.includes('/thread?repo=acme%2Fcommunity&number=2')) return j(entryDetail)
  if (u.includes('/thread?repo=proj%2Fapp&number=21')) return j({ repo: 'proj/app', number: 21, thread: { ...projectChannels[0], author: 'me' }, comments: [] })
  if (u.includes('/thread?')) return j(entryDetail)
  if (u.includes('/repo?')) return j({ private: false, viewerCanWrite: true })
  if (u.includes('/members')) return j({ members: [{ login: 'me', role: 'admin' }], participants: [] })
  if (u.includes('/events')) return { ok: false, status: 503 }
  if (u.includes('/me')) return j(me)
  if (u.includes('/inbox')) return j({ entries: [] })
  return j({})
}
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} }
globalThis.EventSource = class { constructor() { this.onerror = null } close() {} }

let hooks = [], cursor = 0, pending = [], expanding = 0, lastHookCount = null
const React = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState(init) {
    const i = cursor++
    if (!(i in hooks)) hooks[i] = { value: typeof init === 'function' ? init() : init }
    return [hooks[i].value, (v) => { hooks[i].value = typeof v === 'function' ? v(hooks[i].value) : v }]
  },
  useEffect(fn, deps) {
    const i = cursor++; const h = (hooks[i] ??= { done: false }); h.fn = fn
    if (!h.done || !deps || deps.some((d, k) => d !== h.deps?.[k])) { h.nextDeps = deps; if (!expanding) pending.push(h) }
  },
  useCallback(fn) { cursor++; return fn },
  useRef(v) { const i = cursor++; if (!(i in hooks)) hooks[i] = { current: v }; return hooks[i] },
}
const mod = captured.factory((name) => {
  if (name === 'react') return React
  if (name === '@deepseek-ai/dsh-client-ui-sidebar' || name === '@deepseek-ai/dsh-client-ui-layout') return {}
  throw new Error('unexpected require: ' + name)
})
const props = { sessionId: 'sess-1' }
function expand(node) {
  if (node == null || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node.type === 'function') {
    const H = hooks, C = cursor, P = pending
    hooks = []; cursor = 0; pending = []
    expanding++
    let out
    try { out = node.type(node.props) } finally { expanding--; hooks = H; cursor = C; pending = P }
    return expand(out)
  }
  return { ...node, children: (node.children ?? []).map(expand) }
}
function render() {
  cursor = 0; pending = []
  const tree = mod.ChatPanel(props)
  if (lastHookCount !== null && cursor !== lastHookCount) throw new Error(`hook count changed: ${lastHookCount} -> ${cursor}`)
  lastHookCount = cursor
  for (const h of pending) {
    if (h.done && h.cleanup) { try { h.cleanup() } catch { /* ignore */ } h.cleanup = undefined }
    h.done = true; h.deps = h.nextDeps
    try { h.cleanup = h.fn?.() } catch (e) { throw e }
  }
  return tree
}
async function settle(rounds = 6) {
  let tree = render()
  for (let i = 0; i < rounds; i++) { await new Promise((r) => setTimeout(r, 20)); tree = render() }
  return tree
}
const json = (tree) => JSON.stringify(expand(tree), (k, v) => (typeof v === 'function' ? '[fn]' : v))
const findAll = (root, pred, out = []) => {
  if (root == null || typeof root !== 'object') return out
  if (Array.isArray(root)) { root.forEach((c) => findAll(c, pred, out)); return out }
  if (pred(root)) out.push(root)
  findAll(root.children, pred, out)
  return out
}
const text = (node) => {
  if (node == null) return ''
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(text).join('')
  return text(node.children)
}
const item = (tree, label) => findAll(expand(tree), (n) => n.type === 'button' && /rl-item\b/.test(String(n.props.className)) && text(n).includes(label))[0]
const block = (f, from, to) => { const a = f.indexOf(from); const b = to ? f.indexOf(to, a + from.length) : -1; return f.slice(a, b < 0 ? undefined : b) }
const teamRowTitles = (f) => {
  const all = JSON.parse(f)
  const team = findAll(all, (n) => /^rl-team(?: |$)/.test(String(n.props?.className || '')))[0]
  return findAll(team, (n) => n.type === 'button' && /rl-item\b/.test(String(n.props.className))).map((n) => n.props.title)
}

let tree = await settle()
let f = json(tree)
let team = block(f, '"rl-guilds"', '"rl-main-slot')
for (const name of ['大厅', '产品', '社区', '入门']) assert(team.includes(name), 'initial Space lists ' + name)
let projects = block(f, '"rl-projects"', '"rl-guilds"')
assert(projects.includes('项目频道') && projects.includes('Project issue'), 'the active project starts expanded from cache')

// Load a project thread before leaving, so its detail can be reused.
const issueRow = item(tree, 'Project issue')
assert(issueRow, 'the project issue row is available')
issueRow.props.onClick()
tree = await settle(4)
assert(block(json(tree), '"rl-main-slot', '').includes('Project detail body'), 'the project thread was loaded')

deferCommunity = true
const entryRow = item(tree, '入门')
assert(entryRow, 'the Space entry channel is clickable')
entryRow.props.onClick()
tree = render() // the community lists/detail requests are still pending here
f = json(tree)
team = block(f, '"rl-guilds"', '"rl-main-slot')
assert.deepEqual(teamRowTitles(f).sort(), ['#产品', '#入门', '#大厅', '#社区'].sort(), 'every Space row appears exactly once while the new repo refreshes')
assert(!team.includes('项目频道'), 'the old active repo list never stands in for the new repo')
projects = block(f, '"rl-projects"', '"rl-guilds"')
assert(projects.includes('项目频道') && projects.includes('Project issue'), 'the previously open project stays expanded while browsing Space')

for (const resolve of pendingCommunity) resolve()
pendingCommunity = []
deferCommunity = false
tree = await settle(4)
f = json(tree)
team = block(f, '"rl-guilds"', '"rl-main-slot')
assert.deepEqual(teamRowTitles(f).sort(), ['#产品', '#入门', '#大厅', '#社区'].sort(), 'every Space row remains exactly once after refresh')

// Going back to the already loaded project thread shows its cached content at
// once; the deferred refresh happens behind it.
deferProjectDetail = true
const cachedIssue = item(tree, 'Project issue')
assert(cachedIssue, 'the remembered project is still open and its issue is clickable')
cachedIssue.props.onClick()
tree = render()
f = json(tree)
const main = block(f, '"rl-main-slot', '')
assert(main.includes('Project detail body'), 'the cached thread body renders immediately on return')
assert(!main.includes('选择一个频道') && !main.includes('rl-skel'), 'returning to a loaded thread shows neither the placeholder nor the loading skeleton')

for (const resolve of pendingProjectDetail) resolve()
process.exit(0)
