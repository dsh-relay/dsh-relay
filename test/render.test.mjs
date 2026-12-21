// Render regression for the "接力白屏" (blank right-sidebar panel).
// The stub React here actually *expands* the
// tree: function components are invoked, so a throw inside any child (which
// is exactly what blanks a slot in the real app) surfaces with its stack.
// Effects run and the panel re-renders until the tree stops changing.
import fs from 'node:fs'
import { loadClientModule } from './load-client.mjs'

globalThis.window = { __ModuleLoader__: { load() {} } }
// The Space + menu registers a document-level outside-click listener once open.
globalThis.document = { addEventListener() {}, removeEventListener() {}, createElement: () => ({ setAttribute() {}, remove() {}, style: {} }), head: { appendChild() {} } }
const captured = loadClientModule()

const me = { connected: true, viewer: { login: 'me', name: '', avatarUrl: '' }, repos: ['acme/chat'], chatRepo: 'acme/chat', provider: 'github', viewers: { github: { login: 'me' } } }
const channel = { number: 11, title: '#大厅', state: 'open', assignees: ['me'], comments: 2, updatedAt: '2026-12-19T10:00:00Z', url: 'u' }
globalThis.fetch = async (url) => {
  const u = String(url)
  const j = (b) => ({ ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) })
  if (u.includes('/me')) return j(me)
  if (u.includes('/channels')) return j({ channels: [channel, { ...channel, number: 12, title: '#设计', assignees: [] }] })
  // Auto-selection opens a channel now, so the default stub has to answer the
  // thread detail for it (otherwise detail = {} and ThreadView reads .thread).
  if (u.includes('/thread?')) {
    const num = Number((/number=(\d+)/.exec(u) || [])[1]) || 11
    return j({ repo: 'acme/chat', number: num, thread: { number: num, title: num === 12 ? '#设计' : '#大厅', state: 'open', author: 'me', comments: 0 }, comments: [] })
  }
  if (u.includes('/threads')) return j({ threads: [] })
  if (u.includes('/inbox')) return j({ entries: [] })
  if (u.includes('/events')) return { ok: false, status: 503 }
  return j({})
}
const READ_MARKERS = { 'acme/chat#11': Date.parse(channel.updatedAt), 'acme/chat#12': Date.parse(channel.updatedAt) }
globalThis.localStorage = {
  getItem: (k) => (k === 'dsh-relay/read' ? JSON.stringify(READ_MARKERS) : null),
  setItem() {}, removeItem() {},
}
globalThis.EventSource = class { constructor() { this.onerror = null } close() {} }

let hooks = [], cursor = 0, pending = []
const React = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState(init) {
    const i = cursor++
    if (!(i in hooks)) hooks[i] = { value: typeof init === 'function' ? init() : init }
    return [hooks[i].value, (v) => { hooks[i].value = typeof v === 'function' ? v(hooks[i].value) : v }]
  },
  useEffect(fn) { const i = cursor++; if (!(i in hooks)) hooks[i] = {}; hooks[i].fn = fn; if (!expanding) pending.push(hooks[i]) },
  // useCallback must occupy a hook slot like the real one, otherwise a hook
  // placed after an early return goes unnoticed (that is exactly the blank
  // panel bug: React throws "rendered more hooks than during the previous render").
  useCallback(fn, deps) { const i = cursor++; if (!(i in hooks)) hooks[i] = { deps }; return fn },
  useRef: (v) => { const i = cursor++; if (!(i in hooks)) hooks[i] = { current: v }; return hooks[i] },
}

const mod = captured.factory((name) => {
  if (name === 'react') return React
  if (name === '@deepseek-ai/dsh-client-ui-sidebar' || name === '@deepseek-ai/dsh-client-ui-layout') return {}
  throw new Error('unexpected require: ' + name)
})

const regs = []
const ctx = {
  sidebarRightTabs: { register: () => () => {} },
  sidebarRight: { openTab: () => 'tab', onTabChange: () => () => {} },
  slots: { inject: (_k, fn) => fn(), register: (opts, component) => { regs.push({ opts, component }); return () => {} } },
  effect(fn) { const d = fn(); return typeof d === 'function' ? d : () => {} },
  on: () => () => {},
  get: () => undefined,
}
mod.apply(ctx)
// The pane is RelayShell now (one tab, views inside); render the chat view
// itself, which is exported for exactly this.
const Panel = mod.ChatPanel
const props = { sessionId: 'sess-1' }

// expand() invokes function components through the stub React. Give each
// inspection its own throwaway hook store so reading a tree can never touch
// the live one (which would corrupt the next render()).
let expanding = 0
function expand(node) {
  if (node == null || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node.type === 'function') {
    const H = hooks, C = cursor, P = pending
    hooks = []; cursor = 0; pending = []
    expanding++
    let out
    try { out = node.type(node.props) } catch (e) { throw new Error(`component ${node.type.name || '(anon)'} threw: ${e.message}`, { cause: e }) }
    finally { expanding--; hooks = H; cursor = C; pending = P }
    return expand(out)
  }
  return { ...node, children: (node.children ?? []).map(expand) }
}

let lastHookCount = null
const render = () => {
  cursor = 0; pending = []
  const t = Panel(props)
  // Like React: the hook count must be stable across renders of one component.
  if (lastHookCount !== null && cursor !== lastHookCount) {
    throw new Error(`Rendered ${cursor > lastHookCount ? 'more' : 'fewer'} hooks than during the previous render (${lastHookCount} → ${cursor}); a hook sits after a conditional return`)
  }
  lastHookCount = cursor
  for (const h of pending) h.fn()
  return t
}

let tree
try {
  tree = render()
  // Auto-selection adds two hops (pick a channel → fetch its detail), so give
  // the first render a couple more rounds to settle on the open thread.
  for (let i = 0; i < 20; i++) { await new Promise((r) => setTimeout(r, 60)); tree = render() }
} catch (e) { console.error('PANEL RENDER THREW:', e.message, '\n', e.stack?.split('\n').slice(0, 5).join('\n')); process.exit(1) }
try { tree = expand(tree) } catch (e) { console.error('CHILD RENDER THREW:', e.message, '\n', e.cause?.stack?.split('\n').slice(0, 6).join('\n')); process.exit(1) }

const text = JSON.stringify(tree, (k, v) => typeof v === 'function' ? '[fn]' : v)
const walk = (n, d = 0, out = []) => {
  if (d > 5 || n == null || typeof n !== 'object') return out
  if (Array.isArray(n)) { for (const c of n) walk(c, d, out); return out }
  const cls = n.props?.className; const txt = (n.children ?? []).filter((c) => typeof c === 'string').join(' ').slice(0, 40)
  if (cls || txt) out.push('  '.repeat(d) + (cls ? '.' + cls : '<' + String(n.type) + '>') + (txt ? ' "' + txt + '"' : ''))
  for (const c of n.children ?? []) walk(c, d + 1, out)
  return out
}
// Assertions: the ready-state tree renders and shows the channel list with
// one line per row. The subscription ★ lives on the thread page beside the
// title, not on list rows, so it must be absent here. Regression for the
// blank panel (TDZ on currentViewer + an orphan .sort after useCallback).
const flat = JSON.stringify(tree, (k, v) => typeof v === 'function' ? '[fn]' : v)
const blockBetween = (f, from, to) => {
  const a = f.indexOf(from)
  if (a < 0) return ''
  const b = f.indexOf(to, a + from.length)
  return f.slice(a, b < 0 ? undefined : b)
}
const projectsBlock = (f) => blockBetween(f, '"rl-projects"', '"rl-guilds"')
const guildBlock = (f) => blockBetween(f, '"rl-guilds"', '"rl-main-slot"')
let passed = 0
const ok = (m) => { passed++; console.log('  ok  ', m) }
const assert = (c, m) => { if (!c) { console.error('  FAIL', m); process.exitCode = 1 } else ok(m) }
assert(/大厅/.test(flat) && /设计/.test(flat), 'the ready state renders the channel list')
// No hero home: with channels present, something opens on its own (last
// opened → first unread → first channel) and the thread view is on screen.
assert(!/"rl-welcome/.test(flat), 'the empty-state card is not shown when channels exist')
assert(/rl-composer/.test(flat), 'auto-selection opened a channel (its composer is on screen)')
// Scope to the channel rows: the thread on screen (auto-opened) has its own ★.
{ const teamBlock = guildBlock(flat)
  assert(!/rl-sub/.test(teamBlock), 'no subscription ★ on channel rows (it lives on the thread page)') }
assert(!/条消息/.test(flat), 'no message-count / time meta line on channel rows')
assert(!/全部/.test(flat), 'no show-all switch: every visible channel is listed, subscription only orders/tones it')
assert(/设计/.test(flat), 'an unsubscribed channel stays in the list')
assert(/is-unsubscribed/.test(flat), 'unsubscribed rows are toned down, not hidden')
{ const tnow = guildBlock(flat)
  assert(!/rl-privacy-lock/.test(tnow), 'no per-row lock: visibility is not a channel property')
  assert(!/"rl-badge"/.test(tnow), 'no visible 置顶/已关闭 badge spans on channel rows (the pin action stays for hover)') }
{ const iSub = flat.indexOf('大厅'), iUnsub = flat.indexOf('设计'); assert(iSub !== -1 && iUnsub !== -1 && iSub < iUnsub, 'subscribed channels sort before unsubscribed ones') }
assert(!/正在连接/.test(flat), 'panel left the loading state')
// Projects are the work anchor and lead the rail; community Spaces follow.
assert(/rl-projects"/.test(flat), 'project tree present')
assert(/rl-team is-active/.test(flat), 'the Team group is active when chatRepo is the workspace')
assert(!/rl-project-row is-active/.test(flat), 'the chat repo is never duplicated as a project row')
assert(/rl-inbox-entry/.test(flat), 'the Agent inbox sits outside the project tree')
{ const iProjects = flat.indexOf('"rl-projects"'), iGuilds = flat.indexOf('"rl-guilds"'), iTeam = flat.indexOf('"rl-team is-active"')
  assert(iProjects !== -1 && iGuilds !== -1 && iTeam !== -1 && iProjects < iGuilds && iGuilds < iTeam, 'projects sit above the community Spaces') }
assert(/公会/.test(guildBlock(flat)), 'the group is titled 公会')
// The rail opens with [Relay mark] 接力 + one low-frequency people action.
// Projects and Spaces then share one compact head structure: [toggle] [title] [+].
{
  const brandline = blockBetween(flat, '"rl-sidebar-brandline"', '"rl-inbox-entry')
  const teamHead = (() => { const i = flat.indexOf('rl-team-head'); return flat.slice(i, flat.indexOf('"rl-team-empty', i)) })()
  // Exact class with its closing quote: the Team head also carries the
  // `rl-projects-head` class, so a bare substring search would find it first.
  const projHead = (() => { const i = flat.indexOf('"rl-projects-head"'); const end = flat.indexOf('rl-project-row', i); return flat.slice(i, end === -1 ? i + 1600 : end) })()
  assert(/rl-team-mark/.test(brandline) && /接力/.test(brandline), 'the Relay mark and wordmark lead the rail')
  assert(/rl-sidebar-partner/.test(brandline) && /找搭子/.test(brandline), 'the low-weight partner action shares the brand line')
  assert(!/rl-team-mark/.test(teamHead), 'the Space head no longer repeats the Relay mark')
  assert(!/"rl-sidebar-brand"/.test(flat), 'no separate legacy brand row')
  assert(/rl-section-toggle/.test(teamHead) && /rl-section-toggle/.test(projHead), 'both heads carry a toggle')
  assert(!/rl-identity/.test(teamHead), 'the Space head no longer repeats the identity (Settings → Accounts shows it)')
  assert(/aria-label":"公会操作"/.test(teamHead) && /aria-label":"添加项目"/.test(projHead), 'both heads end with a + of their own') }
assert(/大厅/.test(guildBlock(flat)), 'team channels are listed in the Space group (chat repo == active repo here)')

// Navigation belongs to the host tab strip: the chat header has no overflow
// menu, and the signed-in identity is shown as quiet status.
assert(!/aria-haspopup":"menu"/.test(flat.slice(0, flat.indexOf('rl-body'))), 'chat header has no ⋯ overflow menu')
assert(/aria-haspopup":"menu"/.test(guildBlock(flat)), 'the Space head has one + menu')
assert(!/rl-menu-note/.test(flat), 'no menu note')
assert(!/rl-identity/.test(flat), 'the sidebar no longer carries the signed-in identity — it lives in Settings → Accounts')

// ---- Scenario 1b: inviting into the Space from the sidebar -------------------
{
  const findNode = (n, pred) => {
    if (n == null || typeof n !== 'object') return null
    if (Array.isArray(n)) { for (const c of n) { const r = findNode(c, pred); if (r) return r } return null }
    if (pred(n)) return n
    for (const c of n.children ?? []) { const r = findNode(c, pred); if (r) return r }
    return null
  }
  const fetch0 = globalThis.fetch
  const inviteCalls = []
  const docHandlers = {}
  const realAdd = globalThis.document.addEventListener
  const realRemove = globalThis.document.removeEventListener
  globalThis.document.addEventListener = (type, fn) => { (docHandlers[type] ||= []).push(fn) }
  globalThis.document.removeEventListener = (type, fn) => { if (docHandlers[type]) docHandlers[type] = docHandlers[type].filter((f) => f !== fn) }
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.includes('/space/invite')) {
      const body = init && init.body ? JSON.parse(init.body) : {}
      inviteCalls.push(body)
      const j = (b) => ({ ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) })
      return j({ org: body.org, login: body.login, pending: true })
    }
    return fetch0(url, init)
  }
  let btn = findNode(expand(tree), (n) => n.type === 'button' && n.props?.['aria-label'] === '公会操作')
  assert(!!btn, 'the Space head has one + menu')
  btn.props.onClick()
  for (let i = 0; i < 3; i++) { await new Promise((r) => setTimeout(r, 40)); tree = render() }
  let f = JSON.stringify(expand(tree), (k, v) => (typeof v === 'function' ? '[fn]' : v))
  assert(/rl-space-menu/.test(f) && /新建频道/.test(f), 'the menu offers 新建频道')
  const inviteItem = findNode(expand(tree), (n) => n.type === 'button' && n.props?.role === 'menuitem' && JSON.stringify(n.children ?? []).includes('邀请进公会'))
  assert(!!inviteItem, 'the menu offers 邀请进公会')
  inviteItem.props.onClick()
  for (let i = 0; i < 3; i++) { await new Promise((r) => setTimeout(r, 40)); tree = render() }
  f = JSON.stringify(expand(tree), (k, v) => (typeof v === 'function' ? '[fn]' : v))
  assert(/rl-space-invite/.test(f), 'clicking it opens the Space invite form')
  assert(/"aria-label":"邀请到哪个公会"/.test(f) && /"value":"acme"/.test(f), 'the form picks an organization of the Space (acme)')
  const input = findNode(expand(tree), (n) => n.type === 'input' && n.props?.['aria-label'] === '邀请进公会：GitHub 用户名或邮箱')
  assert(!!input, 'the form has a login/email field')
  input.props.onChange({ target: { value: 'newbie' } })
  tree = render()
  const form = findNode(expand(tree), (n) => n.type === 'form' && /rl-space-invite/.test(String(n.props?.className)))
  await form.props.onSubmit({ preventDefault() {} })
  for (let i = 0; i < 3; i++) { await new Promise((r) => setTimeout(r, 40)); tree = render() }
  f = JSON.stringify(expand(tree), (k, v) => (typeof v === 'function' ? '[fn]' : v))
  assert(inviteCalls.length === 1 && inviteCalls[0].login === 'newbie' && inviteCalls[0].org === 'acme' && inviteCalls[0].channel === undefined, 'submitting POSTs /space/invite with the org and login — no channel')
  assert(/已邀请 @newbie 加入 acme/.test(f), 'the note says an organization invitation went out')
  const collapse = findNode(expand(tree), (n) => n.type === 'button' && String(n.props?.className ?? '').includes('rl-btn') && n.props?.type === 'button' && JSON.stringify(n.children ?? []).includes('收起'))
  assert(!!collapse, 'the invite form has a 收起 button')
  collapse.props.onClick()
  for (let i = 0; i < 3; i++) { await new Promise((r) => setTimeout(r, 40)); tree = render() }
  f = JSON.stringify(expand(tree), (k, v) => (typeof v === 'function' ? '[fn]' : v))
  assert(!/rl-space-invite/.test(f), 'clicking 收起 collapses the Space invite form')

  // Re-open from the Space + menu, then click outside the form: it collapses.
  btn = findNode(expand(tree), (n) => n.type === 'button' && n.props?.['aria-label'] === '公会操作')
  btn.props.onClick()
  for (let i = 0; i < 3; i++) { await new Promise((r) => setTimeout(r, 40)); tree = render() }
  const inviteAgain = findNode(expand(tree), (n) => n.type === 'button' && n.props?.role === 'menuitem' && JSON.stringify(n.children ?? []).includes('邀请进公会'))
  inviteAgain.props.onClick()
  for (let i = 0; i < 3; i++) { await new Promise((r) => setTimeout(r, 40)); tree = render() }
  f = JSON.stringify(expand(tree), (k, v) => (typeof v === 'function' ? '[fn]' : v))
  assert(/rl-space-invite/.test(f), 'the form re-opens from the + menu')
  assert((docHandlers.mousedown || []).length >= 2, 'a document mousedown listener is registered while the form is open')
  // a click inside the form does not close it
  for (const h of (docHandlers.mousedown || [])) h({ target: { closest: (sel) => (/rl-space-invite/.test(sel) ? {} : null) } })
  tree = render()
  f = JSON.stringify(expand(tree), (k, v) => (typeof v === 'function' ? '[fn]' : v))
  assert(/rl-space-invite/.test(f), 'clicking inside the form keeps it open')
  // a click elsewhere closes it
  for (const h of (docHandlers.mousedown || [])) h({ target: { closest: () => null } })
  tree = render()
  f = JSON.stringify(expand(tree), (k, v) => (typeof v === 'function' ? '[fn]' : v))
  assert(!/rl-space-invite/.test(f), 'clicking outside collapses the Space invite form')
  globalThis.fetch = fetch0
  globalThis.document.addEventListener = realAdd
  globalThis.document.removeEventListener = realRemove
}

// ---- Scenario 2: a project Session opens a team channel ----------------------
// Session has a git remote (x/y) so the project is the anchor; the team repo
// (acme/chat) is a separate place. Clicking a team channel must switch to
// the team repo as source 'team', mark the group active, and the strip must
// read 团队 with a way back to the project.
{
  const fetch0 = globalThis.fetch
  const ls0 = globalThis.localStorage
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} }
  hooks = []; cursor = 0; pending = []; lastHookCount = null
  globalThis.fetch = async (url) => {
    const u = String(url)
    const j = (b) => ({ ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) })
    if (u.includes('/project?sessionId=')) return j({ sessionId: 'sess-1', cwd: '/x', repo: 'x/y' })
    if (u.includes('/channels?repo=x%2Fy')) return j({ channels: [{ number: 21, title: '#api-dev', state: 'open', assignees: [], comments: 0, updatedAt: '' }] })
    if (u.includes('/channels')) return j({ channels: [{ number: 11, title: '#大厅', state: 'open', assignees: [], comments: 0, updatedAt: '2026-12-19T10:00:00Z' }] })
    if (u.includes('/thread?')) return j({ repo: 'acme/chat', number: 11, thread: { number: 11, title: '#大厅', state: 'open', author: 'me', comments: 0 }, comments: [] })
    return fetch0(url)
  }
  // Keep the hook store: a fresh one makes the first render's useState slots
  // collide with the function components `expand` invokes for inspection.
  lastHookCount = null
  // Scenario 1 opened 大厅 (acme/chat#11), which marked it READ in the shared
  // store. This scenario needs it never-read so the unread badge shows; reset
  // just that slot (the read map is the only object-valued state whose keys
  // look like `repo#number`).
  for (const h of hooks) if (h && h.value && typeof h.value === 'object' && !Array.isArray(h.value) && Object.keys(h.value).some((k) => /#\d+$/.test(k))) h.value = {}
  let t = render()
  for (let i = 0; i < 5; i++) { await new Promise((r) => setTimeout(r, 40)); t = render() }
  let f = JSON.stringify(expand(t), (k, v) => typeof v === 'function' ? '[fn]' : v)
  assert(/x\/y/.test(f), 'project Session starts on its own project repo')
  const teamBlock = guildBlock(f)
  assert(/大厅/.test(teamBlock) && !/api-dev/.test(teamBlock), 'the team group shows the chat repo channels, not the project ones')
  // The team has an unread channel. Opened, the channel dot says it already:
  // the toggle is bolded but carries no count (the count is for a folded Space).
  assert(/has-unread/.test(teamBlock) && !/rl-team-unread/.test(teamBlock), 'open: unread bolds the toggle, no count badge (channels show dots)')
  // Fold the group: the header (with its count) stays, the rows go.
  { const tb = t; let toggle = null
    ;(function find(n) { if (n == null || typeof n !== 'object') return; if (Array.isArray(n)) { n.forEach(find); return }
      // Two groups share the toggle class (团队 and 项目); pick the one whose title is 团队.
      if (n.type === 'button' && /rl-section-toggle/.test(String(n.props?.className)) && JSON.stringify(n.children ?? []).includes('公会')) { toggle = n; return }
      for (const c of n.children ?? []) find(c) })(tb)
    assert(toggle, 'the team toggle exists')
    toggle.props.onClick()
    for (let i = 0; i < 3; i++) { await new Promise((r) => setTimeout(r, 40)); t = render() }
    let ff = JSON.stringify(expand(t), (k, v) => typeof v === 'function' ? '[fn]' : v)
    const folded = guildBlock(ff)
    assert(/rl-team-unread/.test(folded), 'folded group keeps its unread count')
    assert(!/大厅/.test(folded), 'folded group hides its rows')
    assert(/aria-expanded":"false"/.test(folded), 'toggle reports collapsed')
  // Unfold so the row is clickable again.
  { let tg2 = null; (function find(n) { if (n == null || typeof n !== 'object') return; if (Array.isArray(n)) { n.forEach(find); return }
      if (n.type === 'button' && /rl-section-toggle/.test(String(n.props?.className)) && JSON.stringify(n.children ?? []).includes('公会')) { tg2 = n; return }
      for (const c of n.children ?? []) find(c) })(t)
    tg2.props.onClick()
    for (let i = 0; i < 3; i++) { await new Promise((r) => setTimeout(r, 40)); t = render() } }
  // Click the team channel row.
  const row = (function find(n) {
    if (n == null || typeof n !== 'object') return null
    if (Array.isArray(n)) { for (const c of n) { const r = find(c); if (r) return r } return null }
    if (n.type === 'button' && /rl-item/.test(String(n.props?.className)) && JSON.stringify(n.children ?? []).includes('大厅')) return n
    for (const c of n.children ?? []) { const r = find(c); if (r) return r }
    return null
  })(expand(t))
  assert(row, 'the team channel row is clickable')
  row.props.onClick()
  for (let i = 0; i < 4; i++) { await new Promise((r) => setTimeout(r, 40)); t = render() }
  f = JSON.stringify(expand(t), (k, v) => typeof v === 'function' ? '[fn]' : v)
  assert(/"rl-team is-active"/.test(f), 'the team group is marked active after the click')
  assert(!/rl-team-unread/.test(guildBlock(f)), 'after reading the only unread channel the badge is gone')
  assert(/aria-expanded":"true"/.test(guildBlock(f)), 'opening a team channel unfolds the group')
  }

  // The chat sidebar has no status strip (project tree replaced it); the
  // feedback is the team group being active and the project row inactive.
  // The chat repo also appears as a workspace row, so that row is the active
  // one; the project's own row is listed and inactive, one click away.
  {
    const activeRows = []
    for (const m of f.matchAll(/"className":"(rl-project-row[^"]*)"/g)) if (!/rl-space-row/.test(m[1]) && m[1].includes('is-active')) activeRows.push(m.index)
    assert(activeRows.length === 0, 'the team repo is not duplicated as an active project row')
    assert(/"rl-team is-active"/.test(f), 'the team group is the active one')
    for (const m of f.matchAll(/"className":"(rl-project-row[^"]*)"/g)) assert(!/acme\/chat/.test(f.slice(m.index, m.index + 200)), 'the team repo is not repeated in the project list')
  }
  assert(/x\/y/.test(f), 'the project stays listed below, one click away')
  globalThis.fetch = fetch0
  globalThis.localStorage = ls0
}
// ---- Scenario: several organizations in one Space ---------------------------
{
  const fetch0 = globalThis.fetch
  const ls0 = globalThis.localStorage
  const meMulti = { ...me, repos: ['acme/chat', 'dsh-relay/dsh-chat'], chatRepo: 'acme/chat', spaces: [{ name: '团队', orgs: ['acme', 'dsh-relay'] }] }
  globalThis.fetch = async (url) => {
    const u = String(url)
    const j = (b) => ({ ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) })
    if (u.includes('/channels?repo=dsh-relay%2Fdsh-chat')) return j({ channels: [{ ...channel, number: 31, title: '#后端', assignees: ['me'], updatedAt: '2026-12-19T12:00:00Z' }] })
    if (u.includes('/thread?')) { const num = Number((/number=(\d+)/.exec(u) || [])[1]) || 11; return j({ repo: 'acme/chat', number: num, thread: { number: num, title: '#t' + num, state: 'open', author: 'me', comments: 0 }, comments: [] }) }
    if (u.includes('/me')) return j(meMulti)
    if (u.includes('/channels')) return j({ channels: [channel] })
    if (u.includes('/threads')) return j({ threads: [] })
    if (u.includes('/inbox')) return j({ entries: [] })
    if (u.includes('/events')) return { ok: false, status: 503 }
    return j({})
  }
  hooks = []; cursor = 0; pending = []; lastHookCount = null
  let t = render()
  for (let i = 0; i < 5; i++) { await new Promise((r) => setTimeout(r, 40)); t = render() }
  let f = JSON.stringify(expand(t), (k, v) => typeof v === 'function' ? '[fn]' : v)
  assert(/rl-space-group/.test(f), 'several orgs: one group per organization')
  assert(!/rl-space-row/.test(f), 'the org is no longer a tab-like project row')
  assert((f.match(/rl-space-org-toggle/g) || []).length === 2, 'each organization gets a quiet group label')
  assert(/rl-space-channels/.test(f), 'its channels sit in an indented group under the label')
  assert(/rl-team-unread/.test(f), 'an unread channel in another org shows on its group label')
  // Fold the second org: its channels disappear, the label stays.
  const toggles = []
  ;(function find(n) { if (!n || typeof n !== 'object') return; if (Array.isArray(n)) { n.forEach(find); return }
    if (n.type === 'button' && /rl-space-org-toggle/.test(String(n.props?.className))) toggles.push(n)
    for (const c of n.children ?? []) find(c) })(expand(t))
  assert(toggles.length === 2, 'one fold control per org')
  toggles[1].props.onClick()
  for (let i = 0; i < 2; i++) { await new Promise((r) => setTimeout(r, 40)); t = render() }
  f = JSON.stringify(expand(t), (k, v) => typeof v === 'function' ? '[fn]' : v)
  assert(/"aria-expanded":"false"/.test(f), 'clicking a group label folds it')
  assert(!/后端/.test(f), 'the folded org hides its channels')
  globalThis.fetch = fetch0
  globalThis.localStorage = ls0
  hooks = []; cursor = 0; pending = []; lastHookCount = null
}

// ---- Scenario: two named Spaces side by side --------------------------------
{
  const fetch0 = globalThis.fetch
  const ls0 = globalThis.localStorage
  const meTwo = { ...me, repos: ['acme/chat', 'dsh-relay/dsh-chat'], chatRepo: 'acme/chat', spaces: [{ name: '团队', orgs: ['acme'] }, { name: '社区', orgs: ['dsh-relay'] }] }
  globalThis.fetch = async (url) => {
    const u = String(url)
    const j = (b) => ({ ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) })
    if (u.includes('/channels?repo=dsh-relay%2Fdsh-chat')) return j({ channels: [{ ...channel, number: 31, title: '#后端', assignees: ['me'], updatedAt: '2026-12-19T12:00:00Z' }] })
    if (u.includes('/thread?')) { const num = Number((/number=(\d+)/.exec(u) || [])[1]) || 11; return j({ repo: 'acme/chat', number: num, thread: { number: num, title: '#t' + num, state: 'open', author: 'me', comments: 0 }, comments: [] }) }
    if (u.includes('/me')) return j(meTwo)
    if (u.includes('/channels')) return j({ channels: [channel] })
    if (u.includes('/threads')) return j({ threads: [] })
    if (u.includes('/inbox')) return j({ entries: [] })
    if (u.includes('/events')) return { ok: false, status: 503 }
    return j({})
  }
  hooks = []; cursor = 0; pending = []; lastHookCount = null
  let t = render()
  for (let i = 0; i < 5; i++) { await new Promise((r) => setTimeout(r, 40)); t = render() }
  let f = JSON.stringify(expand(t), (k, v) => typeof v === 'function' ? '[fn]' : v)
  assert((f.match(/"className":"rl-team(?: is-active)?"/g) || []).length === 2, 'every configured Space has its own head')
  assert(f.includes('"团队"') && f.includes('"社区"'), 'both Space names are rendered')
  assert((f.match(/rl-space-channels/g) || []).length >= 2, 'both Spaces show their channel list')
  assert(/#大厅/.test(f) && /#后端/.test(f), 'channels from both Spaces are listed')
  assert((f.match(/aria-label":"公会操作"/g) || []).length === 2, 'each Space has its own + menu')
  // Fold the second Space only: its channels go, the first Space is untouched.
  const toggles = []
  ;(function find(n) { if (!n || typeof n !== 'object') return; if (Array.isArray(n)) { n.forEach(find); return }
    if (n.type === 'button' && /rl-section-toggle/.test(String(n.props?.className))) toggles.push(n)
    for (const c of n.children ?? []) find(c) })(expand(t))
  const second = toggles.find((b) => JSON.stringify(b.children ?? []).includes('社区'))
  assert(!!second, 'the second Space has a fold toggle')
  second.props.onClick()
  for (let i = 0; i < 2; i++) { await new Promise((r) => setTimeout(r, 40)); t = render() }
  f = JSON.stringify(expand(t), (k, v) => typeof v === 'function' ? '[fn]' : v)
  assert(!/#后端/.test(f), 'folding the second Space hides its channels')
  assert(/#大厅/.test(f), 'the first Space stays open')
  assert((f.match(/rl-team-unread/g) || []).length >= 1, 'a folded Space still shows its unread count')
  globalThis.fetch = fetch0
  globalThis.localStorage = ls0
  hooks = []; cursor = 0; pending = []; lastHookCount = null
}

console.log(`client render: ${passed} passed${process.exitCode ? ' (with failures)' : ''}`)
process.exit(process.exitCode ?? 0)
