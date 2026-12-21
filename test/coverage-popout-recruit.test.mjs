// Coverage suite for the newest view code: the standalone pop-out dialog
// (opened from the thread head, closed / resized / maximised / collapsed),
// the 找搭子 recruiting view and its two entries, ThreadView's earlier-comment
// pages (loading / failure / retry / dedupe / guards), and the add-project
// picker's search box (query guards, empty hits, direct add on an empty list).
//
// tabs.test.mjs already pins the load-earlier happy path and the unloaded
// tombstone; coverage-projects-invites.test.mjs pins the non-empty search
// merge. This file goes after the branches those skip. Same harness shape as
// coverage-views.test.mjs, plus a document double whose elements record
// attributes / listeners / children — the pop-out dialog is built with the
// DOM API, not h().
import assert from 'node:assert/strict'
import { loadClientModule } from './load-client.mjs'

// Real timers, captured before any test swaps in doubles.
const realSetTimeout = setTimeout.bind(globalThis)
const tick = (ms = 25) => new Promise((r) => realSetTimeout(r, ms))
// The client schedules flashes and hover timers; unref them so the run exits.
globalThis.setTimeout = (fn, ms, ...rest) => {
  const t = realSetTimeout(fn, ms, ...rest)
  try { if (t && typeof t.unref === 'function') t.unref() } catch { /* old node */ }
  return t
}
// Pollers are stubs; nothing waits on a real interval.
const intervals = []
globalThis.setInterval = (fn, ms) => { const h = { fn, ms }; intervals.push(h); return h }
globalThis.clearInterval = (h) => { if (h && typeof h === 'object') h.cleared = true }

// ---- window / document doubles -------------------------------------------------
const winListeners = {}
globalThis.window = {
  __ModuleLoader__: { load() {} },
  innerWidth: 1200, innerHeight: 800,
  confirm: () => true,
  dispatchEvent() {},
  focus() {},
  addEventListener(ev, fn) { (winListeners[ev] = winListeners[ev] || []).push(fn) },
  removeEventListener(ev, fn) { if (winListeners[ev]) winListeners[ev] = winListeners[ev].filter((f) => f !== fn) },
}
const fireWin = (ev, obj) => { for (const fn of [...(winListeners[ev] || [])]) fn(obj) }

const bodyChildren = []
// A style object whose cssText also lands width/height/left/top on properties,
// so maximise/restore round-trips stay assertable.
const makeStyle = () => {
  const s = {}
  let text = ''
  Object.defineProperty(s, 'cssText', {
    get: () => text,
    set(v) {
      text = String(v)
      for (const m of String(v).matchAll(/([a-zA-Z-]+):\s*([^;]+)/g)) {
        const k = m[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase())
        if (['width', 'height', 'left', 'top'].includes(k)) s[k] = m[2]
      }
    },
  })
  return s
}
const makeEl = (tag = 'div') => {
  const el = {
    tagName: tag, className: '', style: makeStyle(), attrs: {}, listeners: {},
    children: [], parentNode: null, title: '', textContent: '', src: '', type: '',
    setAttribute(k, v) { this.attrs[k] = String(v) },
    getAttribute: (k) => el.attrs[k] ?? null,
    addEventListener(ev, fn) { (el.listeners[ev] = el.listeners[ev] || []).push(fn) },
    removeEventListener(ev, fn) { if (el.listeners[ev]) el.listeners[ev] = el.listeners[ev].filter((f) => f !== fn) },
    appendChild(c) { el.children.push(c); c.parentNode = el; return c },
    removeChild(c) { const i = el.children.indexOf(c); if (i >= 0) el.children.splice(i, 1); return c },
    remove() { const p = el.parentNode; const i = p ? p.children.indexOf(el) : bodyChildren.indexOf(el); if (i >= 0) (p || bodyChildren).children.splice(i, 1); el.parentNode = null },
    // Static box: matches the dialog's initial cssText geometry.
    getBoundingClientRect: () => ({ left: 356, top: 76, width: 820, height: 700 }),
    contains: () => false,
    focus() {},
  }
  return el
}
const docListeners = {}
globalThis.document = {
  documentElement: { lang: 'zh' },
  head: { appendChild() {} },
  body: {
    children: bodyChildren,
    appendChild(c) { bodyChildren.push(c); c.parentNode = globalThis.document.body; return c },
    removeChild(c) { const i = bodyChildren.indexOf(c); if (i >= 0) bodyChildren.splice(i, 1); return c },
  },
  createElement: (tag) => makeEl(tag),
  addEventListener(ev, fn) { (docListeners[ev] = docListeners[ev] || []).push(fn) },
  removeEventListener(ev, fn) { if (docListeners[ev]) docListeners[ev] = docListeners[ev].filter((f) => f !== fn) },
}
const storage = {}
globalThis.localStorage = {
  getItem: (k) => (k in storage ? storage[k] : null),
  setItem: (k, v) => { storage[k] = String(v) },
  removeItem: (k) => { delete storage[k] },
  get length() { return Object.keys(storage).length },
  key: (i) => Object.keys(storage)[i] ?? null,
}
globalThis.EventSource = class { constructor() { this.onerror = null } close() {} }
Object.defineProperty(globalThis, 'navigator', { value: { clipboard: undefined }, configurable: true })
globalThis.Notification = undefined

// ---- fetch double ----------------------------------------------------------------
const ok = (b) => ({ ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) })
const fail = (status, error) => ({ ok: false, status, json: async () => ({ error }), text: async () => JSON.stringify({ error }) })
const calls = []
let routes = {}
const respond = async (url, init = {}) => {
  const u = String(url)
  calls.push({ u, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
  const match = Object.entries(routes).filter(([key]) => u.includes(key)).sort((a, b) => b[0].length - a[0].length)[0]
  const h = match && match[1]
  if (h === undefined) return ok({})
  if (typeof h === 'function') { const r = h(u, init); return (r && typeof r.json === 'function') ? r : ok(r) }
  if (h && typeof h === 'object' && h.ok === false) return h
  return ok(h)
}
globalThis.fetch = respond

// ---- module -----------------------------------------------------------------------
const captured = loadClientModule()

// React double: hooks per component path, effects queued on commit (views shape).
const instances = new Map()
let rt = null
let queued = []
const setter = (slot) => (v) => { if (slot.dead) return; slot.value = typeof v === 'function' ? v(slot.value) : v }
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

const disposers = []
mod.apply({
  sidebarRightTabs: { register: () => () => {} },
  sidebarRight: { openTab: () => 'tab', onTabChange: () => () => {} },
  slots: { inject: (_k, fn) => fn(), register: () => () => {} },
  effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
  on: () => () => {}, get: () => undefined,
})

// ---- render machinery (views shape: keyed paths keep shell panes stable) ----------
const keyOf = (c) => (c && typeof c === 'object' && c.props && c.props.key !== undefined && c.props.key !== null ? '#' + c.props.key : '')
function renderNode(node, path) {
  if (node == null || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map((c, i) => renderNode(c, path + '.' + i + keyOf(c)))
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
  const copy = { ...node, children: (node.children ?? []).map((c, i) => renderNode(c, path + '.' + i + keyOf(c))) }
  // Commit-style ref attachment: client.js dereferences ref.current on menu and
  // scroll refs; give it the fields it reads.
  if (copy.props && copy.props.ref && typeof copy.props.ref === 'object' && !Array.isArray(copy.props.ref)) {
    copy.props.ref.current = { contains: () => false, style: {}, scrollTop: 0, scrollHeight: 200, scrollTo() {} }
  }
  return copy
}
const commitEffects = () => {
  const fx = queued.splice(0)
  for (const { h, fn } of fx) {
    if (h.cleanup) { try { h.cleanup() } catch { /* ignore */ } }
    h.cleanup = fn()
  }
}
const unmountAll = () => {
  for (const inst of instances.values()) {
    for (const h of Object.values(inst.hooks)) { h.dead = true; if (typeof h.cleanup === 'function') { try { h.cleanup() } catch { /* ignore */ } h.cleanup = undefined } }
  }
  instances.clear()
  queued = []
}
async function mount(Component, props, rounds = 3) {
  unmountAll()
  let tree
  for (let i = 0; i <= rounds; i++) {
    queued = []
    tree = renderNode({ type: Component, props }, 'root')
    commitEffects()
    if (i < rounds) await tick(25)
  }
  return tree
}
async function settle(Component, props, rounds = 2) {
  let tree
  for (let i = 0; i <= rounds; i++) {
    queued = []
    tree = renderNode({ type: Component, props }, 'root')
    commitEffects()
    if (i < rounds) await tick(25)
  }
  return tree
}

// ---- tree helpers ------------------------------------------------------------------
const strip = (n) => {
  if (n == null || typeof n !== 'object') return n
  if (Array.isArray(n)) return n.map(strip)
  if (n.type === 'svg') return null
  const props = Object.fromEntries(Object.entries(n.props ?? {}).filter(([, v]) => typeof v !== 'function' && v !== undefined))
  return { type: n.type, props, children: (n.children ?? []).map(strip) }
}
const texts = (t, out = []) => { if (t == null) return out; if (typeof t === 'string' || typeof t === 'number') { out.push(String(t)); return out }; if (Array.isArray(t)) { t.forEach((c) => texts(c, out)); return out }; if (t.type !== 'svg') texts(t.children, out); return out }
const show = (t) => texts(strip(t)).join(' | ')
const findAll = (t, pred, out = []) => { if (t == null || typeof t !== 'object') return out; if (Array.isArray(t)) { t.forEach((c) => findAll(c, pred, out)); return out }; if (pred(t)) out.push(t); findAll(t.children, pred, out); return out }
const byClass = (re) => (n) => re.test(String(n.props?.className ?? ''))
const clickNode = (n) => n.props.onClick({ stopPropagation() {}, preventDefault() {} })
const clickText = (tree, re) => {
  const b = findAll(tree, (n) => n.type === 'button' && (re.test(texts(n).join('')) || re.test(n.props['aria-label'] ?? '') || re.test(String(n.props.title ?? ''))))[0]
  if (!b) throw new Error(`button ${re} not found in: ` + show(tree).slice(0, 300))
  clickNode(b)
  return b
}
// The active pane of a shell tree: visited-but-hidden panes render too.
const activePane = (tree) => findAll(tree, (n) => /rl-view-pane/.test(String(n.props?.className ?? '')) && n.props.hidden !== true)[0]

// ---- pop-out helpers: the dialog lives on the fake document.body -------------------
const dialog = () => bodyChildren.filter((el) => /\brl-popout-dialog\b/.test(String(el.className)))[0] || null
const popBar = (d) => d.children[0]
const closeBtn = (d) => popBar(d).children[1]
const popFrame = (d) => d.children[1]
const popGrip = (d) => d.children[2]
const openPopout = (tree) => clickText(tree, /在新窗口打开|Open in new window/)
function closePopout() {
  const d = dialog()
  if (d && closeBtn(d).listeners.click) closeBtn(d).listeners.click[0]()
  bodyChildren.length = 0
}

// ---- routes both the shell and the chat panel ask for on mount ----------------------
const shellRoutes = () => ({
  '/project?sessionId=': { sessionId: 's1', cwd: '/x', repo: 'proj/app' },
  '/me': { connected: true, viewer: { login: 'me' }, repos: ['proj/app'], chatRepo: 'acme/chat', provider: 'github', viewers: { github: { login: 'me' } } },
  '/channels?repo=acme%2Fchat': { channels: [{ number: 11, title: '#大厅', state: 'open', assignees: ['me'], comments: 1, updatedAt: '2026-12-20T08:00:00Z', url: 'u' }] },
  '/channels?repo=proj%2Fapp': { channels: [] },
  '/channels': { channels: [] },
  '/threads?repo=proj%2Fapp': { threads: [] },
  '/threads': { threads: [] },
  '/thread?': { repo: 'acme/chat', number: 11, thread: { number: 11, title: '#大厅', author: 'me', body: 'chat topic', state: 'open', comments: 1, updatedAt: '2026-12-20T08:00:00Z', url: 'u' }, comments: [{ id: 1, author: 'me', body: 'kept in memory', createdAt: '2026-12-20T08:01:00Z' }] },
  '/repo?': { repo: 'acme/chat', private: false, viewerCanWrite: true },
  '/members': { repo: 'acme/chat', members: [], participants: [] },
  '/org-members': { members: [] },
  '/reactions': { supported: false, reactions: {} },
  '/events': { ok: false, status: 503 },
  '/setup/status': { github: true, gitee: false, viewers: { github: { login: 'me' } }, repos: ['acme/chat'] },
  '/setup/repos': { repos: [] },
  '/setup/repo': () => ok({ repos: [] }),
  '/usage': { total: 0, actions: [] },
  '/update': { hasUpdate: false },
  '/inbox': { entries: [], followups: [] },
  '/invitations': { repository: [], organization: [] },
  '/tasks': { tasks: [], proposals: [] },
  '/agent-activity': { entries: [] },
  '/requests': { requests: [] },
  '/permissions': { behaviours: [] },
  '/memory': { contexts: [] },
  '/profiles?': { profiles: [] },
  '/branches': { defaultBranch: 'main', branches: [] },
  '/local-projects': { repos: [] },
  '/conventions': { shared: null },
})

// ---- ThreadView fixture (chat-thread shape) ----------------------------------------
const minutesAgo = (m) => new Date(Date.now() - m * 60000).toISOString()
const thread = { number: 7, title: 'Fix the thing', state: 'open', author: 'mira', createdAt: minutesAgo(600), body: 'the plan', url: 'https://github.com/acme/chat/issues/7' }
let tvComments = []
let loadEarlierImpl = null
const tvProps = () => ({
  detail: { repo: 'acme/chat', number: 7, thread, comments: tvComments, commentsPage: 2, hasEarlier: true },
  loading: false, error: null,
  draft: '', setDraft() {}, sending: false,
  onSend: () => Promise.resolve(), onWake() {}, wakeNote: '', wakeOffer: null, draftNote: '',
  channelActions: null, issueActions: null, onBack: null,
  repo: 'acme/chat', repoInfo: { private: false, url: 'https://github.com/acme/chat', viewerCanWrite: true },
  reactionsEnabled: false, viewerLogin: 'me', onRefresh() {}, members: [],
  providerBase: 'https://github.com',
  onLoadEarlier: loadEarlierImpl,
})
const mountTV = () => mount(mod.ThreadView, tvProps(), 2)
const settleTV = (rounds = 2) => settle(mod.ThreadView, tvProps(), rounds)
const moreBtn = (tree) => findAll(tree, (n) => n.type === 'button' && /rl-history-more/.test(String(n.props?.className ?? '')))[0]

// ---- runner -------------------------------------------------------------------------
let passed = 0, failed = 0
const t = async (name, fn) => {
  routes = {}; calls.length = 0
  try {
    mod.repoStore.set({ repo: '', repoSource: '', projectRepo: '', chatRepo: '' })
    mod.setLangPref('system')
    for (const k of ['dsh-relay/view', 'dsh-relay/language', 'dsh-relay/skip-wizard']) delete storage[k]
    mod.viewRequestStore.subscribe(() => {})()
    document.documentElement.lang = 'zh'
    closePopout()
    await fn(); passed++; console.log('  ok  ', name)
  } catch (e) { failed++; console.error('  FAIL', name, '\n', e) } finally { unmountAll(); closePopout() }
}

console.log('popout and recruit coverage')

// ---- 1. the pop-out dialog -----------------------------------------------------------
await t('popout: the thread head button opens the standalone dialog — role, labels, geometry, iframe src', async () => {
  tvComments = [{ id: 1, author: 'me', body: 'hi', createdAt: minutesAgo(30), url: 'u1' }]
  const tree = await mountTV()
  const d = (openPopout(tree), dialog())
  assert(d, 'the pop-out dialog landed on document.body')
  assert.equal(d.attrs.role, 'dialog', 'role=dialog')
  assert.equal(d.attrs['aria-label'], '独立对话窗', 'zh label on the dialog')
  assert.equal(popBar(d).children[0].textContent, 'Fix the thing', 'the bar names the thread')
  const btn = closeBtn(d)
  assert.equal(btn.attrs['aria-label'], '关闭独立对话窗', 'close button aria-label')
  assert.equal(btn.title, '关闭', 'close button title')
  assert.equal(btn.textContent, '×', 'close glyph')
  assert.equal(popGrip(d).title, '拖动调整大小', 'grip title')
  const fr = popFrame(d)
  assert.equal(fr.src, '/api/relay/popout?repo=' + encodeURIComponent('acme/chat') + '&number=7', 'the iframe points at the Host pop-out page')
  assert.equal(fr.title, 'Fix the thing', 'the frame is titled after the thread')
  // The comfortable two-column width; the height keeps a margin inside an 800px window.
  assert.equal(d.style.width, '820px', 'opens at the two-column width')
  assert.equal(d.style.height, '700px', 'height leaves room inside the window')
  assert.equal(d.style.left, '356px', 'anchored to the right edge')
  assert.equal(d.style.top, '76px', 'anchored to the bottom')
})

await t('popout: × removes the dialog from the body; opening again replaces the old one', async () => {
  tvComments = [{ id: 1, author: 'me', body: 'hi', createdAt: minutesAgo(30), url: 'u1' }]
  const tree = await mountTV()
  openPopout(tree)
  const first = dialog()
  closeBtn(first).listeners.click[0]()
  assert(!dialog(), 'the dialog is gone after ×')
  openPopout(tree)
  const second = dialog()
  assert(second && second !== first, 'a second open builds a fresh dialog')
  closeBtn(second).listeners.click[0]()
  assert(!dialog(), 'and × closes it too')
})

await t('popout: dragging the corner grip resizes over window pointermove; pointerup releases', async () => {
  tvComments = [{ id: 1, author: 'me', body: 'hi', createdAt: minutesAgo(30), url: 'u1' }]
  const tree = await mountTV()
  const d = (openPopout(tree), dialog())
  popGrip(d).listeners.pointerdown[0]({ preventDefault() {}, clientX: 5, clientY: 5 })
  fireWin('pointermove', { clientX: 65, clientY: 45 })
  assert.equal(d.style.width, '880px', 'width follows the pointer')
  assert.equal(d.style.height, '740px', 'height follows the pointer')
  fireWin('pointerup', {})
  assert.equal((winListeners.pointermove || []).length, 0, 'pointermove released')
  assert.equal((winListeners.pointerup || []).length, 0, 'pointerup released')
  fireWin('pointermove', { clientX: 300, clientY: 300 })
  assert.equal(d.style.width, '880px', 'a move after pointerup no longer resizes')
})

await t('popout: double-clicking the title bar maximises and a second double-click restores', async () => {
  tvComments = [{ id: 1, author: 'me', body: 'hi', createdAt: minutesAgo(30), url: 'u1' }]
  const tree = await mountTV()
  const d = (openPopout(tree), dialog())
  const bar = popBar(d)
  bar.listeners.dblclick[0]()
  assert.equal(d.style.left, '8px', 'maximise moves to the corner')
  assert.equal(d.style.width, '1184px', 'maximise spans the window width')
  assert.equal(d.style.height, '784px', 'maximise spans the window height')
  bar.listeners.dblclick[0]()
  assert.equal(d.style.width, '820px', 'restore brings the saved width back')
  assert.equal(d.style.height, '700px', 'restore brings the saved height back')
  assert.equal(d.style.left, '356px', 'restore brings the saved position back')
})

await t('popout: leaving the Relay tab (shell unmount) collapses to the title bar, clicking the bar expands, the next shell mount expands', async () => {
  routes = shellRoutes()
  tvComments = [{ id: 1, author: 'me', body: 'hi', createdAt: minutesAgo(30), url: 'u1' }]
  const tree = await mountTV()
  const d = (openPopout(tree), dialog())
  await mount(mod.RelayShell, { sessionId: '' }, 2)
  unmountAll() // 切走 Relay 标签
  assert.equal(popBar(d).title, '点击展开', 'the collapsed bar invites expanding')
  assert.equal(popFrame(d).style.display, 'none', 'the conversation is hidden')
  assert.equal(popGrip(d).style.display, 'none', 'the grip is hidden')
  assert.equal(d.style.width, 'auto', 'the dialog shrinks to the bar')
  popBar(d).listeners.click[0]()
  assert.equal(popBar(d).title, '', 'clicking the bar expands again')
  assert.equal(popFrame(d).style.display, '', 'the conversation is visible again')
  assert.equal(d.style.width, '820px', 'the saved size is put back')
  await mount(mod.RelayShell, { sessionId: '' }, 2)
  assert.equal(popBar(d).title, '', 'a fresh shell keeps the dialog expanded')
  closePopout()
})

await t('popout: English labels — dialog, close, grip and the collapsed bar', async () => {
  routes = shellRoutes()
  mod.setLangPref('en')
  tvComments = [{ id: 1, author: 'me', body: 'hi', createdAt: minutesAgo(30), url: 'u1' }]
  const tree = await mountTV()
  const d = (openPopout(tree), dialog())
  assert.equal(d.attrs['aria-label'], 'Thread window', 'dialog aria-label')
  assert.equal(closeBtn(d).attrs['aria-label'], 'Close thread window', 'close aria-label')
  assert.equal(closeBtn(d).title, 'Close', 'close title')
  assert.equal(popGrip(d).title, 'Drag to resize', 'grip title')
  await mount(mod.RelayShell, { sessionId: '' }, 2)
  unmountAll()
  assert.equal(popBar(d).title, 'Click to expand', 'collapsed bar title in English')
  closePopout()
})

// ---- 2. the recruiting view -----------------------------------------------------------
await t('recruit panel: row shows title and repo · date, clicking expands the body inline, clicking again collapses', async () => {
  let backs = 0
  let tree = await mount(mod.RecruitPanel, { onBack: () => { backs++ } })
  let s = show(tree)
  assert(/找搭子/.test(s), 'page title')
  assert(/招搭子：一起把「接力」做成 DSH 里的开源协作层/.test(s), 'the post title')
  assert(/dsh-relay\/dsh-relay · 2026-12-20/.test(s), 'repo · date meta')
  const row = () => findAll(tree, (n) => n.type === 'button' && /rl-recruit-row/.test(String(n.props?.className ?? '')))[0]
  assert.equal(row().props['aria-expanded'], 'false', 'collapsed initially')
  clickNode(row())
  tree = await settle(mod.RecruitPanel, { onBack: () => {} })
  assert.equal(row().props['aria-expanded'], 'true', 'expanded after the click')
  const body = findAll(tree, (n) => /rl-recruit-body/.test(String(n.props?.className ?? '')))[0]
  assert(body, 'the body renders inline')
  assert(/我们在做什么/.test(show(body)), 'the markdown body renders')
  assert(findAll(body, (n) => /rl-md-heading/.test(String(n.props?.className ?? ''))).length >= 1, 'markdown headings render')
  clickNode(row())
  tree = await settle(mod.RecruitPanel, { onBack: () => {} })
  assert.equal(row().props['aria-expanded'], 'false', 'the second click collapses')
  assert(!findAll(tree, (n) => /rl-recruit-body/.test(String(n.props?.className ?? ''))).length, 'the body is gone')
})

await t('recruit: the sidebar 找搭子 entry opens the recruiting view inside the shell', async () => {
  routes = shellRoutes()
  let tree = await mount(mod.RelayShell, { sessionId: '' }, 4)
  assert(/跟进/.test(show(activePane(tree))), 'the chat pane starts active')
  clickText(tree, /^找搭子$/)
  tree = await settle(mod.RelayShell, { sessionId: '' })
  const pane = show(activePane(tree))
  assert(/找搭子/.test(pane), 'the recruit page is the active pane')
  assert(/招搭子：一起把「接力」做成 DSH 里的开源协作层/.test(pane), 'the post is listed')
})

await t('recruit: the inbox page 找搭子 link jumps to the recruiting view', async () => {
  routes = shellRoutes()
  mod.viewRequestStore.request('inbox')
  let tree = await mount(mod.RelayShell, { sessionId: '' }, 4)
  assert(/现在没有需要你处理的事/.test(show(activePane(tree))), 'the inbox pane starts active')
  clickText(tree, /^找搭子$/)
  tree = await settle(mod.RelayShell, { sessionId: '' })
  assert(/招搭子：一起把「接力」做成 DSH 里的开源协作层/.test(show(activePane(tree))), 'the inbox link landed on the recruit view')
})

// ---- 3. earlier comment pages -----------------------------------------------------------
await t('earlier pages: 加载中… while the page is in flight, then the page merges in front without duplicates and the button leaves', async () => {
  tvComments = [{ id: 120, author: 'me', body: 'latest comment', createdAt: minutesAgo(30), url: 'u120' }]
  const asked = []
  let release
  loadEarlierImpl = (page) => new Promise((r) => { asked.push(page); release = () => r({ repo: 'acme/chat', number: 7, page: 1, hasEarlier: false, comments: [{ id: 110, author: 'old', body: 'earlier root', createdAt: minutesAgo(120), url: 'u110' }, { id: 120, author: 'me', body: 'latest comment', createdAt: minutesAgo(30), url: 'u120' }] }) })
  let tree = await mountTV()
  const btn = moreBtn(tree)
  assert(btn, 'the earlier-page button is there')
  clickNode(btn)
  tree = await settleTV(1)
  const loading = moreBtn(tree)
  assert(loading, 'the button stays while loading')
  assert.equal(texts(loading).join(''), '加载中…', 'loading label')
  assert.equal(loading.props.disabled, true, 'disabled while loading')
  release()
  tree = await settleTV()
  const s = show(tree)
  assert.deepEqual(asked, [1], 'asked for page 1 (the page before the current)')
  assert(/earlier root/.test(s) && /latest comment/.test(s), 'both pages render')
  assert(s.indexOf('earlier root') < s.indexOf('latest comment'), 'the earlier page sits above the latest')
  assert.equal((s.match(/latest comment/g) || []).length, 1, 'the id already on page 2 is not rendered twice')
  assert(!moreBtn(tree), 'the button leaves once hasEarlier is false')
  loadEarlierImpl = null
})

await t('earlier pages: failure shows 加载失败，点此重试 with the reason on hover, retry then loads the page', async () => {
  tvComments = [{ id: 120, author: 'me', body: 'latest comment', createdAt: minutesAgo(30), url: 'u120' }]
  let boom = true
  loadEarlierImpl = async () => { if (boom) throw new Error('page gone'); return { repo: 'acme/chat', number: 7, page: 1, hasEarlier: false, comments: [{ id: 110, author: 'old', body: 'earlier root', createdAt: minutesAgo(120), url: 'u110' }] } }
  let tree = await mountTV()
  clickNode(moreBtn(tree))
  tree = await settleTV()
  let btn = moreBtn(tree)
  assert.equal(texts(btn).join(''), '加载失败，点此重试', 'failure label invites the retry')
  assert.equal(btn.props.title, 'page gone', 'the failure reason is on the button title')
  boom = false
  clickNode(btn)
  tree = await settleTV()
  const s = show(tree)
  assert(/earlier root/.test(s), 'the retry loaded the earlier page')
  assert(!moreBtn(tree), 'after a good retry no earlier page remains')
  loadEarlierImpl = null
})

await t('earlier pages: no button without hasEarlier; a first page never fires a request', async () => {
  tvComments = [{ id: 120, author: 'me', body: 'latest comment', createdAt: minutesAgo(30), url: 'u120' }]
  const asked = []
  loadEarlierImpl = async (page) => { asked.push(page); return { comments: [] } }
  let tree = await mount(mod.ThreadView, { ...tvProps(), detail: { repo: 'acme/chat', number: 7, thread, comments: tvComments }, onLoadEarlier: loadEarlierImpl }, 2)
  assert(!moreBtn(tree), 'no button when the thread has no earlier page')
  tree = await mount(mod.ThreadView, { ...tvProps(), detail: { repo: 'acme/chat', number: 7, thread, comments: tvComments, hasEarlier: true }, onLoadEarlier: loadEarlierImpl }, 2)
  const btn = moreBtn(tree)
  assert(btn, 'hasEarlier shows the button')
  clickNode(btn)
  tree = await settleTV()
  assert.deepEqual(asked, [], 'already on page 1: nothing is requested')
  assert(/latest comment/.test(show(tree)), 'the thread still renders')
  loadEarlierImpl = null
})

// ---- 4. the add-project picker's search box --------------------------------------------
const searchInput = (tree) => findAll(tree, (n) => n.type === 'input' && n.props?.['aria-label'] === '搜索或输入仓库')[0]
const qCalls = () => calls.filter((c) => c.u.includes('/setup/repos') && c.u.includes('&q='))

await t('add-project picker: short terms fire nothing; an empty search answer merges nothing; an owner/name query offers direct add on the empty list', async () => {
  routes = {
    ...shellRoutes(),
    '/setup/repos': (u) => (u.includes('&q=') ? { repos: [] } : { repos: [] }),
    '/setup/repo': () => ok({ repos: ['proj/app', 'own/new'] }),
    '/channels?repo=own%2Fnew': { channels: [] },
    '/threads?repo=own%2Fnew': { threads: [] },
  }
  const added = []
  routes['/setup/repo'] = (u, init) => { added.push(JSON.parse(init.body).repo); return ok({ repos: ['proj/app', 'own/new'] }) }
  let tree = await mount(mod.ChatPanel, { sessionId: 's1', openInbox() {}, openSettings() {} }, 6)
  clickText(tree, /添加项目/)
  tree = await settle(mod.ChatPanel, { sessionId: 's1' }, 4)
  assert(findAll(tree, (n) => /rl-account-picker/.test(String(n.props?.className ?? ''))).length, 'the picker opened')
  assert.equal(qCalls().length, 0, 'opening asks no search')
  searchInput(tree).props.onChange({ target: { value: 'a' } })
  tree = await settle(mod.ChatPanel, { sessionId: 's1' }, 2)
  assert.equal(qCalls().length, 0, 'a one-character term fires no search')
  searchInput(tree).props.onChange({ target: { value: 'zz' } })
  tree = await settle(mod.ChatPanel, { sessionId: 's1' }, 3)
  const zzUrl = qCalls()[0] && qCalls()[0].u
  assert(zzUrl && zzUrl.includes('q=zz'), 'a two-character term searches: ' + zzUrl)
  assert(/没有匹配的仓库/.test(show(tree)), 'empty hits keep the empty note')
  searchInput(tree).props.onChange({ target: { value: 'own/new' } })
  tree = await settle(mod.ChatPanel, { sessionId: 's1' }, 2)
  assert.equal(qCalls().length, 1, 'an owner/name query is not searched again')
  const direct = findAll(tree, (n) => n.type === 'button' && /直接添加 own\/new/.test(texts(n).join('')))[0]
  assert(direct, 'the empty list still offers the direct add')
  clickNode(direct)
  tree = await settle(mod.ChatPanel, { sessionId: 's1' }, 4)
  assert.deepEqual(added, ['own/new'], 'direct add posts the typed repo')
  const row = findAll(tree, (n) => n.type === 'button' && /rl-project-row/.test(String(n.props?.className ?? '')) && String(n.props.title ?? '').endsWith('own/new'))[0]
  assert(row, 'the added repo shows up as a project row')
  assert(/is-active/.test(String(row.props.className)), 'the added repo is the active project')
})

await t('add-project picker: search hits merge into the list with provider and privacy tags', async () => {
  routes = {
    ...shellRoutes(),
    '/setup/repos': (u) => (u.includes('&q=') ? { repos: [{ ref: 'octo/da', name: 'da', provider: 'github', configured: false }] } : { repos: [{ ref: 'octo/dash', name: 'dash', provider: 'github', private: true, configured: false }] }),
    '/setup/repo': () => ok({ repos: [] }),
  }
  let tree = await mount(mod.ChatPanel, { sessionId: 's1', openInbox() {}, openSettings() {} }, 6)
  clickText(tree, /添加项目/)
  tree = await settle(mod.ChatPanel, { sessionId: 's1' }, 4)
  let s = show(tree)
  assert(/dash/.test(s), 'the account repo is listed')
  assert(/GitHub/.test(s), 'rows carry the provider tag')
  assert(/Private/.test(s), 'rows carry the privacy tag')
  searchInput(tree).props.onChange({ target: { value: 'da' } })
  tree = await settle(mod.ChatPanel, { sessionId: 's1' }, 3)
  s = show(tree)
  assert(/da\b/.test(s), 'the search hit was merged in')
  assert.equal(qCalls().length, 1, 'exactly one search went out')
})

console.log(`popout and recruit coverage: ${passed} passed${failed ? `, ${failed} failed` : ''}`)
if (failed) process.exitCode = 1
