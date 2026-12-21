// Load budgets: how many round trips, and how many upstream requests, each view
// needs before its data is on screen, and until nothing is in flight.
//
// Round trips, not milliseconds: one round is one wait on GitHub / Gitee, which
// is what the reader feels (0.3–0.8 s per round to GitHub from one machine,
// less to Gitee). The panel's own work is 5–20 ms once the Host answers, so
// these two numbers are the load speed. Endpoints the Host answers from memory
// or disk do not count as a round (/me is one: the Host looked the viewer up
// once at startup); neither does the fire-and-forget /usage ping.
//
// The budgets are the numbers measured when this file was written. Lower them
// when a change makes a view load sooner; a change that raises one fails here.
// RELAY_BUDGET_REPORT=1 also lists every upstream request with its round.
import assert from 'node:assert/strict'
import { loadClientModule } from './load-client.mjs'

let passed = 0
const t = async (m, fn) => { try { await fn(); passed++; console.log('  ok  ', m) } catch (e) { console.error('  FAIL', m, '\n', e); process.exitCode = 1 } }
const REPORT = Boolean(process.env.RELAY_BUDGET_REPORT)

globalThis.window = {
  __ModuleLoader__: { load() {} },
  innerWidth: 1280, innerHeight: 800,
  addEventListener() {}, removeEventListener() {},
}
globalThis.document = {
  addEventListener() {}, removeEventListener() {},
  documentElement: { lang: 'zh-CN' },
  createElement: () => ({ setAttribute() {}, remove() {}, style: {}, appendChild() {} }),
  body: { appendChild() {} }, head: { appendChild() {} },
}
const captured = loadClientModule()

// ---- fixtures (the shapes the Host's /api/relay routes return) -------------
const now = Date.now()
const iso = (minAgo) => new Date(now - minAgo * 60000).toISOString()
const P = 'acme/app', T = 'acme-team/chat', D = 'acme-design/chat'
const me = {
  connected: true,
  viewer: { login: 'octocat', name: 'alice Wang', avatarUrl: '' },
  repos: [P, T, D],
  chatRepo: T,
  spaces: [{ name: '团队', orgs: ['acme-team', 'acme-design'] }],
  provider: 'github',
  viewers: { github: { login: 'octocat', name: 'alice Wang', avatarUrl: '' } },
}
const channels = [
  { number: 21, title: '#app-dev', state: 'open', assignees: ['octocat'], comments: 9, updatedAt: iso(50), subscribed: true },
  { number: 22, title: '#发布', state: 'open', assignees: [], comments: 0, updatedAt: iso(900), subscribed: false },
]
const threads = [
  { number: 48, title: '右侧栏聊天面板的消息行重设计', state: 'open', author: 'octocat', comments: 5, updatedAt: iso(9) },
  { number: 47, title: 'fix: 频道列表在窄栏下换行', state: 'open', author: 'mira', comments: 3, updatedAt: iso(90), isPull: true },
]
const detail = {
  repo: P, number: 48,
  thread: { number: 48, title: threads[0].title, author: 'octocat', state: 'open', createdAt: iso(600), body: '现在消息行用了 17 种字号。' },
  comments: [
    { id: 1, author: 'octocat', body: '先把偏离规范的地方量出来：字号 17 种、圆角 16 种。', createdAt: iso(95) },
    { id: 2, author: 'mira', body: '看过了，**操作栏浮层** 这个方向对。', createdAt: iso(12) },
  ],
}
const channelDetail = {
  repo: P, number: 21,
  thread: { number: 21, title: '#app-dev', author: 'mira', state: 'open', createdAt: iso(3000), body: '这个频道聊 acme/app 的开发。' },
  comments: [{ id: 11, author: 'mira', body: '今晚发 1.4.0。', createdAt: iso(50) }],
}
const q = (u, k) => decodeURIComponent((new RegExp('[?&]' + k + '=([^&]*)').exec(u) || [])[1] || '')
const bodies = {
  '/me': me,
  '/setup/status': { viewers: { github: { login: 'octocat' } }, connected: true, repos: [P, T], github: true, gitee: false },
  '/project': { sessionId: 'sess-1', cwd: '/work/acme-app', repo: P, repos: [P], workspace: { id: 'ws-app', title: 'Acme', path: '/work' }, session: { title: '登录页联调' } },
  '/repo': (u) => ({ repo: q(u, 'repo'), private: true, url: 'https://github.com/' + q(u, 'repo'), viewerCanWrite: true, org: q(u, 'repo').split('/')[0] }),
  '/channels': (u) => ({ channels: q(u, 'repo') === P ? channels : q(u, 'repo') === T ? [{ ...channels[1], number: 11, title: '#大厅', comments: 42 }] : [] }),
  '/project/document/ensure': () => {
    return {
      repo: P,
      number: 23,
      issue: { number: 23, title: '项目文档', state: 'open', author: 'octocat', comments: 0, updatedAt: iso(1), url: 'https://github.com/acme/app/issues/23', assignees: [], labels: ['channel', 'relay-document'] },
      document: { topic: '' },
      created: true,
    }
  },
  '/threads': (u) => ({ threads: q(u, 'repo') === P ? threads : [] }),
  '/thread': (u) => (/number=21(&|$)/.test(u) ? channelDetail : detail),
  '/reactions': { supported: true, reactions: { 1: [{ content: '+1', count: 3, me: true }] } },
  '/inbox': { entries: [], followups: [{ id: 'f1', kind: 'remind', title: '问 @mira 要暗色主题的设计稿', at: new Date(now + 35 * 60000).toISOString(), status: 'pending', attention: true, repo: P, number: 48 }] },
  '/agent-activity': { entries: [{ id: 'a1', kind: 'reply', repo: P, number: 48, commentId: 9, body: '**Agent** 起草：对比度已经补到 AA。', at: now - 1000, title: threads[0].title }] },
  '/invitations': { repository: [], organization: [] },
  '/tasks': { tasks: [], proposals: [] },
  '/members': { repo: P, members: [{ login: 'octocat', name: 'alice Wang', role: 'admin', avatarUrl: '', url: '' }, { login: 'mira', name: 'Mira Chen', role: 'write', avatarUrl: '', url: '' }], participants: [] },
  '/org-members': (u) => ({ org: q(u, 'org'), members: ['octocat', 'mira'].map((login) => ({ login, avatarUrl: '', url: '' })) }),
  '/conventions': { shared: { entries: [] } },
  '/branches': { defaultBranch: 'main', branches: [{ name: 'main', sha: 'abc1234', message: 'feat', author: 'octocat', date: iso(30), url: '', isDefault: true }, { name: 'design/soft-wave', sha: 'def5678', message: '', author: 'mira', date: iso(400), url: '' }] },
  '/memory': {
    provider: 'github', digest: '', limits: { maxSlotChars: 4000, budgets: { workspace: 1200, personal: 600 } },
    contexts: [{ scope: 'workspace', label: '项目上下文', slots: [{ slot: 'decisions', label: '关键决策', content: 'Soft Wave：宿主 token 上的一层蓝色主操作。', updatedAt: iso(20), updatedBy: 'agent', revisions: [] }] }],
    slots: [{ slot: 'goal', label: '目标', content: '把消息行改成 token 驱动', updatedAt: iso(20), updatedBy: 'human', revisions: [] }],
  },
  '/memory/init': { status: 'ready', slots: {} },
  '/update': { current: '0.0.0', latest: '0.0.0' },
  '/pr': { repo: P, number: 47, pr: { number: 47, title: threads[1].title, body: '', state: 'open', draft: false, merged: false, additions: 1, deletions: 0, changedFiles: 1, mergeable: true, mergeableState: 'clean', author: 'mira', headRef: 'x', baseRef: 'main', url: '' }, files: [] },
}
const LOCAL = /^\/api\/relay\/(me|project|inbox|agent-activity|memory|usage|update|local-projects|profiles|setup\/status|followups)(?=[/?]|$)/

// ---- fetch: local endpoints answer at once; upstream ones wait for the round --
const store = new Map()
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)) },
  removeItem: (k) => { store.delete(k) },
  clear: () => store.clear(),
}
globalThis.EventSource = class { constructor() { this.onerror = null } close() {} }
let issued = []       // upstream requests, in issue order
let waiting = []      // thunks that answer the upstream requests of this round
let round = 0
globalThis.fetch = (url, init = {}) => {
  const u = String(url)
  const path = u.replace('/api/relay', '').split('?')[0]
  const hit = Object.keys(bodies).filter((k) => u.includes(k)).sort((a, b) => b.length - a.length)[0]
  const body = hit ? bodies[hit] : {}
  const res = { ok: true, status: 200, json: async () => (typeof body === 'function' ? body(u) : body), text: async () => JSON.stringify(body) }
  if (LOCAL.test(u) || path === '/usage' || (init.method && init.method !== 'GET')) return Promise.resolve(res)
  issued.push({ path, round })
  return new Promise((resolve) => waiting.push(() => resolve(res)))
}

// ---- a small hooks runtime: components keep their hooks by position ---------
const same = (a, b) => (!a || !b || a.length !== b.length ? false : a.every((x, i) => Object.is(x, b[i])))
const typeIds = new WeakMap()
let typeCount = 0
const typeId = (f) => { if (!typeIds.has(f)) typeIds.set(f, String(typeCount++)); return typeIds.get(f) }
const instances = new Map()
let cur = null
let queue = []       // effects scheduled by the render in progress
let dirty = false
const slot = () => { if (!(cur.cursor in cur.hooks)) cur.hooks[cur.cursor] = {}; return cur.hooks[cur.cursor++] }
const React = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState(init) {
    const s = slot()
    if (!('value' in s)) s.value = typeof init === 'function' ? init() : init
    return [s.value, (v) => { const next = typeof v === 'function' ? v(s.value) : v; if (!Object.is(next, s.value)) { s.value = next; dirty = true } }]
  },
  useRef(v) { const s = slot(); if (!('current' in s)) s.current = v; return s },
  useMemo(fn, deps) { const s = slot(); if (!same(s.deps, deps)) { s.deps = deps; s.value = fn() } return s.value },
  useCallback: (fn, deps) => React.useMemo(() => fn, deps),
  useEffect(fn, deps) {
    const s = slot()
    if (same(s.deps, deps)) return
    s.deps = deps; s.next = fn
    queue.push(s)
  },
}
function render(node, path) {
  if (node == null || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map((c, i) => render(c, path + '/' + i))
  if (typeof node.type === 'function') {
    const key = path + '#' + typeId(node.type)
    let inst = instances.get(key)
    if (!inst) { inst = { hooks: [], cursor: 0 }; instances.set(key, inst) }
    inst.cursor = 0
    const prev = cur
    cur = inst
    let out
    try { out = node.type(node.props) } finally { cur = prev }
    return render(out, key)
  }
  return { ...node, children: (node.children ?? []).map((c, i) => render(c, path + '>' + (node.props && node.props.key != null ? node.props.key : i))) }
}
const errors = []
// One module instance per open: within it the components must keep their identity,
// and a new one starts with empty module state, as after a reload.
let mod = null
const reopen = () => {
  mod = captured.factory((name) => {
    if (name === 'react') return React
    if (name.startsWith('@deepseek-ai/')) return {}
    throw new Error('unexpected require: ' + name)
  })
}
function renderAll() {
  dirty = false
  queue = []
  const tree = render({ type: mod.RelayShell, props: { sessionId: 'sess-1' }, children: [] }, 'r')
  for (const s of queue) {
    const fn = s.next; s.next = null
    try { if (s.cleanup) s.cleanup() } catch { /* ignore */ }
    try { s.cleanup = fn ? fn() : undefined } catch (e) { errors.push(String(e && e.message)) }
  }
  return tree
}
const yieldToTimers = () => new Promise((r) => setTimeout(r, 0))
async function drain() { for (let i = 0; i < 400; i++) await Promise.resolve(); await yieldToTimers(); for (let i = 0; i < 400; i++) await Promise.resolve() }
// Render until nothing changes and nothing new is in flight.
async function renderUntilQuiet() {
  let tree
  for (let i = 0; i < 60; i++) {
    tree = renderAll()
    await drain()
    if (!dirty && !queue.length) return tree
  }
  return tree
}
const texts = (node, out = []) => {
  if (node == null) return out
  if (typeof node === 'string' || typeof node === 'number') out.push(String(node))
  else if (Array.isArray(node)) node.forEach((c) => texts(c, out))
  else if (typeof node === 'object') (node.children ?? []).forEach((c) => texts(c, out))
  return out
}

// ---- the views and the text that marks "its data is on screen" --------------
const MARKERS = {
  chat: '右侧栏聊天面板的消息行重设计',          // a row of the Issue / PR list
  thread: '先把偏离规范的地方量出来',            // a comment body of the open thread
  branches: 'design/soft-wave',                  // a branch row
  members: 'Mira Chen',                          // a member row
  inbox: '问 @mira 要暗色主题的设计稿',          // a follow-up row
  memory: 'Soft Wave：宿主 token',               // a memory slot's content
  activity: '对比度已经补到 AA',                 // an Agent 动态 entry
}
// Cold: nothing in localStorage. Warm: the list / detail caches a former visit left.
async function measure(name, view, { thread, warm } = {}) {
  instances.clear(); store.clear(); errors.length = 0; reopen()
  const stage = () => {
    store.set('dsh-relay/view', view)
    if (thread) store.set('dsh-relay:last:' + P, JSON.stringify({ mode: 'threads', number: thread }))
    issued = []; waiting = []; round = 0
  }
  stage()
  if (warm) { await open(view, thread); instances.clear(); reopen(); stage() }
  const r = await open(view, thread)
  r.name = name; r.warm = Boolean(warm)
  return r
}
async function open(view, thread) {
  let tree = await renderUntilQuiet()
  const marker = MARKERS[view === 'chat' && thread ? 'thread' : view] || MARKERS[view]
  const shown = () => texts(tree).some((s) => s.includes(marker))
  let rounds = shown() ? 0 : null
  for (let i = 0; rounds === null && i < 12; i++) {
    const w = waiting.splice(0)
    for (const fn of w) fn()
    round++
    tree = await renderUntilQuiet()
    if (shown()) rounds = i + 1
  }
  // Let the rest of the view finish: the request total, and how many rounds until nothing is in flight.
  for (let i = 0; i < 12 && waiting.length; i++) { const w = waiting.splice(0); for (const fn of w) fn(); round++; tree = await renderUntilQuiet() }
  for (const k of [...store.keys()]) if (k.startsWith('dsh-relay:last:') || k === 'dsh-relay/view') store.delete(k)
  return {
    rounds,
    settled: round,
    before: issued.filter((r) => rounds === null || r.round < rounds).length,
    upstream: issued.length,
    paths: [...new Set(issued.map((r) => r.path))],
    // RELAY_BUDGET_REPORT=1: every upstream request, prefixed by its round (1 = the first batch)
    chain: issued.map((r) => `${r.round + 1}:` + r.path),
  }
}

const BUDGETS = {
  //                rounds              rounds        upstream requests
  //                to content          until quiet   before content (cold)   in all (cold)
  //                cold  warm           cold  warm
  'chat':          { rounds: [1, 0], settled: [2, 1], before: 15, total: 17 },
  // chat+thread counts one more request "before content" than at first measure: the
  // reactions request moved from after the comments to alongside /thread.
  'chat+thread':   { rounds: [2, 0], settled: [2, 1], before: 17, total: 17 },
  'branches':      { rounds: [1, 0], settled: [1, 1], before: 1,  total: 1 },
  // members asks for the repo facts and the contributors too (the 代码贡献 section,
  // added on main after this file was written): all five go out in one round.
  'members':       { rounds: [1, 0], settled: [1, 1], before: 5,  total: 5 },
  'inbox':         { rounds: [0, 0], settled: [1, 1], before: 0,  total: 2 },
  'memory':        { rounds: [0, 0], settled: [0, 0], before: 0,  total: 0 },
  'activity':      { rounds: [0, 0], settled: [0, 0], before: 0,  total: 0 },
}
const VIEWS = [['chat', 'chat', {}], ['chat+thread', 'chat', { thread: 48 }], ['branches', 'branches', {}], ['members', 'members', {}], ['inbox', 'inbox', {}], ['memory', 'memory', {}], ['activity', 'activity', {}]]

console.log('load budgets')
const results = []
for (const [name, view, opts] of VIEWS) {
  for (const warm of [false, true]) {
    await t(`${name}${warm ? ' (warm caches)' : ''}: within budget`, async () => {
      const r = await measure(name, view, { ...opts, warm })
      results.push(r)
      assert.deepEqual(errors, [], 'effects threw: ' + errors.join(' | '))
      const b = BUDGETS[name]
      assert.notEqual(r.rounds, null, 'the view never showed its data')
      assert.ok(r.rounds <= b.rounds[warm ? 1 : 0], `${r.rounds} round(s) to content, budget ${b.rounds[warm ? 1 : 0]}`)
      assert.ok(r.settled <= b.settled[warm ? 1 : 0], `${r.settled} round(s) until quiet, budget ${b.settled[warm ? 1 : 0]}`)
      assert.ok(r.before <= b.before, `${r.before} upstream requests before content, budget ${b.before}`)
      assert.ok(r.upstream <= b.total, `${r.upstream} upstream requests in all, budget ${b.total}`)
    })
  }
}
for (const r of results) {
  console.log(`  ${r.name.padEnd(12)} ${r.warm ? 'warm' : 'cold'}  rounds ${r.rounds}  settled ${r.settled}  before ${String(r.before).padStart(2)}  total ${String(r.upstream).padStart(2)}  ${r.paths.join(' ')}`)
}
if (REPORT) for (const r of results) console.log(`  ${r.name.padEnd(12)} ${r.warm ? 'warm' : 'cold'}  ${r.chain.join(' ')}`)
console.log(`load budgets: ${passed} passed${process.exitCode ? ' (with failures)' : ''}`)
process.exit(process.exitCode || 0)
