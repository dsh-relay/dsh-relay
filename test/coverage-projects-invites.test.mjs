// Sidebar slice of the chat panel: projects, spaces, invitations and the
// project-management flows chat-panel.test.mjs does not reach.
//
// One behaviour per block, asserted through what a user could observe — the
// request that goes out (URL + body), what renders, which note appears:
//   - RelayShell: view switching keeps visited views mounted, openThread jumps
//   - Space area: multi-org groups, folding with the unread badge, the ⋯ menu
//   - Space invite form: login vs email, already-member, failure, Escape/outside
//   - project rows: switching, remove (declined confirm, success, failure,
//     removing the active row falls back to the anchor), add-project picker
//   - project sections: compose in the active and in a remembered project,
//     create issue / channel end to end
//   - caches: cached thread body renders at once on return; list cache persists
//   - channel thread: invite panel, pin/archive/subscribe, issue state toggle
//   - MembersPanel: participants with org badge vs invite button
//   - InboxPanel: repository/organization invitations, the needs-project offer
//
// Own React + fetch doubles on purpose: module state is shared per process.
import { loadClientModule } from './load-client.mjs'
import nodeAssert from 'node:assert/strict'

globalThis.window = { __ModuleLoader__: { load() {} } }
const docHandlers = {}
globalThis.document = {
  addEventListener(type, fn) { (docHandlers[type] ||= []).push(fn) },
  removeEventListener(type, fn) { docHandlers[type] = (docHandlers[type] || []).filter((f) => f !== fn) },
  createElement: () => ({ setAttribute() {}, remove() {}, style: {} }),
  head: { appendChild() {} },
}
const captured = loadClientModule()

// ---- fetch double: longest matching route key wins ---------------------------
const calls = []
const ok = (b) => ({ ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) })
// `extra` lands beside `error` in the JSON body: api() puts the whole body on
// err.payload, which is how needsProject offers travel.
const fail = (status, error, extra = {}) => ({ ok: false, status, json: async () => ({ error, ...extra }), text: async () => JSON.stringify({ error, ...extra }) })
let routes = {}
const respond = async (url, init = {}) => {
  const u = String(url)
  calls.push({ u, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
  const match = Object.entries(routes).filter(([key]) => u.includes(key)).sort((a, b) => b[0].length - a[0].length)[0]
  const h = match && match[1]
  if (h === undefined) return ok({})
  if (typeof h === 'function') {
    const r = h(u, init)
    // A handler that returns a plain body is wrapped like a static route; a
    // prebuilt Response-like (ok()/fail()) passes through as-is.
    return (r && typeof r.json === 'function') ? r : ok(r)
  }
  if (h && typeof h === 'object' && h.ok === false) return h
  return ok(h)
}
globalThis.fetch = respond

const storage = {}
globalThis.localStorage = {
  getItem: (k) => (k in storage ? storage[k] : null),
  setItem: (k, v) => { storage[k] = String(v) },
  removeItem: (k) => { delete storage[k] },
  get length() { return Object.keys(storage).length },
  key: (i) => Object.keys(storage)[i] ?? null,
}
// EventSource double: records 'thread' listeners so tests can push an event.
const esList = []
globalThis.EventSource = class {
  constructor(url) { this.url = String(url); this.handlers = {}; this.closed = false; esList.push(this) }
  addEventListener(kind, fn) { (this.handlers[kind] ||= []).push(fn) }
  close() { this.closed = true }
}
globalThis.Notification = undefined

// ---- React stub with per-instance hook slots (same design as chat-panel) -----
let hooks = [], cursor = 0, pending = []
const React = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState(init) {
    const arr = hooks, i = cursor++
    if (!(i in arr)) arr[i] = { value: typeof init === 'function' ? init() : init }
    return [arr[i].value, (v) => { if (!arr[i] || arr[i].dead) return; arr[i].value = typeof v === 'function' ? v(arr[i].value) : v }]
  },
  useEffect(fn, deps) { const i = cursor++; const h = (hooks[i] ??= { done: false }); h.fn = fn; if (!h.done || !deps || deps.some((d, k) => d !== h.deps?.[k])) { h.nextDeps = deps; pending.push(h) } },
  useCallback: (fn) => fn,
  useRef: (v) => { const i = cursor++; if (!(i in hooks)) hooks[i] = { current: v }; return hooks[i] },
}
const mod = captured.factory((name) => {
  if (name === 'react') return React
  if (name === '@deepseek-ai/dsh-client-ui-sidebar' || name === '@deepseek-ai/dsh-client-ui-layout') return {}
  throw new Error('unexpected require: ' + name)
})

const instanceHooks = new Map() // key -> slots[]
function expand(node, key = 'r') {
  if (node == null || typeof node !== 'object') return node
  if (Array.isArray(node)) {
    const seen = new Map()
    return node.map((c) => {
      const name = c && typeof c.type === 'function' ? (c.type.name || 'anon') : 'n'
      const own = c && c.key != null && c.key !== '' ? 'k' + c.key : null
      const n = own || (seen.get(name) || 0); if (!own) seen.set(name, n + 1)
      return expand(c, key + '/' + name + n)
    })
  }
  if (typeof node.type === 'function') {
    let out
    const slots = instanceHooks.get(key) || []
    const prevHooks = hooks, prevCursor = cursor
    hooks = slots; cursor = 0
    instanceHooks.set(key, slots)
    try { out = node.type(node.props) } catch (e) { hooks = prevHooks; cursor = prevCursor; throw new Error(`component ${node.type.name || '(anon)'} threw: ${e.message}`, { cause: e }) }
    hooks = prevHooks; cursor = prevCursor
    return expand(out, key)
  }
  const copy = { ...node, children: expand(node.children ?? [], key) }
  // Commit-style ref attachment: the Space menu's outside-click handler reads
  // spaceMenuRef.current.contains — a ref the real DOM commit would fill. The
  // stub carries just what client.js dereferences on refs (contains, the
  // composer's style/scroll fields); it must stay JSON-serializable.
  if (copy.props && copy.props.ref && typeof copy.props.ref === 'object' && !Array.isArray(copy.props.ref)) {
    copy.props.ref.current = { contains: () => false, style: {}, scrollTop: 0, scrollHeight: 0 }
  }
  return copy
}

// Run every pending effect cleanup from the previous mount: panels poll with
// setInterval, and a stray timer would write stale responses into the next test.
const unmountAll = () => {
  for (const slots of instanceHooks.values()) {
    for (const h of slots) {
      if (!h) continue
      h.dead = true
      if (h.done && typeof h.cleanup === 'function') { try { h.cleanup() } catch { /* ignore */ } }
      h.cleanup = undefined
    }
  }
}

let Root = null
function renderOnce(props) {
  // Render the root through the instance-slot mechanism: without re-pointing
  // `hooks`/`cursor` at the root's slots, the top-level render would keep the
  // slot table of whatever child expand() ran last. The tree is then expanded
  // once so child components (ChatPanel under RelayShell, ThreadView, …) run
  // and register their effects within the same round, like a real commit —
  // but the RAW tree is returned, so reads (findAll/flat) re-render the
  // components and hand out closures from the latest state, not stale ones.
  hooks = instanceHooks.get('r') || []
  cursor = 0
  instanceHooks.set('r', hooks)
  pending = []
  const tree = Root(props)
  expand(tree)
  for (const h of pending) {
    if (h.done && h.cleanup) { try { h.cleanup() } catch { /* ignore */ } h.cleanup = undefined }
    h.done = true; h.deps = h.nextDeps
    try { h.cleanup = h.fn?.() } catch { /* surfaced by the next render */ }
  }
  return tree
}
async function mount(Component, props, rounds = 5) {
  unmountAll()
  instanceHooks.clear()
  Root = Component
  let tree = renderOnce(props)
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => setTimeout(r, 40))
    tree = renderOnce(props)
  }
  return tree
}
async function settle(props, rounds = 3) {
  let tree = renderOnce(props)
  for (let i = 0; i < rounds; i++) { await new Promise((r) => setTimeout(r, 40)); tree = renderOnce(props) }
  return tree
}

// ---- tree helpers ------------------------------------------------------------
const strip = (n) => {
  if (n == null || typeof n !== 'object') return n
  if (Array.isArray(n)) return n.map(strip)
  if (n.type === 'svg') return null
  const props = Object.fromEntries(Object.entries(n.props ?? {}).filter(([k, v]) => k !== 'ref' && typeof v !== 'function' && v !== undefined))
  return { type: n.type, props, children: (n.children ?? []).map(strip) }
}
const flat = (tree) => JSON.stringify(strip(expand(tree)), (k, v) => (typeof v === 'function' ? '[fn]' : v))
const findAll = (t0, pred, out = []) => {
  const t = expand(t0)
  if (t == null || typeof t !== 'object') return out
  if (Array.isArray(t)) { t.forEach((c) => findAll(c, pred, out)); return out }
  if (pred(t)) out.push(t)
  findAll(t.children, pred, out)
  return out
}
const deepText = (n, out = []) => { if (n == null) return out; if (typeof n === 'string') { out.push(n); return out }; if (Array.isArray(n)) { n.forEach((c) => deepText(c, out)); return out }; if (typeof n.type === 'string' || typeof n.type === 'function') deepText(n.children, out); return out }
const buttonText = (b) => deepText(b).join('')
const findButton = (tree, re) => findAll(tree, (n) => n.type === 'button' && (re.test(buttonText(n)) || re.test(n.props['aria-label'] ?? '') || re.test(String(n.props.title ?? ''))))[0]
function clickText(tree, re) {
  const b = findButton(tree, re)
  if (!b) throw new Error(`button ${re} not found`)
  b.props.onClick?.({ stopPropagation() {}, preventDefault() {} })
  return b
}
// Sidebar rows carry the raw title on `title` and the label in their text.
const rowByText = (tree, text) => { const all = findAll(tree, (n) => n.type === 'button' && /rl-item/.test(String(n.props?.className)) && buttonText(n).includes(text)); return all[all.length - 1] }
const rowByTitle = (tree, ref) => findAll(tree, (n) => n.type === 'button' && /rl-project-row/.test(String(n.props?.className ?? '')) && String(n.props.title ?? '').endsWith(ref))[0]
const submitForm = (tree, cls) => {
  const f = findAll(tree, (n) => n.type === 'form' && n.props?.className === cls)[0]
  if (!f) throw new Error('form ' + cls + ' not found')
  f.props.onSubmit({ preventDefault() {} })
}
const fire = (type, ev) => { for (const fn of docHandlers[type] || []) fn(ev) }
const posted = (part) => calls.find((c) => c.method === 'POST' && c.u.includes(part))
const countFetch = (part) => calls.filter((c) => c.u.includes(part)).length
// Dump just the region around a marker for failure messages.
const around = (f, marker, len = 500) => { const i = f.indexOf(marker); return i < 0 ? '(no ' + marker + ')' : f.slice(i, i + len) }

let passed = 0, failed = 0
const t = async (name, fn) => {
  unmountAll()
  for (const k of Object.keys(storage)) delete storage[k]
  calls.length = 0; esList.length = 0
  for (const k of Object.keys(docHandlers)) docHandlers[k] = []
  routes = baseRoutes()
  try { await fn(); passed++; console.log('  ok  ', name) } catch (e) { failed++; console.error('  FAIL', name, '\n', e && e.stack || e) } finally { unmountAll() }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg || 'assertion failed') }
assert.equal = nodeAssert.equal
assert.deepEqual = nodeAssert.deepEqual

// ---- the shared world --------------------------------------------------------
const ME = () => ({
  connected: true, viewer: { login: 'me' }, provider: 'github',
  viewers: { github: { login: 'me' }, gitee: { login: 'me-gt' } },
  repos: ['proj/app', 'beta/infra'],
  chatRepo: 'acme/chat',
  spaces: [{ name: '公会', orgs: ['acme', 'beta'] }],
})
const chan = (number, title, minute, extra = {}) => ({
  number, title, state: 'open', body: '', author: 'me', assignees: ['me'], comments: 0,
  updatedAt: '2026-12-20T08:' + String(minute).padStart(2, '0') + ':00Z', url: 'https://example/' + number, ...extra,
})
const hall = chan(11, '#大厅', 10)
const prod = chan(12, '#产品', 11)
const infra = chan(21, '#基建', 12)
const bug = { number: 4, title: 'A bug', state: 'open', body: 'Project bug body', author: 'you', createdAt: '2026-12-19T08:00:00Z', comments: 1, url: 'u4' }
const detail = (repo, number, thread, comments = []) => ({ repo, number, thread, comments })
const hallDetail = detail('acme/chat', 11, { ...hall, body: '大厅话题' }, [{ id: 1, author: 'you', body: '大厅消息', createdAt: '2026-12-19T10:00:00Z', url: 'c1' }])
const prodDetail = detail('acme/chat', 12, { ...prod }, [])
const infraDetail = detail('beta/infra', 21, { ...infra }, [])
const bugDetail = detail('proj/app', 4, bug, [{ id: 9, author: 'me', body: '已复现', createdAt: '2026-12-19T09:00:00Z', url: 'c9' }])

const baseRoutes = () => ({
  '/me': ME(),
  '/project?sessionId=': { sessionId: 'sess-1', cwd: '/x', repo: 'proj/app' },
  '/channels?repo=acme%2Fchat': { channels: [hall, prod] },
  '/channels?repo=beta%2Finfra': { channels: [infra] },
  '/channels?repo=proj%2Fapp': { channels: [] },
  '/channels': { channels: [] },
  '/threads?repo=proj%2Fapp': { threads: [bug] },
  '/threads': { threads: [] },
  '/thread?repo=proj%2Fapp&number=4': bugDetail,
  '/thread?repo=acme%2Fchat&number=11': hallDetail,
  '/thread?repo=acme%2Fchat&number=12': prodDetail,
  '/thread?repo=beta%2Finfra&number=21': infraDetail,
  '/thread': detail('', 0, { number: 0, title: 'x', state: 'open' }, []),
  '/repo?': { private: false, url: 'https://github.com/x/y', viewerCanWrite: true },
  '/members': { members: [{ login: 'me', role: 'admin', avatarUrl: '', url: '' }], participants: [] },
  '/org-members?org=acme': { members: [{ login: 'me' }, { login: 'pal' }] },
  '/org-members': { members: [] },
  '/inbox': { entries: [], followups: [] },
  '/invitations': { repository: [], organization: [] },
  '/tasks': { tasks: [] },
  '/agent-activity': { entries: [] },
  '/local-projects': { repos: [] },
  '/setup/repos': { repos: [] },
  '/setup/repo': () => ok({ repos: [] }),
  '/setup/repo/remove': () => ok({ repos: [] }),
  '/space/invite': () => ok({ pending: true }),
  '/channel/invite': () => ok({ thread: { assignees: ['me'] } }),
  '/issue/state': () => ok({ thread: {} }),
  '/issue': () => ok({ issue: null }),
  '/channel': () => ok({ issue: null }),
  '/comment': () => ok({ ok: true }),
  '/subscribe': () => ok({ thread: { assignees: [] } }),
  '/conventions': { shared: null },
  '/update': { hasUpdate: false },
  '/usage': () => ok({}),
  '/events': () => ok({}),
})

const base = { sessionId: 'sess-1', openInbox() {}, openSettings() {} }

console.log('projects and invites')

// ---- pure helpers in this slice ----------------------------------------------
await t('helpers: paneChrome, spacesOf fallbacks, pickDefaultSelection, project ordering, pin/archive toggles', async () => {
  assert.deepEqual(mod.paneChrome({ connected: true, viewer: 'me' }), { showTitleBar: false, identity: 'me' }, 'paneChrome with a viewer')
  assert.deepEqual(mod.paneChrome(), { showTitleBar: false, identity: '' }, 'paneChrome without facts')
  // Old Host (repo strings instead of spaces) folds to the owner org; junk is dropped.
  assert.deepEqual(mod.spacesOf({ chatRepo: 'github:acme/chat' }), [{ name: '', orgs: ['acme'] }], 'repo-string spaces fold to orgs')
  assert.deepEqual(mod.spacesOf({ chatRepo: 'gitee:me/repo' }), [{ name: '', orgs: ['me'] }], 'gitee prefix stripped')
  assert.deepEqual(mod.spacesOf(null), [], 'no status, no spaces')
  assert.deepEqual(mod.spacesOf({ spaces: [{ name: 'S', orgs: [' a ', ''] }, 'x/legacy', { name: 'empty', orgs: [] }] }),
    [{ name: 'S', orgs: ['a'] }, { name: '', orgs: ['x'] }], 'spaces normalized and empties dropped')
  const repo = 'acme/chat'
  const th = (number, state, updated) => ({ number, state, updatedAt: updated })
  const readMap = { 'github:acme/chat#1': Date.parse('2026-12-20T08:30:00Z') }
  assert.deepEqual(mod.pickDefaultSelection({ repo, last: { mode: 'channels', number: 2 }, channels: [th(1, 'open', '2026-12-20T08:00:00Z'), th(2, 'open', '2026-12-20T08:00:00Z')], threads: [] }),
    { mode: 'channels', number: 2 }, 'last opened channel is restored')
  assert.deepEqual(mod.pickDefaultSelection({ repo, last: { mode: 'threads', number: 9 }, channels: [], threads: [th(9, 'open', 'x')] }),
    { mode: 'threads', number: 9 }, 'last opened thread is restored')
  assert.deepEqual(mod.pickDefaultSelection({ repo, channels: [th(1, 'open', '2026-12-20T08:00:00Z'), th(2, 'open', '2026-12-20T09:00:00Z')], threads: [], readMap }),
    { mode: 'channels', number: 2 }, 'the unread channel outranks the read one')
  assert.deepEqual(mod.pickDefaultSelection({ repo, channels: [th(1, 'open', 'x'), th(2, 'closed', 'x')], threads: [] }),
    { mode: 'channels', number: 1 }, 'closed channels are skipped')
  assert.deepEqual(mod.pickDefaultSelection({ repo, channels: [th(1, 'open', 'x')], threads: [th(5, 'open', 'x')], archived: ['github:' + repo + '#1'] }),
    { mode: 'threads', number: 5 }, 'archived channels are skipped')
  assert.deepEqual(mod.pickDefaultSelection({ repo, channels: [th(1, 'open', 'x')], threads: [th(2, 'open', 'x')] }),
    { mode: 'channels', number: 1 }, 'channels outrank threads')
  assert.deepEqual(mod.pickDefaultSelection({ repo, channels: [], threads: [] }), null, 'nothing to open')
  assert.deepEqual(mod.orderProjects(['a', 'b', 'c'], ['c']), ['c', 'a', 'b'], 'ordered refs first, the rest keep config order')
  assert.deepEqual(mod.orderProjects('nope', []), [], 'a non-array list yields []')
  assert.deepEqual(mod.moveProjectInOrder(['a', 'b', 'c'], 'a', 'c'), ['b', 'c', 'a'], 'moving repositions the dragged project')
  assert.deepEqual(mod.moveProjectInOrder(['a'], 'a', 'a'), ['a'], 'no-op move')
  assert.deepEqual(mod.moveProjectInOrder(['a', 'b'], 'x', 'b'), ['a', 'b'], 'unknown source is a no-op')
  assert.deepEqual(mod.togglePinned(['a', 'a', 3, '', 'b'], 'c'), ['a', 'b', 'c'], 'toggling appends to the cleaned list')
  assert.deepEqual(mod.togglePinned(['a', 'b'], 'a'), ['b'], 'toggling removes')
  assert.deepEqual(mod.toggleArchived([], 'k'), ['k'], 'archive toggle shares the pinned mechanics')
})

await t('helpers: migrateStoragePrefix brings old-prefix local state along', async () => {
  storage['dsh-github-chat/pinned'] = '["x"]'
  storage['dsh-github-chat:last:acme/chat'] = '{"number":1}'
  storage['dsh-relay/read'] = '{"kept":1}'
  storage['dsh-github-chat/read'] = '{"old":1}'
  mod.migrateStoragePrefix()
  assert.equal(storage['dsh-relay/pinned'], '["x"]', 'pinned moved')
  assert.equal(storage['dsh-relay:last:acme/chat'], '{"number":1}', 'per-repo last moved, separator kept')
  assert.equal(storage['dsh-relay/read'], '{"kept":1}', 'an existing new-key value wins over the old one')
  assert.equal(storage['dsh-github-chat/pinned'], undefined, 'old keys are removed')
})

// ---- ChatPanel: list loading errors ------------------------------------------
await t('list errors surface in their sections: channels boom, threads bang; corrupt local seeds are tolerated', async () => {
  // corrupt local seeds: every JSON.parse of local state must hit its catch
  storage['dsh-relay/read'] = '{bad'
  storage['dsh-relay/project-order'] = '{bad'
  storage['dsh-relay/skip-wizard'] = '{bad'
  storage['dsh-relay:last:proj/app'] = 'not-json'
  routes['/channels?repo=proj%2Fapp'] = fail(500, 'boom')
  routes['/threads?repo=proj%2Fapp'] = fail(500, 'bang')
  const tree = await mount(mod.ChatPanel, base)
  const f = flat(tree)
  assert(/boom/.test(f), 'the channel list error surfaces: ' + f.slice(0, 200))
  assert(/bang/.test(f), 'the thread list error surfaces')
})

await t('project document: an existing project gets its document channel once and the sidebar shows it as a document', async () => {
  let ensured = 0
  let projectChannels = []
  const doc = chan(50, '项目文档', 50, { labels: ['channel', 'relay-document'], body: '', isDocument: true })
  routes['/channels?repo=proj%2Fapp'] = () => ({ channels: projectChannels })
  routes['/project/document/ensure'] = () => {
    ensured++
    projectChannels = [doc]
    return {
      repo: 'proj/app',
      number: 50,
      issue: doc,
      document: { kind: 'project-document', revision: 1, body: '', hash: 'a'.repeat(64), topic: '' },
    }
  }
  let tree = await mount(mod.ChatPanel, base)
  tree = await settle(base, 5)
  assert.equal(ensured, 1, 'opening a project without a document requests one dedicated channel')
  assert.equal(countFetch('/project/document/ensure'), 1, 'rerenders do not spam project creation')
  const row = findAll(tree, (n) => n.type === 'button' && /rl-project-doc/.test(String(n.props?.className || '')))[0]
  assert(row, 'the ensured document appears as the project cover row')
  assert(!/rl-item/.test(String(row.props.className)), 'the document is not mixed into the ordinary channel list')
  const labels = deepText(row)
  assert(labels.includes('项目文档'), 'cover shows the title only (no revision, no summary subtitle): ' + labels.join('|'))
  assert(!labels.includes('v1') && !labels.includes('还没有内容'), 'the quiet cover row drops the version chip and the topic subtitle')
  assert(!labels.includes('文档'), 'no redundant Document badge or second document label')
  const f = flat(tree)
  assert(f.indexOf('rl-project-doc') < f.indexOf('rl-channel-section'), 'the document sits above Channels')
  clickText(tree, /折叠频道/)
  tree = await settle(base, 2)
  assert(findAll(tree, (n) => n.type === 'button' && /rl-project-doc/.test(String(n.props?.className || ''))).length === 1, 'collapsing Channels leaves the project document visible')
})

await t('welcome card: project-document onboarding appears once even when the old welcome was dismissed', async () => {
  storage['dsh-relay/welcome-seen'] = '1'
  let tree = await mount(mod.ChatPanel, base)
  let card = findAll(tree, (n) => String(n.props?.className || '').split(/\s+/).includes('rl-welcome-card'))[0]
  assert(card && card.props.hidden === false, 'the redesigned welcome is visible to existing users')
  const copy = deepText(card).join('')
  assert(copy.includes('打开左侧的项目文档') && copy.includes('选中一段文字就能带入 Agent'), 'the welcome points at the project document and Agent flow')
  clickText(tree, /^知道了$/)
  tree = await settle(base)
  card = findAll(tree, (n) => String(n.props?.className || '').split(/\s+/).includes('rl-welcome-card'))[0]
  assert.equal(storage['dsh-relay/welcome-seen-v2'], '1', 'dismissal is stored under the new onboarding key')
  assert(card && card.props.hidden === true, 'the welcome closes after dismissal')
  tree = await mount(mod.ChatPanel, base)
  card = findAll(tree, (n) => String(n.props?.className || '').split(/\s+/).includes('rl-welcome-card'))[0]
  assert(card && card.props.hidden === true, 'the dismissed welcome stays closed on the next mount')
})

await t('project document: ChatPanel starts one-click drafting through the document-draft controller and shows the writeback', async () => {
  const doc = chan(50, '项目文档', 50, {
    labels: ['channel', 'relay-document'], body: '', isDocument: true,
    topic: '', documentRevision: 1,
  })
  const hash = 'a'.repeat(64)
  routes['/channels?repo=proj%2Fapp'] = { channels: [doc] }
  routes['/thread?repo=proj%2Fapp&number=50'] = {
    repo: 'proj/app', number: 50, thread: { ...doc, body: '' }, comments: [],
    channelDocument: { kind: 'project-document', revision: 1, body: '', hash, history: [] },
  }
  let notifyDraft
  const drafts = {
    started: [], opened: [],
    async start(input) {
      this.started.push(input)
      const job = { id: 'job-1', sessionId: 'sess-draft', status: 'running', ...input }
      notifyDraft?.(job)
      return job
    },
    subscribe(_repo, _number, fn) {
      notifyDraft = fn
      fn(null)
      return () => { if (notifyDraft === fn) notifyDraft = null }
    },
    openConversation(sessionId) { this.opened.push(sessionId) },
  }
  let tree = await mount(mod.ChatPanel, { ...base, documentDrafts: drafts })
  const action = findButton(tree, /让 Agent 起草首版/)
  assert(action && action.props.disabled !== true, 'the empty document exposes an enabled Agent action')
  await action.props.onClick({ preventDefault() {} })
  tree = await settle({ ...base, documentDrafts: drafts })
  assert.equal(drafts.started.length, 1, 'the click starts exactly one drafting job')
  assert.deepEqual(drafts.started[0], {
    ownerSessionId: 'sess-1', repo: 'proj/app', number: 50, revision: 1, hash,
  }, 'the controller receives the visible document base and the owning Session')
  assert(deepText(expand(tree)).join('').includes('Agent 正在起草'), 'the pending job disables the empty-state action')
  assert(!posted('/comment') && !posted('/wake'), 'drafting does not publish a comment or wake the Agent directly')

  routes['/thread?repo=proj%2Fapp&number=50'] = {
    repo: 'proj/app', number: 50, thread: { ...doc, body: '# 新写出的项目说明' }, comments: [],
    channelDocument: {
      kind: 'project-document', revision: 2, body: '# 新写出的项目说明', hash: 'b'.repeat(64),
      updatedKind: 'agent', history: [{ revision: 2, kind: 'agent', summary: '起草项目文档首版' }],
    },
  }
  notifyDraft({ id: 'job-1', sessionId: 'sess-draft', status: 'done', revision: 2, repo: 'proj/app', number: 50 })
  tree = await settle({ ...base, documentDrafts: drafts }, 5)
  assert(deepText(expand(tree)).join('').includes('新写出的项目说明'), 'the returned document is shown without a reload')
  const viewConversation = findButton(tree, /查看对话/)
  assert(viewConversation, 'the completed draft links back to its conversation')
  viewConversation.props.onClick({ preventDefault() {} })
  assert.deepEqual(drafts.opened, ['sess-draft'], '查看对话 opens the drafting Session')
})

await t('project document: English UI localizes the cover and header while the page body stays below Channels', async () => {
  const previous = mod.activeLang()
  const doc = chan(50, '项目文档', 50, {
    labels: ['channel', 'relay-document'], body: '# 项目说明', isDocument: true,
    topic: 'Relay workspace', documentRevision: 3,
  })
  routes['/channels?repo=proj%2Fapp'] = { channels: [doc] }
  routes['/thread?repo=proj%2Fapp&number=50'] = {
    repo: 'proj/app', number: 50, thread: { ...doc, body: '# Relay workspace' }, comments: [],
    channelDocument: { kind: 'project-document', revision: 3, body: '# Relay workspace', hash: 'a'.repeat(64), history: [] },
  }
  mod.setLangPref('en')
  try {
    const tree = await mount(mod.ChatPanel, base)
    const cover = findAll(tree, (n) => n.type === 'button' && /rl-project-doc/.test(String(n.props?.className || '')))[0]
    assert(cover, 'document cover renders in English')
    const labels = deepText(cover)
    assert(labels.includes('Project document'), 'cover title follows the active locale: ' + labels.join('|'))
    assert(!labels.includes('Relay workspace') && !labels.includes('v3'), 'cover is just the localized title — no summary subtitle, no revision chip')
    assert(!labels.includes('项目文档'), 'canonical stored Chinese title does not leak into English UI')
    const header = findAll(tree, (n) => n.props?.className === 'rl-channel-tag' && deepText(n).includes('Project document'))[0]
    assert(header, 'document page header uses the same localized pastel channel pill')
    assert(!findAll(tree, (n) => /rl-doc-page-title/.test(String(n.props?.className || ''))).length, 'document header is no longer a separate masthead')
    const composer = findAll(tree, (n) => n.type === 'textarea' && n.props?.['aria-label'] === 'Write a comment')[0]
    assert.equal(composer?.props?.placeholder, 'Post in Project document…', 'composer placeholder uses the localized document label')
    const subscribe = findAll(tree, (n) => /rl-sub/.test(String(n.props?.className || '')))[0]
    assert.equal(subscribe?.props?.['aria-label'], 'Unsubscribe Project document', 'subscription label uses the localized document label')
  } finally {
    mod.setLangPref(previous)
  }
})

// ---- ChatPanel: the Space area ------------------------------------------------
await t('multi-org Space: both org groups render, folding the Space shows a numeric unread badge, folding an org hides only its channels', async () => {
  let tree = await mount(mod.ChatPanel, base)
  let f = flat(tree)
  assert(/大厅/.test(f) && /基建/.test(f), 'channels of both orgs are listed: ' + f.slice(0, 400))
  assert(/公会/.test(f), 'the Space name renders')
  assert(/rl-space-group/.test(f), 'a multi-org space renders group labels')
  // folding the whole space hides its channels; the badge counts the unread
  clickText(tree, /折叠公会/)
  tree = await settle(base, 2)
  f = flat(tree)
  assert(/rl-team-unread/.test(f) && /个未读/.test(f), 'a folded space with unread shows the numeric badge')
  assert(!/rl-space-org-toggle/.test(f), 'folded space hides the org groups')
  clickText(tree, /展开公会/)
  tree = await settle(base, 2)
  // folding one org keeps the other org's channels visible
  clickText(tree, /^beta$/)
  tree = await settle(base, 2)
  f = flat(tree)
  assert(!/基建/.test(f), 'the folded org hides its channels')
  assert(/大厅/.test(f), 'the other org keeps its channels')
  clickText(tree, /^beta$/)
  tree = await settle(base, 2)
  assert(/基建/.test(flat(tree)), 'the org unfolded again')
})

await t('the Space ⋯ menu: 新建频道 opens the channel form on the Space repo; outside click closes the menu', async () => {
  // The space list is served from mutable state: a created channel joins the
  // server answer too, so the 5s/10s reconciling polls keep the row visible.
  const spaceChannels = [hall, prod]
  routes['/channels?repo=acme%2Fchat'] = () => ok({ channels: spaceChannels })
  routes['/channel'] = () => { const issue = { number: 50, title: '#空间', state: 'open', author: 'me', updatedAt: '2026-12-20T09:30:00Z' }; spaceChannels.unshift(issue); return ok({ issue }) }
  routes['/thread?repo=acme%2Fchat&number=50'] = detail('acme/chat', 50, { number: 50, title: '#空间', state: 'open', body: '' }, [])
  let tree = await mount(mod.ChatPanel, base)
  clickText(tree, /公会操作/)
  tree = await settle(base, 2)
  let f = flat(tree)
  assert(/rl-space-menu/.test(f), 'the space menu is open')
  assert(/新建频道/.test(f) && /邀请进公会/.test(f), 'both menu items are offered')
  fire('mousedown', { target: { closest: () => null } })
  tree = await settle(base, 2)
  assert(!/rl-space-menu/.test(flat(tree)), 'a click outside closes the menu')
  // reopening and clicking 新建频道 opens the channel form on the space's first repo
  clickText(tree, /公会操作/)
  tree = await settle(base, 2)
  const menuItem = findAll(tree, (n) => n.type === 'button' && n.props?.role === 'menuitem' && /新建频道/.test(deepText(n).join('')))[0]
  assert(menuItem, 'the space menu offers a 新建频道 item')
  menuItem.props.onClick()
  tree = await settle(base, 2)
  assert(/rl-form-title/.test(flat(tree)) && /新建频道/.test(flat(tree)), 'the new-channel form opens')
  assert(!/rl-space-menu/.test(flat(tree)), 'the menu closed after picking an item')
  // creating posts to the space repo, not the session project
  const nameInput = findAll(tree, (n) => n.type === 'input' && n.props?.['aria-label'] === '频道名')[0]
  assert(nameInput, 'the channel name input exists')
  nameInput.props.onChange({ target: { value: '#空间' } })
  clickText(tree, /^创建频道$/)
  tree = await settle(base, 4)
  const post = posted('/channel')
  assert(post && post.body.repo === 'acme/chat' && post.body.title === '空间', 'the # prefix is stripped and the space repo is posted: ' + JSON.stringify(post && post.body))
  assert(rowByText(tree, '空间'), 'the new channel row appears in the space list')
})

await t('the Space invite form: opening preselects the first org, inside clicks keep it open, Escape closes it, the menu item toggles', async () => {
  let tree = await mount(mod.ChatPanel, base)
  clickText(tree, /公会操作/)
  tree = await settle(base, 2)
  clickText(tree, /邀请进公会/)
  tree = await settle(base, 2)
  let f = flat(tree)
  assert(/rl-space-invite/.test(f), 'the invite form is open')
  assert(/邀请到哪个公会/.test(f), 'the org picker is labelled')
  const select = () => findAll(tree, (n) => n.type === 'select' && n.props?.['aria-label'] === '邀请到哪个公会')[0]
  assert(select() && /acme/.test(JSON.stringify(select())) && /beta/.test(JSON.stringify(select())), 'both orgs are options')
  // a mousedown inside the form (or on the ⋯ wrapper) keeps it open
  fire('mousedown', { target: { closest: (sel) => (sel === '.rl-space-invite' ? {} : null) } })
  fire('mousedown', { target: { closest: (sel) => (sel === '.rl-menu-wrap' ? {} : null) } })
  tree = await settle(base, 2)
  assert(/rl-space-invite/.test(flat(tree)), 'inside clicks keep the form open')
  fire('keydown', { key: 'Escape' })
  tree = await settle(base, 2)
  assert(!/rl-space-invite/.test(flat(tree)), 'Escape closes the invite form')
  // the ⋯ menu item toggles the form
  clickText(tree, /公会操作/)
  tree = await settle(base, 2)
  clickText(tree, /邀请进公会/)
  tree = await settle(base, 2)
  assert(/rl-space-invite/.test(flat(tree)), 'invoking the item on a closed form opens it')
  clickText(tree, /公会操作/)
  tree = await settle(base, 2)
  clickText(tree, /邀请进公会/)
  tree = await settle(base, 2)
  assert(!/rl-space-invite/.test(flat(tree)), 'invoking the item again closes the form')
})

await t('submitSpaceInvite: login invite pending, email already-member, org pick switches, failure note, empty draft sends nothing', async () => {
  let tree = await mount(mod.ChatPanel, base)
  clickText(tree, /公会操作/)
  tree = await settle(base, 2)
  clickText(tree, /邀请进公会/)
  tree = await settle(base, 2)
  // empty draft: submitting does nothing
  submitForm(tree, 'rl-space-invite')
  assert.equal(countFetch('/space/invite'), 0, 'an empty draft posts nothing')
  const input = () => findAll(tree, (n) => n.type === 'input' && n.props?.['aria-label'] === '邀请进公会：GitHub 用户名或邮箱')[0]
  assert(input(), 'the invite input exists')
  // "@login" names a person even when typed with the @ (and whitespace around it)
  input().props.onChange({ target: { value: ' @newbie ' } })
  tree = await settle(base, 2)
  submitForm(tree, 'rl-space-invite')
  tree = await settle(base, 2)
  const first = posted('/space/invite')
  assert(first && first.body.org === 'acme' && first.body.login === 'newbie' && first.body.email === undefined, 'an @-prefixed login posts {org, login} with @ and whitespace stripped: ' + JSON.stringify(first && first.body))
  assert(/已邀请 @newbie 加入 acme/.test(flat(tree)) && /公会邀请/.test(flat(tree)), 'the pending note appears')
  // an email invite (something before the @) that is already a member
  input().props.onChange({ target: { value: 'new@x.io' } })
  tree = await settle(base, 2)
  routes['/space/invite'] = () => ok({ pending: false })
  submitForm(tree, 'rl-space-invite')
  tree = await settle(base, 2)
  const second = calls.filter((c) => c.method === 'POST' && c.u.includes('/space/invite'))[1]
  assert(second && second.body.email === 'new@x.io' && second.body.login === undefined, 'an email goes into body.email')
  assert(/new@x\.io 已经是 acme 的成员/.test(flat(tree)), 'the already-member note appears')
  // a login that is already a member reads the @-form note
  routes['/space/invite'] = () => ok({ pending: false })
  input().props.onChange({ target: { value: '@newbie' } })
  tree = await settle(base, 2)
  submitForm(tree, 'rl-space-invite')
  tree = await settle(base, 2)
  assert(/@newbie 已经是 acme 的成员/.test(flat(tree)), 'the login already-member note reads @name')
  // picking another org changes the posted org; failure surfaces its note
  findAll(tree, (n) => n.type === 'select' && n.props?.['aria-label'] === '邀请到哪个公会')[0].props.onChange({ target: { value: 'beta' } })
  input().props.onChange({ target: { value: 'ghost' } })
  tree = await settle(base, 2)
  routes['/space/invite'] = () => fail(404, 'no seat')
  submitForm(tree, 'rl-space-invite')
  tree = await settle(base, 2)
  const invitePosts = calls.filter((c) => c.method === 'POST' && c.u.includes('/space/invite'))
  const third = invitePosts[invitePosts.length - 1]
  assert(third && third.body.org === 'beta' && third.body.login === 'ghost', 'the picked org is posted')
  assert(/邀请失败：no seat/.test(flat(tree)), 'the failure note surfaces')
})

// ---- project rows: switching and labels ---------------------------------------
await t('clicking another project row switches repo, loads its lists and marks it active; same-base names show owner-qualified labels', async () => {
  routes['/me'] = { ...ME(), repos: ['proj/app', 'extra/app'] }
  routes['/channels?repo=extra%2Fapp'] = { channels: [chan(31, '#外联', 13)] }
  routes['/thread?repo=extra%2Fapp&number=31'] = detail('extra/app', 31, { ...chan(31, '#外联', 13) }, [])
  let tree = await mount(mod.ChatPanel, base)
  let f = flat(tree)
  assert(/proj\/app/.test(f) && /extra\/app/.test(f), 'same-base projects show owner-qualified labels: ' + f.slice(0, 300))
  const row = rowByTitle(tree, 'extra/app')
  assert(row, 'the second project row exists')
  assert(!/is-active/.test(String(row.props.className)), 'it is not active yet')
  row.props.onClick()
  tree = await settle(base, 4)
  const activeRow = rowByTitle(tree, 'extra/app')
  assert(/is-active/.test(String(activeRow.props.className)), 'the clicked row is now active')
  assert(/外联/.test(flat(tree)), 'the new project lists its own channels')
  assert(countFetch('/channels?repo=extra%2Fapp') >= 1, 'channels were fetched for the new repo')
  assert(countFetch('/thread?repo=extra%2Fapp&number=31') >= 1, 'its first channel auto-opened (restore)')
  assert(!/Project bug body/.test(flat(tree)), 'the previous project thread is not carried over')
  // switching the Session resets the manual pick back to the session project
  tree = await settle({ ...base, sessionId: 'sess-2' }, 4)
  assert(/is-active/.test(String(rowByTitle(tree, 'proj/app').props.className)), 'a Session switch resets the manual pick to the session project')
  assert(/Project bug body/.test(flat(tree)), 'the session project content returns after the switch')
})

// ---- removeProject -------------------------------------------------------------
await t('removeProject: declined confirm posts nothing, accepted confirm removes the row, failure surfaces the notice', async () => {
  routes['/me'] = { ...ME(), repos: ['proj/app', 'extra/app', 'third/app'] }
  routes['/channels?repo=extra%2Fapp'] = { channels: [] }
  routes['/channels?repo=third%2Fapp'] = { channels: [] }
  const confirms = []
  let answer = true
  window.confirm = (msg) => { confirms.push(String(msg)); return answer }
  const removals = []
  routes['/setup/repo/remove'] = (u, init) => {
    const repo = JSON.parse(init.body).repo
    if (repo === 'third/app') return fail(500, 'disk full')
    removals.push(repo)
    return ok({ repos: ['proj/app', 'extra/app', 'third/app'].filter((r) => r !== repo) })
  }
  const tools = (tree, label) => findAll(tree, (n) => n.type === 'button' && /项目工具/.test(String(n.props?.['aria-label'] ?? '')) && String(n.props['aria-label']).endsWith(' ' + label))[0]
  const removeItem = (tree) => findAll(tree, (n) => n.type === 'button' && n.props?.role === 'menuitem' && deepText(n).join('').includes('移除项目'))[0]
  const openTools = async (tree, label) => { const b = tools(tree, label); assert(b, '项目工具 button for ' + label); b.props.onClick({ stopPropagation() {}, preventDefault() {} }); return settle(base, 2) }
  let tree = await mount(mod.ChatPanel, base)
  // the session's own project has no 移除项目; the two configured ones do
  tree = await openTools(tree, 'proj/app')
  assert(!removeItem(tree), 'the session project offers no 移除项目')
  tree = await openTools(tree, 'extra/app')
  assert(removeItem(tree), 'a configured non-project row offers 移除项目')
  // declining posts nothing
  answer = false
  removeItem(tree).props.onClick({ stopPropagation() {}, preventDefault() {} })
  tree = await settle(base, 2)
  assert(confirms.length === 1 && removals.length === 0, 'a declined confirm posts nothing')
  assert(rowByTitle(tree, 'extra/app'), 'the row is still there')
  // accepting removes exactly the clicked project
  answer = true
  tree = await openTools(tree, 'extra/app')
  removeItem(tree).props.onClick({ stopPropagation() {}, preventDefault() {} })
  tree = await settle(base, 3)
  assert(removals.length === 1 && removals[0] === 'extra/app', 'the exact repo was posted')
  assert(confirms[1].includes('extra/app'), 'the confirm names the project')
  assert(!rowByTitle(tree, 'extra/app'), 'the removed row is gone')
  assert(rowByTitle(tree, 'third/app'), 'the other configured row remains')
  // a failing removal shows the error notice and keeps the row
  tree = await openTools(tree, 'third/app')
  removeItem(tree).props.onClick({ stopPropagation() {}, preventDefault() {} })
  tree = await settle(base, 3)
  assert(/disk full/.test(flat(tree)), 'the removal failure surfaces as a notice')
  assert(rowByTitle(tree, 'third/app'), 'the failed row is kept')
})

await t('removing the ACTIVE project falls back to the session project (anchor)', async () => {
  routes['/me'] = { ...ME(), repos: ['proj/app', 'extra/app'] }
  routes['/channels?repo=extra%2Fapp'] = { channels: [] }
  routes['/setup/repo/remove'] = () => ok({ repos: ['proj/app'] })
  window.confirm = () => true
  const tools = (tree, label) => findAll(tree, (n) => n.type === 'button' && /项目工具/.test(String(n.props?.['aria-label'] ?? '')) && String(n.props['aria-label']).endsWith(' ' + label))[0]
  const removeItem = (tree) => findAll(tree, (n) => n.type === 'button' && n.props?.role === 'menuitem' && deepText(n).join('').includes('移除项目'))[0]
  let tree = await mount(mod.ChatPanel, base)
  // switch to the extra project so it becomes the active repo
  rowByTitle(tree, 'extra/app').props.onClick()
  tree = await settle(base, 4)
  assert(/is-active/.test(String(rowByTitle(tree, 'extra/app').props.className)), 'the extra project is open')
  // now remove it: the active row must fall back to the session project
  tools(tree, 'extra/app').props.onClick({ stopPropagation() {}, preventDefault() {} })
  tree = await settle(base, 2)
  const item = removeItem(tree)
  assert(item, 'the project tools menu offers 移除项目')
  item.props.onClick({ stopPropagation() {}, preventDefault() {} })
  tree = await settle(base, 4)
  assert(/is-active/.test(String(rowByTitle(tree, 'proj/app').props.className)), 'the session project row is active again')
  const afterRemove = flat(tree)
  assert(/Project bug body/.test(afterRemove), 'the session project thread is shown again')
})

// ---- project sections: create issue / channel in the active project ------------
await t('project sections of the active project: Issue and Pull Requests apart, 新建 Issue end to end (POST body, list + detail update)', async () => {
  // The project list is served from mutable state: the created issue joins the
  // server answer, so the reconciling poll keeps the row in the sidebar.
  const projThreads = [bug]
  routes['/threads?repo=proj%2Fapp'] = () => ok({ threads: projThreads })
  routes['/issue'] = (u, init) => {
    const b = JSON.parse(init.body)
    const issue = { ...bug, number: 5, title: b.title, body: b.body }
    projThreads.unshift(issue)
    return ok({ issue })
  }
  routes['/thread?repo=proj%2Fapp&number=5'] = detail('proj/app', 5, { ...bug, number: 5, title: 'New issue' }, [])
  let tree = await mount(mod.ChatPanel, base)
  // Issues and pull requests are two sections; a section head carries only an unread badge, not a total.
  assert(rowByText(tree, 'A bug'), 'the issue sits in the Issue section')
  assert(/这个仓库还没有 pull request。/.test(flat(tree)), 'an empty Pull Requests section says so')
  const newIssue = findAll(tree, (n) => n.type === 'button' && n.props?.['aria-label'] === '新建 Issue')[0]
  assert(newIssue, 'the section head has a 新建 Issue button')
  newIssue.props.onClick()
  tree = await settle(base, 2)
  assert(/rl-form-title/.test(flat(tree)) && /新建 Issue/.test(flat(tree)), 'the new-issue form opens')
  const title = findAll(tree, (n) => n.type === 'input' && n.props?.['aria-label'] === '标题')[0]
  assert(title, 'the title input exists')
  title.props.onChange({ target: { value: 'New issue' } })
  clickText(tree, /^创建 Issue$/)
  tree = await settle(base, 4)
  const post = posted('/issue')
  assert(post && post.body.repo === 'proj/app' && post.body.title === 'New issue', 'POST /issue carries repo and title: ' + JSON.stringify(post && post.body))
  assert(/New issue/.test(flat(tree)), 'the created issue is selected and rendered')
  assert(!/rl-form-title/.test(flat(tree)), 'the form closed after creating')
  assert(rowByText(tree, 'New issue'), 'the issue appears in the sidebar list: ' + around(flat(tree), 'Issue'))
})

await t('新建频道 in the project section creates a channel: POST body, sidebar row, selection', async () => {
  let tree = await mount(mod.ChatPanel, base)
  // open the issue first so the section-head buttons are reachable without Welcome
  rowByText(tree, 'A bug').props.onClick()
  tree = await settle(base, 3)
  const newChannel = findAll(tree, (n) => n.type === 'button' && n.props?.['aria-label'] === '新建频道')[0]
  assert(newChannel, 'the section head has a 新建频道 button')
  newChannel.props.onClick()
  tree = await settle(base, 2)
  assert(/rl-form-title/.test(flat(tree)) && /新建频道/.test(flat(tree)), 'the channel form opens in channel mode')
  const name = findAll(tree, (n) => n.type === 'input' && n.props?.['aria-label'] === '频道名')[0]
  name.props.onChange({ target: { value: '#新频道' } })
  const projChannels = []
  routes['/channels?repo=proj%2Fapp'] = () => ok({ channels: projChannels })
  routes['/channel'] = (u, init) => {
    const issue = { number: 30, title: '#新频道', state: 'open', body: JSON.parse(init.body).topic, author: 'me', updatedAt: '2026-12-20T09:00:00Z' }
    projChannels.unshift(issue)
    return ok({ issue })
  }
  routes['/thread?repo=proj%2Fapp&number=30'] = detail('proj/app', 30, { number: 30, title: '#新频道', state: 'open', body: '' }, [])
  clickText(tree, /^创建频道$/)
  tree = await settle(base, 4)
  const post = posted('/channel')
  assert(post && post.body.repo === 'proj/app' && post.body.title === '新频道', 'the # prefix is stripped in the POST: ' + JSON.stringify(post && post.body))
  assert(rowByText(tree, '新频道'), 'the new channel row appears: ' + around(flat(tree), 'Issue / PR'))
  assert(/is-active/.test(String(rowByText(tree, '新频道').props.className)), 'the new channel is selected')
})

// ---- composeInProject on a remembered (non-active) project ---------------------
await t('opening a Space channel keeps the project open; composing in the remembered project switches back and opens the form', async () => {
  let tree = await mount(mod.ChatPanel, base)
  // open the project thread first (it becomes the remembered project)
  rowByText(tree, 'A bug').props.onClick()
  tree = await settle(base, 3)
  // switch to a Space channel: the project's sections stay open in place
  rowByText(tree, '基建').props.onClick()
  tree = await settle(base, 4)
  let f = flat(tree)
  assert(/基建/.test(f), 'the space channel opened')
  assert(/A bug/.test(f), 'the remembered project still lists its issue while a space channel is open')
  // composing in the remembered (non-active) project switches the repo back
  const newChannel = findAll(tree, (n) => n.type === 'button' && n.props?.['aria-label'] === '新建频道')[0]
  assert(newChannel, 'the remembered project exposes 新建频道')
  newChannel.props.onClick()
  tree = await settle(base, 4)
  f = flat(tree)
  assert(/rl-form-title/.test(f) && /新建频道/.test(f), 'the channel form opened under the project')
  assert(countFetch('/channels?repo=proj%2Fapp') >= 1, 'the project lists were (re)loaded')
  // submitting confirms the form now targets the project repo, not the space repo
  findAll(tree, (n) => n.type === 'input' && n.props?.['aria-label'] === '频道名')[0].props.onChange({ target: { value: '回归' } })
  const projChannels = []
  routes['/channels?repo=proj%2Fapp'] = () => ok({ channels: projChannels })
  routes['/channel'] = () => {
    const issue = { number: 60, title: '#回归', state: 'open', author: 'me', updatedAt: '2026-12-20T09:40:00Z' }
    projChannels.unshift(issue)
    return ok({ issue })
  }
  routes['/thread?repo=proj%2Fapp&number=60'] = detail('proj/app', 60, { number: 60, title: '#回归', state: 'open', body: '' }, [])
  clickText(tree, /^创建频道$/)
  tree = await settle(base, 4)
  const post = posted('/channel')
  assert(post && post.body.repo === 'proj/app', 'composing in the remembered project posts to the project repo: ' + JSON.stringify(post && post.body))
  assert(rowByText(tree, '回归'), 'the created channel belongs to the project list: ' + around(flat(tree), 'Issue / PR'))
})

await t('编辑频道: the ⋯ menu opens the edit form pre-filled, 保存 posts repo/number/title/topic and both the row and the thread update', async () => {
  let acmeChannels = [hall, prod]
  routes['/channels?repo=acme%2Fchat'] = () => ok({ channels: acmeChannels })
  routes['/thread?repo=acme%2Fchat&number=11'] = () => {
    const t = acmeChannels[0]
    return ok(detail('acme/chat', 11, { ...t, body: '大厅话题' }, [{ id: 1, author: 'you', body: '大厅消息', createdAt: '2026-12-19T10:00:00Z', url: 'c1' }]))
  }
  routes['/channel/update'] = (u, init) => {
    const b = JSON.parse(init.body)
    const renamed = { ...hall, title: '#' + b.title, updatedAt: '2026-12-20T10:00:00Z' }
    acmeChannels = [renamed, prod]
    return ok({ issue: renamed })
  }
  let tree = await mount(mod.ChatPanel, base)
  rowByText(tree, '大厅').props.onClick()
  tree = await settle(base, 4)
  assert(/大厅话题/.test(flat(tree)), 'the channel topic renders in the header')
  clickText(tree, /更多/)
  tree = await settle(base, 2)
  clickText(tree, /编辑频道/)
  tree = await settle(base, 2)
  assert(/rl-form-title/.test(flat(tree)) && /编辑频道/.test(flat(tree)), 'the edit form opens')
  const name = findAll(tree, (n) => n.type === 'input' && n.props?.['aria-label'] === '频道名')[0]
  const topic = findAll(tree, (n) => n.type === 'textarea' && n.props?.['aria-label'] === '话题')[0]
  assert.equal(name.props.value, '大厅', 'the name is pre-filled from the channel')
  assert.equal(topic.props.value, '大厅话题', 'the ordinary channel topic is pre-filled')
  name.props.onChange({ target: { value: '大厅2' } })
  topic.props.onChange({ target: { value: '新的讨论范围' } })
  clickText(tree, /^保存$/)
  tree = await settle(base, 4)
  const post = posted('/channel/update')
  assert(post && post.body.repo === 'acme/chat' && post.body.number === 11 && post.body.title === '大厅2' && post.body.topic === '新的讨论范围', '保存 posts repo/number/title/topic: ' + JSON.stringify(post && post.body))
  assert(!/rl-form-title/.test(flat(tree)), 'the form closed after saving')
  assert(rowByText(tree, '大厅2'), 'the renamed channel appears in the sidebar')
  assert(/大厅2/.test(flat(tree)), 'the open thread shows the new name')
})

await t('the project list folds (and persists), and dragging a row onto another reorders and persists the order', async () => {
  routes['/me'] = { ...ME(), repos: ['proj/app', 'extra/app'] }
  routes['/channels?repo=extra%2Fapp'] = { channels: [] }
  let tree = await mount(mod.ChatPanel, base)
  // fold the projects area
  clickText(tree, /折叠项目/)
  tree = await settle(base, 2)
  assert(!rowByTitle(tree, 'proj/app'), 'folding hides the project rows')
  assert.equal(storage['dsh-relay/projects-open'], '0', 'the fold persists')
  clickText(tree, /展开项目/)
  tree = await settle(base, 2)
  assert(rowByTitle(tree, 'proj/app'), 'unfolding shows the rows again')
  // drag extra/app onto proj/app: reorder + persist
  const src = rowByTitle(tree, 'extra/app')
  const dst = rowByTitle(tree, 'proj/app')
  const dt = { effectAllowed: '', dropEffect: '', setData() {}, getData: () => 'extra/app' }
  src.props.onDragStart({ dataTransfer: dt })
  // a re-render between start and over: the handlers must see draggingProject
  tree = await settle(base, 1)
  const dst2 = rowByTitle(tree, 'proj/app')
  dst2.props.onDragOver({ preventDefault() {}, dataTransfer: dt })
  tree = await settle(base, 1)
  assert(/is-drop-target/.test(String(rowByTitle(tree, 'proj/app').props.className)), 'the drop target is highlighted while dragging')
  dst2.props.onDrop({ preventDefault() {}, dataTransfer: dt })
  tree = await settle(base, 3)
  assert.equal(storage['dsh-relay/project-order'], '["extra/app","proj/app"]', 'the new order persists: ' + storage['dsh-relay/project-order'])
  const rowsNow = findAll(tree, (n) => n.type === 'button' && /rl-project-row/.test(String(n.props?.className ?? '')))
  assert(/extra\/app/.test(String(rowsNow[0].props.title)), 'the dragged row now sits first: ' + rowsNow.map((r) => r.props.title).join(','))
})

// ---- caches ---------------------------------------------------------------------
await t('cached thread body renders at once on return, before its refresh lands; the list cache persists to localStorage', async () => {
  let tree = await mount(mod.ChatPanel, base)
  assert(/Project bug body/.test(flat(tree)), 'the session issue auto-opened from the threads list')
  // open a space channel (different repo), then return to the issue
  rowByText(tree, '大厅').props.onClick()
  tree = await settle(base, 4)
  assert(/大厅消息/.test(flat(tree)), 'the channel opened with its comments')
  rowByText(tree, 'A bug').props.onClick()
  // first render after the click: the cached detail must already be on screen
  tree = renderOnce(base)
  let f = flat(tree)
  assert(/Project bug body/.test(f), 'the cached body renders immediately on return: ' + f.slice(0, 300))
  assert(!/rl-skel/.test(f), 'no loading skeleton when the detail is cached')
  tree = await settle(base, 3)
  assert(/Project bug body/.test(flat(tree)), 'still rendered after the refresh settles')
  // a failing refresh keeps the cached body instead of replacing it with an error
  routes['/thread?repo=proj%2Fapp&number=4'] = () => fail(500, 'boom later')
  rowByText(tree, '产品').props.onClick()
  tree = await settle(base, 3)
  rowByText(tree, 'A bug').props.onClick()
  tree = await settle(base, 3)
  assert(/Project bug body/.test(flat(tree)), 'a failed refresh keeps the cached body on screen')
  // the persisted list cache has both repos' lists
  const saved = JSON.parse(storage['dsh-relay/list-cache-v2'] || '{}')
  assert(Array.isArray(saved.channels && saved.channels['github:acme/chat']) && saved.channels['github:acme/chat'].length === 2, 'the space channels are cached: ' + JSON.stringify(saved).slice(0, 200))
  assert(Array.isArray(saved.threads && saved.threads['github:proj/app']) && saved.threads['github:proj/app'].length === 1, 'the project threads are cached')
})

// ---- EventSource live refresh ----------------------------------------------------
await t('an SSE thread event refetches the open channel and its list; in threads mode it refetches the thread list', async () => {
  let tree = await mount(mod.ChatPanel, base)
  rowByText(tree, '大厅').props.onClick()
  tree = await settle(base, 4)
  assert(/大厅消息/.test(flat(tree)), 'channel open')
  const beforeChannels = countFetch('/channels?repo=acme%2Fchat')
  const beforeThread = countFetch('/thread?repo=acme%2Fchat&number=11')
  const es = esList.find((e) => e.url.includes('repo=acme%2Fchat') && e.url.includes('number=11'))
  assert(es && es.handlers.thread && es.handlers.thread.length >= 1, 'an EventSource is subscribed for the open channel')
  for (const fn of es.handlers.thread) fn({})
  tree = await settle(base, 2)
  assert(countFetch('/thread?repo=acme%2Fchat&number=11') > beforeThread, 'the thread was refetched on the SSE event')
  assert(countFetch('/channels?repo=acme%2Fchat') > beforeChannels, 'channels mode refetches the channel list')
  // threads mode: open the issue, an SSE event refetches the thread LIST
  rowByText(tree, 'A bug').props.onClick()
  tree = await settle(base, 4)
  const beforeThreads = countFetch('/threads?repo=proj%2Fapp')
  const es2 = esList.find((e) => e.url.includes('repo=proj%2Fapp') && e.url.includes('number=4'))
  assert(es2 && es2.handlers.thread, 'the open issue has its own EventSource')
  for (const fn of es2.handlers.thread) fn({})
  tree = await settle(base, 2)
  assert(countFetch('/threads?repo=proj%2Fapp') > beforeThreads, 'threads mode refetches the thread list')
})

// ---- channel thread: invite panel, pin, archive, subscribe -----------------------
await t('the channel invite panel: collaborator chip invites, typed login invites, failure note, 收起 closes', async () => {
  let inviteCalls = 0
  routes['/channel/invite'] = (u, init) => {
    inviteCalls++
    if (inviteCalls === 2) return fail(422, 'no seat')
    return ok({ thread: { assignees: ['me', JSON.parse(init.body).login] } })
  }
  let tree = await mount(mod.ChatPanel, base)
  rowByText(tree, '大厅').props.onClick()
  tree = await settle(base, 4)
  assert(/大厅消息/.test(flat(tree)), 'channel open')
  // re-clicking the open channel is a no-op: no refetch storm
  const detailFetches = countFetch('/thread?repo=acme%2Fchat&number=11')
  rowByText(tree, '大厅').props.onClick()
  tree = await settle(base, 2)
  assert.equal(countFetch('/thread?repo=acme%2Fchat&number=11'), detailFetches, 're-clicking the open channel does not refetch')
  // 收起 with nothing pending closes the panel for good
  clickText(tree, /更多/)
  tree = await settle(base, 2)
  clickText(tree, /邀请成员/)
  tree = await settle(base, 2)
  assert(/rl-invite/.test(flat(tree)), 'the invite panel opens')
  assert(/@pal/.test(flat(tree)), 'org members who are not in the channel appear as chips')
  clickText(tree, /收起邀请/)
  tree = await settle(base, 2)
  assert(!findAll(tree, (n) => n.type === 'input' && n.props?.['aria-label'] === 'GitHub 用户名').length, '收起 closes the invite panel while no note is pending')
  // reopen: chip invite succeeds
  clickText(tree, /更多/)
  tree = await settle(base, 2)
  clickText(tree, /邀请成员/)
  tree = await settle(base, 2)
  clickText(tree, /@pal/)
  tree = await settle(base, 3)
  const post = posted('/channel/invite')
  assert(post && post.body.repo === 'acme/chat' && post.body.number === 11 && post.body.login === 'pal', 'chip invite posts repo/number/login: ' + JSON.stringify(post && post.body))
  assert(/已把 @pal 加进频道/.test(flat(tree)), 'the success note appears')
  // typed invite fails; the note keeps the region visible
  const input = findAll(tree, (n) => n.type === 'input' && n.props?.['aria-label'] === 'GitHub 用户名')[0]
  assert(input, 'a username input exists')
  input.props.onChange({ target: { value: '@ghost' } })
  tree = await settle(base, 2)
  submitForm(tree, 'rl-invite-form')
  tree = await settle(base, 3)
  assert(/邀请失败：no seat/.test(flat(tree)), 'the failure note replaces the success one')
})

await t('pin, subscribe, send and archive on an open channel: 归档 keys the store by repo#number and 取消归档 restores', async () => {
  let tree = await mount(mod.ChatPanel, base)
  rowByText(tree, '大厅').props.onClick()
  tree = await settle(base, 4)
  // subscribe (the star in the thread head): optimistic flip + POST
  const star = findAll(tree, (n) => n.type === 'button' && /rl-sub/.test(String(n.props?.className)))[0]
  assert(star, 'the subscribe star is rendered for a channel with a login')
  star.props.onClick()
  tree = await settle(base, 3)
  const sub = posted('/subscribe')
  assert(sub && sub.body.repo === 'acme/chat' && sub.body.number === 11 && sub.body.on === false, 'subscribe posts repo/number/on:false when subscribed: ' + JSON.stringify(sub && sub.body))
  assert(/is-unsubscribed/.test(String(rowByText(tree, '大厅').props.className)), 'the channel row shows the unsubscribed state')
  // send a message into the open channel: POST /comment, draft cleared, wake note
  const composer = () => findAll(tree, (n) => n.type === 'textarea' && n.props?.['aria-label'] === '写评论')[0]
  assert(composer(), 'the composer is rendered for the open channel')
  composer().props.onChange({ target: { value: '第一条' } })
  tree = await settle(base, 2)
  routes['/comment'] = () => ok({ ok: true, woke: true, comment: { id: 77, author: 'me', body: '第一条', createdAt: '2026-12-20T09:00:00Z', url: 'c77' } })
  clickText(tree, /^发送$/)
  tree = await settle(base, 3)
  const cm = posted('/comment')
  assert(cm && cm.body.repo === 'acme/chat' && cm.body.number === 11 && cm.body.body === '第一条', 'the message posts repo/number/body: ' + JSON.stringify(cm && cm.body))
  assert(/已发送，已唤醒 Agent/.test(flat(tree)), 'the wake note appears after sending')
  assert.equal(composer().props.value, '', 'the draft was cleared after sending')
  // a failed send surfaces its error and keeps the draft
  routes['/comment'] = () => fail(500, 'no power')
  composer().props.onChange({ target: { value: '第二条' } })
  tree = await settle(base, 2)
  clickText(tree, /^发送$/)
  tree = await settle(base, 3)
  assert(/发送失败：no power/.test(flat(tree)), 'a failed send surfaces the error')
  assert.equal(composer().props.value, '第二条', 'the draft survives a failed send')
  // pin from the thread menu: the key is repo#number, the menu shows the check
  clickText(tree, /更多/)
  tree = await settle(base, 2)
  clickText(tree, /置顶/)
  tree = await settle(base, 2)
  assert(JSON.parse(storage['dsh-relay/pinned'] || '[]').includes('github:acme/chat#11'), 'pinning persists the repo#number key')
  clickText(tree, /更多/)
  tree = await settle(base, 2)
  const pinItem = findButton(tree, /置顶/)
  assert(/is-checked/.test(String(pinItem.props.className)), 'the pinned channel shows the check mark in the menu')
  clickText(tree, /更多/)
  tree = await settle(base, 2)
  assert(!/rl-thread-menu/.test(flat(tree)), 'the menu closed again')
  // Archive the open channel from the ⋯ menu: the store is keyed repo#number.
  clickText(tree, /更多/)
  tree = await settle(base, 2)
  clickText(tree, /^归档$/)
  tree = await settle(base, 4)
  assert.equal(storage['dsh-relay/archived'], '["github:acme/chat#11"]', 'archiving persists the repo#number key, never a bare number: ' + storage['dsh-relay/archived'])
  // The open thread is left; the next readable channel opens instead.
  let f = flat(tree)
  assert(/#产品/.test(f), 'the panel falls back to the sibling channel: ' + around(f, 'rl-main-slot', 300))
  const hallRow = rowByText(tree, '大厅')
  assert(hallRow && !/is-active/.test(String(hallRow.props.className)), 'the archived channel is no longer the active row')
  // The team list keeps the archived row (only the project list hides it), so
  // it can be re-opened and un-archived from its own menu.
  rowByText(tree, '大厅').props.onClick()
  tree = await settle(base, 3)
  clickText(tree, /更多/)
  tree = await settle(base, 2)
  const unarchive = findButton(tree, /取消归档/)
  assert(unarchive, 'the menu item reads 取消归档 for the archived channel: ' + around(flat(tree), 'rl-thread-menu', 300))
  unarchive.props.onClick()
  tree = await settle(base, 3)
  assert.equal(storage['dsh-relay/archived'], '[]', 'un-archiving empties the store again: ' + storage['dsh-relay/archived'])
  clickText(tree, /更多/)
  tree = await settle(base, 2)
  assert(findButton(tree, /^归档$/) && !findButton(tree, /取消归档/), 'the menu item reads 归档 again after un-archiving')
})

await t('archiving a project channel removes it from the project channel list and leaves the thread', async () => {
  const projChannels = [chan(40, '#项目频道', 14)]
  routes['/channels?repo=proj%2Fapp'] = () => ok({ channels: projChannels })
  routes['/thread?repo=proj%2Fapp&number=40'] = detail('proj/app', 40, { ...chan(40, '#项目频道', 14), body: '' }, [])
  let tree = await mount(mod.ChatPanel, base)
  assert(rowByText(tree, '项目频道'), 'the project channel is listed')
  assert(/is-active/.test(String(rowByText(tree, '项目频道').props.className)), 'the project channel auto-opened')
  // archive it from the ⋯ menu
  clickText(tree, /更多/)
  tree = await settle(base, 2)
  clickText(tree, /^归档$/)
  tree = await settle(base, 4)
  assert.equal(storage['dsh-relay/archived'], '["github:proj/app#40"]', 'the archived store holds the project channel key: ' + storage['dsh-relay/archived'])
  assert(!rowByText(tree, '项目频道'), 'the archived channel disappears from the project channel list')
  assert(/Project bug body/.test(flat(tree)), 'the thread was left and the project issue opened instead')
  assert(/创建第一个频道/.test(flat(tree)), 'the channel section shows its empty state')
})

// ---- issue state toggle -----------------------------------------------------------
await t('关闭 Issue posts /issue/state and refreshes the thread and the list', async () => {
  const stateBodies = []
  routes['/issue/state'] = (u, init) => { stateBodies.push(JSON.parse(init.body)); return ok({ thread: { ...bug, state: JSON.parse(init.body).state } }) }
  let tree = await mount(mod.ChatPanel, base)
  assert(/Project bug body/.test(flat(tree)), 'the issue auto-opened')
  const beforeThreads = countFetch('/threads?repo=proj%2Fapp')
  clickText(tree, /更多/)
  tree = await settle(base, 2)
  assert(/关闭 Issue/.test(flat(tree)), 'the menu offers 关闭 Issue for an open issue')
  clickText(tree, /关闭 Issue/)
  tree = await settle(base, 3)
  assert.equal(stateBodies.length, 1, 'exactly one state POST')
  assert.deepEqual(stateBodies[0], { repo: 'proj/app', number: 4, state: 'closed' }, 'the POST body names repo, number and the new state')
  assert(countFetch('/thread?repo=proj%2Fapp&number=4') >= 2, 'the thread was refetched after the state change')
  assert(countFetch('/threads?repo=proj%2Fapp') > beforeThreads, 'the list was refreshed too')
})

// ---- add-project picker -------------------------------------------------------------
await t('the add-project picker: local scan items, account repos with provider tabs, query search, direct add, bad ref kept out', async () => {
  routes['/local-projects'] = { repos: [
    { repo: 'local/one', path: '/x/one', name: 'one', online: true },
    { repo: 'local/off', path: '/x/off', name: 'off', online: false },
    { repo: 'weird', path: '/x/w', name: 'weird', online: true },
  ] }
  routes['/setup/repos'] = (u) => {
    if (u.includes('&q=')) return { repos: [{ ref: 'octo/da', name: 'da', provider: 'github', configured: false }] }
    return { repos: [
      { ref: 'octo/dash', name: 'dash', provider: 'github', configured: false, private: true, description: 'Dash' },
      { ref: 'gt/lib', name: 'lib', provider: 'gitee', configured: false },
      { ref: 'proj/app', name: 'app', provider: 'github', configured: true },
    ] }
  }
  const added = []
  routes['/setup/repo'] = (u, init) => {
    const repo = JSON.parse(init.body).repo
    added.push(repo)
    return ok({ repos: ['proj/app', repo] })
  }
  routes['/channels?repo=local%2Fone'] = { channels: [] }
  routes['/channels?repo=own%2Fnew'] = { channels: [] }
  let tree = await mount(mod.ChatPanel, base)
  clickText(tree, /添加项目/)
  tree = await settle(base, 4)
  let f = flat(tree)
  assert(/rl-account-picker/.test(f), 'the account picker opened')
  assert(/one/.test(f), 'the online local repo is listed')
  assert(!/off/.test(f), 'the offline local repo is not offered')
  assert(/本地/.test(f), 'local items are tagged')
  assert(/Private/.test(f), 'private account repos are tagged: ' + around(f, 'rl-account-repo-list', 1100) + ' | calls=' + calls.map((c) => c.method + ' ' + c.u.replace(/^.*relay\//, '')).join('|'))
  assert(/Gitee/.test(f), 'gitee account repos are tagged')
  assert(/rl-account-picker-tabs/.test(f), 'two providers → provider tabs appear')
  assert(/dash/.test(f), 'the unconfigured github repo is offered')
  // provider tab filters
  clickText(tree, /^Gitee$/)
  tree = await settle(base, 2)
  f = flat(tree)
  assert(/lib/.test(f) && !/dash/.test(f), 'the Gitee tab hides github repos')
  clickText(tree, /^全部$/)
  tree = await settle(base, 2)
  // typing a search term asks the account search and merges hits
  const search = () => findAll(tree, (n) => n.type === 'input' && n.props?.['aria-label'] === '搜索或输入仓库')[0]
  assert(search(), 'the picker has a search input')
  search().props.onChange({ target: { value: 'da' } })
  tree = await settle(base, 3)
  assert(/"da"/.test(flat(tree)), 'the search result was merged into the list')
  // an owner/name query offers direct add; adding switches to the new repo
  search().props.onChange({ target: { value: 'own/new' } })
  tree = await settle(base, 2)
  const direct = findButton(tree, /直接添加 own\/new/)
  assert(direct, 'an exact owner/name query offers direct add')
  direct.props.onClick()
  tree = await settle(base, 4)
  assert(added.includes('own/new'), 'direct add posted the typed repo')
  assert(countFetch('/channels?repo=own%2Fnew') >= 1, 'the added repo was opened')
  assert(/is-active/.test(String(rowByTitle(tree, 'own/new').props.className)), 'the added repo is the active project')
  // now the malformed local entry: adding it must NOT switch the repo away
  clickText(tree, /添加项目/)
  tree = await settle(base, 4)
  const weird = findButton(tree, /weird/)
  assert(weird, 'the malformed local entry is listed')
  weird.props.onClick()
  tree = await settle(base, 4)
  assert(added.includes('weird'), 'the add itself was posted')
  assert(/is-active/.test(String(rowByTitle(tree, 'own/new').props.className)), 'the repo did NOT switch to the malformed ref')
  assert(/仓库格式应为 owner\/name/.test(flat(tree)), 'the refused ref explains itself in the error strip')
  assert(!/rl-account-picker/.test(flat(tree)), 'the picker closed after adding')
  // a query with no matches shows the empty note; Escape in the input closes
  clickText(tree, /添加项目/)
  tree = await settle(base, 3)
  search().props.onChange({ target: { value: 'zz' } })
  tree = await settle(base, 3)
  assert(/没有匹配的仓库/.test(flat(tree)), 'no matches shows the empty note')
  search().props.onChange({ target: { value: '' } })
  tree = await settle(base, 1)
  search().props.onKeyDown({ key: 'Escape' })
  tree = await settle(base, 2)
  assert(!/rl-account-picker/.test(flat(tree)), 'Escape in the search input closes the picker')
  clickText(tree, /添加项目/)
  tree = await settle(base, 3)
  // the head's × — not the chat error strip's 关闭 left over from the malformed ref
  const pickerClose = findAll(tree, (n) => n.type === 'button' && /rl-account-picker-close/.test(String(n.props?.className ?? '')))[0]
  assert(pickerClose, 'the picker has its own close button')
  pickerClose.props.onClick()
  tree = await settle(base, 2)
  assert(!/rl-account-picker/.test(flat(tree)), 'the picker close button closes it')
})

// ---- disconnected / wizard branch ------------------------------------------------
await t('a disconnected viewer with the wizard skipped sees the reconnect panel; 连接账号 brings the wizard back', async () => {
  routes['/me'] = { connected: false, error: 'no token' }
  routes['/setup/status'] = { connected: false, viewers: {}, repos: [] }
  storage['dsh-relay/skip-wizard'] = '1'
  let tree = await mount(mod.ChatPanel, base)
  let f = flat(tree)
  assert(/还没有连接代码托管账号/.test(f), 'the disconnected panel renders instead of the wizard')
  assert(/连接账号/.test(f), 'it offers reconnect')
  clickText(tree, /连接账号/)
  tree = await settle(base, 3)
  assert(/把仓库讨论搬进右侧栏/.test(flat(tree)), 'the setup wizard is back after the skip was cleared')
})

// ---- MembersPanel ------------------------------------------------------------------
await t('MembersPanel: repo members, org members, channel participants with org badge vs invite button; invite success, then failure', async () => {
  mod.repoStore.set({ repo: 'acme/chat', repoSource: 'project', projectRepo: 'acme/chat', chatRepo: 'acme/chat' })
  routes['/channels?repo=acme%2Fchat'] = { channels: [{ number: 11, title: '#大厅', state: 'open' }] }
  routes['/members'] = (u) => {
    if (u.includes('number=11')) return ok({ repo: 'acme/chat', members: [{ login: 'me', role: 'admin', avatarUrl: '', url: '' }], participants: [
      { login: 'me', messages: 5 }, { login: 'guest', messages: 2 }, { login: 'me', messages: 3 }, { login: 'ghost', messages: 1 },
    ] })
    return ok({ repo: 'acme/chat', members: [{ login: 'me', role: 'admin' }, { login: 'newbie', name: 'New Bie', role: 'read' }], participants: [] })
  }
  let inviteCount = 0
  routes['/space/invite'] = (u, init) => {
    inviteCount++
    if (inviteCount === 2) return fail(404, 'no seat')
    return ok({ pending: true })
  }
  const props = { onBack() {} }
  let tree = await mount(mod.MembersPanel, props)
  let f = flat(tree)
  assert(/仓库成员 · 2/.test(f), 'repo members listed with count')
  assert(/@newbie · New Bie/.test(f), 'a differing display name is appended')
  assert(/公会成员 · acme/.test(f), 'the org section names the owning org')
  assert(/@pal/.test(f), 'org members listed')
  // pick the channel → participants, merged duplicates, org badge vs invite
  const select = findAll(tree, (n) => n.type === 'select' && n.props?.['aria-label'] === '频道')[0]
  assert(select, 'the channel select exists')
  select.props.onChange({ target: { value: '11' } })
  tree = await settle(props, 4)
  f = flat(tree)
  assert(/频道参与者/.test(f), 'participants section appears')
  assert(/8 条/.test(f), 'duplicate logins merge their message counts (5+3)')
  const meRows = findAll(tree, (n) => n.props?.className === 'rl-member' && buttonText(n).includes('@me'))
  assert(meRows.length >= 2, 'both the org list and the participants list have a @me row')
  assert(meRows.some((r) => buttonText(r).includes('公会成员')), 'the participant @me shows the org badge')
  const guestRow = findAll(tree, (n) => n.props?.className === 'rl-member' && buttonText(n).includes('@guest'))[0]
  assert(guestRow && buttonText(guestRow).includes('邀请进公会'), 'a non-member offers 邀请进公会')
  clickText(tree, /邀请进公会/)
  tree = await settle(props, 4)
  const post = posted('/space/invite')
  assert(post && post.body.org === 'acme' && post.body.login === 'guest', 'the invite posts {org, login}')
  assert(/已邀请 @guest 加入 acme/.test(flat(tree)), 'the success note appears')
  assert(/公会成员 · acme · 3/.test(flat(tree)), 'the invited login was added to the org list (2 + guest): ' + around(flat(tree), '公会成员', 400))
  // the next non-member invite fails
  const failBtn = findButton(tree, /邀请进公会/)
  assert(failBtn, 'another non-member can still be invited')
  failBtn.props.onClick()
  tree = await settle(props, 4)
  assert(/邀请失败：no seat/.test(flat(tree)), 'the failure note surfaces')
  // a failed org read keeps the last list it fetched instead of claiming the org is empty
  routes['/org-members?org=acme'] = () => fail(500, 'down')
  tree = await mount(mod.MembersPanel, props)
  assert(/公会成员 · acme · 2/.test(flat(tree)) && /@pal/.test(flat(tree)), 'a failed org read keeps the last fetched list: ' + around(flat(tree), '公会成员', 300))
  assert(!/这个公会还没有成员。/.test(flat(tree)), 'it does not say the org is empty')
  assert(/仓库成员/.test(flat(tree)), 'the repo members still render')
})

// ---- InboxPanel: invitations -----------------------------------------------------
await t('InboxPanel invitations: repo invite 接受/忽略, org invite 接受, failure note, view links', async () => {
  const jumped = [], opened = []
  // The invitation list is served from mutable state: a handled invite really
  // disappears from the server answer too (the panel refetches after each act).
  const repoInvites = [{ id: 'r1', repo: 'octo/dash', inviter: 'amy', permissions: 'write', createdAt: '2026-12-19T00:00:00Z' }]
  const orgInvites = [{ org: 'acme', role: 'admin' }]
  routes['/invitations'] = () => ok({ repository: repoInvites, organization: orgInvites })
  const declined = [], accepted = []
  routes['/invitation/decline'] = (u, init) => {
    const b = JSON.parse(init.body)
    declined.push(b)
    const i = repoInvites.findIndex((x) => x.id === b.id)
    if (i >= 0) repoInvites.splice(i, 1)
    return ok({ ok: true })
  }
  routes['/invitation/accept'] = (u, init) => {
    const b = JSON.parse(init.body)
    accepted.push(b)
    const i = orgInvites.findIndex((x) => x.org === b.org)
    if (i >= 0) orgInvites.splice(i, 1)
    return ok({ ok: true })
  }
  const props = () => ({ openThread: (x) => jumped.push(x), onOpenView: (v) => opened.push(v), sessionId: 'sess-9', onBack() {} })
  let tree = await mount(mod.InboxPanel, props())
  let f = flat(tree)
  assert(/需要你处理/.test(f), 'the inbox page renders')
  assert(/octo\/dash/.test(f) && /@amy/.test(f), 'the repository invite row shows repo and inviter')
  assert(/acme/.test(f) && /admin/.test(f), 'the organization invite row shows org and role')
  assert(/在 GitHub 管理公会邀请/.test(f), 'the manage link is offered')
  // decline the repo invite
  const decline = findAll(tree, (n) => n.type === 'button' && buttonText(n) === '忽略')[0]
  assert(decline, 'the repo invite offers 忽略')
  decline.props.onClick()
  tree = await settle(props(), 3)
  assert.deepEqual(declined, [{ id: 'r1' }], 'declining posts the invite id')
  assert(!/octo\/dash/.test(flat(tree)), 'the declined repo invite disappears')
  // accept the org invite
  const accept = findButton(tree, /^接受$/)
  assert(accept, 'the org invite offers 接受')
  accept.props.onClick()
  tree = await settle(props(), 3)
  assert.deepEqual(accepted, [{ org: 'acme' }], 'accepting an org invite posts the org')
  assert(!/邀请进公会|接受/.test((flat(tree).split('需要你处理')[1] || '').slice(0, 400)), 'the accepted org invite disappears')
  // the view links ask the shell to open the other views
  clickText(tree, /^任务$/)
  assert(opened.includes('tasks'), '任务 opens the tasks view')
  // a failing decline surfaces the error
  routes['/invitations'] = () => ok({ repository: [{ id: 'r2', repo: 'octo/more', inviter: 'bea' }], organization: [] })
  routes['/invitation/decline'] = () => fail(403, 'no seat')
  tree = await mount(mod.InboxPanel, props())
  clickText(tree, /忽略/)
  tree = await settle(props(), 3)
  assert(/no seat/.test(flat(tree)), 'a failed invite action surfaces its error')
})

// ---- InboxPanel: 代回 needs the project → offer → create / ungrouped; dismiss ----
await t('InboxPanel 代回: needsProject asks; 创建项目 clones and re-delivers; 不用 sends ungrouped; 忽略 dismisses', async () => {
  const jumped = []
  const entries = [
    { seq: 1, repo: 'proj/app', number: 4, reason: 'comment', title: 'A bug', receivedAt: '2026-12-20T08:00:00Z', preview: { author: 'you', body: 'hi' } },
    { seq: 2, repo: 'proj/app', number: 4, reason: 'mention', title: 'Second ping', receivedAt: '2026-12-20T08:05:00Z' },
    { seq: 3, repo: 'other/repo', number: 9, reason: 'manual', title: 'Just noise', receivedAt: '2026-12-20T08:06:00Z' },
  ]
  routes['/inbox'] = () => ok({ entries, followups: [] })
  const acceptBodies = []
  routes['/inbox/accept'] = (u, init) => {
    const b = JSON.parse(init.body)
    acceptBodies.push(b)
    // The first attempt for EACH entry has no local project; the retry (after
    // the human answered the offer, ungrouped or not) delivers.
    const attempts = acceptBodies.filter((x) => x.seq === b.seq).length
    if (attempts === 1) return fail(400, '需要本地项目', { needsProject: true, repo: 'proj/app', number: 4, title: 'A bug', suggestedPath: '/Users/x/app' })
    const i = entries.findIndex((e) => e.seq === b.seq)
    if (i >= 0) entries.splice(i, 1)
    return ok({ ok: true, sessionId: 's2' })
  }
  const created = []
  routes['/project/create'] = (u, init) => { created.push(JSON.parse(init.body)); return ok({ ok: true, path: '/Users/x/app', workspaceId: 'ws' }) }
  const dismissed = []
  routes['/inbox/dismiss'] = (u, init) => {
    const b = JSON.parse(init.body)
    dismissed.push(b)
    const i = entries.findIndex((e) => e.seq === b.seq)
    if (i >= 0) entries.splice(i, 1)
    return ok({ ok: true })
  }
  const props = () => ({ openThread: (x) => jumped.push(x), onOpenView() {}, sessionId: 'sess-9', onBack() {} })
  let tree = await mount(mod.InboxPanel, props())
  assert(/A bug/.test(flat(tree)) && /代回/.test(flat(tree)), 'the inbox rows render with their actions')
  // first 代回 → needsProject offer
  clickText(tree, /代回/)
  tree = await settle(props(), 3)
  let f = flat(tree)
  assert(/还没有本地项目/.test(f) && /\/Users\/x\/app/.test(f), 'the offer names the suggested clone path')
  assert(/创建项目/.test(f) && /不用，放到未分组/.test(f), 'both answers are offered')
  assert.equal(acceptBodies.length, 1, 'nothing else posted before the answer')
  // create → retry delivers and jumps
  clickText(tree, /^创建项目$/)
  tree = await settle(props(), 4)
  assert.deepEqual(created, [{ repo: 'proj/app' }], 'the project was created for the offered repo')
  assert.equal(acceptBodies.length, 2, 'the delivery was retried')
  assert(acceptBodies[1].seq === 1 && !acceptBodies[1].ungrouped, 'the retry is a normal accept')
  assert(jumped.length === 1 && jumped[0].repo === 'proj/app' && jumped[0].number === 4, 'the shell was asked to open the thread')
  assert(!/还没有本地项目/.test(flat(tree)), 'the offer is gone')
  // second entry → ungrouped path
  clickText(tree, /代回/)
  tree = await settle(props(), 3)
  clickText(tree, /不用，放到未分组/)
  tree = await settle(props(), 4)
  const retry2 = acceptBodies[acceptBodies.length - 1]
  assert(retry2.seq === 2 && retry2.ungrouped === true, 'the ungrouped answer retries with ungrouped:true')
  assert.equal(jumped.length, 2, 'delivered to the thread too')
  assert.deepEqual(created.length, 1, 'no second project was created')
  // dismiss the last one without waking anyone
  clickText(tree, /忽略/)
  tree = await settle(props(), 3)
  assert.deepEqual(dismissed, [{ seq: 3 }], 'dismiss posts the seq')
  assert(!/Just noise/.test(flat(tree)), 'the dismissed row is gone')
})

await t('InboxPanel extras: update notice + 更新, seen entries skip the seen-post, quiet sections open and act', async () => {
  const jumped = [], opened = []
  const followups = [{ id: 'f1', kind: 'remind', status: 'due', title: '提醒我喝水', at: '2026-12-21T10:00:00Z', updated: '2026-12-21T09:00:00Z' }]
  routes['/inbox'] = () => ok({ entries: [{ seq: 5, repo: 'proj/app', number: 4, reason: 'manual', title: 'Already seen', seenAt: 1700000000000, receivedAt: '2026-12-20T08:00:00Z' }], followups })
  routes['/tasks'] = () => ok({ tasks: [{ id: 't1', title: '等评审', repo: 'proj/app', number: 4, status: 'waiting', deps: ['#9'] }] })
  routes['/agent-activity'] = () => ok({ entries: [{ id: 'a1', kind: 'reply', repo: 'proj/app', number: 4, title: 'A bug', at: '2026-12-20T09:00:00Z' }] })
  routes['/update'] = { hasUpdate: true, latest: '9.9', current: '1.0' }
  const applied = []
  routes['/update/apply'] = (u, init) => { applied.push(JSON.parse(init.body || '{}')); return ok({ ok: true }) }
  const actions = []
  routes['/followups/action'] = (u, init) => { actions.push(JSON.parse(init.body)); followups.splice(0, 1); return ok({ ok: true }) }
  const props = () => ({ openThread: (x) => jumped.push(x), onOpenView: (v) => opened.push(v), sessionId: 'sess-9', onBack() {} })
  let tree = await mount(mod.InboxPanel, props())
  let f = flat(tree)
  assert(/有新版本 v9\.9 · 当前 v1\.0/.test(f), 'the update notice renders')
  // opening an already-seen entry jumps without re-posting the seen marker
  const seenRow = findAll(tree, (n) => n.type === 'button' && /rl-inbox-main/.test(String(n.props?.className ?? '')) && buttonText(n).includes('Already seen'))[0]
  assert(seenRow, 'the seen entry is clickable')
  seenRow.props.onClick()
  tree = await settle(props(), 3)
  assert.equal(countFetch('/inbox/seen'), 0, 'a seen entry does not re-post the seen marker')
  assert(jumped.length === 1 && jumped[0].repo === 'proj/app' && jumped[0].number === 4, 'opening jumps to the thread')
  // the update flow
  clickText(tree, /^更新$/)
  tree = await settle(props(), 3)
  assert.deepEqual(applied, [{}], '更新 posts /update/apply')
  assert(/已更新到 v9\.9/.test(flat(tree)), 'the update success note appears')
  // the quiet sections stay folded until opened
  assert(!/提醒我喝水/.test(flat(tree)) && !/等评审/.test(flat(tree)) && !/回复了 proj\/app/.test(flat(tree)), 'quiet sections are folded by default')
  clickText(tree, /^我的跟进 · 1$/)
  tree = await settle(props(), 2)
  assert(/提醒我喝水/.test(flat(tree)) && /待提醒/.test(flat(tree)), 'the followup row renders when its section opens')
  clickText(tree, /^等待中 · 1$/)
  tree = await settle(props(), 2)
  assert(/等评审/.test(flat(tree)) && /等 #9/.test(flat(tree)), 'the waiting task renders its deps')
  const taskBtn = findAll(tree, (n) => n.type === 'button' && /rl-inbox-main/.test(String(n.props?.className ?? '')) && buttonText(n).includes('等评审'))[0]
  assert(taskBtn, 'the waiting task is clickable')
  taskBtn.props.onClick()
  assert(jumped.length === 2 && jumped[1].repo === 'proj/app' && jumped[1].number === 4, 'clicking a waiting task opens the thread')
  clickText(tree, /^Agent 动态 · 1$/)
  tree = await settle(props(), 2)
  assert(/回复了 proj\/app #4/.test(flat(tree)), 'the activity row renders')
  const actBtn = findAll(tree, (n) => n.type === 'button' && /rl-inbox-main/.test(String(n.props?.className ?? '')) && buttonText(n).includes('回复了'))[0]
  assert(actBtn, 'the activity row is clickable')
  actBtn.props.onClick()
  assert(jumped.length === 3, 'clicking an activity row opens the thread')
  clickText(tree, /查看全部任务/)
  assert(opened.includes('tasks'), '查看全部任务 opens the tasks view')
  // cancel the followup
  const cancel = findButton(tree, /停止跟进/)
  assert(cancel, 'a pending followup offers 停止跟进')
  cancel.props.onClick()
  tree = await settle(props(), 3)
  assert.deepEqual(actions, [{ id: 'f1', action: 'cancel' }], 'cancelling posts the followup action')
  assert(!/提醒我喝水/.test(flat(tree)), 'the cancelled followup disappears')
})

// ---- RelayShell -------------------------------------------------------------------
await t('MembersPanel: a former visit\'s lists render at once; the refresh replaces them, a failed refresh keeps them', async () => {
  storage['dsh-relay/view-cache'] = JSON.stringify({
    members: { 'acme/chat\n': { repo: 'acme/chat', members: [{ login: 'cached-one', name: 'Cached One', role: 'write', avatarUrl: '', url: '' }], participants: [] } },
    orgMembers: { acme: [{ login: 'cached-org', avatarUrl: '', url: '' }] },
  })
  mod.repoStore.set({ repo: 'acme/chat', repoSource: 'project', projectRepo: 'acme/chat', chatRepo: 'acme/chat' })
  // a response whose body never arrives
  const inFlight = () => ({ ok: true, status: 200, json: () => new Promise(() => {}), text: () => new Promise(() => {}) })
  routes['/members'] = inFlight
  routes['/org-members?org=acme'] = inFlight
  const props = { onBack() {} }
  let tree = await mount(mod.MembersPanel, props)
  assert(/@cached-one · Cached One/.test(flat(tree)), 'the cached repo members are on screen while the fetch is in flight: ' + flat(tree).slice(0, 200))
  assert(/@cached-org/.test(flat(tree)), 'the cached org members too')
  // reopening once the fetch can land: both lists are replaced and written back
  routes['/members'] = () => ok({ repo: 'acme/chat', members: [{ login: 'fresh-one', role: 'admin' }], participants: [] })
  routes['/org-members?org=acme'] = () => ok({ members: [{ login: 'fresh-org', avatarUrl: '', url: '' }] })
  tree = await mount(mod.MembersPanel, props)
  let f = flat(tree)
  assert(/@fresh-one/.test(f) && !/cached-one/.test(f), 'the fresh repo members replaced the cached ones')
  assert(/@fresh-org/.test(f) && !/cached-org/.test(f), 'the fresh org members replaced the cached ones')
  assert(/"fresh-one"/.test(storage['dsh-relay/view-cache']) && /"fresh-org"/.test(storage['dsh-relay/view-cache']), 'both lists are written back')
  // a failing refresh keeps what was shown, under the notice
  routes['/members'] = () => fail(503, 'members down')
  routes['/org-members?org=acme'] = () => fail(503, 'org down')
  tree = await mount(mod.MembersPanel, props)
  f = flat(tree)
  assert(/members down/.test(f) && /@fresh-one/.test(f), 'the notice sits over the cached repo members: ' + f.slice(0, 200))
  assert(/@fresh-org/.test(f), 'the cached org members stay')
  delete routes['/members']; delete routes['/org-members?org=acme']
})

await t('RelayShell: chat first, switching to members keeps the chat pane mounted (hidden), switching back shows it again', async () => {
  let tree = await mount(mod.RelayShell, { sessionId: 'sess-1' })
  let f = flat(tree)
  assert(/公会/.test(f) && /项目/.test(f), 'the chat view renders inside the shell')
  assert(!/仓库成员/.test(f), 'no members page yet')
  mod.viewRequestStore.request('members')
  tree = await settle({ sessionId: 'sess-1' }, 4)
  f = flat(tree)
  assert(/仓库成员/.test(f), 'the members view opened')
  const panes = findAll(tree, (n) => n.props?.className === 'rl-view-pane')
  assert.equal(panes.length, 2, 'both visited views stay mounted')
  const chatPane = panes.find((p) => JSON.stringify(p).includes('公会'))
  const membersPane = panes.find((p) => JSON.stringify(p).includes('仓库成员'))
  assert(chatPane && chatPane.props.hidden === true, 'the chat pane is hidden while members is open')
  assert(membersPane && membersPane.props.hidden === false, 'the members pane is visible')
  mod.viewRequestStore.request('chat')
  tree = await settle({ sessionId: 'sess-1' }, 3)
  const panes2 = findAll(tree, (n) => n.props?.className === 'rl-view-pane')
  const chatPane2 = panes2.find((p) => JSON.stringify(p).includes('公会'))
  assert(chatPane2 && chatPane2.props.hidden === false, 'switching back unhides the chat pane')
})

await t('RelayShell.openThread: an inbox row jumps to the chat view with that repo and thread open', async () => {
  const entries = [{ seq: 7, repo: 'proj/app', number: 4, reason: 'comment', title: 'A bug', receivedAt: '2026-12-20T08:00:00Z' }]
  routes['/inbox'] = () => ok({ entries, followups: [] })
  const seen = []
  routes['/inbox/seen'] = (u, init) => { seen.push(JSON.parse(init.body)); return ok({ ok: true }) }
  let tree = await mount(mod.RelayShell, { sessionId: 'sess-1' })
  mod.viewRequestStore.request('inbox')
  tree = await settle({ sessionId: 'sess-1' }, 4)
  assert(/需要你处理/.test(flat(tree)), 'the inbox view is open inside the shell')
  // click the notification title (the rl-inbox-main button), scoped to the inbox pane
  const row = findAll(tree, (n) => n.type === 'button' && /rl-inbox-main/.test(String(n.props?.className ?? '')) && buttonText(n).includes('A bug'))[0]
  assert(row, 'the inbox notification title is clickable')
  row.props.onClick()
  tree = await settle({ sessionId: 'sess-1' }, 5)
  assert.deepEqual(seen, [{ seq: 7 }], 'opening marks the notification seen')
  const panes = findAll(tree, (n) => n.props?.className === 'rl-view-pane')
  const chatPane = panes.find((p) => JSON.stringify(p).includes('公会'))
  const inboxPane = panes.find((p) => JSON.stringify(p).includes('需要你处理'))
  assert(chatPane && chatPane.props.hidden === false, 'the chat view became active')
  assert(inboxPane && inboxPane.props.hidden === true, 'the inbox view was left')
  const chatText = JSON.stringify(strip(chatPane))
  assert(/Project bug body/.test(chatText), 'the jumped thread is open in the chat pane: ' + chatText.slice(0, 300))
})

console.log(`projects and invites coverage: ${passed} passed${failed ? ` (${failed} failed)` : ''}`)
process.exit(failed ? 1 : 0)
