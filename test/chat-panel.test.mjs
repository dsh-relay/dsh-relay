// ChatPanel interactions: the sidebar (project tree, team channels, issues),
// thread selection, search, pin/archive toggles, the new-issue form, issue
// state changes, and the way back to the project. Mounts the real component
// with the same hook/fetch doubles as tabs.test.mjs and drives clicks.
import { loadClientModule } from './load-client.mjs'

globalThis.window = { __ModuleLoader__: { load() {} } }
if (!globalThis.document) globalThis.document = { addEventListener() {}, removeEventListener() {}, createElement: () => ({ setAttribute() {}, remove() {}, style: {} }), head: { appendChild() {} } }
const captured = loadClientModule()

// ---- fetch double ------------------------------------------------------------
const calls = []
const thread = { number: 11, title: '#大厅', state: 'open', body: '随便聊', author: 'me', createdAt: '2026-12-19T09:00:00Z', url: 'https://github.com/acme/chat/issues/11', labels: ['channel'], assignees: ['me'] }
const detail11 = { repo: 'acme/chat', number: 11, thread, comments: [{ id: 1, author: 'you', body: 'hello', createdAt: '2026-12-19T10:00:00Z', url: 'u1' }] }
const issue4 = { number: 4, title: 'A bug', state: 'open', author: 'you', createdAt: '2026-12-19T08:00:00Z', comments: 0, url: 'u4' }
const detail4 = { repo: 'acme/chat', number: 4, thread: issue4, comments: [] }
const ok = (b) => ({ ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) })
let searchHit = true
let teamPrivate = true
globalThis.fetch = async (url, init = {}) => {
  const u = String(url); calls.push({ u, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
  if (init.method === 'POST' && u.includes('/issue/state')) return ok({ thread: { ...issue4, state: JSON.parse(init.body).state } })
  if (init.method === 'POST' && u.includes('/issue')) return ok({ issue: { ...issue4, number: 5, title: JSON.parse(init.body).title } })
  if (u.includes('/project?sessionId=')) return ok({ sessionId: 'sess-1', cwd: '/x', repo: 'proj/app' })
  if (u.includes('/channels?repo=acme%2Fteam')) return ok({ channels: [thread] })
  if (u.includes('/channels?repo=proj%2Fapp')) return ok({ channels: [] })
  if (u.includes('/threads?repo=proj%2Fapp')) return ok({ threads: [issue4] })
  if (u.includes('/channels')) return ok({ channels: [thread] })
  if (u.includes('/threads')) return ok({ threads: [issue4] })
  if (u.includes('/repo?')) return ok({ repo: 'proj/app', private: teamPrivate && u.includes('acme%2Fteam'), url: 'https://github.com/proj/app', viewerCanWrite: true })
  if (u.includes('/thread?repo=acme%2Fteam&number=11')) return ok(detail11)
  if (u.includes('/thread?repo=proj%2Fapp&number=4')) return ok(detail4)
  if (u.includes('/thread')) return ok({})
  if (u.includes('/search')) return ok({ threads: searchHit ? [issue4] : [] })
  if (u.includes('/members')) return ok({ repo: 'proj/app', members: [{ login: 'me', role: 'admin', avatarUrl: '', url: '' }], participants: [] })
  if (u.includes('/memory?scope=')) return ok({ provider: 'github', slots: [] })
  if (u.includes('/memory')) return ok({ provider: 'github', contexts: [], digest: '', limits: { maxSlotChars: 4000 } })
  if (u.includes('/setup')) return ok({ github: true, gitee: false, viewers: { github: { login: 'me' } }, repos: ['proj/app'] })
  if (u.includes('/me')) return ok({ connected: true, viewer: { login: 'me' }, repos: ['proj/app'], chatRepo: 'acme/team', provider: 'github', viewers: { github: { login: 'me' } } })
  if (u.includes('/events')) return { ok: false, status: 503 }
  return ok({})
}
globalThis.localStorage = { _d: {}, getItem(k) { return this._d[k] ?? null }, setItem(k, v) { this._d[k] = String(v) }, removeItem(k) { delete this._d[k] }, get length() { return Object.keys(this._d).length }, key(i) { return Object.keys(this._d)[i] ?? null } }
globalThis.EventSource = class { constructor() { this.onerror = null } close() {} }

// ---- React stub with state, effects and a re-render loop ---------------------
let hooks = [], cursor = 0, pending = []
const React = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  // Setters and refs bind to THEIR slot array, not the module-level `hooks`
  // variable: an effect that fires after a later render must still write to
  // the component instance it was created in.
  useState(init) {
    const arr = hooks, i = cursor++
    if (!(i in arr)) arr[i] = { value: typeof init === 'function' ? init() : init }
    return [arr[i].value, (v) => { if (!arr[i]) return; arr[i].value = typeof v === 'function' ? v(arr[i].value) : v }]
  },
  // Deps-aware like React: an effect re-runs when its deps change (or when it
  // has none). Cleanup runs before a re-run. ChatPanel's loaders depend on
  // repo/phase, which only settle after /me and /project resolve.
  useEffect(fn, deps) { const i = cursor++; const h = (hooks[i] ??= { done: false }); h.fn = fn; if (!h.done || !deps || deps.some((d, k) => d !== h.deps?.[k])) { h.nextDeps = deps; pending.push(h) } },
  useCallback: (fn) => fn,
  useRef: (v) => { const i = cursor++; if (!(i in hooks)) hooks[i] = { current: v }; return hooks[i] },
}
const mod = captured.factory((name) => {
  if (name === 'react') return React
  if (name === '@deepseek-ai/dsh-client-ui-sidebar' || name === '@deepseek-ai/dsh-client-ui-layout') return {}
  throw new Error('unexpected require: ' + name)
})
const Panel = mod.ChatPanel
const base = { sessionId: 'sess-1', openInbox() {} }

// Each function-component INSTANCE gets its own hook slots, keyed by position
// in the tree (path). This mirrors React: a child's useState never shifts the
// parent's slot order, and a child re-rendering under a different sibling
// layout does not read another component's state.
// Instance slots are keyed by COMPONENT TYPE + occurrence index among its
// siblings, so a child that appears in one branch of a conditional keeps its
// own state whether or not the sibling layout changes (React keys by mount
// order per parent; this is the stable equivalent for a position-less tree).
const instanceHooks = new Map() // key -> slots[]
function expand(node, key = 'r') {
  if (node == null || typeof node !== 'object') return node
  if (Array.isArray(node)) {
    const seen = new Map()
    return node.map((c) => {
      const name = c && typeof c.type === 'function' ? (c.type.name || 'anon') : 'n'
      // Prefer the element's own React key (stable across sibling insertions);
      // otherwise the nth same-typed sibling.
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
  return { ...node, children: expand(node.children ?? [], key) }
}
// Render the root through the same instance-slot mechanism (key 'r').
const renderRoot = (props) => { hooks = instanceHooks.get('r') || []; cursor = 0; instanceHooks.set('r', hooks); return Panel(props) }
async function mount(props, rounds = 6) {
  instanceHooks.clear(); pending = []
  let tree = renderRoot(props)
  for (let i = 0; i <= rounds; i++) {
    for (const h of pending) {
      if (h.done && h.cleanup) { try { h.cleanup() } catch (e) { /* ignore */ } h.cleanup = undefined }
      h.done = true; h.deps = h.nextDeps
      try { h.cleanup = h.fn?.() } catch (e) { throw e }
    }
    await new Promise((r) => setTimeout(r, 60))
    pending = []; tree = renderRoot(props)
  }
  return tree
}
async function settle(props, rounds = 4) {
  pending = []
  let tree = renderRoot(props)
  // Run the pending effects after EVERY render — a state change that lands
  // after an async fetch (the account picker opening, a select, …) registers
  // its effect on a later render, and it must run before the assertions.
  for (let i = 0; i <= rounds; i++) {
    for (const h of pending) {
      if (h.done && h.cleanup) { try { h.cleanup() } catch (e) { /* ignore */ } h.cleanup = undefined }
      h.done = true; h.deps = h.nextDeps
      try { h.cleanup = h.fn?.() } catch (e) { /* surfaced by the next render */ }
    }
    await new Promise((r) => setTimeout(r, 60))
    pending = []; tree = renderRoot(props)
  }
  return tree
}
// Read-only view of a raw tree for assertions; onClick closures in it come
// from the LAST render, so they are safe to drive.
const view = (tree) => expand(tree)
const strip = (n) => {
  if (n == null || typeof n !== 'object') return n
  if (Array.isArray(n)) return n.map(strip)
  if (n.type === 'svg') return null
  const props = Object.fromEntries(Object.entries(n.props ?? {}).filter(([, v]) => typeof v !== 'function' && v !== undefined))
  return { type: n.type, props, children: (n.children ?? []).map(strip) }
}
const flat = (t) => JSON.stringify(strip(view(t)), (k, v) => (typeof v === 'function' ? '[fn]' : v))
const findAll = (t0, pred, out = []) => { const t = view(t0); if (t == null || typeof t !== 'object') return out; if (Array.isArray(t)) { t.forEach((c) => findAll(c, pred, out)); return out }; if (pred(t)) out.push(t); findAll(t.children, pred, out); return out }
// Deep text: every string under the node, in document order.
const deepText = (n0, out = []) => { const n = n0 && n0.type && typeof n0.type === 'function' ? view(n0) : n0; if (n == null) return out; if (typeof n === 'string') { out.push(n); return out }; if (Array.isArray(n)) { n.forEach((c) => deepText(c, out)); return out }; if (typeof n.type === 'string' || typeof n.type === 'function') deepText(n.children, out); return out }
const buttonText = (b) => deepText(b).join('')
const findButton = (tree, re) => findAll(tree, (n) => n.type === 'button' && (re.test(buttonText(n)) || re.test(n.props['aria-label'] ?? '') || re.test(n.props.title ?? '')))[0]
function clickText(tree, re) {
  const b = findButton(tree, re)
  if (!b) throw new Error(`button ${re} not found`)
  b.props.onClick?.({ stopPropagation() {}, preventDefault() {} })
  return b
}
// Sidebar rows carry the raw title on `title` and the label in their text.
// Projects now lead the rail and Spaces follow; the team row is still the
// last match, so take the last match.
const rowByText = (tree, text) => { const all = findAll(tree, (n) => n.type === 'button' && /rl-item/.test(String(n.props?.className)) && buttonText(n).includes(text)); return all[all.length - 1] }
const spanBlock = (f, from, to) => {
  const a = f.indexOf(from)
  if (a < 0) return ''
  const b = f.indexOf(to, a + from.length)
  return f.slice(a, b < 0 ? undefined : b)
}
const projectsBlock = (f) => spanBlock(f, '"rl-projects"', '"rl-guilds"')
const guildBlock = (f) => spanBlock(f, '"rl-guilds"', '"rl-main-slot"')

let passed = 0, failed = 0
const t = async (name, fn) => {
  localStorage._d = {}; calls.length = 0; searchHit = true
  try { await fn(); passed++; console.log('  ok  ', name) } catch (e) { failed++; console.error('  FAIL', name, '\n', e.message) }
}
const assert = (c, m) => { if (!c) throw new Error(m || 'assertion failed') }

console.log('chat panel')

await t('ready state: project tree from the git remote, team channels from the chat repo', async () => {
  const tree = await mount(base)
  const f = flat(tree)
  assert(rowByText(tree, '大厅'), 'the channel row is listed')
  assert(rowByText(tree, 'A bug'), 'the issue row is listed')
  assert(!/@me/.test(f.slice(0, f.indexOf('rl-projects'))), 'the sidebar header no longer repeats the signed-in identity')
  assert(!/正在连接/.test(f), 'left the loading state')
  // The project row is expanded with its (empty) channel and issue sections.
  assert(/频道/.test(f) && /Issue/.test(f) && /Pull Requests/.test(f), 'project sections present; Issues and Pull Requests are separate')
})

await t('a multi-repo workspace opens no unrelated default, then keeps its Session while switching threads', async () => {
  const oldFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => String(url).includes('/project?')
    ? ok({ cwd: '/work/product', workspace: { id: 'ws1', title: '登录项目' }, session: { title: '前端开发' }, repo: null, repos: ['proj/app', 'proj/api'] })
    : oldFetch(url, init)
  try {
    let tree = await mount(base)
    assert(!calls.some(x => x.u.includes('/thread?')), 'no auto-opened thread')
    assert(flat(tree).includes('前端开发'), 'DSH workspace is present at the root')
    const rows = findAll(tree, n => n.type === 'button' && /rl-project-row/.test(n.props.className || ''))
    assert(rows.some(r => buttonText(r).includes('api')), 'second checkout is selectable without import')
    rows.find(r => buttonText(r).includes('app')).props.onClick()
    tree = await settle(base)
    assert(flat(tree).includes('proj/app#4') && flat(tree).includes('项目内'), 'local project thread')
    rowByText(tree, '大厅').props.onClick()
    tree = await settle(base)
    const bar = findAll(tree, n => n.props?.className === 'rl-project-context')[0]
    for (const label of ['登录项目', '前端开发', '外部线程', 'acme/team#11']) assert(deepText(bar).join('').includes(label), label)
  } finally { globalThis.fetch = oldFetch }
})

await t('drafting inserts a thread reference in the original DSH composer; a locked editor or another Session cannot lose text', async () => {
  const inserted = []
  const span = { start: 8, end: 8 }
  const props = { ...base, inputActions: { captureInsertion: () => span, insertText: (text, at) => { inserted.push({ text, at }); return true } } }
  let tree = await mount(props)
  const editor = () => findAll(tree, n => n.type === 'textarea' && n.props['aria-label'] === '写评论')[0]
  editor().props.onChange({ target: { value: '未发送草稿' } })
  tree = await settle(props)
  clickText(tree, /让 Agent 起草/)
  tree = await settle(props)
  assert(inserted.length === 1 && inserted[0].at === span, 'DSH insertion used the current editor revision')
  const prompt = inserted[0].text
  for (const fragment of ['proj/app#4', 'relay_read', '当前', '只起草']) assert(prompt.includes(fragment), fragment)
  assert(!/未发送草稿|A bug/.test(prompt) && editor().props.value === '未发送草稿', 'no raw remote text or private draft in the instruction')
  props.inputActions.insertText = () => false
  clickText(tree, /让 Agent 起草/)
  tree = await settle(props)
  assert(flat(tree).includes('未能插入'), 'failed insertion is visible')
  assert(!calls.some(x => x.u.includes('/wake') || x.u.includes('/comment')), 'no publish or wake')
})






await t('channel rows are just names: no per-repo privacy locked in the list anymore', async () => {
  let tree = await mount(base)
  let row = rowByText(tree, '大厅')
  assert(!flat(row).includes('rl-privacy-lock'), 'a private repo channel carries no lock in the list')
  teamPrivate = false
  try {
    tree = await mount(base)
    row = rowByText(tree, '大厅')
    assert(!flat(row).includes('rl-privacy-lock'), 'a public channel has no mark in the list either')
  } finally { teamPrivate = true }
})

await t('the add-project account picker closes on an outside click or Escape', async () => {
  const handlers = {}
  const add0 = globalThis.document.addEventListener
  const rem0 = globalThis.document.removeEventListener
  globalThis.document.addEventListener = (type, fn) => { (handlers[type] ||= []).push(fn) }
  globalThis.document.removeEventListener = (type, fn) => { handlers[type] = (handlers[type] || []).filter((f) => f !== fn) }
  const prevFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url)
    if (u.includes('/local-projects')) return ok({ repos: [{ repo: 'new/repo', path: '/x/new', name: 'new', online: true }] })
    if (u.includes('/setup/repos')) return ok({ repos: [{ ref: 'new/repo', name: 'new', provider: 'github', configured: false }] })
    return prevFetch(url, init)
  }
  try {
    let tree = await mount(base)
    const addBtn = findAll(tree, (n) => n.type === 'button' && n.props?.['aria-label'] === '添加项目')[0]
    assert(addBtn, 'the 添加项目 button is present')
    addBtn.props.onClick()
    tree = await settle(base, 4)
    assert(/rl-account-picker/.test(flat(tree)), 'clicking 添加项目 opens the account picker')
    assert((handlers.mousedown || []).length >= 1, 'a document mousedown listener is registered while the picker is open')
    // A click inside the picker (or on the 添加项目 button wrapper) keeps it open.
    for (const h of handlers.mousedown || []) h({ target: { closest: (sel) => (/rl-project-add-wrap/.test(sel) ? {} : null) } })
    tree = await settle(base, 2)
    assert(/rl-account-picker/.test(flat(tree)), 'a click inside the add-project wrapper keeps the picker open')
    // A click elsewhere closes it.
    for (const h of handlers.mousedown || []) h({ target: { closest: () => null } })
    tree = await settle(base, 2)
    assert(!/rl-account-picker/.test(flat(tree)), 'a click outside closes the account picker')
  } finally {
    globalThis.fetch = prevFetch
    globalThis.document.addEventListener = add0
    globalThis.document.removeEventListener = rem0
  }
})

await t('add a public GitHub repo not in your account: the picker opens empty and accepts owner/name directly', async () => {
  const prevFetch = globalThis.fetch
  const posted = []
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url)
    if (u.includes('/local-projects')) return ok({ repos: [] })
    if (u.includes('/setup/repos')) return ok({ repos: [] })
    if (init.method === 'POST' && u.includes('/setup/repo')) {
      const repo = JSON.parse(init.body).repo
      posted.push(repo)
      return ok({ repos: ['proj/app', repo] })
    }
    return prevFetch(url, init)
  }
  try {
    let tree = await mount(base)
    findAll(tree, (n) => n.type === 'button' && n.props?.['aria-label'] === '添加项目')[0].props.onClick()
    tree = await settle(base, 3)
    assert(/rl-account-picker/.test(flat(tree)), 'the picker still opens without account/local suggestions')
    const input = findAll(tree, (n) => n.type === 'input' && n.props?.['aria-label'] === '搜索或输入仓库')[0]
    assert(input, 'there is an owner/name input')
    input.props.onChange({ target: { value: 'facebook/react' } })
    tree = await settle(base, 2)
    const direct = findAll(tree, (n) => n.type === 'button' && flat(n).includes('直接添加 facebook/react'))[0]
    assert(direct, 'an arbitrary public repo can be added directly')
    direct.props.onClick()
    await settle(base, 3)
    assert(posted.length === 1 && posted[0] === 'facebook/react', 'it is saved to the configured projects without requiring membership')
  } finally {
    globalThis.fetch = prevFetch
  }
})

await t('the project row collapses and re-expands its children without refetching', async () => {
  let tree = await mount(base)
  const before = calls.filter((c) => c.u.includes('/channels')).length
  const proj = findAll(tree, (n) => n.type === 'button' && /rl-project-row is-active/.test(String(n.props?.className)))[0]
  assert(proj, 'active project row')
  assert(proj.props['aria-expanded'] === 'true', 'was expanded')
  proj.props.onClick()
  tree = await settle(base, 2)
  assert(findAll(tree, (n) => n.type === 'button' && /rl-project-row is-active/.test(String(n.props?.className)))[0].props['aria-expanded'] === 'false', 'collapsed')
  // Re-expand.
  findAll(tree, (n) => n.type === 'button' && /rl-project-row is-active/.test(String(n.props?.className)))[0].props.onClick()
  tree = await settle(base, 2)
  assert(findAll(tree, (n) => n.type === 'button' && /rl-project-row is-active/.test(String(n.props?.className)))[0].props['aria-expanded'] === 'true', 're-expanded')
  assert(rowByText(tree, 'A bug'), 'children are back')
  const after = calls.filter((c) => c.u.includes('/channels')).length
  assert(after <= before + 2, 'toggling the row triggers at most the selection-driven reload, not a list storm: ' + before + ' → ' + after)
})

await t('project Channels, Issues and Pull Requests collapse independently and remember their state', async () => {
  const realFetch = globalThis.fetch
  try {
    const appChannel = { ...thread, number: 21, title: '#项目频道', labels: ['channel'] }
    const appIssue = { ...issue4, number: 4, title: '项目 Issue', isPull: false }
    const appPr = { ...issue4, number: 8, title: '项目 PR', isPull: true }
    const me = {
      connected: true, viewer: { login: 'me' }, provider: 'github',
      viewers: { github: { login: 'me' } }, repos: ['acme/app', 'acme/chat'], chatRepo: 'acme/chat',
    }
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url)
      if (u.endsWith('/api/relay/me')) return ok(me)
      if (u.includes('/project?sessionId=')) return ok({ sessionId: 'sess-1', cwd: '/x', repo: 'acme/app' })
      if (u.includes('/channels?repo=acme%2Fapp')) return ok({ channels: [appChannel] })
      if (u.includes('/threads?repo=acme%2Fapp')) return ok({ threads: [appIssue, appPr] })
      if (u.includes('/thread?repo=acme%2Fapp')) {
        const n = Number((/number=(\d+)/.exec(u) || [])[1]) || 21
        const tr = n === 21 ? { ...appChannel, author: 'me', body: 'topic', comments: 0 } : n === 8 ? appPr : appIssue
        return ok({ repo: 'acme/app', number: n, thread: tr, comments: [] })
      }
      if (u.includes('/channels')) return ok({ channels: [thread] })
      if (u.includes('/threads')) return ok({ threads: [] })
      if (u.includes('/repo?')) return ok({ private: false, viewerCanWrite: true })
      if (u.includes('/members')) return ok({ members: [{ login: 'me' }], participants: [] })
      if (u.includes('/memory?')) return ok({ provider: 'github', contexts: [], digest: '', limits: { maxSlotChars: 4000 } })
      if (u.includes('/events')) return { ok: false, status: 503 }
      return realFetch(url, init)
    }
    const toggle = (tree, title) => findAll(tree, (n) => n.type === 'button' && n.props?.title === title)[0]

    let tree = await mount(base)
    assert(rowByText(tree, '项目频道') && rowByText(tree, '项目 Issue') && rowByText(tree, '项目 PR'), 'all project sections start open')
    assert(toggle(tree, '折叠频道'), 'channel section has a collapse control')
    toggle(tree, '折叠频道').props.onClick()
    tree = await settle(base, 2)
    assert(toggle(tree, '展开频道') && !rowByText(tree, '项目频道'), 'channel section collapses')
    assert(rowByText(tree, '项目 Issue') && rowByText(tree, '项目 PR'), 'collapsing channels leaves Issues and Pull Requests open')

    toggle(tree, '折叠 Issue').props.onClick()
    tree = await settle(base, 2)
    assert(toggle(tree, '展开 Issue') && !rowByText(tree, '项目 Issue'), 'issue section collapses')
    assert(rowByText(tree, '项目 PR'), 'collapsing Issues leaves Pull Requests open')

    toggle(tree, '折叠 Pull Requests').props.onClick()
    tree = await settle(base, 2)
    assert(toggle(tree, '展开 Pull Requests') && !rowByText(tree, '项目 PR'), 'pull request section collapses')

    toggle(tree, '展开频道').props.onClick()
    tree = await settle(base, 2)
    assert(rowByText(tree, '项目频道'), 'channel section reopens independently')
    assert(!rowByText(tree, '项目 Issue') && !rowByText(tree, '项目 PR'), 'other collapsed sections stay closed')

    tree = await mount(base)
    assert(rowByText(tree, '项目频道'), 'open section choice survives a remount')
    assert(!rowByText(tree, '项目 Issue') && !rowByText(tree, '项目 PR'), 'collapsed section choices survive a remount')
  } finally { globalThis.fetch = realFetch }
})

await t('a configured project row has a remove control (the Session remote one does not); remove confirms, posts and drops it', async () => {
  const realFetch = globalThis.fetch
  let repos = ['proj/app', 'extra/repo']
  let confirms = []
  let confirmAnswer = false
  globalThis.window.confirm = (msg) => { confirms.push(String(msg)); return confirmAnswer }
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url)
    // the suite's fetch double records calls itself; the wrapper must too
    calls.push({ u, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
    if (init.method === 'POST' && u.includes('/setup/repo/remove')) {
      const b = JSON.parse(init.body); repos = repos.filter((r) => r !== b.repo)
      return ok({ repos })
    }
    if (u.endsWith('/api/relay/me')) return ok({ connected: true, viewer: { login: 'me' }, repos, chatRepo: 'acme/team', provider: 'github', viewers: { github: { login: 'me' } } })
    if (u.includes('/channels?repo=extra%2Frepo')) return ok({ channels: [] })
    if (u.includes('/threads?repo=extra%2Frepo')) return ok({ threads: [] })
    return realFetch(url, init)
  }
  try {
    let tree = await mount(base)
    const menus = findAll(tree, (n) => n.type === 'button' && /^项目工具/.test(String(n.props?.['aria-label'] || '')))
    assert(menus.length === 2, 'each project has a tools menu')
    const openExtraMenu = async () => {
      const button = findAll(tree, (n) => n.type === 'button' && /^项目工具 repo$/.test(String(n.props?.['aria-label'] || '')))[0]
      button.props.onClick({ stopPropagation() {}, preventDefault() {} })
      tree = await settle(base, 2)
    }
    await openExtraMenu()
    const removeInMenu = () => findAll(tree, (n) => n.type === 'button' && (n.children ?? []).includes('移除项目'))[0]
    assert(removeInMenu(), 'the configured non-remote project offers remove in its menu')
    // cancelling the confirm does nothing
    confirmAnswer = false
    removeInMenu().props.onClick({ stopPropagation() {}, preventDefault() {} })
    tree = await settle(base)
    assert(confirms.length === 1 && !calls.some((c) => c.u.includes('/setup/repo/remove')), 'declined confirm posts nothing')
    // accepting posts the exact repo and the row disappears
    confirmAnswer = true
    await openExtraMenu()
    removeInMenu().props.onClick({ stopPropagation() {}, preventDefault() {} })
    tree = await settle(base)
    const post = calls.find((c) => c.method === 'POST' && c.u.includes('/setup/repo/remove'))
    assert(post && post.body.repo === 'extra/repo', 'remove posted the clicked project')
    assert(!/extra\/repo/.test(flat(tree)), 'row is gone after removal')
    assert(/acme\/team|大厅/.test(flat(tree)), 'the team section is untouched')
    // the current Session project remains: it follows the git remote, not config.repos
    assert(/proj\/app/.test(flat(tree)), 'the Session project row is still there')
  } finally {
    globalThis.fetch = realFetch
    delete globalThis.window.confirm
  }
})

await t('a project tools menu opens project views with that project as the active context', async () => {
  const realFetch = globalThis.fetch
  const opened = []
  try {
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url)
      if (u.endsWith('/api/relay/me')) return ok({ connected: true, viewer: { login: 'me' }, repos: ['proj/app', 'extra/repo'], chatRepo: 'acme/team', provider: 'github', viewers: { github: { login: 'me' } } })
      if (u.includes('/channels?repo=extra%2Frepo')) return ok({ channels: [] })
      if (u.includes('/threads?repo=extra%2Frepo')) return ok({ threads: [] })
      return realFetch(url, init)
    }
    const props = { ...base, onOpenView: (view) => opened.push(view) }
    let tree = await mount(props)
    const menu = () => findAll(tree, (n) => n.type === 'button' && /^项目工具 repo$/.test(String(n.props?.['aria-label'] || '')))[0]
    menu().props.onClick({ stopPropagation() {}, preventDefault() {} })
    tree = await settle(props, 2)
    for (const label of ['分支', '成员', '记忆', 'Agent 动态']) {
      assert(findAll(tree, (n) => n.type === 'button' && (n.children ?? []).includes(label))[0], `project tool ${label} in menu`)
    }
    findAll(tree, (n) => n.type === 'button' && (n.children ?? []).includes('记忆'))[0].props.onClick({ stopPropagation() {}, preventDefault() {} })
    tree = await settle(props, 2)
    assert(opened.includes('memory'), 'project tool asks the shell to open the view')
    assert(mod.repoStore.get().repo === 'extra/repo', 'the selected project becomes the active context')
  } finally { globalThis.fetch = realFetch }
})

await t('wake with no matching project asks: 创建项目 clones, retries, and success is announced', async () => {
  const realFetch = globalThis.fetch
  let wakeCount = 0, createCount = 0
  let createBody = null, retryBody = null
  try {
    let tree = await mount(base)
    rowByText(tree, 'A bug').props.onClick()
    tree = await settle(base)
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url)
      if (init.method === 'POST' && u.includes('/wake')) {
        wakeCount++
        if (wakeCount === 1) return ok({ ok: true, needsProject: true, repo: 'proj/app', number: 4, title: 'A bug', suggestedPath: '/Users/x/Documents/app' })
        retryBody = JSON.parse(init.body)
        return ok({ ok: true, sessionId: 'sess-thread-1' })
      }
      if (init.method === 'POST' && u.includes('/project/create')) {
        createCount++
        createBody = JSON.parse(init.body)
        return ok({ ok: true, path: '/Users/x/Documents/app', workspaceId: 'ws-1' })
      }
      return realFetch(url, init)
    }
    clickText(tree, /让 Agent 处理/)
    tree = await settle(base)
    assert(/rl-project-offer/.test(flat(tree)), 'the project prompt is shown after needsProject')
    assert(/\/Users\/x\/Documents\/app/.test(flat(tree)), 'the prompt names the suggested clone path')
    assert(/创建项目/.test(flat(tree)) && /未分组/.test(flat(tree)), 'both answers are offered')
    assert(wakeCount === 1 && createCount === 0, 'nothing is created before the answer')
    clickText(tree, /^创建项目$/)
    tree = await settle(base)
    assert(createCount === 1 && createBody.repo === 'proj/app', 'POST /project/create with the repo')
    assert(wakeCount === 2, 'the wake is retried after the project exists')
    assert(retryBody && !retryBody.ungrouped, 'the retry is a normal wake')
    assert(/已交给这条线程的 Agent/.test(flat(tree)), 'success is announced')
    assert(!/rl-project-offer/.test(flat(tree)), 'the prompt is gone')
  } finally { globalThis.fetch = realFetch }
})

await t('wake with no matching project: 不用，放到未分组 retries the wake with ungrouped:true and creates nothing', async () => {
  const realFetch = globalThis.fetch
  let wakeCount = 0, createCount = 0
  let retryBody = null
  try {
    let tree = await mount(base)
    rowByText(tree, 'A bug').props.onClick()
    tree = await settle(base)
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url)
      if (init.method === 'POST' && u.includes('/wake')) {
        wakeCount++
        if (wakeCount === 1) return ok({ ok: true, needsProject: true, repo: 'proj/app', number: 4, title: 'A bug', suggestedPath: '/Users/x/Documents/app' })
        retryBody = JSON.parse(init.body)
        return ok({ ok: true, sessionId: 'sess-thread-2' })
      }
      if (init.method === 'POST' && u.includes('/project/create')) { createCount++; return ok({ ok: true, path: '/x' }) }
      return realFetch(url, init)
    }
    clickText(tree, /让 Agent 处理/)
    tree = await settle(base)
    assert(/rl-project-offer/.test(flat(tree)), 'prompt shown')
    clickText(tree, /未分组/)
    tree = await settle(base)
    assert(createCount === 0, 'nothing was cloned')
    assert(wakeCount === 2 && retryBody && retryBody.ungrouped === true, 'the retry asks for the ungrouped conversation')
    assert(!/rl-project-offer/.test(flat(tree)), 'prompt gone')
    assert(/已交给这条线程的 Agent/.test(flat(tree)), 'delivered')
  } finally { globalThis.fetch = realFetch }
})

await t('one-click style analysis wakes the Agent with the analysis prompt, not the composer draft', async () => {
  const realFetch = globalThis.fetch
  let wakeBody = null
  try {
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url)
      if (u.includes('/thread?repo=acme%2Fteam&number=11')) {
        return ok({ ...detail11, thread: { ...detail11.thread, title: '#入门', body: '介绍一下你自己' } })
      }
      if (init.method === 'POST' && u.includes('/wake')) {
        wakeBody = JSON.parse(init.body)
        return ok({ ok: true })
      }
      return realFetch(url, init)
    }
    let tree = await mount(base)
    rowByText(tree, '大厅').props.onClick()
    tree = await settle(base)
    const textarea = findAll(tree, (n) => n.type === 'textarea' && n.props?.['aria-label'] === '写评论')[0]
    assert(textarea, 'composer is present')
    textarea.props.onChange({ target: { value: '还没打算发送的草稿' } })
    tree = await settle(base)

    clickText(tree, /分析我的风格/)
    tree = await settle(base)

    assert(wakeBody, 'clicking the button wakes the Agent directly')
    assert(/relay-profile/.test(wakeBody.note || ''), 'the wake carries the style-analysis prompt')
    assert(!/还没打算发送的草稿/.test(String(wakeBody.draft || '')), 'an unrelated composer draft is not sent with the analysis')
    assert(/已交给这条线程的 Agent/.test(flat(tree)), 'the click reports that the Agent is handling it')
  } finally { globalThis.fetch = realFetch }
})

await t('creating a channel inside a project keeps the project and its channel out of the Guild', async () => {
  const realFetch = globalThis.fetch
  let appChannels = []
  let lagListOnce = false
  try {
    const teamChannel = { ...thread, number: 11, title: '#大厅' }
    const me = {
      connected: true, viewer: { login: 'me' }, provider: 'github',
      viewers: { github: { login: 'me' } },
      repos: ['acme/chat', 'acme/app', 'acme/community'],
      chatRepo: 'acme/chat',
      spaces: [{ name: '我的公会', orgs: ['acme'] }],
    }
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url)
      if (u.endsWith('/api/relay/me')) return ok(me)
      if (u.includes('/project?sessionId=')) return ok({ sessionId: 'sess-1', cwd: '/x', repo: 'acme/app' })
      if (u.includes('/channels?repo=acme%2Fapp')) {
        if (lagListOnce) { lagListOnce = false; return ok({ channels: [] }) }
        return ok({ channels: appChannels })
      }
      if (u.includes('/channels?repo=acme%2Fcommunity')) return ok({ channels: [] })
      if (init.method === 'POST' && u.endsWith('/api/relay/channel')) {
        const b = JSON.parse(init.body)
        const issue = { number: 31, title: '#' + b.title, state: 'open', assignees: ['me'], comments: 0, updatedAt: '2026-12-20T10:00:00Z' }
        appChannels = [issue]
        lagListOnce = true
        return ok({ issue })
      }
      if (u.includes('/thread?repo=acme%2Fapp&number=31')) {
        return ok({ repo: 'acme/app', number: 31, thread: { ...appChannels[0], author: 'me', body: '测试频道的话题' }, comments: [] })
      }
      if (u.includes('/thread?repo=acme%2Fchat&number=11')) return ok({ repo: 'acme/chat', number: 11, thread: teamChannel, comments: [] })
      if (u.includes('/threads?')) return ok({ threads: [] })
      if (u.includes('/channels')) return ok({ channels: [teamChannel] })
      return realFetch(url, init)
    }

    let tree = await mount(base)
    const newChannel = findAll(tree, (n) => n.type === 'button' && n.props?.['aria-label'] === '新建频道')[0]
    assert(newChannel, 'the project has a new-channel button')
    newChannel.props.onClick()
    tree = await settle(base, 4)
    const nameInput = findAll(tree, (n) => n.type === 'input' && n.props?.['aria-label'] === '频道名')[0]
    assert(nameInput, 'the new-channel form is shown inside the project')
    nameInput.props.onChange({ target: { value: '测试频道' } })
    tree = await settle(base, 2)
    clickText(tree, /创建频道/)
    tree = await settle(base, 5)

    const f = flat(tree)
    const projects = projectsBlock(f)
    const guild = guildBlock(f)
    assert(projects.includes('"rl-project-row') && projects.includes('app'), 'the project stays in Projects after creating its channel')
    assert(projects.includes('测试频道'), 'the new channel stays inside its project')
    assert(!guild.includes('测试频道'), 'the project channel does not appear under the Guild')
  } finally { globalThis.fetch = realFetch }
})

await t('a remembered project with existing channels stays in Projects and out of the Guild', async () => {
  const realFetch = globalThis.fetch
  try {
    const teamChannel = { ...thread, number: 11, title: '#大厅' }
    const projectChannel = { number: 31, title: '#测试频道', state: 'open', assignees: ['me'], comments: 0, updatedAt: '2026-12-20T10:00:00Z' }
    localStorage._d['dsh-relay/project-repos'] = JSON.stringify(['acme/app'])
    const me = {
      connected: true, viewer: { login: 'me' }, provider: 'github',
      viewers: { github: { login: 'me' } },
      repos: ['acme/chat', 'acme/app', 'acme/community'],
      chatRepo: 'acme/chat',
      spaces: [{ name: '我的公会', orgs: ['acme'] }],
    }
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url)
      if (u.endsWith('/api/relay/me')) return ok(me)
      if (u.includes('/project?sessionId=')) return ok({})
      if (u.includes('/channels?repo=acme%2Fapp')) return ok({ channels: [projectChannel] })
      if (u.includes('/channels?repo=acme%2Fcommunity')) return ok({ channels: [] })
      if (u.includes('/thread?repo=acme%2Fapp&number=31')) return ok({ repo: 'acme/app', number: 31, thread: { ...projectChannel, author: 'me', body: '项目频道' }, comments: [] })
      if (u.includes('/thread?repo=acme%2Fchat&number=11')) return ok({ repo: 'acme/chat', number: 11, thread: teamChannel, comments: [] })
      if (u.includes('/threads?')) return ok({ threads: [] })
      if (u.includes('/channels')) return ok({ channels: [teamChannel] })
      return realFetch(url, init)
    }

    let tree = await mount(base)
    const projectRow = findAll(tree, (n) => n.type === 'button' && /rl-project-row/.test(String(n.props?.className)) && /app/.test(flat(n)))[0]
    assert(projectRow, 'the remembered project is still listed in Projects')
    projectRow.props.onClick()
    tree = await settle(base, 4)
    const f = flat(tree)
    const projects = projectsBlock(f)
    const guild = guildBlock(f)
    assert(projects.includes('测试频道'), 'its channel opens inside the project')
    assert(!guild.includes('测试频道'), 'its channel is not listed under the Guild')
  } finally { globalThis.fetch = realFetch }
})

await t('chat view states the current repository and offers the way back when switched', async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.includes('/me')) return ok({
      connected: true, viewer: { login: 'me' }, repos: ['proj/app', 'other/repo'], chatRepo: 'acme/team', provider: 'github',
      viewers: { github: { login: 'me' } },
    })
    if (u.includes('/channels?repo=other%2Frepo')) return ok({ channels: [] })
    if (u.includes('/threads?repo=other%2Frepo')) return ok({ threads: [] })
    if (u.includes('/repo?')) return ok({ repo: 'other/repo', private: false, url: 'https://github.com/other/repo', viewerCanWrite: true })
    return realFetch(url, init)
  }
  try {
    let tree = await mount(base)
    let f = flat(tree)
    assert(/rl-project-context/.test(f) && /proj\/app/.test(f), 'the context line names the current project repository')
    assert(!/rl-repo-strip/.test(f), 'the normal project anchor has no redundant repo status strip')

    const other = findAll(tree, (n) => n.type === 'button' && /rl-project-row/.test(String(n.props?.className)) && buttonText(n).includes('repo'))[0]
    assert(other, 'a second project is available to switch to')
    other.props.onClick()
    tree = await settle(base)
    f = flat(tree)
    assert(/rl-repo-strip/.test(f) && /已切换/.test(f), 'switching away renders the one-line deviation strip')
    assert(/回到当前项目/.test(f), 'the deviation strip offers a way back to the project anchor')
  } finally { globalThis.fetch = realFetch }
})

await t('a late thread response from the previous repo does not overwrite the newly selected thread', async () => {
  const realFetch = globalThis.fetch
  let releaseOld
  let startedOld
  const oldStarted = new Promise((resolve) => { startedOld = resolve })
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url)
    if (u.includes('/thread?repo=acme%2Fteam&number=11')) {
      startedOld()
      await new Promise((resolve) => { releaseOld = resolve })
    }
    return realFetch(url, init)
  }
  try {
    let tree = await mount(base)
    rowByText(tree, 'A bug').props.onClick()
    tree = await settle(base, 3)
    rowByText(tree, '大厅').props.onClick()
    tree = await settle(base, 1)
    await Promise.race([oldStarted, new Promise((r) => setTimeout(r, 500))])
    rowByText(tree, 'A bug').props.onClick()
    tree = await settle(base, 3)
    releaseOld && releaseOld()
    await settle(base, 3)
    const f = flat(tree)
    assert(!f.includes('hello'), 'the stale channel response did not replace the current thread detail')
    assert(f.includes('A bug'), 'the newly selected issue is still the one on screen')
  } finally {
    globalThis.fetch = realFetch
  }
})

console.log(`chat panel: ${passed} passed${failed ? ` (${failed} failed)` : ''}`)
process.exit(failed ? 1 : 0)
