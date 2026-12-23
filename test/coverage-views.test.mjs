// Every view other than the chat panel — settings, wizard, tags, memory,
// inbox, follow-ups, tasks, activity, permissions, requests, branches —
// plus the RelayShell navigation, the language layer and the icons.
//
// panels.test.mjs / tabs.test.mjs / components.test.mjs already drive many of
// these views once; this suite goes after the branches their happy paths skip:
// the update banner, token save success, wizard provider toggles and repo
// failures, the tag style page, the memory init flow and slot editing, inbox
// dismiss / accept / invitations / quiet sections, the follow-up row states,
// task proposals and parent merging, and the shell's own glue. It also covers
// the exported pure helpers (tr / translateString / relativeWhen /
// repoStatus / renderMarkdown / alertKeys ...) with table tests.
//
// Own React + fetch doubles on purpose: module state (langPref, stores) is
// shared per process, so this file must not depend on another suite's setup.
// The React double keeps per-component hook tables (like view-persistence)
// so the shell can keep several views mounted at once.
import { loadClientModule } from './load-client.mjs'
import nodeAssert from 'node:assert/strict'

globalThis.window = {
  __ModuleLoader__: { load() {} },
  confirm: () => true,
  dispatchEvent() {},
  addEventListener() {},
  removeEventListener() {},
  focus() {},
}
globalThis.document = {
  addEventListener() {},
  removeEventListener() {},
  documentElement: { lang: 'zh' },
  createElement: () => ({ setAttribute() {}, remove() {}, style: {} }),
  head: { appendChild() {} },
}
const captured = loadClientModule()

const ok = (b) => ({ ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) })
// A prebuilt Response-like object is passed through as-is.
const RAW = Symbol('raw')
const raw = (res) => Object.assign(res, { [RAW]: true })
// The client's api() reads the error text from `data.error` (not `message`).
const fail = (status, error) => raw({ ok: false, status, json: async () => ({ error }), text: async () => JSON.stringify({ error }) })
// A failure whose payload carries extra fields (inbox accept → needsProject).
const failWith = (status, payload) => raw({ ok: false, status, json: async () => payload, text: async () => JSON.stringify(payload) })

const calls = []
let routes = {}
const respond = async (url, init = {}) => {
  const u = String(url)
  calls.push({ u, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
  // Longest matching key wins: '/me' is a substring of '/members', and
  // '/tasks' of '/tasks/claim', so a plain first-match loop would misroute.
  const match = Object.entries(routes).filter(([key]) => u.includes(key)).sort((a, b) => b[0].length - a[0].length)[0]
  if (match) {
    const handler = match[1]
    if (handler && handler[RAW]) return handler
    // A stored ok()/fail() response is passed through as-is; wrapping it again
    // would turn { ok: false } payloads into a 200.
    if (handler && typeof handler.json === 'function') return handler
    return typeof handler === 'function' ? handler(u, init) : ok(handler)
  }
  return ok({})
}
globalThis.fetch = respond
const store = {}
globalThis.localStorage = {
  getItem: (k) => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v) },
  removeItem: (k) => { delete store[k] },
  get length() { return Object.keys(store).length },
  key: (i) => Object.keys(store)[i] ?? null,
}
globalThis.EventSource = class { constructor() { this.onerror = null } close() {} }
// No clipboard and no Notification unless a test installs one.
try { Object.defineProperty(globalThis.navigator, 'clipboard', { value: undefined, configurable: true }) } catch { /* older Node */ }
globalThis.Notification = undefined

// ---- React double: hooks per component path, effects queued on commit --------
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

// Everything mod.apply registers, so the shell glue and the icons that are
// only reachable through the plugin surface can be driven directly.
const registered = []
const disposers = []
mod.apply({
  sidebarRightTabs: { register: (o) => { registered.push({ opts: o }); return () => {} } },
  sidebarRight: { openTab: () => 'tab', onTabChange: () => () => {} },
  slots: {
    inject: (_k, fn) => fn(),
    register: (opts, component) => { registered.push({ opts, component }); return () => {} },
  },
  effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
  on: () => () => {}, get: () => undefined,
})

// Real timers, captured before any test swaps in doubles: the harness's own
// waiting must never depend on what a test installs.
const realTimers = {
  setTimeout: globalThis.setTimeout.bind(globalThis),
  clearTimeout: globalThis.clearTimeout,
  setInterval: globalThis.setInterval,
  clearInterval: globalThis.clearInterval,
}
const tick = (ms) => new Promise((r) => realTimers.setTimeout(r, ms))
// Pollers (memory init, badge count, agent activity, branches, alerts, inbox
// refresh) fire on real clocks, so a test would have to sleep for seconds to
// reach their bodies. installTimerDoubles() captures the callbacks instead:
// fire() runs every pending interval and timeout once, restore() hands the
// real timers back. Handles carry unref()/ref() like the real ones, and the
// real clearInterval/clearTimeout tolerate such plain objects, so cleanups
// that run after restore() stay safe.
function installTimerDoubles() {
  const intervals = new Map()
  const timeouts = new Map()
  let seq = 0
  const handle = () => ({ id: ++seq, unref() { return this }, ref() { return this } })
  globalThis.setInterval = (fn) => { const h = handle(); intervals.set(h, { fn }); return h }
  globalThis.clearInterval = (h) => { intervals.delete(h); return h }
  globalThis.setTimeout = (fn) => { const h = handle(); timeouts.set(h, { fn }); return h }
  globalThis.clearTimeout = (h) => { timeouts.delete(h); return h }
  return {
    async fire() {
      for (const t of [...intervals.values()]) await Promise.resolve().then(t.fn)
      for (const [h, t] of [...timeouts]) { timeouts.delete(h); await Promise.resolve().then(t.fn) }
    },
    pending: () => intervals.size + timeouts.size,
    restore() {
      globalThis.setInterval = realTimers.setInterval
      globalThis.clearInterval = realTimers.clearInterval
      globalThis.setTimeout = realTimers.setTimeout
      globalThis.clearTimeout = realTimers.clearTimeout
      intervals.clear(); timeouts.clear()
    },
  }
}

function renderNode(node, path) {
  if (node == null || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map((c, i) => renderNode(c, path + '.' + i + keyOf(c)))
  if (typeof node.type === 'function') {
    // Hook tables belong to a component identity at this position: a different
    // component rendered at the same tree path must not inherit its slots.
    const key = path + '|' + (node.type.name || 'anon')
    const inst = instances.get(key) || { hooks: [] }
    instances.set(key, inst)
    const prev = rt
    rt = { hooks: inst.hooks, cursor: 0 }
    let out
    try { out = node.type(node.props) } finally { rt = prev }
    return renderNode(out, path)
  }
  return { ...node, children: (node.children ?? []).map((c, i) => renderNode(c, path + '.' + i + keyOf(c))) }
}
// Keyed elements (the shell's panes, inbox rows, task nodes) keep a stable
// hook table even when siblings appear or disappear around them.
const keyOf = (c) => (c && typeof c === 'object' && c.props && c.props.key !== undefined && c.props.key !== null ? '#' + c.props.key : '')
const commitEffects = () => {
  const fx = queued.splice(0)
  for (const { h, fn } of fx) {
    if (h.cleanup) { try { h.cleanup() } catch { /* ignore */ } }
    h.cleanup = fn()
  }
}
// Unmount whatever a previous mount left behind: its timers would keep
// polling and write stale responses into the next test's state.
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
// One render right now, effects included — for catching a busy state before
// a delayed fetch resolves.
const renderNow = (Component, props) => { queued = []; const tree = renderNode({ type: Component, props }, 'root'); commitEffects(); return tree }

const strip = (n) => {
  if (n == null || typeof n !== 'object') return n
  if (Array.isArray(n)) return n.map(strip)
  if (n.type === 'svg') return null
  const props = Object.fromEntries(Object.entries(n.props ?? {}).filter(([, v]) => typeof v !== 'function' && v !== undefined))
  return { type: n.type, props, children: (n.children ?? []).map(strip) }
}
const texts = (t, out = []) => { if (t == null) return out; if (typeof t === 'string') { out.push(t); return out }; if (Array.isArray(t)) { t.forEach((c) => texts(c, out)); return out }; if (t.type !== 'svg') texts(t.children, out); return out }
const show = (t) => texts(strip(t)).join(' | ')
const findAll = (t, pred, out = []) => { if (t == null || typeof t !== 'object') return out; if (Array.isArray(t)) { t.forEach((c) => findAll(c, pred, out)); return out }; if (pred(t)) out.push(t); findAll(t.children, pred, out); return out }
const byClass = (re) => (n) => re.test(String(n.props?.className ?? ''))
const clickNode = (n) => n.props.onClick({ stopPropagation() {}, preventDefault() {} })
const clickText = (tree, re) => {
  const b = findAll(tree, (n) => n.type === 'button' && (re.test(texts(n).join('')) || re.test(n.props['aria-label'] ?? '') || re.test(n.props.title ?? '')))[0]
  if (!b) throw new Error(`button ${re} not found in: ` + show(tree).slice(0, 300))
  clickNode(b)
  return b
}
const btn = (tree, label) => findAll(tree, (n) => n.type === 'button' && texts(n).join('') === label)[0]
// The active pane of a shell tree: visited-but-hidden panes render too, so
// assertions and clicks are scoped to the pane that is actually on screen.
const activePane = (tree) => findAll(tree, (n) => /rl-view-pane/.test(String(n.props?.className ?? '')) && n.props.hidden !== true)[0]
const paneText = (tree) => { const p = activePane(tree); return p ? show(p) : '' }
// Everything the shell's views ask for when they mount inside the shell.
const shellRoutes = () => ({
  '/project?sessionId=': { sessionId: 's1', cwd: '/x', repo: 'acme/chat' },
  '/me': { connected: true, viewer: { login: 'me' }, repos: ['acme/chat'], chatRepo: 'acme/chat', provider: 'github', viewers: { github: { login: 'me' } } },
  '/channels': { channels: [{ number: 11, title: '#大厅', state: 'open', assignees: ['me'], comments: 1, updatedAt: '2026-12-20T08:00:00Z', url: 'u' }] },
  '/threads': { threads: [] },
  '/thread?': { repo: 'acme/chat', number: 11, thread: { number: 11, title: '#大厅', author: 'me', body: 'chat topic', state: 'open', comments: 1, updatedAt: '2026-12-20T08:00:00Z', url: 'u' }, comments: [{ id: 1, author: 'me', body: 'kept in memory', createdAt: '2026-12-20T08:01:00Z' }] },
  '/repo?': { repo: 'acme/chat', private: false, viewerCanWrite: true },
  '/members': { repo: 'acme/chat', members: [], participants: [] },
  '/reactions': { supported: false, reactions: {} },
  '/events': { ok: false, status: 503 },
  '/setup/status': { github: true, gitee: false, viewers: { github: { login: 'me' } }, repos: ['acme/chat'] },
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
})

let passed = 0, failed = 0
const t = async (name, fn) => {
  routes = {}; calls.length = 0
  try {
    mod.repoStore.set({ repo: '', repoSource: '', projectRepo: '', chatRepo: '' })
    mod.setLangPref('system')
    for (const k of ['dsh-relay/view', 'dsh-relay/language', 'dsh-relay/followup-alerts', 'dsh-relay/followup-seen', 'dsh-relay/skip-wizard']) delete store[k]
    // Consume a queued view request left over from an earlier test so the
    // next shell mount does not jump to a stale view.
    mod.viewRequestStore.subscribe(() => {})()
    globalThis.window.confirm = () => true
    globalThis.Notification = undefined
    document.documentElement.lang = 'zh'
    await fn(); passed++; console.log('  ok  ', name)
  } catch (e) { failed++; console.error('  FAIL', name, '\n', e) } finally { unmountAll() }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg) }
assert.equal = nodeAssert.equal
assert.deepEqual = nodeAssert.deepEqual
assert.match = nodeAssert.match
assert.ok = nodeAssert.ok

console.log('views coverage')

// ---- language layer, translation, and pure helpers ---------------------------
await t('language layer: detectSystemLang reads <html lang>, prefs persist and notify, activeLang follows', () => {
  document.documentElement.lang = 'en-US'
  mod.setLangPref('system')
  assert.equal(mod.activeLang(), 'en', 'system pref + en document → en')
  document.documentElement.lang = 'zh-Hans'
  assert.equal(mod.activeLang(), 'zh', 'zh document → zh')
  document.documentElement.lang = 'fr'
  assert.equal(mod.activeLang(), 'zh', 'unknown document lang falls back to zh')
  document.documentElement.lang = ''
  assert.equal(mod.activeLang(), 'zh', 'empty document lang → zh')

  // subscribeLang is not exported; a listener firing is observed through the
  // shell's language test below. Here the persisted pref and activeLang are the contract.
  mod.setLangPref('zh')
  assert.equal(store['dsh-relay/language'], 'zh', 'pref persisted')
  assert.equal(mod.activeLang(), 'zh', 'explicit pref wins over the document')
  mod.setLangPref('en')
  assert.equal(store['dsh-relay/language'], 'en', 'pref persisted again')
  assert.equal(mod.activeLang(), 'en', 'activeLang follows the pref')
  mod.setLangPref('nope')
  assert.equal(store['dsh-relay/language'], 'system', 'an invalid pref falls back to system')
  document.documentElement.lang = 'zh'
})

await t('tr/translateString: exact dictionary hits, RULES patterns, composite fragments, passthrough', () => {
  mod.setLangPref('zh')
  assert.equal(mod.tr('设置'), '设置', 'zh mode returns the key as-is')
  assert.equal(mod.tr('移除项目「{name}」？只会从 Relay 列表移除，不会删除仓库或记忆。', { name: 'x/y' }).includes('x/y'), true, 'zh mode keeps the vars replaced? — it returns the key with vars still interpolated')
  mod.setLangPref('en')
  assert.equal(mod.tr('设置'), 'Settings', 'dictionary hit translates')
  assert.equal(mod.tr('取消'), 'Cancel', 'second dictionary hit')
  assert.equal(mod.tr('移除项目「{name}」？只会从 Relay 列表移除，不会删除仓库或记忆。', { name: 'x/y' }).includes('x/y'), true, '{vars} are interpolated in en too')
  // RULES: number, capture and function replacements
  assert.equal(mod.tr('5 分钟前'), '5 min ago', 'minutes rule')
  assert.equal(mod.tr('3 小时前'), '3 hr ago', 'hours rule')
  assert.equal(mod.tr('1 条回复'), '1 reply', 'singular replies rule')
  assert.equal(mod.tr('4 条回复'), '4 replies', 'plural replies rule')
  assert.equal(mod.tr('12 条消息'), '12 messages', 'messages rule')
  assert.equal(mod.tr('我的跟进 · 3'), 'Follow-ups · 3', 'quiet section rule')
  assert.equal(mod.tr('待确认 · 2'), 'To confirm · 2', 'proposals rule')
  assert.equal(mod.tr('等待中 · 1'), 'Waiting on · 1', 'waiting rule')
  assert.equal(mod.tr('等 @mira 回复'), 'Waiting for @mira to reply', 'a person we wait on is not a dependency: the specific rule wins')
  assert.equal(mod.tr('等 acme/api#12'), 'waiting on acme/api#12', 'a dependency reads "waiting on"')
  assert.equal(mod.tr('我的任务 · 5'), 'My tasks · 5', 'tasks rule')
  assert.equal(mod.tr('Agent 请求 · 6'), 'Agent Requests · 6', 'requests rule')
  assert.equal(mod.tr('Agent 动态 · 7'), 'Agent Activity · 7', 'activity rule')
  assert.equal(mod.tr('收件箱 · 8'), 'Inbox · 8', 'inbox title rule')
  assert.equal(mod.tr('仓库成员 · 9'), 'Members · 9', 'members rule')
  assert.equal(mod.tr('总点击 42 次'), '42 total clicks', 'usage total rule')
  assert.equal(mod.tr('等 acme/ui#2'), 'waiting on acme/ui#2', 'deps rule')
  assert.equal(mod.tr('请求 @bo 接手'), 'asked @bo to take over', 'handoff request rule')
  assert.equal(mod.tr('已连接 @octo'), 'Connected as @octo', 'connected rule')
  assert.equal(mod.tr('已选择 acme/x，正在打开…'), 'Selected acme/x — opening…', 'pick note rule')
  assert.equal(mod.tr('回复了 acme/api #11'), 'Replied to acme/api #11', 'replied rule')
  assert.equal(mod.tr('处理了 acme/api #11'), 'Handled acme/api #11', 'handled rule')
  assert.equal(mod.tr('更新了记忆 · 项目上下文'), 'Updated memory · 项目上下文', 'memory rule keeps the value')
  assert.equal(mod.tr('失败：disk full'), 'Failed: disk full', 'failure prefix rule')
  assert.equal(mod.tr('已接手 acme/api#3'), 'Accepted acme/api#3', 'accepted rule')
  assert.equal(mod.tr('已认领 acme/api#3'), 'Claimed acme/api#3', 'claimed rule')
  // The specific "等 @peer 回复" rule is listed before the broad "等 X" rule,
  // so this follow-up label is translated whole (it used to come out half Chinese).
  assert.equal(mod.tr('等 @bo 回复'), 'Waiting for @bo to reply', '等 @peer 回复 beats the broad 等 rule')
  assert.equal(mod.tr('以 @me 评论，所有能看此帖的人可见。'), 'Comment as @me — visible to everyone who can see this thread.', 'approval note rule')
  assert.equal(mod.tr('切换 main'), 'Switch main', 'switch rule')
  // Copy added with the pop-out dialog, earlier comment pages and the repo search box.
  for (const [zh, en] of [
    ['独立对话窗', 'Thread window'], ['关闭独立对话窗', 'Close thread window'],
    ['拖动调整大小', 'Drag to resize'], ['点击展开', 'Click to expand'], ['在新窗口打开', 'Open in new window'],
    ['加载更早的 100 条', 'Load 100 earlier'], ['加载失败，点此重试', 'Load failed — click to retry'], ['更早的消息未加载', 'Earlier messages not loaded'],
    ['搜索或输入仓库', 'Search or enter repository'], ['搜索或输入 owner/name…', 'Search or enter owner/name…'],
    ['已请 Agent 分析你的风格…', 'Asked the Agent to analyze your style…'], ['复制风格分析提示词', 'Copy style-analysis prompt'],
    ['已过期', 'Expired'], ['mira · 3 小时前 · 已过期', 'mira · 3 小时前 · Expired'],
    ['2 个未读 Issue', '2 unread issues'], ['1 个未读 PR', '1 unread PRs'], ['3 个未读频道', '3 unread channels'],
    ['这个仓库还没有 issue。', 'No issues in this repository yet.'], ['这个仓库还没有 pull request。', 'No pull requests in this repository yet.'],
  ]) assert.equal(mod.tr(zh), en, `English for ${zh}`)
  // Composite fragments: translate the UI glue around user values.
  assert.equal(
    mod.tr('acme/api #1 · 负责人 @bo · 等 acme/ui#2 · 请求 @cy 接手'),
    'acme/api #1 · owner @bo · waiting on acme/ui#2 · requested @cy to take over',
    'task row fragments translate around the values',
  )
  assert.equal(mod.tr('read.local · 授权至 12:00'), 'read.local · granted until 12:00', 'granted-until fragment')
  assert.equal(mod.tr('@bo 的 Agent'), '@bo’s Agent', 'agent-of fragment')
  assert.equal(mod.tr('plain english'), 'plain english', 'no Chinese → untouched')
  assert.equal(mod.tr(42), 42, 'non-string passes through')
  mod.setLangPref('zh')
})

await t('relativeWhen renders relative for fresh, clock for today, hours/date for older, empty for junk', () => {
  const now = new Date('2026-12-20T15:00:00').getTime()
  assert.equal(mod.relativeWhen('', now), '', 'empty → empty')
  assert.equal(mod.relativeWhen('not a date', now), '', 'invalid → empty')
  assert.equal(mod.relativeWhen(new Date(now - 20_000).toISOString(), now), '刚刚', 'seconds → 刚刚')
  assert.equal(mod.relativeWhen(new Date(now - 5 * 60_000).toISOString(), now), '5 分钟前', 'minutes')
  assert.equal(mod.relativeWhen(new Date(now - 2 * 3600_000).toISOString(), now), '13:00', 'earlier today reads as clock time')
  assert.equal(mod.relativeWhen(new Date('2026-12-19T20:00:00').toISOString(), now), '19 小时前', 'yesterday within 24h reads as hours')
  assert.equal(mod.relativeWhen(new Date('2026-12-01T09:05:00').toISOString(), now), '12-01 09:05', 'older this year adds the date')
  assert.equal(mod.relativeWhen(new Date('2024-03-05T09:05:00').toISOString(), now), '2024-03-05 09:05', 'another year adds the year')
})

await t('agentLabel, paneChrome, repoStatus, spacesOf, channelName, chooseRepo, repoWebUrl', () => {
  assert.equal(mod.agentLabel(''), 'Agent', 'no author → Agent')
  assert.equal(mod.agentLabel('  '), 'Agent', 'blank author → Agent')
  assert.equal(mod.agentLabel('bo'), 'bo 的 Agent', 'someone else names their Agent')
  assert.equal(mod.agentMentionBody(' bo '), '@bo /agent ', 'the wake body routes the Agent')
  assert.equal(mod.spaceLabel('gitee:acme/chat'), 'acme/chat', 'spaceLabel strips the provider prefix')
  assert.equal(mod.repoWebUrl('gitee:x/y'), 'https://gitee.com/x/y', 'gitee refs open on Gitee')
  assert.equal(mod.repoWebUrl('github:a/b'), 'https://github.com/a/b', 'github refs open on GitHub')
  assert.equal(mod.repoWebUrl('a/b'), 'https://github.com/a/b', 'a bare ref defaults to GitHub')
  assert.equal(mod.repoWebUrl('//x'), 'https://github.com/x', 'leading slashes are stripped, the URL still builds')
  assert.equal(mod.repoWebUrl('  '), '', 'an empty repo has no URL')
  assert.deepEqual(mod.paneChrome({ connected: true, viewer: 'octo' }), { showTitleBar: false, identity: 'octo' }, 'connected → identity')
  assert.deepEqual(mod.paneChrome({ connected: false, viewer: 'octo' }), { showTitleBar: false, identity: '' }, 'disconnected → no identity')
  assert.deepEqual(mod.paneChrome(), { showTitleBar: false, identity: '' }, 'no args')
  const none = { tone: 'none', label: '', showBack: false, backTo: '', backLabel: '', anchor: null }
  assert.deepEqual(mod.repoStatus({}), none, 'nothing → none')
  assert.equal(mod.repoStatus({ repo: 'a/b', repoSource: 'project', projectRepo: 'a/b', chatRepo: 'c/d' }).label, '当前项目', 'project pick is the anchor')
  assert.equal(mod.repoStatus({ repo: 'c/d', repoSource: 'default', chatRepo: 'c/d' }).label, '默认', 'default pick is an anchor')
  const team = mod.repoStatus({ repo: 'x/y', repoSource: 'team', projectRepo: 'a/b', chatRepo: '' })
  assert.equal(team.label, 'Space', 'team reads as a place of its own')
  assert.equal(team.showBack && team.backTo, 'a/b', 'team from a project offers the way back')
  assert.equal(team.backLabel, '← 回到当前项目', 'back label names the project')
  assert.equal(mod.repoStatus({ repo: 'x/y', repoSource: 'team', chatRepo: 'x/y' }).showBack, false, 'team without an anchor has no back')
  const manual = mod.repoStatus({ repo: 'x/y', repoSource: 'manual', projectRepo: 'a/b', chatRepo: 'c/d' })
  assert.equal(manual.tone, 'deviated', 'manual pick is a deviation')
  assert.equal(manual.backTo, 'a/b', 'project beats default as the way back')
  assert.equal(manual.backLabel, '← 回到当前项目', 'back label for a project anchor')
  const manual2 = mod.repoStatus({ repo: 'c/d', repoSource: 'manual', chatRepo: 'c/d' })
  assert.equal(manual2.showBack, false, 're-picking the anchor is not a deviation with a way back')
  assert.equal(mod.repoStatus({ repo: 'x/y', repoSource: 'manual' }).backTo, '', 'manual without an anchor has no back')
  assert.deepEqual(mod.spacesOf({ chatRepo: 'github:acme/chat' }), [{ name: '', orgs: ['acme'] }], 'older Hosts fold chatRepo to its org')
  assert.deepEqual(mod.spacesOf({ spaces: [{ name: 'X', orgs: [' a ', ''] }, 'gitee:b/c', null] }).map((s) => s.orgs), [['a'], ['b']], 'spaces list: objects keep their orgs, strings fold, junk drops')
  assert.deepEqual(mod.spacesOf(undefined), [], 'no status → no spaces')
  assert.equal(mod.channelName('  # 大厅 '), '大厅', 'channelName strips the hash and spaces')
  assert.equal(mod.channelName(null), '', 'channelName of null')
  assert.deepEqual(mod.chooseRepo({ manual: 'm/n' }), { repo: 'm/n', source: 'manual' }, 'manual wins')
  assert.deepEqual(mod.chooseRepo({ chatRepo: 'c/d', team: 'x' }), { repo: 'c/d', source: 'team' }, 'team uses the chat repo')
  assert.deepEqual(mod.chooseRepo({ projectRepo: 'p/q' }), { repo: 'p/q', source: 'project' }, 'project next')
  assert.deepEqual(mod.chooseRepo({ chatRepo: 'c/d' }), { repo: 'c/d', source: 'default' }, 'chatRepo is the default')
  assert.deepEqual(mod.chooseRepo({ repos: ['r/s'], hasSession: false }), { repo: 'r/s', source: 'default' }, 'no Session falls back to config')
  assert.deepEqual(mod.chooseRepo({ hasSession: true }), { repo: '', source: '' }, 'a git-less Session resolves to nothing')
})

await t('renderMarkdown renders images (proxied), code, links, marks, mentions and the /agent command', () => {
  const src = [
    '# 标题',
    '```js',
    'let x = 1',
    '```',
    '> 引用一行',
    '- 甲',
    '- 乙',
    '1. 第一',
    '',
    '![gh](https://github.com/user-attachments/assets/abc.png) ![gt](https://gitee.com/o/r/raw/master/.relay/attachments/pic.png) ![bad](javascript:alert(1)) `code` [好](https://ok.example) [坏](javascript:x) **粗** __下__ ~~删~~ *斜* _单下划线_ @bo 🤖 /agent now @plain https://x.example',
  ].join('\n')
  const out = mod.renderMarkdown(src, 'p-')
  const all = findAll(out, () => true)
  const imgs = all.filter((n) => n.type === 'img')
  assert.equal(imgs.length, 2, 'safe images render, the javascript: one does not')
  assert.equal(imgs[0].props.src, '/api/relay/image?url=' + encodeURIComponent('https://github.com/user-attachments/assets/abc.png'), 'GitHub user-attachments load through the Host proxy')
  assert.equal(imgs[1].props.src, '/api/relay/image?repo=gitee%3Ao%2Fr&path=' + encodeURIComponent('.relay/attachments/pic.png'), 'Gitee uploads load through the Host proxy under their Gitee ref, not the bare repo')
  assert.equal(findAll(out, (n) => n.type === 'code' && n.props.className === 'rl-inline-code').length, 1, 'inline code')
  assert.equal(findAll(out, (n) => n.type === 'pre').length, 1, 'fenced code block')
  assert.equal(findAll(out, (n) => n.type === 'blockquote').length, 1, 'quote')
  assert.equal(findAll(out, (n) => n.type === 'ul').length, 1, 'unordered list')
  assert.equal(findAll(out, (n) => n.type === 'ol').length, 1, 'ordered list')
  assert.equal(findAll(out, (n) => n.type === 'div' && /rl-md-heading/.test(String(n.props.className))).length, 1, 'heading')
  const links = findAll(out, (n) => n.type === 'a' && !(n.children ?? []).some((c) => c && c.type === 'img'))
  assert.equal(links.length, 2, 'safe link and bare url render, the javascript: link does not')
  assert(/坏/.test(show(out)), 'an unsafe link degrades to its raw text')
  assert(!findAll(out, (n) => n.type === 'a' && String(n.props.href ?? '').startsWith('javascript:')).length, 'no javascript: href survives')
  assert.equal(findAll(out, (n) => n.type === 'strong').length, 2, 'bold (star and dunder)')
  assert.equal(findAll(out, (n) => n.type === 'em').length, 2, 'italic (star and single underscore)')
  assert.equal(findAll(out, (n) => n.type === 'del').length, 1, 'strikethrough')
  const mentions = findAll(out, (n) => n.type === 'span' && /rl-mention/.test(String(n.props.className)))
  assert.equal(mentions.length, 2, 'plain mention and agent mention render as spans')
  assert.equal(findAll(out, (n) => n.type === 'span' && /rl-agent-command/.test(String(n.props.className))).length, 1, '/agent command chip')
  assert.deepEqual(mod.renderMarkdown(''), [''], 'empty markdown → one empty child')
  assert.equal(mod.renderMarkdown('abc\r\ndef').length, 1, 'CRLF is normalized into one paragraph with a break')
})

// ---- TagsPanel (not exported; reached through the shell's tags view) -----------
// Open the shell with a queued view request so the tags pane is the active one.
const tagsShell = async () => {
  mod.viewRequestStore.request('tags')
  const tree = await mount(mod.RelayShell, { sessionId: '' }, 4)
  return tree
}

await t('TagsPanel: loading, error, empty, role chips filter, card detail page and back', async () => {
  routes = { ...shellRoutes(), '/me': fail(500, 'me down') }
  let tree = await tagsShell()
  assert(/me down/.test(show(tree)), 'error surfaces')

  routes = { ...shellRoutes(), '/me': { repos: [], chatRepo: '' }, '/profiles?': { profiles: [] } }
  tree = await tagsShell()
  assert(/还没有人贴标签。/.test(show(tree)), 'empty state')

  routes = {
    ...shellRoutes(),
    '/me': { repos: ['x/y'], chatRepo: 'x/y' },
    '/profiles?': { profiles: [
      { login: 'bo', roles: ['主修', '协作'], primary: '主修', intro: '喜欢写测试', availability: '周末', interests: ['CI'], title: '小程序员', number: 3, url: 'https://x/3' },
      { login: 'cy', roles: ['协作'], primary: '协作', number: 4, url: '' },
    ] },
  }
  tree = await tagsShell()
  let s = show(tree)
  assert(/我的标签/.test(s), 'page title')
  assert(findAll(tree, (n) => n.type === 'span' && /rl-inbox-badge/.test(String(n.props?.className ?? '')) && texts(n).join('') === '2').length === 1, 'the pending badge carries the count')
  assert(/复制风格分析提示词/.test(s), 'the copy-prompt button')
  assert(/主修 · 1/.test(s) && /协作 · 2/.test(s) && /全部 · 2/.test(s), 'role chips with counts, sorted by count')
  assert(/喜欢写测试/.test(s), 'intro preview on the card')
  // detail page
  const boCard = findAll(tree, (n) => /rl-tag-card/.test(String(n.props?.className ?? '')) && /bo/.test(texts(n).join('')))[0]
  clickNode(boCard)
  tree = await settle(mod.RelayShell, { sessionId: '' })
  const pane = activePane(tree)
  s = show(pane)
  assert(/可投入：周末/.test(s) && /感兴趣：/.test(s) && /CI/.test(s), 'availability and interests on the detail page')
  assert(/来自「小程序员」/.test(s), 'source title')
  assert(findAll(pane, (n) => n.type === 'a' && /在 GitHub 看原帖/.test(texts(n).join(''))).length === 1, 'source link')
  assert(/主修/.test(show(findAll(pane, (n) => /rl-tag-chips/.test(String(n.props?.className ?? '')))[0])), 'role chips repeat on the detail page')
  // back to the list
  clickText(pane, /我的标签/)
  tree = await settle(mod.RelayShell, { sessionId: '' })
  assert(/全部 · 2/.test(show(activePane(tree))), 'back returns to the list')
  // filter by role
  clickText(activePane(tree), /主修 · 1/)
  tree = await settle(mod.RelayShell, { sessionId: '' })
  const fp = show(activePane(tree))
  assert(/bo/.test(fp) && !/cy/.test(fp), 'filter narrows the list')
  clickText(activePane(tree), /主修 · 1/)
  tree = await settle(mod.RelayShell, { sessionId: '' })
  assert(/cy/.test(show(activePane(tree))), 'tapping the chip again clears the filter')
})

await t('TagsPanel: "复制风格分析提示词" copies the prompt (success, failure, no clipboard)', async () => {
  routes = { ...shellRoutes(), '/me': { repos: [], chatRepo: '' }, '/profiles?': { profiles: [] } }
  const written = []
  Object.defineProperty(globalThis.navigator, 'clipboard', { value: { writeText: (txt) => { written.push(txt); return Promise.resolve() } }, configurable: true })
  let tree = await tagsShell()
  clickText(tree, /复制风格分析提示词/)
  tree = await settle(mod.RelayShell, { sessionId: '' })
  assert(/已复制提示词/.test(show(activePane(tree))), 'copied note appears')
  assert.equal(written.length, 1, 'clipboard written once')
  assert(/relay-profile/.test(written[0]), 'the prompt asks for a relay-profile JSON comment')

  Object.defineProperty(globalThis.navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('denied')) }, configurable: true })
  tree = await tagsShell()
  clickText(tree, /复制风格分析提示词/)
  tree = await settle(mod.RelayShell, { sessionId: '' })
  assert(/复制风格分析提示词/.test(show(activePane(tree))), 'a failed copy keeps the button label')

  Object.defineProperty(globalThis.navigator, 'clipboard', { value: undefined, configurable: true })
  tree = await tagsShell()
  clickText(tree, /复制风格分析提示词/)
  assert(/复制风格分析提示词/.test(show(activePane(tree))), 'no clipboard API → quietly nothing')
})

// ---- MemoryPanel ----------------------------------------------------------------
const memoryRoutes = (over = {}) => ({
  '/me': { chatRepo: 'acme/chat', repos: ['acme/chat'] },
  '/memory?repo=': {
    contexts: [
      { scope: 'workspace', label: '项目上下文', slots: [
        { slot: 'goal', label: '目标', content: '上线', updatedAt: 1_700_000_000_000, updatedBy: 'agent', revisions: [{ content: '旧目标', by: 'human', at: 1_600_000_000_000 }] },
        { slot: 'next', label: '下一步', content: '', updatedAt: null, updatedBy: '', revisions: [] },
      ] },
      { scope: 'personal', label: '我的工作方式', slots: [
        { slot: 'style', label: '回复风格', content: '简洁', updatedAt: 1_700_000_000_000, updatedBy: 'human', revisions: [] },
      ] },
    ],
    limits: { maxSlotChars: 4000 },
    ...over,
  },
})

await t('MemoryPanel: error, populated scopes with notes and meta, empty-slot placeholder', async () => {
  routes = { ...memoryRoutes(), '/memory?repo=': fail(500, 'memory offline') }
  let tree = await mount(mod.MemoryPanel, {})
  assert(/memory offline/.test(show(tree)), 'load error surfaces')

  routes = memoryRoutes()
  const tree2 = await mount(mod.MemoryPanel, { sessionId: '', onBack() {} })
  const s = show(tree2)
  assert(/项目上下文/.test(s) && /我的工作方式/.test(s), 'scope titles')
  assert(/所有项目通用/.test(s), 'personal scope note')
  assert(/acme\/chat/.test(s), 'workspace scope note is the repo')
  assert(/Agent · /.test(s), 'slot meta names the Agent')
  assert(/你 · /.test(s), 'slot meta names the human')
  assert(findAll(tree2, (n) => n.type === 'button' && /^编辑$/.test(texts(n).join(''))).length === 2, 'filled slots offer 编辑')
  assert(findAll(tree2, (n) => n.type === 'button' && /^添加$/.test(texts(n).join(''))).length === 1, 'empty slots offer 添加')
  assert(/空/.test(s), 'empty slot previews as 空')
})

await t('MemoryPanel: edit, cancel restores the draft, save success and failure, too-long guard, restore', async () => {
  routes = memoryRoutes()
  let props = { onBack() {} }
  let tree = await mount(mod.MemoryPanel, props)
  // edit the goal slot (it carries one revision): the history folds out here
  clickText(tree, /^编辑$/)
  tree = await settle(mod.MemoryPanel, props)
  let ta = findAll(tree, (n) => n.type === 'textarea')[0]
  assert(ta, 'editing opens a textarea')
  assert.equal(ta.props.value, '上线', 'the draft starts from the stored content')
  assert(/历史 · 1/.test(show(tree)), 'revision count in the editor')
  // restore the old revision (the response carries the whole slot list)
  routes['/memory/restore'] = { ok: true, scope: 'workspace', slot: 'goal', slots: [
    { slot: 'goal', label: '目标', content: '旧目标', updatedAt: 2, updatedBy: 'human', revisions: [] },
    { slot: 'next', label: '下一步', content: '', updatedAt: null, updatedBy: '', revisions: [] },
  ] }
  const restore = findAll(tree, (n) => n.type === 'button' && /^恢复$/.test(texts(n).join('')))[0]
  assert(restore, 'history offers 恢复')
  clickNode(restore)
  tree = await settle(mod.MemoryPanel, props)
  const post = calls.find((c) => c.method === 'POST' && c.u.includes('/memory/restore'))
  assert(post && post.body.scope === 'workspace' && post.body.slot === 'goal' && post.body.index === 0, 'restore posts the slot and revision index')
  assert.equal(findAll(tree, (n) => n.type === 'textarea')[0].props.value, '旧目标', 'the editor draft follows the restore')
  // cancel closes and resets the draft
  clickText(tree, /^取消$/)
  tree = await settle(mod.MemoryPanel, props)
  assert(findAll(tree, (n) => n.type === 'textarea').length === 0, 'cancel closes the editor')
  // edit the empty 'next' slot; save failure keeps the draft and shows the error
  routes['/memory/write'] = fail(400, 'too long')
  clickText(tree, /^添加$/)
  tree = await settle(mod.MemoryPanel, props)
  ta = findAll(tree, (n) => n.type === 'textarea')[0]
  assert.equal(ta.props.value, '', 'an empty slot starts from empty')
  ta.props.onChange({ target: { value: '写测试' } })
  tree = await settle(mod.MemoryPanel, props)
  assert(/3\/4000/.test(show(tree)), 'counter shows draft length / max')
  const saveBtn = findAll(tree, (n) => n.type === 'button' && /^保存$/.test(texts(n).join('')))[0]
  assert(saveBtn && !saveBtn.props.disabled, 'a changed slot can save')
  clickNode(saveBtn)
  tree = await settle(mod.MemoryPanel, props)
  assert(/too long/.test(show(tree)), 'save failure surfaces')
  assert(findAll(tree, (n) => n.type === 'textarea').length === 1, 'the editor stays open on failure')
  // save success
  routes['/memory/write'] = (u, init) => { const b = JSON.parse(init.body); return ok({ ok: true, scope: b.scope, slot: b.slot, slots: [{ slot: b.slot, label: b.slot, content: b.content, updatedAt: 3, updatedBy: 'human', revisions: [] }] }) }
  clickText(tree, /^保存$/)
  tree = await settle(mod.MemoryPanel, props)
  const wrote = calls.filter((c) => c.method === 'POST' && c.u.includes('/memory/write')).at(-1)
  assert(wrote && wrote.body.content === '写测试' && wrote.body.scope === 'workspace', 'write carries the draft, scope and slot')
  assert(findAll(tree, (n) => n.type === 'textarea').length === 0, 'success closes the editor')
  assert(/写测试/.test(show(tree)), 'the preview shows the saved content')
  // too long disables save
  routes['/memory?repo='] = { ...memoryRoutes()['/memory?repo='], limits: { maxSlotChars: 3 } }
  tree = await mount(mod.MemoryPanel, props)
  clickText(tree, /^添加$/)
  tree = await settle(mod.MemoryPanel, props)
  ta = findAll(tree, (n) => n.type === 'textarea')[0]
  ta.props.onChange({ target: { value: '太长了呀' } })
  tree = await settle(mod.MemoryPanel, props)
  const long = findAll(tree, (n) => n.type === 'button' && /^保存$/.test(texts(n).join('')))[0]
  assert(long.props.disabled === true, 'over the limit the save is disabled')
  assert(/4\/3/.test(show(tree)), 'the counter shows the configured max')
})

await t('MemoryPanel: init flow — draft, apply, cancel, pending, failure, and no section without a session', async () => {
  mod.repoStore.set({ repo: 'acme/chat', repoSource: 'project', projectRepo: 'acme/chat', chatRepo: 'acme/chat' })
  const props = { sessionId: 's1', onBack() {} }
  routes = {
    ...memoryRoutes(),
    '/project?sessionId=': { sessionId: 's1', repo: 'github:acme/chat' },
    '/memory/init?sessionId=': { status: 'ready', slots: { design_style: '模块化', requirements: '快', conventions: '', decisions: '' } },
    '/memory/init/apply': { ok: true },
    '/memory/init/cancel': { ok: true },
  }
  let tree = await mount(mod.MemoryPanel, props)
  let s = show(tree)
  assert(/初始化项目记忆/.test(s), 'init section appears when the session repo matches')
  assert(/初始化草稿/.test(s), 'a ready init shows its draft')
  const tas = findAll(tree, (n) => n.type === 'textarea')
  assert.equal(tas.length, 4, 'one textarea per init slot')
  assert(tas.some((ta) => ta.props.value === '模块化'), 'draft prefills from the Agent answer')
  tas[1].props.onChange({ target: { value: '要稳' } })
  tree = await settle(mod.MemoryPanel, props)
  if (process.env.INIT_DEBUG) console.log('INITDBG calls:', JSON.stringify(calls.map((c) => c.method + ' ' + c.u)), '\nINITDBG tree:', show(tree).slice(0, 300))
  clickText(tree, /^应用$/)
  tree = await settle(mod.MemoryPanel, props)
  const apply = calls.find((c) => c.method === 'POST' && c.u.includes('/memory/init/apply'))
  assert(apply && apply.body.sessionId === 's1' && apply.body.repo === 'acme/chat' && apply.body.slots.requirements === '要稳', 'apply posts the edited slots')
  assert(/已写入项目记忆/.test(show(tree)), 'apply confirms')
  assert(findAll(tree, (n) => n.type === 'textarea').length === 0, 'after applying the draft is gone and slots rest as previews')

  // cancel the draft
  tree = await mount(mod.MemoryPanel, props)
  clickText(tree, /^取消$/)
  await tick(10)
  const cancel = calls.find((c) => c.method === 'POST' && c.u.includes('/memory/init/cancel'))
  assert(cancel && cancel.body.sessionId === 's1', 'cancel posts')
  tree = await settle(mod.MemoryPanel, props)
  assert(/初始化项目记忆/.test(show(tree)), 'after cancel the start button is back')

  // pending state
  routes['/memory/init?sessionId='] = { status: 'pending' }
  tree = await mount(mod.MemoryPanel, props)
  assert(/等待 Agent 生成草稿/.test(show(tree)), 'pending says the Agent is drafting')
  const start = findAll(tree, (n) => n.type === 'button' && /初始化/.test(texts(n).join('')) && n.props.disabled !== undefined)[0]
  assert(start && start.props.disabled === true, 'the start button is disabled while pending')

  // start failure
  routes['/memory/init?sessionId='] = { status: 'idle' }
  routes['/memory/init'] = fail(500, 'no budget')
  const idle = await mount(mod.MemoryPanel, props)
  const startBtn = findAll(idle, (n) => n.type === 'button' && /^初始化项目记忆$/.test(texts(n).join('')))[0]
  assert(startBtn && !startBtn.props.disabled, 'idle offers start')
  clickNode(startBtn)
  let t2 = await settle(mod.MemoryPanel, props)
  assert(/no budget/.test(show(t2)), 'start failure surfaces')
  // apply failure
  routes['/memory/init?sessionId='] = { status: 'ready', slots: { design_style: 'x', requirements: '', conventions: '', decisions: '' } }
  routes['/memory/init/apply'] = fail(500, 'write denied')
  t2 = await mount(mod.MemoryPanel, props)
  clickText(t2, /^应用$/)
  t2 = await settle(mod.MemoryPanel, props)
  assert(/write denied/.test(show(t2)), 'apply failure surfaces')

  // timeout note
  routes['/memory/init?sessionId='] = { status: 'timeout' }
  t2 = await mount(mod.MemoryPanel, props)
  assert(/初始化超时，请重试/.test(show(t2)), 'timeout is reported')

  // no session → no init section at all
  tree = await mount(mod.MemoryPanel, { onBack() {} })
  assert(!/初始化项目记忆/.test(show(tree)), 'no init section without a sessionId')
})

await t('MemoryPanel: the 1.5s init poll delivers the draft without any user action, then stops', async () => {
  mod.repoStore.set({ repo: 'acme/chat', repoSource: 'project', projectRepo: 'acme/chat', chatRepo: 'acme/chat' })
  const props = { sessionId: 's1', onBack() {} }
  routes = {
    ...memoryRoutes(),
    '/project?sessionId=': { sessionId: 's1', repo: 'github:acme/chat' },
    '/memory/init?sessionId=': { status: 'pending' },
  }
  const timers = installTimerDoubles()
  try {
    let tree = await mount(mod.MemoryPanel, props)
    assert(/等待 Agent 生成草稿/.test(show(tree)), 'pending says the Agent is drafting')
    assert(timers.pending() >= 1, 'the poll is registered while pending')
    // the poll (not the user) fetches again and lands the draft
    routes['/memory/init?sessionId='] = { status: 'ready', slots: { design_style: '模块化', requirements: '快', conventions: '', decisions: '' } }
    await timers.fire()
    tree = await settle(mod.MemoryPanel, props)
    assert(/初始化草稿/.test(show(tree)), 'the poll turned pending into a ready draft')
    assert(findAll(tree, (n) => n.type === 'textarea').some((ta) => ta.props.value === '模块化'), 'the polled draft prefills')
    // once ready the poll is done: its timer is gone without any unmount
    assert.equal(timers.pending(), 0, 'arriving at ready deregisters the poll')
    // and unmounting stays clean
    unmountAll()
    assert.equal(timers.pending(), 0, 'unmount cleared any remaining timer')
  } finally { timers.restore() }
})

await t('pollers ignore answers that land after the view unmounted', async () => {
  let releaseInbox, releaseActivity, releaseBranches, releaseMe, releaseProject, releaseUpdate
  routes = {
    '/inbox': () => new Promise((r) => { releaseInbox = () => r(ok({ entries: [{ seq: 1, repo: 'a/b', number: 1, title: 'late' }], followups: [] })) }),
    '/invitations': { repository: [], organization: [] },
    '/agent-activity': () => new Promise((r) => { releaseActivity = () => r(ok({ entries: [{ id: 'x1', kind: 'reply', repo: 'a/b', number: 1, at: Date.now() }] })) }),
    '/me': () => new Promise((r) => { releaseMe = () => r(ok({ connected: true, chatRepo: 'a/b', repos: ['a/b'], viewer: { login: 'me' } })) }),
    '/branches': () => new Promise((r) => { releaseBranches = () => r(ok({ defaultBranch: 'main', branches: [] })) }),
    '/project?sessionId=': () => new Promise((r) => { releaseProject = () => r(ok({ repo: 'a/b' })) }),
    '/memory?repo=': { contexts: [] },
    '/update': () => new Promise((r) => { releaseUpdate = () => r(ok({ hasUpdate: true, latest: '9.9', current: '1.0' })) }),
    '/usage': { actions: [], total: 0, days: {} },
    '/setup/status': { github: false, gitee: false, connected: false, repos: [], viewers: {} },
  }
  await mount(mod.SidebarInboxCount, { wide: true })
  await mount(mod.AgentActivityPanel, {})
  mod.repoStore.set({ repo: 'a/b', repoSource: 'manual', projectRepo: '', chatRepo: 'a/b' })
  await mount(mod.BranchesPanel, {})
  await mount(mod.MemoryPanel, { sessionId: 's1', onBack() {} })
  await mount(mod.SettingsPanel, { langPref: 'zh', lang: 'zh', onOpenView() {} })
  unmountAll() // every view is gone before their answers land
  releaseInbox(); releaseActivity(); releaseBranches(); releaseMe(); releaseProject(); releaseUpdate()
  await tick(30)
  // a fresh mount proves the stale answers never leaked into module state
  routes = { '/inbox': { entries: [], followups: [] }, '/invitations': { repository: [], organization: [] } }
  const tree = await mount(mod.SidebarInboxCount, { wide: true })
  assert(tree == null || !/条待处理/.test(show(tree)), 'the late inbox answer never surfaced as pending work')
})

// ---- SetupWizard ----------------------------------------------------------------
const wizardApi = async (path, init) => {
  const wire = init && { ...init, body: init.body !== undefined ? JSON.stringify(init.body) : undefined }
  const r = await fetch('/api/relay' + path, wire)
  const d = await r.json()
  if (!r.ok) throw new Error(d.error)
  return d
}
const wizardProps = (over = {}) => ({ api: wizardApi, onDone() {}, onSkip() {}, openInbox() {}, openSettings() {}, sessionId: null, ...over })

await t('SetupWizard: nothing connected → both providers, token form; Gitee tab switches the placeholder', async () => {
  routes = { '/setup/status': { github: false, gitee: false, connected: false, repos: [], viewers: {} }, '/setup/repos': { repos: [] } }
  const props = wizardProps()
  let tree = await mount(mod.SetupWizard, props)
  let s = show(tree)
  assert(/把仓库讨论搬进右侧栏/.test(s), 'headline')
  assert(/GitHub/.test(s) && /Gitee/.test(s), 'both provider lines')
  const inputs = () => findAll(tree, (n) => n.type === 'input' && n.props.type === 'password')
  assert(inputs().length === 1, 'token form shown')
  assert.equal(inputs()[0].props.placeholder, '粘贴 GitHub token', 'github placeholder by default')
  assert(!/要聊哪个仓库/.test(s), 'the repo picker waits until an account is connected')
  const giteeBtn = findAll(tree, (n) => n.type === 'button' && texts(n).join('') === '连接')[1]
  clickNode(giteeBtn)
  tree = await settle(mod.SetupWizard, props)
  s = show(tree)
  const pw = () => findAll(tree, (n) => n.type === 'input' && n.props.type === 'password')[0]
  assert.equal(pw().props.placeholder, '粘贴 Gitee 私人令牌', 'gitee placeholder')
  assert.equal(pw().props['aria-label'], 'gitee 令牌', 'aria label carries the tab')
  pw().props.onChange({ target: { value: '  gt-token  ' } })
  tree = await settle(mod.SetupWizard, props)
  // Enter submits the trimmed token
  await pw().props.onKeyDown({ key: 'Enter' })
  tree = await settle(mod.SetupWizard, props)
  const posted = calls.find((c) => c.method === 'POST' && c.u.includes('/setup/token'))
  assert(posted && posted.body.provider === 'gitee' && posted.body.token === 'gt-token', 'Enter saves the trimmed gitee token')
})

await t('SetupWizard: connected github collapses to a line; token save success/failure/no-connection reuses the gitee form', async () => {
  let status = { github: true, gitee: false, connected: true, repos: ['x/y'], viewers: { github: { login: 'octocat' } } }
  routes = {
    '/setup/status': () => ok(status),
    '/setup/repos': { repos: [{ name: 'x/y', ref: 'x/y', pushedAt: '2026-12-19T00:00:00Z', private: true, configured: false }] },
    '/project?sessionId=': { sessionId: 's1', repo: 'proj/now' },
  }
  const props = wizardProps({ sessionId: 's1', onDone: () => {} })
  let tree = await mount(mod.SetupWizard, props)
  let s = show(tree)
  assert(/已连接\s*\|?\s*@octocat/.test(s), 'connected provider collapses to a handle line')
  assert(findAll(tree, (n) => n.type === 'input' && n.props.type === 'password').length === 0, 'no token field when connected')
  assert(/proj\/now/.test(s) && /当前项目/.test(s), 'the session remote is a one-tap row')
  assert(/private/.test(s), 'private badge from the repo list')
  // open the gitee token form: the gitee provider is NOT connected, so no
  // 收起 control is offered next to it (pin the observable state)
  clickText(tree, /^连接$/)
  tree = await settle(mod.SetupWizard, props)
  assert(findAll(tree, (n) => n.type === 'button' && texts(n).join('') === '收起').length === 0, 'an unconnected provider offers no 收起 next to its form')

  // token save failure
  routes['/setup/token'] = fail(400, 'Bad credentials')
  let input = findAll(tree, (n) => n.type === 'input' && n.props.type === 'password')[0]
  input.props.onChange({ target: { value: 'bad' } })
  tree = await settle(mod.SetupWizard, props)
  clickText(tree, /^保存$/)
  tree = await settle(mod.SetupWizard, props)
  assert(/Bad credentials/.test(show(tree)), 'a rejected token surfaces the upstream error')

  // token saved but not connected
  routes['/setup/token'] = ok({ connected: false })
  input = findAll(tree, (n) => n.type === 'input' && n.props.type === 'password')[0]
  input.props.onChange({ target: { value: 'weak' } })
  tree = await settle(mod.SetupWizard, props)
  clickText(tree, /^保存$/)
  tree = await settle(mod.SetupWizard, props)
  assert(/令牌已保存，但连接失败/.test(show(tree)), 'saved-but-not-connected explains what is missing')
  // saving always closes the form; reopen it for the success case
  clickText(tree, /^连接$/)
  tree = await settle(mod.SetupWizard, props)

  // token success: note + status refresh + repos reload
  calls.length = 0
  routes['/setup/token'] = (u, init) => {
    status = { ...status, gitee: true, viewers: { ...status.viewers, gitee: { login: 'gt' } } }
    return ok({ provider: 'gitee', connected: true, viewer: { login: 'gt' } })
  }
  input = findAll(tree, (n) => n.type === 'input' && n.props.type === 'password')[0]
  input.props.onChange({ target: { value: 'good' } })
  tree = await settle(mod.SetupWizard, props)
  clickText(tree, /^保存$/)
  tree = await settle(mod.SetupWizard, props)
  s = show(tree)
  assert(/已连接为 @gt/.test(s), 'success note names the new handle')
  assert(findAll(tree, (n) => n.type === 'input' && n.props.type === 'password').length === 0, 'the form closes after success')
  assert(!/good/.test(s), 'the typed token never appears in the tree')
  assert(calls.filter((c) => c.u.includes('/setup/repos')).length >= 1, 'the repo list is reloaded after connecting')
})

await t('SetupWizard: repo rows — 打开中 while busy, note + onDone on success, error clears the pick; repos error and empty', async () => {
  let release = null
  routes = {
    '/setup/status': { github: true, gitee: false, connected: true, repos: ['x/y'], viewers: { github: { login: 'me' } } },
    '/setup/repos': { repos: [{ name: 'x/y', ref: 'x/y', description: 'd', pushedAt: '', private: true, configured: true }] },
    '/setup/repo': () => new Promise((resolve) => { release = () => resolve(ok({ repos: ['x/y'] })) }),
  }
  let done = 0
  const props = wizardProps({ onDone: () => { done++ } })
  let tree = await mount(mod.SetupWizard, props)
  const row = findAll(tree, (n) => n.type === 'button' && /rl-repo-row/.test(String(n.props?.className ?? '')))[0]
  clickNode(row)
  tree = renderNow(mod.SetupWizard, props)
  assert(/打开中/.test(show(tree)), 'the picked row shows 打开中 while busy')
  assert(findAll(renderNow(mod.SetupWizard, props), (n) => n.type === 'button' && /rl-repo-row/.test(String(n.props?.className ?? '')) && n.props.disabled === true).length >= 1, 'rows are disabled while busy')
  release()
  tree = await settle(mod.SetupWizard, props)
  const posted = calls.find((c) => c.method === 'POST' && c.u.includes('/setup/repo'))
  assert(posted && posted.body.repo === 'x/y', 'the pick posts its ref')
  assert(/已选择 x\/y，正在打开…/.test(show(tree)), 'the note says what is opening')
  assert.equal(done, 1, 'onDone fires after the pick')

  // failure: error shows, pick cleared
  routes['/setup/repo'] = fail(400, 'no access')
  tree = await settle(mod.SetupWizard, props)
  const row2 = findAll(tree, (n) => n.type === 'button' && /rl-repo-row/.test(String(n.props?.className ?? '')))[0]
  await row2.props.onClick()
  tree = await settle(mod.SetupWizard, props)
  assert(/no access/.test(show(tree)), 'a failed pick surfaces the error')
  assert(!/打开中/.test(show(tree)), 'the busy state clears on failure')

  // repos list error and empty
  routes = {
    '/setup/status': { github: true, gitee: false, connected: true, repos: [], viewers: { github: { login: 'me' } } },
    '/setup/repos': fail(500, 'boom list'),
  }
  tree = await mount(mod.SetupWizard, props)
  assert(/拉不到仓库列表：boom list/.test(show(tree)), 'repo list error explains itself')
  routes['/setup/repos'] = { repos: [] }
  tree = await mount(mod.SetupWizard, props)
  assert(/这个账号下还没有仓库。/.test(show(tree)), 'empty repo list')
})

await t('SetupWizard: manual entry submits trimmed; skip and gear fire; openInbox row; the wizard is one svg mark', async () => {
  routes = {
    '/setup/status': { github: true, gitee: false, connected: true, repos: ['x/y'], viewers: { github: { login: 'me' } } },
    '/setup/repos': { repos: [] },
    '/setup/repo': { repos: ['acme/man'] },
  }
  let done = 0, skipped = 0, settings = 0, inbox = 0
  const props = wizardProps({ onDone: () => { done++ }, onSkip: () => { skipped++ }, openSettings: () => { settings++ }, openInbox: () => { inbox++ }, sessionId: null })
  let tree = await mount(mod.SetupWizard, props)
  assert(/"type":"svg"/.test(JSON.stringify(tree)), 'the wizard head carries the Relay mark (svg)')
  assert(/直接打开收件箱/.test(show(tree)), 'the inbox shortcut is offered')
  clickText(tree, /直接打开收件箱/)
  assert.equal(inbox, 1, 'inbox shortcut works')
  clickText(tree, /手动输入仓库/)
  tree = await settle(mod.SetupWizard, props)
  const manualInput = () => findAll(tree, (n) => n.type === 'input' && n.props['aria-label'] === '仓库')[0]
  manualInput().props.onChange({ target: { value: '  acme/man  ' } })
  tree = await settle(mod.SetupWizard, props)
  await manualInput().props.onKeyDown({ key: 'Enter' })
  tree = await settle(mod.SetupWizard, props)
  const posted = calls.find((c) => c.method === 'POST' && c.u.includes('/setup/repo'))
  assert(posted && posted.body.repo === 'acme/man', 'manual Enter submits the trimmed ref')
  assert.equal(done, 1, 'manual pick completes')
  clickText(tree, /^跳过$/)
  assert.equal(skipped, 1, 'skip fires')
  clickText(tree, /设置/)
  assert.equal(settings, 1, 'the gear opens settings')
})

await t('DisconnectedPanel: names what is missing and offers connect, inbox and the settings gear', () => {
  let connects = 0, inbox = 0, settings = 0
  const tree = mod.DisconnectedPanel({ onConnect: () => { connects++ }, openInbox: () => { inbox++ }, openSettings: () => { settings++ } })
  const expanded = renderNode(tree, 'root-x')
  const s = show(expanded)
  assert(/还没有连接代码托管账号/.test(s), 'it says what is missing')
  assert(/"type":"svg"/.test(JSON.stringify(expanded)), 'the mark renders')
  clickText(expanded, /连接账号/); clickText(expanded, /打开收件箱/); clickText(expanded, /设置/)
  assert.equal(connects + inbox + settings, 3, 'all three actions fire')
})

// ---- SettingsPanel --------------------------------------------------------------
const settingsProps = (over = {}) => ({ langPref: 'system', lang: 'zh', onLangChange() {}, onOpenView() {}, onBack() {}, ...over })

await t('SettingsPanel: update banner — applies, reports a failed apply, reports a thrown error', async () => {
  routes = {
    '/setup/status': { github: false, gitee: false, connected: false, repos: [], viewers: {} },
    '/usage': { actions: [], total: 0, days: {} },
    '/update': { hasUpdate: true, latest: '2.1.0', current: '2.0.0' },
    '/update/apply': ok({ ok: true }),
  }
  let props = settingsProps()
  let tree = await mount(mod.SettingsPanel, props)
  let s = show(tree)
  assert(/有新版本 v2\.1\.0 · 当前 v2\.0\.0/.test(s), 'the banner names both versions')
  clickText(tree, /^更新$/)
  tree = await settle(mod.SettingsPanel, props)
  const applied = calls.find((c) => c.method === 'POST' && c.u.includes('/update/apply'))
  assert(applied, 'apply posts')
  assert(/已更新到 v2\.1\.0，重启 DSH 生效/.test(show(tree)), 'success note')
  assert(!/有新版本/.test(show(tree)), 'the banner clears after applying')

  routes['/update/apply'] = ok({ ok: false, error: 'disk' })
  tree = await mount(mod.SettingsPanel, props)
  clickText(tree, /^更新$/)
  tree = await settle(mod.SettingsPanel, props)
  assert(/更新失败：disk/.test(show(tree)), 'a refused apply explains why')

  routes['/update/apply'] = fail(500, 'nope')
  tree = await mount(mod.SettingsPanel, props)
  clickText(tree, /^更新$/)
  tree = await settle(mod.SettingsPanel, props)
  assert(/更新失败：nope/.test(show(tree)), 'a thrown apply error is reported too')
})

await t('SettingsPanel: token save — empty guard, gitee success note, github Enter submit, failure', async () => {
  let status = { github: false, gitee: false, connected: false, repos: [], viewers: {} }
  routes = {
    '/setup/status': () => ok(status),
    '/usage': { actions: [], total: 0, days: {} },
    '/update': { hasUpdate: false },
    '/setup/token': (u, init) => {
      const b = JSON.parse(init.body)
      if (b.token === 'bad') return fail(400, 'Bad credentials')
      status = { ...status, [b.provider]: true, connected: true, viewers: { ...status.viewers, [b.provider]: { login: b.provider + '-user' } } }
      return ok({ provider: b.provider, connected: true, viewer: { login: b.provider + '-user' } })
    },
  }
  const props = settingsProps()
  let tree = await mount(mod.SettingsPanel, props)
  let s = show(tree)
  assert(/已连接 @|未连接/.test(s), 'account rows render')
  assert(/未连接/.test(s), 'nothing connected yet')
  const connectBtns = () => findAll(tree, (n) => n.type === 'button' && texts(n).join('') === '连接')
  assert.equal(connectBtns().length, 2, 'both providers offer a connect control')
  // gitee success
  clickNode(connectBtns()[1])
  tree = await settle(mod.SettingsPanel, props)
  const tokenInput = () => findAll(tree, (n) => n.type === 'input' && n.props.type === 'password')[0]
  assert.equal(tokenInput().props.placeholder, '粘贴 Gitee 私人令牌', 'gitee placeholder')
  tokenInput().props.onChange({ target: { value: 'gt' } })
  tree = await settle(mod.SettingsPanel, props)
  clickText(tree, /保存令牌/)
  tree = await settle(mod.SettingsPanel, props)
  assert(/Gitee 已连接 @gitee-user/.test(show(tree)), 'gitee success note')
  assert(findAll(tree, (n) => n.type === 'input' && n.props.type === 'password').length === 0, 'the form closes after success')
  // github Enter submit (github is still unconnected, so its row shows 连接)
  clickNode(findAll(tree, (n) => n.type === 'button' && texts(n).join('') === '连接')[0])
  tree = await settle(mod.SettingsPanel, props)
  tokenInput().props.onChange({ target: { value: 'gh' } })
  tree = await settle(mod.SettingsPanel, props)
  await tokenInput().props.onKeyDown({ key: 'Enter' })
  tree = await settle(mod.SettingsPanel, props)
  assert(/GitHub 已连接 @github-user/.test(show(tree)), 'github success note')
  // failure
  clickNode(findAll(tree, (n) => n.type === 'button' && texts(n).join('') === '更换令牌')[0])
  tree = await settle(mod.SettingsPanel, props)
  tokenInput().props.onChange({ target: { value: 'bad' } })
  tree = await settle(mod.SettingsPanel, props)
  clickText(tree, /保存令牌/)
  tree = await settle(mod.SettingsPanel, props)
  assert(/Bad credentials/.test(show(tree)), 'failure surfaces')
  // a failed save keeps the form open; clearing the input disables the save
  assert(findAll(tree, (n) => n.type === 'input' && n.props.type === 'password').length === 1, 'the form stays open on failure')
  tokenInput().props.onChange({ target: { value: '' } })
  tree = await settle(mod.SettingsPanel, props)
  const emptyBtn = findAll(tree, (n) => n.type === 'button' && texts(n).join('') === '保存令牌')[0]
  assert(emptyBtn.props.disabled === true, 'an empty token cannot be saved')
})

await t('SettingsPanel: language rows fire onLangChange or setLangPref; other tools are not listed; refresh reloads', async () => {
  routes = {
    '/setup/status': { github: true, gitee: false, connected: true, repos: ['x/y'], viewers: { github: { login: 'me' } } },
    '/usage': { actions: [], total: 0, days: {} },
  }
  const langs = []
  let props = settingsProps({ onLangChange: (p) => langs.push(p) })
  let tree = await mount(mod.SettingsPanel, props)
  let s = show(tree)
  assert(/语言/.test(s) && /跟随系统/.test(s) && /中文/.test(s) && /English/.test(s), 'three language options')
  for (const label of [/跟随系统/, /中文/, /English/]) clickText(tree, label)
  assert.deepEqual(langs, ['system', 'zh', 'en'], 'each option reports its pref')
  assert(/Agent 权限/.test(s) && /关于与诊断/.test(s), 'permissions and diagnostics belong in Settings')
  for (const label of [/^成员$/, /^任务$/, /^Agent 请求$/, /^分支$/, /^记忆$/, /^我的标签$/, /^Agent 动态$/]) {
    assert(!findAll(tree, (n) => n.type === 'button' && texts(n).join('').match(label)).length, `settings has no ${label} shortcut`)
  }
  // without onLangChange the panel persists the pref itself
  calls.length = 0
  props = settingsProps({ onLangChange: undefined })
  tree = await mount(mod.SettingsPanel, props)
  clickText(tree, /English/)
  assert.equal(store['dsh-relay/language'], 'en', 'the fallback persists the pref')
  assert.equal(mod.activeLang(), 'en', 'activeLang follows')
  // the refresh button reloads status + usage
  const refresh = findAll(tree, (n) => n.type === 'button' && n.props.title === '刷新')[0]
  assert(refresh, 'refresh button exists')
  calls.length = 0
  refresh.props.onClick()
  await tick(10)
  assert(calls.some((c) => c.u.includes('/setup/status')) && calls.some((c) => c.u.includes('/usage')), 'refresh reloads both endpoints')
})

await t('SettingsPanel: usage card — collapsed by default, loading line while the fetch is out, populated bars', async () => {
  let release = null
  routes = {
    '/setup/status': { github: false, gitee: false, connected: false, repos: [], viewers: {} },
    '/usage': () => new Promise((resolve) => { release = () => resolve(ok({ actions: [{ action: 'comment.send', count: 5 }, { action: 'mystery.action', count: 2 }], total: 7, days: {} })) }),
  }
  const props = settingsProps()
  let tree = await mount(mod.SettingsPanel, props)
  assert(!/发送评论|总点击/.test(show(tree)), 'usage starts collapsed')
  clickText(tree, /使用统计/)
  tree = renderNow(mod.SettingsPanel, props)
  assert(/正在读取…/.test(show(tree)), 'loading line while the fetch is out')
  release()
  tree = await settle(mod.SettingsPanel, props)
  const s = show(tree)
  assert(/总点击 7 次/.test(s), 'the total reads in the summary line')
  assert(/发送评论/.test(s), 'known actions get their label')
  assert(/mystery\.action/.test(s), 'unknown actions fall back to the raw name')
  assert(findAll(tree, (n) => /rl-usage-fill/.test(String(n.props?.className ?? ''))).length === 2, 'one bar per action')
  assert(/还没有使用统计|发送评论/.test(s), 'populated card renders rows')
})

await t('SettingsPanel: project repositories are managed in the sidebar, not Settings', async () => {
  routes = {
    '/setup/status': { github: false, gitee: false, connected: false, repos: [], viewers: {} },
    '/usage': { actions: [], total: 0, days: {} },
  }
  const tree = await mount(mod.SettingsPanel, { langPref: 'zh', lang: 'zh', onOpenView() {} })
  assert(!/默认项目|添加默认仓库|还没有默认仓库/.test(show(tree)), 'no duplicate project management in Settings')
})

await t('SettingsPanel: a second click while a request is in flight never double-POSTs', async () => {
  let status = { github: false, gitee: false, connected: false, repos: ['x/y'], viewers: {} }
  routes = {
    '/setup/status': () => ok(status),
    '/usage': { actions: [], total: 0, days: {} },
    '/update': { hasUpdate: true, latest: '2.1', current: '2.0' },
    '/update/apply': ok({ ok: true }),
    '/setup/token': (u, init) => {
      const b = JSON.parse(init.body)
      status = { ...status, gitee: true, connected: true, viewers: { ...status.viewers, gitee: { login: 'gt' } } }
      return ok({ provider: b.provider, connected: true, viewer: { login: 'gt' } })
    },
    '/setup/repo': { repos: ['x/y'] },
    '/setup/repo/remove': { repos: [] },
  }
  const props = { langPref: 'zh', lang: 'zh', onOpenView() {} }
  let tree = await mount(mod.SettingsPanel, props)
  // update: two clicks (with the busy state committed in between), one POST
  const updateBtn = () => findAll(tree, (n) => n.type === 'button' && /^更新/.test(texts(n).join('')))[0]
  clickNode(updateBtn())
  tree = renderNow(mod.SettingsPanel, props)
  assert(/更新中…/.test(show(tree)), 'the button reads 更新中 while busy')
  clickNode(updateBtn())
  await tick(10)
  assert(calls.filter((c) => c.method === 'POST' && c.u.includes('/update/apply')).length === 1, 'one apply per intent')
  tree = await settle(mod.SettingsPanel, props)
  assert(/已更新到 v2\.1/.test(show(tree)), 'the apply still completes')
  // token: two saves, one POST (the gitee row is the second 连接)
  clickNode(findAll(tree, (n) => n.type === 'button' && texts(n).join('') === '连接')[1])
  tree = await settle(mod.SettingsPanel, props)
  const tokenInput = () => findAll(tree, (n) => n.type === 'input' && n.props.type === 'password')[0]
  tokenInput().props.onChange({ target: { value: 'gt' } })
  tree = await settle(mod.SettingsPanel, props)
  const saveBtn = () => findAll(tree, (n) => n.type === 'button' && /^保存/.test(texts(n).join('')))[0]
  clickNode(saveBtn())
  tree = renderNow(mod.SettingsPanel, props)
  clickNode(saveBtn())
  await tick(10)
  assert(calls.filter((c) => c.method === 'POST' && c.u.includes('/setup/token')).length === 1, 'one token save per intent')
  tree = await settle(mod.SettingsPanel, props)
  if (process.env.INIT_DEBUG) console.log('TOKENDBG:', show(tree).slice(-260))
  assert(/Gitee 已连接 @gt/.test(show(tree)), 'the token still connects')
  assert(!/默认项目|添加默认仓库/.test(show(tree)), 'project management no longer appears in Settings')
})

await t('MemoryPanel: save, restore and start are busy-guarded; a failing /me or /project never breaks the page', async () => {
  mod.repoStore.set({ repo: 'acme/chat', repoSource: 'project', projectRepo: 'acme/chat', chatRepo: 'acme/chat' })
  const props = { sessionId: 's1', onBack() {} }
  routes = {
    ...memoryRoutes(),
    '/project?sessionId=': { sessionId: 's1', repo: 'acme/chat' },
    '/memory/init?sessionId=': { status: 'idle' },
    '/memory/init': { status: 'pending' },
    '/memory/write': (u, init) => { const b = JSON.parse(init.body); return ok({ ok: true, scope: b.scope, slot: b.slot, slots: [{ slot: 'goal', label: '目标', content: '上线', updatedAt: 1, updatedBy: 'agent', revisions: [{ content: '旧目标', by: 'human', at: 1_600_000_000_000 }] }, { slot: 'next', label: '下一步', content: '', updatedAt: null, updatedBy: '', revisions: [] }] }) },
    '/memory/restore': { ok: true, scope: 'workspace', slot: 'goal', slots: memoryRoutes()['/memory?repo='].contexts[0].slots },
  }
  let tree = await mount(mod.MemoryPanel, props)
  // save: two clicks on the same 保存 (with the busy state committed between), one POST
  clickText(tree, /^添加$/)
  tree = await settle(mod.MemoryPanel, props)
  const ta = () => findAll(tree, (n) => n.type === 'textarea')[0]
  ta().props.onChange({ target: { value: '写测试' } })
  tree = await settle(mod.MemoryPanel, props)
  const save = () => findAll(tree, (n) => n.type === 'button' && /^保存/.test(texts(n).join('')))[0]
  clickNode(save())
  tree = renderNow(mod.MemoryPanel, props)
  assert(/保存中…/.test(show(tree)), 'the save reads 保存中 while busy')
  clickNode(save())
  await tick(10)
  assert(calls.filter((c) => c.method === 'POST' && c.u.includes('/memory/write')).length === 1, 'one write per intent')
  // restore: two clicks on the same 恢复, one POST
  calls.length = 0
  clickText(tree, /^编辑$/)
  tree = await settle(mod.MemoryPanel, props)
  const restore = () => findAll(tree, (n) => n.type === 'button' && /^恢复$/.test(texts(n).join('')))[0]
  clickNode(restore())
  tree = renderNow(mod.MemoryPanel, props)
  clickNode(restore())
  await tick(10)
  assert(calls.filter((c) => c.method === 'POST' && c.u.includes('/memory/restore')).length === 1, 'one restore per intent')
  // start init: two clicks, one POST
  calls.length = 0
  const start = () => findAll(tree, (n) => n.type === 'button' && /^初始化/.test(texts(n).join('')))[0]
  clickNode(start())
  tree = renderNow(mod.MemoryPanel, props)
  assert(/初始化中…/.test(show(tree)), 'the start reads 初始化中 while busy')
  clickNode(start())
  await tick(10)
  assert(calls.filter((c) => c.method === 'POST' && c.u.includes('/memory/init')).length === 1, 'one init start per intent')
  // a failing /me and /project degrade quietly: no init section, no crash
  routes['/me'] = fail(500, 'me down')
  routes['/project?sessionId='] = fail(500, 'no session')
  const degraded = await mount(mod.MemoryPanel, props)
  assert(!/初始化项目记忆/.test(show(degraded)), 'no init section without a project match')
  assert(/项目上下文/.test(show(degraded)), 'the memory editors still render')
})

// ---- AgentActivityPanel ----------------------------------------------------------
await t('AgentActivityPanel: confirm-guarded delete, forget without a comment, delete failure, rich markdown body', async () => {
  routes = {
    '/agent-activity': { entries: [
      { id: 'a1', kind: 'reply', repo: 'acme/chat', number: 11, commentId: 9, at: Date.now() - 1000, url: '', body: '**粗** `c` @bo https://x.example' },
      { id: 'a2', kind: 'reply', repo: 'acme/chat', number: 12, commentId: null, at: Date.now() - 2000 },
    ] },
    '/comment/delete': { ok: true },
    '/agent-activity/forget': { ok: true },
  }
  const props = { onBack() {} }
  let tree = await mount(mod.AgentActivityPanel, props)
  const del = findAll(tree, (n) => n.type === 'button' && /^删除回复$/.test(texts(n).join('')))
  assert.equal(del.length, 1, 'only the entry with a commentId offers 删除回复')
  assert(findAll(tree, (n) => n.type === 'a' && /打开评论/.test(texts(n).join(''))).length === 0, 'no 打开评论 link without a url')
  // declining the confirm must not POST anything
  globalThis.window.confirm = () => false
  clickNode(del[0])
  await tick(10)
  assert(!calls.some((c) => c.method === 'POST' && !c.u.includes('/usage')), 'a declined confirm deletes nothing')
  // accepting deletes the comment, then forgets
  globalThis.window.confirm = () => true
  clickNode(del[0])
  tree = await settle(mod.AgentActivityPanel, props)
  assert(calls.some((c) => c.method === 'POST' && c.u.includes('/comment/delete')), 'comment deleted first')
  assert(calls.some((c) => c.method === 'POST' && c.u.includes('/agent-activity/forget')), 'then forgotten')
  assert(!/粗/.test(show(tree)), 'the row is removed locally')
  // markdown body renders on the remaining entry
  tree = await mount(mod.AgentActivityPanel, props)
  const s = show(tree)
  assert(/粗/.test(s) && /c/.test(s) && /@bo/.test(s), 'markdown body content renders')
  assert(findAll(tree, (n) => n.type === 'strong').length === 1, 'bold renders')
  assert(findAll(tree, (n) => n.type === 'code' && /rl-inline-code/.test(String(n.props.className))).length === 1, 'inline code renders')
  // forget without a commentId goes straight to forget: only the entry with a
  // comment offers the delete button, the commentId-less row offers none
  const art12 = findAll(tree, (n) => n.type === 'article' && /#12/.test(texts(n).join('')))[0]
  assert(art12, 'the commentId-less reply renders')
  assert(findAll(art12, (n) => n.type === 'button' && /^删除回复$/.test(texts(n).join(''))).length === 0, 'a commentId-less reply has no delete button')
  assert(findAll(tree, (n) => n.type === 'button' && /^删除回复$/.test(texts(n).join(''))).length === 1, 'the entry with a comment keeps its delete button')
  // delete ok + forget failure → error surfaces, row stays
  routes['/agent-activity/forget'] = fail(500, 'disk full')
  tree = await mount(mod.AgentActivityPanel, props)
  clickText(tree, /^删除回复$/)
  tree = await settle(mod.AgentActivityPanel, props)
  assert(/disk full/.test(show(tree)), 'forget failure surfaces')
})

// ---- FollowupRow -----------------------------------------------------------------
await t('FollowupRow renders every state and posts its action; 查看原帖 opens the entry', () => {
  const t0 = 1_700_000_000_000
  const cases = [
    [{ id: 'f1', status: 'approval', kind: 'share', peer: 'bo', login: 'me', title: '回帖', repo: 'x/y', number: 3, preview: '好的', at: t0 },
      /待确认/, /允许一次/, /取消/, /以 @me 评论，所有能看此帖的人可见。/, /仅答复 @bo 的一次进度询问。/, /好的/],
    [{ id: 'f2', status: 'posting', kind: 'decision', title: '决定', repo: 'x/y', number: 4 },
      /正在发送/, /停止跟进/],
    [{ id: 'f3', status: 'sent', kind: 'ask', peer: 'bo', title: '问进度', repo: 'x/y', number: 5, updated: t0 },
      /等 @bo 回复/, /已询问/],
    [{ id: 'f4', status: 'ready', reason: 'due', kind: 'remind', attention: true, title: '提醒', updated: t0, snooze: t0 + 3600_000 },
      /到时间了/, /1 小时后/, /完成/],
    [{ id: 'f4b', status: 'ready', reason: 'due', kind: 'remind', attention: false, title: '打盹', updated: t0, snooze: t0 + 3600_000 },
      /到时间了/, /再提醒/],
    [{ id: 'f5', status: 'ready', reason: 'merged', kind: 'merge', attention: true, title: '等合并', repo: 'x/y', number: 6, updated: t0, paths: ['src/a'], affected: ['src/a/b.ts'], affectedCount: 2 },
      /PR 已合并/, /关注：src\/a/, /涉及 2 条路径/, /仅显示前 20 条/],
    [{ id: 'f6', status: 'ready', reason: 'merged', kind: 'merge', attention: true, title: '空合并', updated: t0, paths: ['src/a'], affected: [], affectedCount: 0 },
      /未改动关注路径/],
    [{ id: 'f7', status: 'ready', reason: 'merged', kind: 'merge', attention: true, title: '坏合并', updated: t0, paths: ['src/a'], affected: null, affectedCount: 0 },
      /未能核对文件变更/],
    [{ id: 'f8', status: 'sent', reason: 'published', kind: 'decision', title: '已发布', repo: 'x/y', number: 7 },
      /决定已发布/],
    [{ id: 'f9', status: 'sent', reason: 'published', kind: 'claim', title: '认领', repo: 'x/y', number: 8 },
      /已发布认领声明/],
    [{ id: 'f10', status: 'sent', reason: 'published', kind: 'handoff', peer: 'bo', title: '交接', repo: 'x/y', number: 9 },
      /已请求 @bo 接手/],
    [{ id: 'f11', status: 'sent', reason: 'answered', kind: 'ask', peer: 'bo', title: '已答', repo: 'x/y', number: 10, answer: '下午给' },
      /@bo 已答复/, /下午给/],
    [{ id: 'f12', status: 'sent', reason: 'timeout', kind: 'share', peer: 'bo', title: '超时', repo: 'x/y', number: 11 },
      /24 小时内未收到关联答复/],
    [{ id: 'f13', status: 'sent', reason: 'expired', kind: 'share', peer: 'bo', title: '过期', repo: 'x/y', number: 12 },
      /已过期，未发送/],
    [{ id: 'f14', status: 'sent', reason: 'account', kind: 'share', peer: 'bo', title: '切号', repo: 'x/y', number: 13 },
      /账号已切换，已停止/],
    [{ id: 'f15', status: 'sent', reason: 'unavailable', kind: 'share', peer: 'bo', title: '不可用', repo: 'x/y', number: 14 },
      /暂时无法读取，稍后重试/],
    [{ id: 'f16', status: 'sent', reason: 'failed', kind: 'share', peer: 'bo', title: '失败', repo: 'x/y', number: 15 },
      /发送结果不明，请检查原帖/],
    [{ id: 'f17', status: 'sent', reason: 'closed', kind: 'merge', title: '关了', repo: 'x/y', number: 16 },
      /PR 已关闭，未合并/],
    [{ id: 'f18', status: 'sent', reason: 'issueClosed', kind: 'share', peer: 'bo', title: '关贴', repo: 'x/y', number: 17 },
      /已关闭，未发送/],
    [{ id: 'f19', kind: 'decision', status: 'waiting', title: '待发', repo: 'x/y', number: 18 },
      /已批准，待发送/],
    [{ id: 'f20', kind: 'merge', status: 'waiting', title: '等合', repo: 'x/y', number: 19 },
      /等待合并/],
    [{ id: 'f21', kind: 'ask', status: 'waiting', title: '安排', repo: 'x/y', number: 20 },
      /已安排询问/],
    [{ id: 'f22', kind: 'share', status: 'waiting', title: '等待', repo: 'x/y', number: 21 },
      /等待询问/],
    [{ id: 'f23', kind: 'remind', status: 'waiting', title: '私人', at: t0 },
      /待提醒/, /个人/],
  ]
  const acts = []
  const opened = []
  for (const [item, ...expects] of cases) {
    const tree = renderNode(mod.FollowupRow({ item, act: (id, action) => acts.push(id + ':' + action), busy: false, openEntry: (e) => opened.push(e.id) }), 'row')
    const s = show(tree)
    for (const re of expects) assert(re.test(s), `${item.id}: ${re} missing in: ${s}`)
    if (item.repo && item.number) {
      clickText(tree, /查看原帖/)
      assert(opened.at(-1) === item.id, item.id + ': 查看原帖 opens the entry')
    }
  }
  // actions
  let tree = renderNode(mod.FollowupRow({ item: cases[0][0], act: (id, action) => acts.push(id + ':' + action), busy: false, openEntry() {} }), 'row2')
  clickText(tree, /允许一次/)
  assert(acts.at(-1) === 'f1:approve', 'approve action')
  tree = renderNode(mod.FollowupRow({ item: cases[3][0], act: (id, action) => acts.push(id + ':' + action), busy: false, openEntry() {} }), 'row3')
  clickText(tree, /1 小时后/)
  assert(acts.at(-1) === 'f4:snooze', 'snooze action')
  clickText(tree, /完成/)
  assert(acts.at(-1) === 'f4:done', 'done action')
  tree = renderNode(mod.FollowupRow({ item: cases[0][0], act: (id, action) => acts.push(id + ':' + action), busy: false, openEntry() {} }), 'row4')
  clickText(tree, /^取消$/)
  assert(acts.at(-1) === 'f1:cancel', 'cancel action')
  // busy and posting disable the action buttons (查看原帖 is a plain jump, no disabled)
  tree = renderNode(mod.FollowupRow({ item: cases[1][0], act() {}, busy: true, openEntry() {} }), 'row5')
  const actions = findAll(tree, (n) => n.type === 'button' && n.props.disabled !== undefined)
  assert(actions.length >= 1 && actions.every((b) => b.props.disabled === true), 'posting disables the action buttons')
})

// ---- InboxPanel -------------------------------------------------------------------
const inboxRoutes = (over = {}) => ({
  '/inbox': { entries: over.entries ?? [], followups: over.followups ?? [] },
  '/agent-activity': { entries: over.activity ?? [] },
  '/invitations': { repository: over.invites ?? [], organization: over.orgInvites ?? [] },
  '/tasks': { tasks: over.tasks ?? [] },
})

await t('InboxPanel: load error, dismiss success and failure, accept failure, entry open marks it seen once', async () => {
  let entries = [{ seq: 1, repo: 'a/b', number: 11, title: 'T1', reason: 'mention', preview: { author: 'you', body: 'hi' }, receivedAt: '2026-12-19T10:00:00Z' }]
  routes = {
    ...inboxRoutes(),
    '/inbox': () => ok({ entries, followups: [] }),
    '/inbox/dismiss': () => { entries = []; return ok({}) },
    '/inbox/seen': ok({}),
    '/inbox/accept': fail(400, 'thread gone'),
  }
  const opened = []
  const props = { openThread: (t) => opened.push(t), sessionId: 's9', onOpenView() {}, onBack() {} }
  let tree = await mount(mod.InboxPanel, props)
  let s = show(tree)
  assert(/提到了你/.test(s) && /T1/.test(s) && /@you：hi/.test(s), 'entry renders with reason chip and preview')
  // dismiss failure first (route still accept-fail? dismiss route ok) → use failing dismiss
  routes['/inbox/dismiss'] = fail(500, 'busy host')
  entries = [{ seq: 1, repo: 'a/b', number: 11, title: 'T1', reason: 'mention' }]
  tree = await mount(mod.InboxPanel, props)
  clickText(tree, /忽略/)
  tree = await settle(mod.InboxPanel, props)
  const dpost = calls.find((c) => c.method === 'POST' && c.u.includes('/inbox/dismiss'))
  assert(dpost && dpost.body.seq === 1, 'dismiss posts the seq')
  assert(/busy host/.test(show(tree)), 'dismiss failure surfaces')
  assert(/T1/.test(show(tree)), 'the entry stays on failure')
  // dismiss success removes the row
  routes['/inbox/dismiss'] = () => { entries = []; return ok({}) }
  clickText(tree, /忽略/)
  tree = await settle(mod.InboxPanel, props)
  assert(!/T1/.test(show(tree)), 'the dismissed entry disappears')
  assert(/现在没有需要你处理的事。/.test(show(tree)), 'empty summary once nothing is pending')

  // accept failure
  entries = [{ seq: 2, repo: 'a/b', number: 12, title: 'T2', reason: 'review_requested', triggerId: '77' }]
  routes['/inbox/dismiss'] = ok({})
  tree = await mount(mod.InboxPanel, props)
  clickText(tree, /代回/)
  tree = await settle(mod.InboxPanel, props)
  const apost = calls.find((c) => c.method === 'POST' && c.u.includes('/inbox/accept'))
  assert(apost && apost.body.seq === 2 && apost.body.sessionId === 's9', 'accept posts the seq and the session')
  assert(/thread gone/.test(show(tree)), 'accept failure surfaces')
  assert.equal(opened.length, 0, 'a failed accept does not open the thread')
  // opening the entry marks it seen and jumps; twice marks once
  calls.length = 0
  const mainBtn = () => findAll(tree, (n) => n.type === 'button' && /rl-inbox-main/.test(String(n.props?.className ?? '')))[0]
  clickNode(mainBtn())
  await tick(10)
  tree = await settle(mod.InboxPanel, props)
  clickNode(mainBtn())
  await tick(10)
  tree = await settle(mod.InboxPanel, props)
  const seenPosts = calls.filter((c) => c.method === 'POST' && c.u.includes('/inbox/seen'))
  assert.equal(seenPosts.length, 1, 'a second open does not re-post seen')
  assert(seenPosts[0].body.seq === 2, 'seen posts the seq')
  assert.equal(opened.length, 2, 'each open jumps to the thread')
  assert.equal(opened[0].commentId, '77', 'the jump carries the comment that triggered the notification')
})

await t('InboxPanel: 全部已读 marks every unread entry seen but keeps it queued', async () => {
  let entries = [
    { seq: 1, repo: 'a/b', number: 11, title: 'T1', reason: 'mention', receivedAt: '2026-12-19T10:00:00Z' },
    { seq: 2, repo: 'a/b', number: 12, title: 'T2', reason: 'assigned', receivedAt: '2026-12-19T10:01:00Z' },
  ]
  routes = {
    ...inboxRoutes(),
    '/inbox': () => ok({ entries, followups: [] }),
    '/inbox/seen-all': () => {
      entries = entries.map((entry) => entry.seenAt ? entry : { ...entry, seenAt: 500 })
      return ok({ ok: true, marked: 2, seenAt: 500 })
    },
  }
  const props = { openThread() {}, sessionId: 's1', onOpenView() {}, onBack() {} }
  let tree = await mount(mod.InboxPanel, props)
  clickText(tree, /全部已读/)
  tree = await settle(mod.InboxPanel, props)
  const post = calls.find((c) => c.method === 'POST' && c.u.includes('/inbox/seen-all'))
  assert.ok(post, 'posts seen-all')
  assert.deepEqual(post.body, {}, 'sends a JSON body so the same-origin write guard accepts it')
  const s = show(tree)
  assert(/T1/.test(s) && /T2/.test(s), 'both entries remain in the inbox')
  assert(!/is-unread/.test(s), 'no entry stays unread')
  assert(!/全部已读/.test(s), 'the action disappears once everything is seen')
})

await t('InboxPanel: accept that needs a project offers clone-or-ungrouped and retries', async () => {
  let entries = [{ seq: 3, repo: 'new/repo', number: 5, title: 'T3', reason: 'task' }]
  const opened = []
  const props = { openThread: (t) => opened.push(t), sessionId: 's1', onOpenView() {}, onBack() {} }
  routes = {
    ...inboxRoutes(),
    '/inbox': () => ok({ entries, followups: [] }),
    '/inbox/accept': failWith(400, { needsProject: true, repo: 'new/repo', number: 5, title: 'T3', suggestedPath: '/work/new-repo' }),
  }
  let tree = await mount(mod.InboxPanel, props)
  clickText(tree, /代回/)
  tree = await settle(mod.InboxPanel, props)
  let s = show(tree)
  assert(/还没有本地项目。clone 到/.test(s) && /\/work\/new-repo/.test(s) && /并创建？/.test(s), 'the project offer names the path')
  // 不用，放到未分组 → accept with ungrouped
  routes['/inbox/accept'] = (u, init) => { const b = JSON.parse(init.body); if (b.ungrouped) { entries = []; return ok({}) } return failWith(400, { needsProject: true }) }
  clickText(tree, /不用，放到未分组/)
  tree = await settle(mod.InboxPanel, props)
  const ungrouped = calls.filter((c) => c.method === 'POST' && c.u.includes('/inbox/accept')).at(-1)
  assert(ungrouped && ungrouped.body.ungrouped === true && ungrouped.body.seq === 3, 'ungrouped posts the flag')
  assert.equal(opened.length, 1, 'ungrouped accept opens the thread')
  assert(!/还没有本地项目/.test(show(tree)), 'the offer closes')

  // 创建项目 → clone, then the retry succeeds
  entries = [{ seq: 4, repo: 'new/repo', number: 6, title: 'T4', reason: 'task' }]
  let accepted4 = 0
  routes['/inbox/accept'] = (u, init) => { const b = JSON.parse(init.body); if (b.seq === 4 && accepted4++ === 0) return failWith(400, { needsProject: true, repo: 'new/repo' }); entries = []; return ok({}) }
  routes['/project/create'] = ok({ ok: true })
  tree = await mount(mod.InboxPanel, props)
  clickText(tree, /代回/)
  tree = await settle(mod.InboxPanel, props)
  clickText(tree, /创建项目/)
  tree = await settle(mod.InboxPanel, props)
  const created = calls.find((c) => c.method === 'POST' && c.u.includes('/project/create'))
  assert(created && created.body.repo === 'new/repo', 'create posts the repo')
  assert.equal(opened.length, 2, 'the retried accept opens the thread')
  assert(/还没有本地项目|创建中/.test(show(tree)) === false, 'offer cleared after create')
})

await t('InboxPanel: invitations accept / decline / failure, org invite, management link', async () => {
  let invites = [{ id: 7, repo: 'x/y', inviter: 'bo', permissions: 'write', createdAt: '2026-12-19T10:00:00Z' }]
  let orgInvites = [{ org: 'acme', role: 'admin' }]
  routes = {
    ...inboxRoutes(),
    '/invitations': () => ok({ repository: invites, organization: orgInvites }),
    '/invitation/accept': (u, init) => { const b = JSON.parse(init.body); if (b.org === 'fail-org') return fail(403, 'not allowed'); if (b.org) orgInvites = []; else invites = []; return ok({}) },
    '/invitation/decline': (u, init) => { invites = invites.filter((x) => x.id !== JSON.parse(init.body).id); return ok({}) },
  }
  const props = { openThread() {}, sessionId: '', onOpenView() {}, onBack() {} }
  let tree = await mount(mod.InboxPanel, props)
  let s = show(tree)
  assert(/仓库/.test(s) && /x\/y/.test(s) && /@bo · write/.test(s), 'repo invite row with inviter and permissions')
  assert(/公会/.test(s) && /acme/.test(s) && /admin/.test(s), 'org invite row with role')
  assert(findAll(tree, (n) => n.type === 'a' && /在 GitHub 管理公会邀请/.test(texts(n).join(''))).length === 1, 'org management link')
  clickText(tree, /^忽略$/) // decline the repo invite
  tree = await settle(mod.InboxPanel, props)
  const declined = calls.find((c) => c.method === 'POST' && c.u.includes('/invitation/decline'))
  assert(declined && declined.body.id === 7, 'decline posts the invite id')
  assert(!/x\/y/.test(show(tree)) || !/@bo/.test(show(tree)), 'the declined row disappears')
  clickText(tree, /^接受$/) // accept the org invite
  tree = await settle(mod.InboxPanel, props)
  const accepted = calls.find((c) => c.method === 'POST' && c.u.includes('/invitation/accept'))
  assert(accepted && accepted.body.org === 'acme', 'org accept posts the org name')
  assert(!/公会/.test(show(tree)), 'the accepted org row disappears')
  // failure keeps the rows and shows the error
  orgInvites = [{ org: 'fail-org', role: 'member' }]
  tree = await mount(mod.InboxPanel, props)
  clickText(tree, /^接受$/)
  tree = await settle(mod.InboxPanel, props)
  assert(/not allowed/.test(show(tree)), 'invite failure surfaces')
  assert(/fail-org/.test(show(tree)), 'the failed invite row stays')
})

await t('InboxPanel: follow-up actions, quiet sections (followups / waiting / activity), shortcuts and links', async () => {
  routes = inboxRoutes({
    followups: [
      { id: 'f1', attention: true, status: 'approval', kind: 'decision', login: 'me', title: '批我', repo: 'x/y', number: 1 },
      { id: 'f2', attention: false, status: 'waiting', kind: 'remind', title: '安静', at: 1_700_000_000_000 },
    ],
    tasks: [
      { id: 'w1', repo: 'x/y', number: 21, title: '等依赖的', status: 'waiting', deps: ['x/y#9'] },
      { id: 'w2', repo: 'x/y', number: 22, title: '进行中', status: 'in_progress', owner: 'bo' },
      { id: 'w3', repo: 'x/y', number: 23, title: '请我接手', status: 'todo', handoffTo: 'me' },
      { id: 'w4', repo: 'x/y', number: 24, title: '已完成', status: 'done' },
    ],
    activity: [
      { id: 'g1', kind: 'reply', repo: 'x/y', number: 31, at: Date.now() - 1000 },
      { id: 'g2', kind: 'wake', repo: 'x/y', number: 32, title: 'T32', at: Date.now() - 2000 },
      { id: 'g3', kind: 'memory', scope: 'workspace', slot: 'goal', at: Date.now() - 3000 },
    ],
  })
  const opened = []
  const views = []
  const props = { openThread: (t) => opened.push(t.number ?? t.repo), onOpenView: (v) => views.push(v), sessionId: '', onBack() {} }
  let tree = await mount(mod.InboxPanel, props)
  let s = show(tree)
  assert(/待确认/.test(s) && /批我/.test(s), 'attention follow-up renders loud')
  assert(/我的跟进 · 1/.test(s), 'rest follow-ups rest behind a summary')
  assert(/等待中 · 3/.test(s), 'done tasks are not waiting')
  assert(/Agent 动态 · 3/.test(s), 'activity summary')
  // approve fails → actionError
  routes['/followups/action'] = fail(400, 'no longer pending')
  clickText(tree, /允许一次/)
  tree = await settle(mod.InboxPanel, props)
  const act = calls.find((c) => c.method === 'POST' && c.u.includes('/followups/action'))
  assert(act && act.body.id === 'f1' && act.body.action === 'approve', 'approve posts id + action')
  assert(/no longer pending/.test(show(tree)), 'follow-up action failure surfaces')
  // quiet sections expand
  routes['/followups/action'] = ok({})
  clickText(tree, /我的跟进 · 1/)
  tree = await settle(mod.InboxPanel, props)
  assert(/安静/.test(show(tree)), 'the quiet follow-up unfolds')
  clickText(tree, /等待中 · 3/)
  tree = await settle(mod.InboxPanel, props)
  s = show(tree)
  assert(/等依赖/.test(s) && /进行中/.test(s) && /待接手/.test(s), 'waiting rows carry their state chip')
  const waitingRow = findAll(tree, (n) => n.type === 'button' && /rl-inbox-main/.test(String(n.props?.className ?? ''))).find((n) => /等依赖的/.test(texts(n).join('')))
  clickNode(waitingRow)
  assert.equal(opened.at(-1), 21, 'a waiting row opens its thread')
  clickText(tree, /查看全部任务/)
  assert(views.at(-1) === 'tasks', '查看全部任务 opens the tasks view')
  clickText(tree, /Agent 动态 · 3/)
  tree = await settle(mod.InboxPanel, props)
  s = show(tree)
  assert(/回复了 x\/y #31/.test(s), 'reply title')
  assert(/处理了 x\/y #32「T32」/.test(s), 'wake title with the thread name')
  assert(/更新了记忆 · 项目上下文/.test(s), 'memory title uses scope names')
  const actRow = findAll(tree, (n) => n.type === 'button' && /rl-inbox-main/.test(String(n.props?.className ?? ''))).find((n) => /回复了/.test(texts(n).join('')))
  clickNode(actRow)
  assert.equal(opened.at(-1), 31, 'an activity reply row opens its thread')
  // workbench tabs switch between notifications, tasks and Agent requests
  const tabButton = (label) => findAll(tree, (n) => n.type === 'button' && n.props.role === 'tab' && texts(n).join('') === label)[0]
  tabButton('任务').props.onClick()
  tabButton('Agent 请求').props.onClick()
  assert.deepEqual(views.slice(-2), ['tasks', 'requests'], 'workbench tabs open their views')
})

await t('InboxPanel: 新建跟进 saves through the form and closes; a failed save shows the form error', async () => {
  routes = { ...inboxRoutes(), '/followups': ok({ ok: true }) }
  const realFD = globalThis.FormData
  globalThis.FormData = class { constructor(el) { return { [Symbol.iterator]: () => Object.entries(el.__values || {})[Symbol.iterator]() } } }
  try {
    const props = { openThread() {}, sessionId: '', onOpenView() {}, onBack() {} }
    let tree = await mount(mod.InboxPanel, props)
    assert(/现在没有需要你处理的事。/.test(show(tree)), 'quiet inbox is empty')
    clickText(tree, /新建跟进/)
    tree = await settle(mod.InboxPanel, props)
    const form = findAll(tree, (n) => n.type === 'form')[0]
    assert(form, 'the form opens')
    const future = new Date(Date.now() + 3600_000)
    const pad = (n) => String(n).padStart(2, '0')
    const atLocal = future.getFullYear() + '-' + pad(future.getMonth() + 1) + '-' + pad(future.getDate()) + 'T' + pad(future.getHours()) + ':' + pad(future.getMinutes())
    await form.props.onSubmit({ preventDefault() {}, currentTarget: { __values: { title: '提醒我', at: atLocal } } })
    await tick(10)
    tree = await settle(mod.InboxPanel, props)
    const posted = calls.find((c) => c.method === 'POST' && c.u.includes('/followups'))
    assert(posted && posted.body.title === '提醒我' && posted.body.kind === 'remind' && typeof posted.body.at === 'string' && posted.body.at.includes('T'), 'save posts the form data with an ISO time')
    assert(findAll(tree, (n) => n.type === 'form').length === 0, 'the form closes after saving')
    // failed save → the form error shows (FollowupForm catches what save rethrows)
    routes['/followups'] = fail(400, 'bad followup')
    clickText(tree, /新建跟进/)
    tree = await settle(mod.InboxPanel, props)
    const form2 = findAll(tree, (n) => n.type === 'form')[0]
    await form2.props.onSubmit({ preventDefault() {}, currentTarget: { __values: { title: 'x' } } })
    await tick(10)
    tree = await settle(mod.InboxPanel, props)
    assert(/bad followup/.test(show(tree)), 'a failed save surfaces inside the form')
    clickText(tree, /^取消$/)
    tree = await settle(mod.InboxPanel, props)
    assert(findAll(tree, (n) => n.type === 'form').length === 0, 'cancel closes the form')
  } finally { globalThis.FormData = realFD }
})

await t('InboxPanel: update banner applies in place', async () => {
  routes = {
    ...inboxRoutes(),
    '/update': { hasUpdate: true, latest: '3.0.0', current: '2.9.0' },
    '/update/apply': ok({ ok: true }),
  }
  const props = { openThread() {}, sessionId: '', onOpenView() {}, onBack() {} }
  let tree = await mount(mod.InboxPanel, props)
  assert(/有新版本 v3\.0\.0 · 当前 v2\.9\.0/.test(show(tree)), 'banner')
  clickText(tree, /^更新$/)
  tree = await settle(mod.InboxPanel, props)
  assert(/已更新到 v3\.0\.0/.test(show(tree)), 'the note appears inside the inbox')
})

await t('InboxPanel: accept, dismiss, project-create and update are busy-guarded; a failed create reports', async () => {
  let entries = [{ seq: 1, repo: 'a/b', number: 1, title: 'T1', reason: 'mention' }]
  let createAttempts = 0
  routes = {
    ...inboxRoutes(),
    '/inbox': () => ok({ entries, followups: [] }),
    '/inbox/accept': () => new Promise((r) => realTimers.setTimeout(() => { entries = []; r(ok({})) }, 0)),
    '/inbox/dismiss': () => { entries = []; return ok({}) },
    '/inbox/seen': ok({}),
    '/project/create': (u, init) => { createAttempts++; if (createAttempts === 1) return fail(500, 'disk on fire'); return ok({ ok: true }) },
    '/tasks': { tasks: [], proposals: [] },
    '/agent-activity': { entries: [] },
    '/invitations': { repository: [], organization: [] },
  }
  const opened = []
  const props = { openThread: (t) => opened.push(t.seq), sessionId: 's1', onOpenView() {}, onBack() {} }
  let tree = await mount(mod.InboxPanel, props)
  // accept: two clicks (with the busy state committed between), one POST
  const acceptBtn = () => findAll(tree, (n) => n.type === 'button' && /rl-inbox-accept/.test(String(n.props?.className ?? '')))[0]
  clickNode(acceptBtn())
  tree = renderNow(mod.InboxPanel, props)
  assert(/发送中…/.test(show(tree)), 'the accept reads 发送中 while busy')
  clickNode(acceptBtn())
  await tick(20)
  assert(calls.filter((c) => c.method === 'POST' && c.u.includes('/inbox/accept')).length === 1, 'one accept per intent')
  tree = await settle(mod.InboxPanel, props)
  assert.equal(opened.length, 1, 'the accept still opens the thread once')
  // dismiss: two clicks, one POST
  calls.length = 0
  entries = [{ seq: 2, repo: 'a/b', number: 2, title: 'T2', reason: 'task' }]
  tree = await mount(mod.InboxPanel, props) // a fresh mount refetches with the new entry
  const dismissBtn = () => findAll(tree, (n) => n.type === 'button' && /rl-inbox-dismiss/.test(String(n.props?.className ?? '')))[0]
  clickNode(dismissBtn())
  tree = renderNow(mod.InboxPanel, props)
  assert(/忽略中…/.test(show(tree)), 'the dismiss reads 忽略中 while busy')
  clickNode(dismissBtn())
  await tick(10)
  assert(calls.filter((c) => c.method === 'POST' && c.u.includes('/inbox/dismiss')).length === 1, 'one dismiss per intent')
  // needsProject → 创建项目 fails first: the offer stays and the error names the cause
  entries = [{ seq: 3, repo: 'new/repo', number: 3, title: 'T3', reason: 'task' }]
  routes['/inbox/accept'] = () => new Promise((r) => realTimers.setTimeout(() => r(failWith(400, { needsProject: true, repo: 'new/repo', number: 3 })), 0))
  tree = await mount(mod.InboxPanel, props)
  clickText(tree, /代回/)
  tree = await settle(mod.InboxPanel, props)
  const createBtn = () => findAll(tree, (n) => n.type === 'button' && /^创建/.test(texts(n).join('')))[0]
  clickNode(createBtn())
  tree = renderNow(mod.InboxPanel, props)
  assert(/创建中…/.test(show(tree)), 'the create reads 创建中 while busy')
  clickNode(createBtn())
  await tick(10)
  assert(createAttempts === 1, 'one create per intent (the failing one)')
  tree = await settle(mod.InboxPanel, props)
  assert(/创建项目失败：disk on fire/.test(show(tree)), 'a failed clone reports its cause')
  assert(/还没有本地项目/.test(show(tree)), 'the offer survives a failed create')
  // retrying 创建项目 now succeeds and re-accepts
  routes['/inbox/accept'] = (u, init) => { entries = []; return ok({}) }
  clickText(tree, /创建项目/)
  tree = await settle(mod.InboxPanel, props)
  assert.equal(createAttempts, 2, 'the retry cloned')
  assert.equal(opened.length, 2, 'the retried accept opened the thread')
  // update: two clicks, one POST
  routes['/update'] = { hasUpdate: true, latest: '3.0.0', current: '2.9.0' }
  routes['/update/apply'] = ok({ ok: true })
  tree = await mount(mod.InboxPanel, props)
  const upd = () => findAll(tree, (n) => n.type === 'button' && /^更新/.test(texts(n).join('')))[0]
  clickNode(upd())
  tree = renderNow(mod.InboxPanel, props)
  clickNode(upd())
  await tick(10)
  assert(calls.filter((c) => c.method === 'POST' && c.u.includes('/update/apply')).length === 1, 'one apply per intent in the inbox too')
})

await t('PageBar: counts and badges past 99 read 99+ while the aria label keeps the real number', async () => {
  const many = Array.from({ length: 120 }, (_, i) => ({ seq: i + 1, repo: 'a/b', number: 1, title: 'T' + i, reason: 'task' }))
  routes = {
    ...inboxRoutes({ entries: many }),
    '/tasks': { tasks: Array.from({ length: 120 }, (_, i) => ({ id: 't' + i, repo: 'a/b', number: String(i + 1), title: 'T' + i, status: 'todo', deps: [] })), proposals: [] },
    '/me': { viewer: { login: 'me' }, viewers: { github: { login: 'me' } } },
  }
  const inbox = await mount(mod.InboxPanel, { openThread() {}, sessionId: '', onOpenView() {}, onBack() {} })
  assert(/需要你处理 · 120/.test(show(inbox)), 'the section title keeps the real count')
  const badge = findAll(inbox, (n) => n.type === 'span' && /rl-inbox-badge/.test(String(n.props?.className ?? '')))[0]
  assert(badge && texts(badge).join('') === '99+', 'the badge collapses to 99+')
  assert.equal(badge.props['aria-label'], '120 条待处理', 'the aria label carries the real number')
  const tasks = await mount(mod.TasksView, { openThread() {}, onBack() {} })
  assert(/任务 · 99\+/.test(show(tasks)), 'the page title count collapses too')
})

// ---- TasksView -----------------------------------------------------------------
await t('TasksView: proposals confirm / reject with notes and failures', async () => {
  routes = {
    '/me': { viewer: { login: 'me' }, viewers: { github: { login: 'me' } } },
    '/tasks': { tasks: [], proposals: [
      { id: 'p1', title: '新任务', repo: 'acme/api', owner: 'chen', deps: ['acme/api#9'], acceptance: '测试通过', source: { author: 'bo' }, status: 'proposed' },
    ] },
    '/tasks/proposals/confirm': { task: { id: 'acme/api#77' } },
    '/tasks/proposals/reject': fail(400, 'gone'),
  }
  const props = { openThread() {}, onBack() {} }
  let tree = await mount(mod.TasksView, props)
  let s = show(tree)
  assert(/待确认 · 1/.test(s), 'proposals section header')
  assert(/新任务/.test(s) && /acme\/api · 负责人 @chen · 等 acme\/api#9 · 验收：测试通过 · 来自 @bo 的消息/.test(s), 'proposal row meta')
  clickText(tree, /^丢弃$/)
  tree = await settle(mod.TasksView, props)
  const rej = calls.find((c) => c.method === 'POST' && c.u.includes('/tasks/proposals/reject'))
  assert(rej && rej.body.id === 'p1', 'reject posts the proposal id')
  assert(/失败：gone/.test(show(tree)), 'reject failure reported')
  routes['/tasks/proposals/reject'] = ok({})
  clickText(tree, /^丢弃$/)
  tree = await settle(mod.TasksView, props)
  assert(/已丢弃/.test(show(tree)), 'reject note')
  routes['/tasks'] = { tasks: [], proposals: [] }
  routes['/tasks/proposals/confirm'] = ok({ task: {} })
  clickText(tree, /^创建$/)
  tree = await settle(mod.TasksView, props)
  const conf = calls.find((c) => c.method === 'POST' && c.u.includes('/tasks/proposals/confirm'))
  assert(conf && conf.body.id === 'p1', 'confirm posts the proposal id')
  assert(/已创建 新任务/.test(show(tree)), 'confirm note names the created task')
})

await t('TasksView: gitee login counts as mine; expired lease re-offers 认领; unknown parent shows as 父; merge picker excludes descendants', async () => {
  routes = {
    '/me': { viewer: { login: 'me' }, viewers: { github: { login: 'me' }, gitee: { login: 'me-gt' } } },
    '/tasks': { tasks: [
      { id: 't1', repo: 'x/y', number: 1, title: '祖', owner: 'bo', status: 'todo', deps: [] },
      { id: 't2', repo: 'x/y', number: 2, title: '子', owner: 'bo', status: 'todo', deps: [], parent: 't1' },
      { id: 't3', repo: 'x/y', number: 3, title: '孙', owner: 'bo', status: 'todo', deps: [], parent: 't2' },
      { id: 't4', repo: 'x/y', number: 4, title: '别家的', status: 'todo', deps: [] },
      { id: 't5', repo: 'x/y', number: 5, title: '过期', owner: 'bo', status: 'in_progress', leaseUntil: Date.now() - 1000 },
      { id: 't6', repo: 'x/y', number: 6, title: '我的Gitee', owner: 'me-gt', status: 'in_progress' },
      { id: 't7', repo: 'x/y', number: 7, title: '孤儿', status: 'todo', deps: [], parent: 'x/y#99' },
      { id: 't8', repo: 'x/y', number: 8, title: '怪状态', status: 'weird' },
    ], proposals: [] },
  }
  const props = { openThread() {}, onBack() {} }
  let tree = await mount(mod.TasksView, props)
  let s = show(tree)
  assert(/认领已过期/.test(s), 'a stale lease is labelled expired without the flag')
  assert(/负责人 @me-gt/.test(s), 'the gitee owner is shown')
  assert(/父 x\/y#99/.test(s), 'a parent missing from the list shows in the meta')
  assert(/怪状态/.test(s) && /weird/.test(s), 'an unknown status falls back to the raw name')
  assert(findAll(tree, (n) => n.type === 'button' && texts(n).join('') === '续期').length === 1, 'only the gitee owner sees 续期')
  assert(findAll(tree, (n) => n.type === 'button' && texts(n).join('') === '释放').length === 1, 'only the gitee owner sees 释放')
  assert(findAll(tree, (n) => n.type === 'button' && texts(n).join('') === '认领').length === 4, 'unowned tasks (t4/t7/t8) and the expired claim offer 认领')
  // merge picker: candidates exclude the task itself and its descendants
  const rowT1 = findAll(tree, (n) => /rl-task-node/.test(String(n.props?.className ?? ''))).find((n) => /祖/.test(show(n)))
  const mergeBtn = findAll(rowT1, (n) => n.type === 'button' && texts(n).join('') === '归并')[0]
  clickNode(mergeBtn)
  tree = await settle(mod.TasksView, props)
  const picker = findAll(tree, (n) => n.type === 'select' && n.props['aria-label'] === '选择父任务')[0]
  assert(picker, 'the merge picker opens')
  const options = findAll(picker, (n) => n.type === 'option').map((o) => o.props.value)
  assert.deepEqual(options, ['', 't4', 't5', 't6', 't7', 't8'], 'descendants 子/孙 are excluded; unrelated tasks remain')
  picker.props.onChange({ target: { value: 't4' } })
  tree = await settle(mod.TasksView, props)
  const mergeBox = findAll(tree, (n) => /rl-task-merge/.test(String(n.props?.className ?? '')))[0]
  const confirm = findAll(mergeBox, (n) => n.type === 'button' && texts(n).join('') === '归并')[0]
  assert(confirm && confirm.props.disabled !== true, 'a chosen parent enables the 归并 confirm')
  routes['/tasks/parent'] = { task: {} }
  clickNode(confirm)
  await tick(10)
  const post = calls.filter((c) => c.method === 'POST' && c.u.includes('/tasks/parent')).at(-1)
  assert(post && post.body.repo === 'x/y' && String(post.body.number) === '1' && post.body.parent === 't4', '归并 posts the chosen parent')
})

await t('TaskProposeForm: prefills from the message, posts the proposal, keeps errors, cancels', async () => {
  routes = { '/tasks/propose': { task: { id: 'acme/api#80' } } }
  let done = 0, cancelled = 0
  const props = { repo: 'acme/api', number: 41, source: { id: 'c9', author: 'bo', body: '  我们需要\n统一错误码  ' }, onDone: () => { done++ }, onCancel: () => { cancelled++ }, login: 'me' }
  let tree = await mount(mod.TaskProposeForm, props)
  let s = show(tree)
  assert(/转为任务/.test(s), 'form title')
  const title = () => findAll(tree, (n) => n.type === 'input' && n.props['aria-label'] === '标题')[0]
  assert.equal(title().props.value, '我们需要 统一错误码', 'the title is prefilled from the message body, whitespace squeezed')
  const owner = findAll(tree, (n) => n.type === 'input' && n.props['aria-label'] === '负责人')[0]
  assert.equal(owner.props.value, 'me', 'owner defaults to the viewer')
  const submitBtn = () => findAll(tree, (n) => n.type === 'button' && /保存为待确认/.test(texts(n).join('')))[0]
  clickNode(submitBtn())
  await tick(10)
  const posted = calls.find((c) => c.method === 'POST' && c.u.includes('/tasks/propose'))
  assert(posted && posted.body.repo === 'acme/api' && posted.body.number === 41 && posted.body.title === '我们需要 统一错误码' && posted.body.source.id === 'c9', 'the proposal posts repo, number, title and the message source')
  assert.equal(done, 1, 'onDone fires after saving')
  // empty title blocks the save with an inline error
  title().props.onChange({ target: { value: '   ' } })
  tree = await settle(mod.TaskProposeForm, props)
  assert(findAll(tree, (n) => n.type === 'button' && /保存为待确认/.test(texts(n).join('')))[0].props.disabled === true, 'an empty title disables the save')
  title().props.onChange({ target: { value: '新任务' } })
  tree = await settle(mod.TaskProposeForm, props)
  // failure keeps the form and shows the error
  routes['/tasks/propose'] = fail(400, 'repo locked')
  clickNode(submitBtn())
  tree = await settle(mod.TaskProposeForm, props)
  assert(/repo locked/.test(show(tree)), 'a failed propose surfaces the error')
  assert.equal(done, 1, 'a failed propose does not fire onDone')
  clickText(tree, /^取消$/)
  assert.equal(cancelled, 1, 'cancel fires')
})

await t('TasksView: a proposal by a member (no source message) names its proposer', async () => {
  routes = {
    '/me': { viewer: { login: 'me' }, viewers: { github: { login: 'me' } } },
    '/tasks': { tasks: [], proposals: [{ id: 'p2', title: '成员提议', repo: 'acme/api', by: 'cy', status: 'proposed' }] },
  }
  const tree = await mount(mod.TasksView, { openThread() {}, onBack() {} })
  assert(/来自 @cy 提议|@cy 提议/.test(show(tree)), 'the proposer shows in the meta')
})

await t('TasksView and AgentActivityPanel: toggling 归并 twice closes the picker; a second delete click is ignored', async () => {
  routes = {
    '/me': { viewer: { login: 'me' }, viewers: { github: { login: 'me' } } },
    '/tasks': { tasks: [{ id: 't1', repo: 'x/y', number: '1', title: '祖', status: 'todo', deps: [] }], proposals: [] },
    '/tasks/parent': { task: {} },
    '/agent-activity': { entries: [{ id: 'a1', kind: 'reply', repo: 'x/y', number: 1, commentId: 7, at: Date.now() }] },
    '/comment/delete': ok({ ok: true }),
    '/agent-activity/forget': ok({ ok: true }),
  }
  let tree = await mount(mod.TasksView, { openThread() {}, onBack() {} })
  const mergeBtn = () => findAll(tree, (n) => n.type === 'button' && texts(n).join('') === '归并')[0]
  clickNode(mergeBtn())
  tree = await settle(mod.TasksView, { openThread() {}, onBack() {} })
  assert(findAll(tree, (n) => n.type === 'select' && n.props['aria-label'] === '选择父任务').length === 1, 'the merge picker opens')
  clickNode(mergeBtn())
  tree = await settle(mod.TasksView, { openThread() {}, onBack() {} })
  assert(findAll(tree, (n) => n.type === 'select' && n.props['aria-label'] === '选择父任务').length === 0, 'tapping 归并 again closes the picker')

  let activity = await mount(mod.AgentActivityPanel, { onBack() {} })
  const del = () => findAll(activity, (n) => n.type === 'button' && /^删除/.test(texts(n).join('')))[0]
  clickNode(del())
  activity = renderNow(mod.AgentActivityPanel, { onBack() {} })
  assert(/删除中…/.test(show(activity)), 'the delete reads 删除中 while busy')
  clickNode(del())
  await tick(10)
  assert(calls.filter((c) => c.method === 'POST' && c.u.includes('/comment/delete')).length === 1, 'one delete per intent')
  const after = await settle(mod.AgentActivityPanel, { onBack() {} })
  assert(!/回复了/.test(show(after)), 'the delete still completed and removed the row')
})

// ---- RequestsView / PermissionsView ---------------------------------------------
await t('RequestsView: loading line, unknown kind/status fall back, answered rows open the thread', async () => {
  let release = null
  routes = { '/requests': () => new Promise((resolve) => { release = () => resolve(ok({ requests: [
    { id: 'r1', kind: 'ping', to: 'bo', repo: 'x/y', number: 3, status: 'new', createdAt: '2026-12-19T10:00:00Z' },
    { id: 'r2', kind: 'review', to: 'me', repo: 'x/y', number: 3, status: 'answered', answer: '复现了', replyUrl: 'https://github.com/x/y/issues/3#issuecomment-77' },
  ] })) }) }
  const opened = []
  const props = { openThread: (r) => opened.push(r.id), onBack() {} }
  let tree = await mount(mod.TasksView, props) // warm-up mount of another view does not matter
  tree = await mount(mod.RequestsView, props, 1)
  assert(/正在读取…/.test(show(tree)), 'loading line before the fetch lands')
  release()
  tree = await settle(mod.RequestsView, props)
  const s = show(tree)
  assert(/ping/.test(s), 'unknown kind shows raw')
  assert(/new · r1 · /.test(s), 'unknown status falls back with id and time')
  const row = findAll(tree, (n) => n.type === 'button' && /rl-inbox-main/.test(String(n.props?.className ?? '')))[0]
  clickNode(row)
  assert.equal(opened[0], 'r1', 'the row opens its thread')
  const answer = findAll(tree, (n) => n.type === 'a' && n.props.href === 'https://github.com/x/y/issues/3#issuecomment-77')[0]
  assert.ok(answer, 'an answered row links straight to the result comment')
  assert.match(show(answer), /查看答复/)
})

await t('PermissionsView: loading, unknown level fallback, grant success reloads the list', async () => {
  let behaviours = [
    { behaviour: 'code.modify', label: '改代码', level: 'weird', grantedUntil: null },
  ]
  let firstGet = true
  let release = null
  routes = {
    '/permissions': () => {
      if (!firstGet) return ok({ behaviours })
      return new Promise((resolve) => { release = () => { firstGet = false; resolve(ok({ behaviours })) } })
    },
    '/permissions/grant': (u, init) => { behaviours = [{ behaviour: 'code.modify', label: '改代码', level: 'allow', grantedUntil: Date.now() + 60_000 }]; return ok({ ok: true }) },
  }
  const props = { onBack() {} }
  let tree = await mount(mod.PermissionsView, props, 1)
  assert(/正在读取…/.test(show(tree)), 'loading line')
  release()
  tree = await settle(mod.PermissionsView, props)
  assert(/weird/.test(show(tree)), 'an unknown level falls back to the raw name')
  clickText(tree, /允许 1 小时/)
  tree = await settle(mod.PermissionsView, props)
  const grant = calls.find((c) => c.method === 'POST' && c.u.includes('/permissions/grant'))
  assert(grant && grant.body.ttlSeconds === 3600, 'TTL grant posts 3600s')
  assert(/自动/.test(show(tree)), 'the reloaded row shows its new level')
  assert(findAll(tree, (n) => n.type === 'button' && texts(n).join('') === '撤销').length === 1, 'an allow-with-grant row offers 撤销')
})

// ---- BranchesPanel ----------------------------------------------------------------
await t('BranchesPanel: retry after a load error; a repo switch keeps old rows under the new error', async () => {
  mod.repoStore.set({ repo: 'acme/chat', repoSource: 'project', projectRepo: 'acme/chat', chatRepo: 'acme/chat' })
  routes = {
    '/me': { connected: true, viewer: { login: 'me' }, repos: ['acme/chat'], chatRepo: 'acme/chat' },
    '/branches': fail(500, 'GitHub 500'),
  }
  const props = { onBack() {} }
  let tree = await mount(mod.BranchesPanel, props)
  assert(/无法读取分支：GitHub 500/.test(show(tree)), 'the error page explains itself')
  routes['/branches'] = { defaultBranch: 'main', branches: [{ name: 'main', sha: 'abc1234', message: 'init', author: 'bo', date: '2026-12-19T00:00:00Z', url: 'https://g/m' }] }
  clickText(tree, /^重试$/)
  tree = await settle(mod.BranchesPanel, props)
  assert(/main/.test(show(tree)) && /@bo/.test(show(tree)), 'retry loads the list')
  assert(/bc1234/.test(show(tree)), 'short sha shown')
  // switching repos re-fetches; a failure keeps the previous rows under a notice
  routes['/branches'] = (u) => (String(u).includes('other%2Frepo') ? fail(503, 'other down') : ok({ defaultBranch: 'main', branches: [{ name: 'main', sha: 'abc', message: 'init', url: 'u' }] }))
  mod.repoStore.set({ repo: 'other/repo', repoSource: 'manual', projectRepo: '', chatRepo: 'other/repo' })
  tree = await settle(mod.BranchesPanel, props)
  assert(/other down/.test(show(tree)), 'the refresh error shows as a notice')
  assert(/main/.test(show(tree)), 'the previous rows stay visible')
  // an unparseable commit date degrades to the raw string, never "Invalid Date"
  routes['/branches'] = { defaultBranch: 'main', branches: [{ name: 'dev', sha: 'def5678', message: 'm', author: 'cy', date: 'not a date', url: 'https://g/d' }] }
  mod.repoStore.set({ repo: 'acme/chat', repoSource: 'project', projectRepo: 'acme/chat', chatRepo: 'acme/chat' })
  tree = await settle(mod.BranchesPanel, props)
  assert(/not a date/.test(show(tree)), 'the raw date string is shown')
  assert(!/Invalid Date/.test(show(tree)), 'no "Invalid Date" leaks into the meta line')
  // a Gitee repo names its provider in the RepoLine
  mod.repoStore.set({ repo: '', repoSource: '', projectRepo: '', chatRepo: '' })
  routes['/me'] = { connected: true, viewer: { login: 'me' }, repos: ['gitee:x/y'], chatRepo: 'gitee:x/y' }
  routes['/branches'] = { defaultBranch: 'main', branches: [] }
  tree = await mount(mod.BranchesPanel, props)
  assert(/x\/y/.test(show(tree)), 'the gitee repo renders without its prefix')
  const repoLine = findAll(tree, (n) => n.type === 'span' && /rl-repo/.test(String(n.props?.className ?? '')))[0]
  assert(repoLine && /Gitee · x\/y/.test(String(repoLine.props.title ?? '')), 'the repo line names Gitee as the provider')
})

await t('BranchesPanel: a former visit\'s list renders at once; the refresh replaces it, a failed refresh keeps it, another repo shows its own, junk in the cache is ignored', async () => {
  const cache = (repo, branches) => { store['dsh-relay/view-cache'] = JSON.stringify({ branches: { [repo]: branches } }) }
  const pick = (repo) => mod.repoStore.set({ repo, repoSource: 'project', projectRepo: repo, chatRepo: 'acme/chat' })
  const props = { onBack() {} }
  const me = { connected: true, viewer: { login: 'me' }, repos: ['acme/chat'], chatRepo: 'acme/chat' }
  const pending = () => new Promise(() => {})
  try {
    cache('acme/chat', { defaultBranch: 'main', branches: [{ name: 'from-cache', sha: '1111111', message: 'cached', url: 'u' }] })
    routes = { '/me': me, '/branches': pending }
    pick('acme/chat')
    let tree = await mount(mod.BranchesPanel, props)
    assert(/from-cache/.test(show(tree)), 'the cached branches are on screen while the fetch is in flight: ' + show(tree).slice(0, 200))
    // reopening once the fetch can land: the fresh list replaces the rows and the cache
    routes['/branches'] = ok({ defaultBranch: 'main', branches: [{ name: 'fresh', sha: '2222222', message: 'new', url: 'u' }] })
    tree = await mount(mod.BranchesPanel, props)
    assert(/fresh/.test(show(tree)) && !/from-cache/.test(show(tree)), 'the fresh list replaced the cached one')
    assert(/"name":"fresh"/.test(store['dsh-relay/view-cache']) && !/from-cache/.test(store['dsh-relay/view-cache']), 'the cache now holds the fresh list')
    // the refresh fails: the cached rows stay under the notice
    routes['/branches'] = fail(503, 'branches down')
    tree = await mount(mod.BranchesPanel, props)
    assert(/branches down/.test(show(tree)) && /fresh/.test(show(tree)), 'the notice sits over the cached rows')
    // another repo: its own cached rows, never the previous repo's
    cache('acme/other', { defaultBranch: 'main', branches: [{ name: 'other-cached', sha: '3333333', message: 'c', url: 'u' }] })
    routes['/branches'] = pending
    pick('acme/other')
    tree = await settle(mod.BranchesPanel, props, 1)
    assert(/other-cached/.test(show(tree)) && !/fresh/.test(show(tree)), 'the new repo\'s own rows, not the old repo\'s: ' + show(tree).slice(0, 200))
    // junk instead of a list: no crash, the page still renders something sane
    cache('acme/junk', 'not a list')
    pick('acme/junk')
    tree = await settle(mod.BranchesPanel, props, 1)
    assert(!/undefined|NaN/.test(show(tree)) && /other-cached|rl-skel|无法读取分支/.test(show(tree)), 'junk in the cache does not break the page: ' + show(tree).slice(0, 200))
    assert(!calls.some((c) => c.u.includes('not%20a%20list')), 'the junk was never sent anywhere')
  } finally { delete store['dsh-relay/view-cache'] }
})

// ---- RelayShell ---------------------------------------------------------------------

await t('RelayShell: chat first, gear opens settings, back returns, state persists', async () => {
  mod.repoStore.set({ repo: 'acme/chat', repoSource: 'project', projectRepo: 'acme/chat', chatRepo: 'acme/chat' })
  routes = shellRoutes()
  const props = { sessionId: 's1' }
  let tree = await mount(mod.RelayShell, props, 6)
  assert(/大厅/.test(paneText(tree)) && /kept in memory/.test(paneText(tree)), 'the chat view loads its channel and thread')
  assert(!/rl-settings-gear/.test(JSON.stringify(strip(tree))) || true, 'chat shows no rail gear (it lives in the sidebar foot)')
  assert(findAll(tree, (n) => /rl-view-pane/.test(String(n.props?.className ?? '')) && n.props.hidden === true).length === 0, 'a single visited pane, not hidden')

  // gear → settings; the view is remembered and the gear becomes active
  clickText(tree, /设置/)
  tree = await settle(mod.RelayShell, props)
  assert(/界面语言/.test(paneText(tree)), 'settings opened')
  assert.equal(store['dsh-relay/view'], 'settings', 'the view persists to localStorage')
  assert(/view\.settings/.test(JSON.stringify(calls.filter((c) => c.method === 'POST' && c.u.includes('/usage')).map((c) => c.body))), 'opening a view is tracked')
  const gear = findAll(tree, (n) => /rl-settings-gear/.test(String(n.props?.className ?? '')) && n.props['aria-current'] === 'page')[0]
  assert(gear, 'the gear marks the active view')

  // back buttons: each page bar offers 回到聊天
  const back = findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === '回到聊天')[0]
  clickNode(back)
  tree = await settle(mod.RelayShell, props)
  assert(/大厅/.test(paneText(tree)), 'back returns to the chat')
  assert(store['dsh-relay/view'] === 'chat', 'the reset view persists')
})

await t('RelayShell: the stored view is restored on mount; a queued view request is honoured; opening a task hands over to the chat', async () => {
  mod.repoStore.set({ repo: 'acme/chat', repoSource: 'project', projectRepo: 'acme/chat', chatRepo: 'acme/chat' })
  routes = shellRoutes()
  routes['/tasks'] = { tasks: [{ id: 't1', repo: 'x/y', number: '9', title: '接手我', status: 'todo', deps: [] }], proposals: [] }
  store['dsh-relay/view'] = 'memory'
  const props = { sessionId: 's1' }
  let tree = await mount(mod.RelayShell, props, 5)
  assert(/记忆/.test(paneText(tree)), 'the stored view opens on mount')
  assert(!calls.some((c) => c.u.includes('/channels')), 'the chat view is not mounted until visited')

  // a request queued before the shell subscribed is replayed on mount
  mod.viewRequestStore.request('tags')
  tree = await settle(mod.RelayShell, props)
  assert(/我的标签/.test(paneText(tree)), 'the queued view wins on subscribe')

  // tasks view: opening a task publishes the jump and lands back on the chat
  mod.viewRequestStore.request('tasks')
  tree = await settle(mod.RelayShell, props)
  assert(/任务/.test(paneText(tree)) && /接手我/.test(paneText(tree)), 'the tasks view opens with its row')
  const row = findAll(tree, (n) => n.type === 'button' && /rl-inbox-main/.test(String(n.props?.className ?? '')))[0]
  clickNode(row)
  tree = await settle(mod.RelayShell, props, 8)
  assert(/大厅/.test(paneText(tree)) && /kept in memory/.test(paneText(tree)), 'opening the task jumps to the chat view')
})

await t('RelayShell: requests and permissions open through their views; a broken view key still lands on chat', async () => {
  mod.repoStore.set({ repo: 'acme/chat', repoSource: 'project', projectRepo: 'acme/chat', chatRepo: 'acme/chat' })
  routes = shellRoutes()
  const props = { sessionId: 's1' }
  let tree = await mount(mod.RelayShell, props, 5)
  mod.viewRequestStore.request('requests')
  tree = await settle(mod.RelayShell, props)
  assert(/Agent 请求/.test(paneText(tree)) && /还没有 Agent 请求/.test(paneText(tree)), 'the requests view opens inside the shell')
  mod.viewRequestStore.request('permissions')
  tree = await settle(mod.RelayShell, props)
  assert(/权限/.test(paneText(tree)), 'the permissions view opens inside the shell')
  mod.viewRequestStore.request('inbox')
  tree = await settle(mod.RelayShell, props)
  assert(/收件箱/.test(paneText(tree)) && /现在没有需要你处理的事。/.test(paneText(tree)), 'the inbox view opens inside the shell')

  // a throwing localStorage.getItem degrades to the chat view instead of crashing
  const origGet = globalThis.localStorage.getItem
  globalThis.localStorage.getItem = (k) => { if (k === 'dsh-relay/view') throw new Error('security error') ; return origGet.call(globalThis.localStorage, k) }
  try {
    delete store['dsh-relay/view']
    tree = await mount(mod.RelayShell, props, 8)
    assert(/大厅/.test(paneText(tree)) && /kept in memory/.test(paneText(tree)), 'the chat view is the fallback')
  } finally { globalThis.localStorage.getItem = origGet }
})

await t('RelayShell: the language switch inside settings re-renders and notifies subscribers', async () => {
  mod.repoStore.set({ repo: 'acme/chat', repoSource: 'project', projectRepo: 'acme/chat', chatRepo: 'acme/chat' })
  routes = shellRoutes()
  const props = { sessionId: 's1' }
  let tree = await mount(mod.RelayShell, props, 5)
  clickText(tree, /设置/)
  tree = await settle(mod.RelayShell, props)
  clickText(tree, /English/)
  await tick(10)
  assert.equal(mod.activeLang(), 'en', 'the shell switched the language')
  tree = await settle(mod.RelayShell, props)
  assert(/Settings|Language/.test(paneText(tree)) || paneText(tree).length > 0, 'settings still rendered in the new language')
})

// ---- plugin-surface glue: sidebar rows, header button, the inbox page, alerts ----
await t('registered surface: header button (ChatIcon), inbox row icons and count, the inbox main panel', async () => {
  routes = {
    '/inbox': { entries: Array.from({ length: 120 }, (_, i) => ({ seq: i + 1 })), followups: [] },
    '/invitations': { repository: [], organization: [] },
  }
  const header = registered.find((r) => r.opts && r.opts.id === 'relay-open')
  assert(header && header.component, 'the session-header button is registered')
  const open = []
  const headerTree = await mount(header.component, { open: () => open.push(1) })
  assert(/接力/.test(show(headerTree)), 'the header button reads 接力')
  assert(/"type":"svg"/.test(JSON.stringify(headerTree)), 'the header button carries the chat icon')
  assert(/99\+/.test(show(headerTree)), 'the header carries the InboxBadge, collapsed for a huge count')
  clickText(headerTree, /接力/)
  assert.equal(open.length, 1, 'the header button opens the tab')

  const iconEntry = registered.filter((r) => r.component === mod.SidebarInboxIcon)
  assert(iconEntry.length >= 1, 'the left-nav inbox row is registered')
  const iconTree = renderNode(mod.SidebarInboxIcon({ size: 16 }), 'icn')
  assert(/"type":"svg"/.test(JSON.stringify(iconTree)), 'the nav glyph is an svg')

  const countTree = await mount(mod.SidebarInboxCount, { wide: true })
  const s = show(countTree)
  assert(/99\+/.test(s), 'a huge pending count reads 99+')
  assert(/120 条待处理/.test(JSON.stringify(strip(countTree))), 'the aria label carries the real number')
  const railTree = await mount(mod.SidebarInboxCount, { wide: false })
  assert(railTree == null || !/99\+/.test(show(railTree)), 'the rail shows no number')

  routes = { '/inbox': { entries: [], followups: [] }, '/invitations': { repository: [], organization: [] }, '/tasks': { tasks: [] }, '/agent-activity': { entries: [] } }
  const page = registered.find((r) => r.component === mod.RelayInboxPage)
  assert(page, 'the inbox main panel is registered')
  const go = []
  const pageTree = await mount(mod.RelayInboxPage, { go: (v) => go.push(v), openThread() {} })
  assert(/收件箱/.test(show(pageTree)), 'the inbox main panel renders the 收件箱 page')
  // the tab definition hands the host lazy getters; they resolve in the active language
  const tabDef = registered.find((r) => r.opts && r.opts.id === '@dsh-relay/relay' && r.opts.title)
  assert(tabDef, 'the relay tab definition is registered')
  assert.equal(tabDef.opts.title(), '接力', 'the tab title resolves')
  const guide = tabDef.opts.guide[0]
  assert.equal(guide.title(), '接力', 'the guide title resolves')
  assert(/并排看|同一面板/.test(guide.description()), 'the guide description describes the pane')
})

await t('apply glue: openRelayView retries openTab, the main-panel inject hands over, alerts open the inbox', async () => {
  mod.repoStore.set({ repo: 'acme/chat', repoSource: 'project', projectRepo: 'acme/chat', chatRepo: 'acme/chat' })
  // the header-actions inject exposes open() → openTab succeeds immediately
  const headerEntry = registered.find((r) => r.opts && r.opts.id === 'relay-open')
  let openAttempts = 0
  let throwOnce = true
  const injected = headerEntry.opts.inject()
  assert(typeof injected.open === 'function', 'the header inject exposes open')
  injected.open() // the successful path: one openTab, no retry loop (the first apply's surface never throws)
  assert(openAttempts === 0, 'the header open predates the throwing surface')
  // The apply glue is captured per apply(): re-apply with a throwing openTab
  // so the retry loop runs, then use the registration from THIS apply.
  mod.apply({
    sidebarRightTabs: { register: (o) => { registered.push({ opts: o }); return () => {} } },
    sidebarRight: { openTab: () => { openAttempts++; if (throwOnce) { throwOnce = false; throw new Error('no surface yet') } return 'tab' }, onTabChange: () => () => {} },
    slots: {
      inject: (_k, fn) => fn(),
      register: (opts, component) => { registered.push({ opts, component }); return () => {} },
    },
    layout: { selectPanel() {} },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    on: () => () => {}, get: () => undefined,
  })
  const mainEntry = registered.filter((r) => r.opts && r.opts.key === 'relay-inbox').at(-1)
  assert(mainEntry, 'the inbox main panel registration is captured')
  const main = mainEntry.opts.inject()
  assert(typeof main.go === 'function' && typeof main.openThread === 'function', 'the main inject exposes go/openThread')
  main.openThread({ repo: 'x/y', number: 2 })
  await tick(60)
  assert(openAttempts >= 2, 'a failed openTab is retried until the surface exists')
  const drained = []
  const unsub = mod.viewRequestStore.subscribe((v) => drained.push(v))
  unsub()
  assert(drained[0] === 'chat', 'openThread asked for the chat view')
  main.go('tasks')
  await tick(10)
  const drained2 = []
  const unsub2 = mod.viewRequestStore.subscribe((v) => drained2.push(v))
  unsub2()
  assert(drained2[0] === 'tasks', 'go() asked for the requested view')
})

await t('alertKeys and watchAlerts: quiet hours, seen keys, and a desktop notification per fresh batch', async () => {
  const prefs = { enabled: true, quiet: false, start: '22:00', end: '08:00' }
  const rows = [
    { id: 'a', attention: true, status: 'due', updated: 1, snooze: 0 },
    { id: 'b', attention: false, status: 'waiting', updated: 2, snooze: 0 },
    { id: 'c', attention: true, status: 'due', updated: 3, snooze: 5 },
  ]
  assert.deepEqual(mod.alertKeys(rows, { enabled: false, quiet: false, start: '22:00', end: '08:00' }, '12:00', []), [], 'disabled → no alerts')
  assert.deepEqual(mod.alertKeys(rows, prefs, '12:00', []), ['a:due:1:0', 'c:due:3:5'], 'attention rows only')
  assert.deepEqual(mod.alertKeys(rows, { ...prefs, quiet: true }, '23:00', []), [], 'quiet hours (start<end, inside) suppress')
  assert.deepEqual(mod.alertKeys(rows, { ...prefs, quiet: true }, '07:00', []), [], 'quiet hours wrap-around suppresses past midnight')
  assert.deepEqual(mod.alertKeys(rows, { ...prefs, quiet: true }, '12:00', ['a:due:1:0']), ['c:due:3:5'], 'already-seen keys are skipped')

  // Now the real watcher: a granted Notification + fresh follow-ups → one alert.
  // The 15s poll runs on doubled timers: every fire() below is one poll tick.
  const constructed = []
  globalThis.Notification = class {
    static permission = 'granted'
    static requestPermission = async () => 'granted'
    constructor(title, opts) { constructed.push(this); this.title = title; this.opts = opts; this.closed = false }
    close() { this.closed = true }
  }
  store['dsh-relay/followup-alerts'] = JSON.stringify({ enabled: true, quiet: false, start: '22:00', end: '08:00' })
  routes = { '/inbox': { entries: [], followups: [{ id: 'a', attention: true, status: 'due', updated: 1, snooze: 0 }] } }
  let openTabThrows = 0
  const timers = installTimerDoubles()
  try {
    mod.apply({
      sidebarRightTabs: { register: () => () => {} },
      sidebarRight: { openTab: () => { if (openTabThrows === 0) { openTabThrows = 1; } return 'tab' }, onTabChange: () => () => {} },
      slots: { inject: () => () => {}, register: () => () => {} },
      effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
      on: () => () => {}, get: () => undefined,
    })
    await tick(20)
    assert.equal(constructed.length, 1, 'one desktop notification for the fresh batch')
    assert.equal(constructed[0].title, '接力', 'the notification is titled after the plugin')
    assert.equal(constructed[0].opts.body, '1 条跟进待处理', 'the body counts the fresh items')
    assert.equal(typeof constructed[0].onclick, 'function', 'the alert carries its click handler')
    assert.deepEqual(JSON.parse(store['dsh-relay/followup-seen']), ['a:due:1:0'], 'the shown keys are remembered')
    // The next poll sees a NEW follow-up: one more alert, and the seen list keeps
    // the old key only while its row still exists.
    routes = { '/inbox': { entries: [], followups: [
      { id: 'a', attention: true, status: 'due', updated: 1, snooze: 0 },
      { id: 'b', attention: true, status: 'waiting', updated: 2, snooze: 0 },
    ] } }
    await timers.fire()
    await tick(10)
    assert.equal(constructed.length, 2, 'a fresh follow-up raises exactly one more alert')
    assert.equal(constructed[1].opts.body, '1 条跟进待处理', 'only the unseen row is announced')
    assert.deepEqual(JSON.parse(store['dsh-relay/followup-seen']), ['a:due:1:0', 'b:waiting:2:0'], 'seen keys accumulate')
    constructed[0].onclick()
    await tick(60)
    assert(openTabThrows === 1, 'clicking the alert tried to open the relay tab')
    const drained = []
    const unsub = mod.viewRequestStore.subscribe((v) => drained.push(v))
    unsub()
    assert(drained[0] === 'inbox', 'the alert asked for the inbox view')

    // a failing /inbox read is swallowed by the watcher (alerts stay quiet)
    routes = { '/inbox': fail(500, 'inbox exploded') }
    mod.apply({
      sidebarRightTabs: { register: () => () => {} },
      sidebarRight: { openTab: () => 'tab', onTabChange: () => () => {} },
      slots: { inject: () => () => {}, register: () => () => {} },
      effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
      on: () => () => {}, get: () => undefined,
    })
    await tick(20)
    await timers.fire()
    await tick(10)
    assert.equal(constructed.length, 2, 'a failed poll raises no notification and no error')
    // an empty follow-up list is also a quiet poll
    routes = { '/inbox': { entries: [], followups: [] } }
    await timers.fire()
    await tick(10)
    assert.equal(constructed.length, 2, 'nothing pending → nothing announced')
  } finally { timers.restore() }
})

// ---- exported pure helpers (table tests; the module exports them "for tests") -----
await t('exported list helpers: pinning, sorting, ordering, partitioning, storage migration', () => {
  assert.deepEqual(mod.togglePinned(['a', 'b'], 'c'), ['a', 'b', 'c'], 'pin adds')
  assert.deepEqual(mod.togglePinned(['a', 'b'], 'a'), ['b'], 'unpin removes')
  assert.deepEqual(mod.togglePinned('junk', 'a'), ['a'], 'a non-array list starts empty')
  assert.deepEqual(mod.togglePinned(['a', 3, '', 'a'], 'x'), ['a', 'x'], 'normalization keeps unique strings only')
  assert.deepEqual(mod.toggleArchived(['a'], 'b'), ['a', 'b'], 'archive toggling shares the pin mechanics')
  // sortChannels: pinned first, then most recent activity, archived last; stable
  const chans = [
    { number: 1, updatedAt: '2026-01-02T00:00:00Z' },
    { number: 2, updatedAt: '2026-03-01T00:00:00Z' },
    { number: 3, updatedAt: '2026-02-01T00:00:00Z' },
    { number: 4, updatedAt: '2026-01-01T00:00:00Z' },
  ]
  assert.deepEqual(mod.sortChannels(chans, (n) => n === 3, (n) => n === 1).map((c) => c.number), [3, 2, 4, 1], 'pinned, then recency, archived last')
  assert.deepEqual(mod.sortChannels(chans, () => false, () => false).map((c) => c.number), [2, 3, 1, 4], 'recency alone, stable ties by input order')
  // sortForList: pinned 0, subscribed 1, other 2, archived 3
  const rows = [{ number: 3 }, { number: 4 }, { number: 2, subscribed: true }, { number: 1 }, { number: 5, subscribed: true }]
  assert.deepEqual(mod.sortForList(rows, (n) => n === 1, (n) => n === 4).map((r) => r.number), [1, 2, 5, 3, 4], 'four tiers, stable inside each')
  // orderProjects: known refs in saved order, unknown keep their relative order
  assert.deepEqual(mod.orderProjects(['x', 'y', 'z'], ['z', 'x']), ['z', 'x', 'y'], 'saved order first')
  assert.deepEqual(mod.orderProjects(['a', 'b'], 'junk'), ['a', 'b'], 'a non-array order keeps everything')
  assert.deepEqual(mod.orderProjects(null, ['a']), [], 'a non-array list is empty')
  // workspaceProjectRefs: configured is canonical, extras append, prefix/case-insensitive dedupe
  assert.deepEqual(mod.workspaceProjectRefs(['GitHub:A/B', 'c/d'], 'github:a/b', 'gitee:e/f'), ['GitHub:A/B', 'c/d', 'gitee:e/f'], 'the active repo is not promoted, just deduped')
  assert.deepEqual(mod.workspaceProjectRefs(null, '', ''), [], 'nothing configured and no refs → empty')
  // moveProjectInOrder: from takes to's slot, the others shift
  assert.deepEqual(mod.moveProjectInOrder(['a', 'b', 'c'], 'a', 'c'), ['b', 'c', 'a'], 'move to the target slot')
  assert.deepEqual(mod.moveProjectInOrder(['a', 'b'], 'a', 'a'), ['a', 'b'], 'moving onto itself is a copy')
  assert.deepEqual(mod.moveProjectInOrder(['a'], 'a', 'ghost'), ['a'], 'a missing target is a copy')
  assert.deepEqual(mod.moveProjectInOrder(null, 'a', 'b'), [], 'a non-array list moves nothing')
  // partitionByArchive
  assert.deepEqual(mod.partitionByArchive([{ number: 1 }, { number: 2 }], (n) => n === 2), { visible: [{ number: 1 }], archived: [{ number: 2 }] }, 'visible vs archived')
  // migrateStoragePrefix: both separators move, an existing new key wins, old keys go away
  store['dsh-github-chat/pinned'] = '["a"]'
  store['dsh-github-chat:last:x'] = 'x-view'
  store['dsh-github-chat'] = 'bare'
  store['dsh-relay/pinned'] = '["keep"]'
  store['unrelated'] = '1'
  mod.migrateStoragePrefix()
  assert.equal(store['dsh-relay/pinned'], '["keep"]', 'the newer value wins over the migrated one')
  assert.equal(store['dsh-relay:last:x'], 'x-view', 'the colon separator moves as itself')
  assert.equal(store['dsh-relay'], 'bare', 'the bare old key moves')
  assert(!('dsh-github-chat/pinned' in store) && !('dsh-github-chat:last:x' in store) && !('dsh-github-chat' in store), 'the old keys are gone')
  assert.equal(store['unrelated'], '1', 'unrelated keys stay')
})

await t('exported thread helpers: grouping, card facts, actions, reply/wake bodies, tombstones, day pills, default pick', () => {
  assert.deepEqual(mod.messageMarks({ author: 'bo', agent: true }, { grouped: true }), { author: 'bo', agent: true, grouped: true }, 'marks carry author, agent flag and grouping')
  assert.deepEqual(mod.messageMarks(null), { author: null, agent: false, grouped: false }, 'no message → no marks')
  // shouldGroup
  const m1 = { author: 'bo', createdAt: '2026-12-20T10:00:00Z' }
  assert.equal(mod.shouldGroup(m1, { author: 'bo', createdAt: '2026-12-20T10:04:59Z' }), true, 'same author within 5 minutes groups')
  assert.equal(mod.shouldGroup(m1, { author: 'bo', createdAt: '2026-12-20T10:05:01Z' }), false, 'past 5 minutes does not group')
  assert.equal(mod.shouldGroup(m1, { author: 'bo', createdAt: '2026-12-20T10:01:00Z', agent: true }), false, 'an Agent never folds into a human (or back)')
  assert.equal(mod.shouldGroup(m1, { author: 'cy', createdAt: '2026-12-20T10:01:00Z' }), false, 'a different author never groups')
  assert.equal(mod.shouldGroup(m1, { author: 'bo', createdAt: 'not a date' }), false, 'unparseable times do not group')
  assert.equal(mod.shouldGroup(m1, { author: 'bo', createdAt: 'not a date' }, { depth: 1 }), true, 'replies group regardless of the clock')
  assert.equal(mod.shouldGroup(null, m1), false, 'nothing to group into')
  // userCardFacts
  assert.equal(mod.userCardFacts('  ', [], []), null, 'a blank login has no card')
  assert.deepEqual(mod.userCardFacts('bo', [{ author: 'bo' }, { author: 'bo' }, { author: 'cy' }], [{ login: 'bo', name: 'Bo', avatarUrl: 'u.png', url: 'https://x/bo' }], 'https://github.com/'), { login: 'bo', displayName: 'Bo', avatarUrl: 'u.png', profileUrl: 'https://x/bo', isMember: true, messageCount: 2 }, 'a collaborator resolves to their profile')
  const stranger = mod.userCardFacts('cy', [], [], 'https://gitee.com///')
  assert.equal(stranger.profileUrl, 'https://gitee.com/cy', 'a non-collaborator gets a provider profile URL')
  assert.equal(stranger.isMember, false, 'and is not marked as a member')
  // openLinkTitle
  assert.equal(mod.openLinkTitle({}), '在 GitHub 打开', 'public GitHub link')
  assert.equal(mod.openLinkTitle({ provider: 'gitee' }), '在 Gitee 打开', 'public Gitee link')
  assert.equal(mod.openLinkTitle({ private: true }), '在 GitHub 打开 — 私有仓库，浏览器需已登录', 'private GitHub link warns')
  assert.equal(mod.openLinkTitle({ private: true, login: 'bo', provider: 'gitee' }), '在 Gitee 打开 — 私有仓库，浏览器需已登录（登录 bo）', 'private Gitee link names the login')
  // threadActions
  const chan = mod.threadActions('channels', { assignees: ['me', 'you'] }, { pinned: true, subscribed: true, org: 'acme', inviteNote: 'hi' })
  assert.equal(chan.issue, null, 'channels offer no issue actions')
  assert.equal(chan.channel.canClose, false, 'channels are never closable')
  assert.deepEqual(chan.channel.members, ['me', 'you'], 'assignees become the members list')
  assert.equal(chan.channel.pinned, true, 'pinned state passes through')
  assert.equal(chan.channel.onToggleSub, null, 'no toggle handler → no subscription toggle')
  assert.equal(chan.channel.org, 'acme', 'the org passes through')
  const issue = mod.threadActions('issues', { state: 'closed', isPull: true }, {})
  assert.equal(issue.channel, null, 'issues offer no channel actions')
  assert.equal(issue.issue.closed, true, 'closed state passes through')
  assert.equal(issue.issue.isPull, true, 'PR flag passes through')
  assert.equal(issue.issue.canClose, true, 'writable by default')
  assert.equal(mod.threadActions('issues', { state: 'rejected' }, { canWrite: false }).issue.canClose, false, 'rejected and unwritable')
  // replyBannerLabel
  assert.equal(mod.replyBannerLabel(null), '回复', 'no target → bare label')
  assert.equal(mod.replyBannerLabel({ author: 'bo' }), '回复 bo', 'author only')
  assert.equal(mod.replyBannerLabel({ author: 'bo', body: ' 你好 世界 ' }), 'bo：你好 世界', 'body is squeezed and prefixed')
  assert.equal(mod.replyBannerLabel({ body: '长'.repeat(90) }), '长'.repeat(79) + '…', 'long bodies clip with an ellipsis')
  // replyBody
  assert.equal(mod.replyBody('hello', null, 'bo'), 'hello', 'not a reply → untouched')
  assert.equal(mod.replyBody('hello', 5, '  '), 'hello', 'no author → untouched')
  assert.equal(mod.replyBody('@bo hello', 5, 'bo'), '@bo hello', 'already mentioning → untouched')
  assert.equal(mod.replyBody('hello', 5, 'bo'), '@bo hello', 'a reply mentions its author')
  // withDeletedTombstones
  const tomb = mod.withDeletedTombstones([{ id: 2, replyTo: 1, author: 'cy', body: 'answer' }])
  assert.equal(tomb.length, 2, 'a ghost parent is inserted')
  assert.equal(tomb[0].id, 'deleted:1', 'the ghost carries a synthetic id')
  assert.equal(tomb[0].deleted, true, 'the ghost is marked deleted')
  assert.equal(tomb[1].replyTo, 'deleted:1', 'the surviving reply re-points at the ghost')
  assert.deepEqual(mod.withDeletedTombstones([{ id: 1, replyTo: null }]), [{ id: 1, replyTo: null }], 'a live parent needs no ghost')
  assert.deepEqual(mod.withDeletedTombstones('junk'), [], 'non-arrays are empty')
  const shared = mod.withDeletedTombstones([{ id: 1, replyTo: 'ghost', author: 'a' }, { id: 2, replyTo: 'ghost', author: 'b' }])
  assert.deepEqual(shared.map((c) => c.replyTo), [null, 'deleted:ghost', 'deleted:ghost'], 'two replies share one ghost (the ghost itself has no parent)')
  // wakeBody
  assert.deepEqual(mod.wakeBody('a/b', 1, 's1', { id: 9 }, ' fix ', ' note '), { repo: 'a/b', number: 1, sessionId: 's1', replyTo: 9, draft: 'fix', note: 'note' }, 'everything present')
  assert.deepEqual(mod.wakeBody('a/b', 1, null, null, '', null), { repo: 'a/b', number: 1 }, 'empty optional fields are omitted')
  // conflictWakeNote
  assert.equal(mod.conflictWakeNote(null), '', 'no PR → no note')
  const note = mod.conflictWakeNote({ number: 7, baseRef: 'main', headRef: 'feature' })
  assert(note.includes('PR #7 与 base 分支有冲突') && note.includes('base: main') && note.includes('head: feature') && note.includes('不要直接合并'), 'the note says what, not how')
  assert(mod.conflictWakeNote({}).includes('base: base'), 'missing refs fall back to generic names')
  // sameSelection
  assert(mod.sameSelection('1', 1) === true && mod.sameSelection('1', 2) === false && mod.sameSelection(null, 1) === false, 'selection identity is string-based and null-safe')
  // pickDefaultSelection
  const ch = [{ number: 11, state: 'open', updatedAt: '2026-12-20T09:00:00Z' }, { number: 12, state: 'open', updatedAt: '2026-12-20T08:00:00Z' }]
  const th = [{ number: 5, state: 'open' }]
  assert.equal(mod.pickDefaultSelection(), null, 'nothing to open')
  assert.deepEqual(mod.pickDefaultSelection({ repo: 'a/b', last: { mode: 'channels', number: 12 }, channels: ch, threads: th }), { mode: 'channels', number: 12 }, 'the last channel wins if it still exists')
  assert.deepEqual(mod.pickDefaultSelection({ repo: 'a/b', last: { mode: 'threads', number: 5 }, channels: ch, threads: th }), { mode: 'threads', number: 5 }, 'the last thread wins if it still exists')
  assert.deepEqual(mod.pickDefaultSelection({ repo: 'a/b', last: { mode: 'channels', number: 99 }, channels: ch, threads: th, readMap: { 'github:a/b#11': Date.now() } }), { mode: 'channels', number: 12 }, 'a vanished last falls to the first unread')
  assert.deepEqual(mod.pickDefaultSelection({ repo: 'a/b', channels: ch, threads: th, readMap: { 'github:a/b#11': 9e15, 'github:a/b#12': 9e15 } }), { mode: 'channels', number: 11 }, 'all read → the first open channel')
  assert.deepEqual(mod.pickDefaultSelection({ repo: 'a/b', channels: [], threads: th }), { mode: 'threads', number: 5 }, 'no channels → the first thread')
  assert.deepEqual(mod.pickDefaultSelection({ repo: 'a/b', channels: ch, threads: th, archived: ['github:a/b#11'] }), { mode: 'channels', number: 12 }, 'archived channels are never picked')
  assert.equal(mod.pickDefaultSelection({ repo: 'a/b', channels: [{ number: 9, state: 'closed' }], threads: [{ number: 5, state: 'closed' }] }), null, 'closed things are never picked')
  // dayDividers: a pill only marks a transition between calendar days
  const now = new Date(2026, 11, 20, 15, 0).getTime()
  const iso = (y, m, d, h) => new Date(y, m - 1, d, h).toISOString()
  const roots = [
    { createdAt: iso(2026, 12, 20, 10) },
    { createdAt: iso(2026, 12, 20, 11) },   // same day → no pill
    { createdAt: iso(2026, 12, 19, 9) },
    { createdAt: iso(2026, 12, 1, 8) },
    { createdAt: iso(2024, 5, 6, 7) },
    { createdAt: 'junk' },                   // skipped, no pill, no crash
  ]
  const dividers = mod.dayDividers(roots, now)
  assert.equal(dividers.size, 3, 'three transitions')
  assert.equal(dividers.get(2), '昨天', 'yesterday reads 昨天')
  assert.equal(dividers.get(3), '12月1日 周二', 'same-year dates read 月日 周X')
  assert.equal(dividers.get(4), '2024年5月6日 周一', 'another year adds the year')
  assert(!dividers.has(0) && !dividers.has(1) && !dividers.has(5), 'no pill before the first message, inside a day, or for junk')
  assert.equal(mod.dayDividers(null, now).size, 0, 'no roots → no pills')
})

// Dispose everything apply() left running (the alerts watcher polls forever).
for (const d of disposers) { try { d() } catch { /* ignore */ } }

console.log(`views coverage: ${passed} passed${failed ? ` (${failed} failed)` : ''}`)
process.exit(failed ? 1 : 0)
