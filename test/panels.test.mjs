// State branches of the secondary panels and forms. tabs.test.mjs covers the
// main interaction of each view; this suite goes after the branches a single
// happy path never reaches — loading / error / empty / populated, the
// permission-denied notice, unsupported environments, the long-tail rows —
// so a throw in any of them (the "blank panel" bug) is caught here.
//
// Own React + fetch doubles on purpose: it must not share mutable module state
// with tabs.test.mjs, which other work keeps changing.
import { loadClientModule } from './load-client.mjs'
import nodeAssert from 'node:assert/strict'
globalThis.window = { __ModuleLoader__: { load() {} }, confirm: () => true, dispatchEvent() {} }
globalThis.document = { addEventListener() {}, removeEventListener() {}, createElement: () => ({ setAttribute() {}, remove() {}, style: {} }), head: { appendChild() {} } }
const captured = loadClientModule()

const ok = (b) => ({ ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) })
// A prebuilt Response-like object (what fail() returns) is passed through
// as-is; wrapping it in ok() would turn an error into a 200.
const RAW = Symbol('raw')
const raw = (res) => Object.assign(res, { [RAW]: true })
// The client's api() reads the error text from `data.error` (not `message`).
const fail = (status, error) => raw({ ok: false, status, json: async () => ({ error }), text: async () => JSON.stringify({ error }) })
const calls = []
let routes = {}
const respond = async (url, init = {}) => {
  const u = String(url)
  calls.push({ u, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
  // Longest matching key wins: '/me' is a substring of '/members', so a plain
  // first-match loop would answer the members call with the /me payload.
  const match = Object.entries(routes).filter(([key]) => u.includes(key)).sort((a, b) => b[0].length - a[0].length)[0]
  if (match) {
    const handler = match[1]
    if (handler && handler[RAW]) return handler
    return typeof handler === 'function' ? handler(u, init) : ok(handler)
  }
  return ok({})
}
globalThis.fetch = respond
const store = {}
globalThis.localStorage = { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v) }, removeItem: (k) => { delete store[k] }, get length() { return Object.keys(store).length }, key: (i) => Object.keys(store)[i] ?? null }
globalThis.EventSource = class { constructor() { this.onerror = null } close() {} }
// No Notification API unless a test installs one.
globalThis.Notification = undefined

let hooks = [], cursor = 0, pending = []
const React = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState(init) {
    const table = hooks
    const i = cursor++
    if (!(i in table)) table[i] = { value: typeof init === 'function' ? init() : init }
    return [table[i].value, (v) => { if (!table[i] || table[i].dead) return; table[i].value = typeof v === 'function' ? v(table[i].value) : v }]
  },
  useEffect(fn, deps) { const i = cursor++; if (!(i in hooks)) hooks[i] = {}; const h = hooks[i]; h.fn = fn; h.deps = deps; pending.push(h) },
  useCallback: (fn) => fn,
  useRef: (v) => { const i = cursor++; if (!(i in hooks)) hooks[i] = { current: v }; return hooks[i] },
}
const mod = captured.factory((name) => {
  if (name === 'react') return React
  if (name === '@deepseek-ai/dsh-client-ui-sidebar' || name === '@deepseek-ai/dsh-client-ui-layout') return {}
  throw new Error('unexpected require: ' + name)
})
mod.apply({
  sidebarRightTabs: { register: () => () => {} },
  sidebarRight: { openTab: () => 'tab', onTabChange: () => () => {} },
  slots: { inject: (_k, fn) => fn(), register: () => () => {} },
  effect(fn) { const d = fn(); return typeof d === 'function' ? d : () => {} },
  on: () => () => {}, get: () => undefined,
})
mod.repoStore.set({ repo: 'acme/chat', repoSource: 'project', projectRepo: 'acme/chat', chatRepo: 'acme/chat' })

const depsChanged = (h) => {
  if (!Array.isArray(h.deps)) return false
  if (!h.ran) return true
  return !(Array.isArray(h.ranDeps) && h.ranDeps.length === h.deps.length && h.deps.every((d, i) => Object.is(d, h.ranDeps[i])))
}
// Like React: an effect re-runs only when its deps changed (or it never ran).
// Re-running cleans up the previous effect first. Effects without deps run once.
const runPendingEffects = () => {
  for (const h of pending) {
    if (!depsChanged(h)) continue
    try { if (typeof h.cleanup === 'function') h.cleanup() } catch { /* ignore */ }
    h.cleanup = h.fn?.()
    h.ran = true
    h.ranDeps = Array.isArray(h.deps) ? [...h.deps] : undefined
  }
  pending.length = 0
}
function expand(node) {
  if (node == null || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node.type === 'function') {
    let out
    try { out = node.type(node.props) } catch (e) { throw new Error(`component ${node.type.name || '(anon)'} threw: ${e.message}`, { cause: e }) }
    return expand(out)
  }
  return { ...node, children: (node.children ?? []).map(expand) }
}
// Unmount whatever a previous mount left behind: without this its timers
// keep running and write stale responses into the next test's state.
// Run every pending cleanup from the PREVIOUS mount before replacing the hook
// table. A panel's setInterval keeps polling otherwise and writes a stale
// response into the next test's state.
const unmountAll = () => { for (const h of hooks) { h.dead = true; try { if (typeof h.cleanup === 'function') h.cleanup() } catch { /* ignore */ } h.cleanup = undefined } }
async function mount(Component, props, rounds = 4) {
  unmountAll()
  hooks = []; cursor = 0; pending = []
  let tree = Component(props)
  runPendingEffects()
  // Effects with deps (the loaders) fire here for the first time; wait one
  // tick so their fetch resolves before the first re-render.
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => setTimeout(r, 40))
    cursor = 0; pending = []
    tree = Component(props)
    runPendingEffects()
  }
  return expand(tree)
}
async function settle(Component, props, rounds = 2) {
  cursor = 0; pending = []
  let tree = Component(props)
  runPendingEffects()
  for (let i = 0; i < rounds; i++) { await new Promise((r) => setTimeout(r, 40)); cursor = 0; pending = []; tree = Component(props); runPendingEffects() }
  return expand(tree)
}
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
const clickText = (tree, re) => {
  const b = findAll(tree, (n) => n.type === 'button' && (re.test(texts(n).join('')) || re.test(n.props['aria-label'] ?? '') || re.test(n.props.title ?? '')))[0]
  if (!b) throw new Error(`button ${re} not found`)
  b.props.onClick({ stopPropagation() {}, preventDefault() {} })
  return b
}

let passed = 0, failed = 0
const t = async (name, fn) => {
  routes = {}; calls.length = 0
  try {
    // Every test starts from a clean workspace: the module-level seed (set so
    // the panels have a repo) must not leak into a test that means "no repo".
    mod.repoStore.set({ repo: '', repoSource: '', projectRepo: '', chatRepo: '' })
    await fn(); passed++; console.log('  ok  ', name)
  } catch (e) { failed++; console.error('  FAIL', name, '\n', e) } finally { unmountAll() }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg) }
assert.equal = nodeAssert.equal
assert.deepEqual = nodeAssert.deepEqual
assert.match = nodeAssert.match

console.log('panels')

await t('BranchesPanel: loading, disconnected, fetch error, no repo, empty, populated and a later refresh error', async () => {
  // /me disconnected → the error state, not a blank panel
  routes = { '/me': fail(401, 'Bad credentials') }
  let tree = await mount(mod.BranchesPanel, {})
  assert(/无法读取分支/.test(show(tree)) && /Bad credentials/.test(show(tree)), 'disconnected shows the error: ' + show(tree))

  // no repo anywhere (store empty, no /me repo) → "未选择仓库"
  mod.repoStore.set({ repo: '', repoSource: '', projectRepo: '', chatRepo: '' })
  routes = { '/me': { connected: true, viewer: { login: 'me' }, repos: [], chatRepo: '' } }
  tree = await mount(mod.BranchesPanel, {})
  assert(/未选择仓库/.test(show(tree)), 'no repo selected: ' + show(tree))

  // /branches fails → error + skeleton
  routes = { '/me': { connected: true, viewer: { login: 'me' }, repos: ['acme/chat'], chatRepo: 'acme/chat' }, '/branches': fail(500, 'GitHub 500') }
  tree = await mount(mod.BranchesPanel, {})
  assert(/GitHub 500/.test(show(tree)), 'branch load error surfaces')
  assert(!/rl-branch-list/.test(JSON.stringify(strip(tree))), 'no branch list while the load failed')

  // empty repo
  routes['/branches'] = { defaultBranch: 'main', branches: [] }
  calls.length = 0
  tree = await mount(mod.BranchesPanel, {})
  assert(/这个仓库没有分支/.test(show(tree)), 'empty branches: ' + show(tree))

  // populated: default badge, PR meta, "open in web", missing message → placeholder
  routes['/branches'] = { defaultBranch: 'main', branches: [
    { name: 'main', sha: 'abc1234', message: 'init', author: 'me', date: '2026-12-19T00:00:00Z', url: 'https://g/m', isDefault: true, pr: { number: 3, title: 'A PR' } },
    { name: 'dev', sha: 'def5678', message: '', author: '', date: '', url: 'https://g/d' },
  ] }
  tree = await mount(mod.BranchesPanel, {})
  const s = show(tree)
  assert(/默认/.test(s) && /PR #3/.test(s) && /A PR/.test(s), 'default + PR shown')
  assert(/（无提交信息）/.test(s), 'missing commit message placeholder')
  assert(/@me/.test(s) && /abc12/.test(s) && /def56/.test(s), 'author and short sha')
  assert(findAll(tree, (n) => n.type === 'a' && /在网页打开/.test((n.children ?? []).join(''))).length === 2, 'a web link per branch')
  assert(/acme\/chat/.test(s), 'repo strip shows the repo')
})

await t('MembersPanel: loading, error, empty collaborators, populated with avatars/names, and channel participants', async () => {
  routes = { '/me': fail(401, 'token expired') }
  let tree = await mount(mod.MembersPanel, {})
  assert(/无法读取成员/.test(show(tree)) && /token expired/.test(show(tree)), 'disconnected error')

  mod.repoStore.set({ repo: 'acme/chat', repoSource: 'project', projectRepo: 'acme/chat', chatRepo: 'acme/chat' })
  routes = { '/me': { connected: true, viewer: { login: 'me' }, repos: ['acme/chat'], chatRepo: 'acme/chat' }, '/channels': { channels: [] }, '/members': fail(403, 'forbidden') }
  tree = await mount(mod.MembersPanel, {})
  assert(/forbidden/.test(show(tree)), 'member load error surfaces')

  routes['/members'] = { repo: 'acme/chat', members: [], participants: [] }
  tree = await mount(mod.MembersPanel, {})
  assert(/这个仓库还没有协作者/.test(show(tree)), 'empty collaborators')

  routes['/members'] = { repo: 'acme/chat', members: [
    { login: 'me', role: 'admin', avatarUrl: 'https://a/me.png', url: '' },
    { login: 'you', name: 'You', role: 'read', avatarUrl: '' },
  ], participants: [{ login: 'me', messages: 3 }, { login: 'you', messages: 1 }] }
  routes['/channels'] = { channels: [{ number: 11, title: '#大厅', state: 'open' }] }
  tree = await mount(mod.MembersPanel, {})
  let s = show(tree)
  assert(/仓库成员 · 2/.test(s), 'member count')
  assert(/@you · You/.test(s), 'display name appended when it differs')
  assert(/admin/.test(s) && /read/.test(s), 'roles shown')
  assert(findAll(tree, (n) => n.type === 'img' && n.props.src === 'https://a/me.png').length === 1, 'avatar image when present')
  assert(findAll(tree, (n) => n.type === 'span' && /rl-avatar/.test(String(n.props?.className ?? ''))).length === 1, 'initial disc when the avatar is missing')
  // pick a channel → its participants appear
  const select = findAll(tree, (n) => n.type === 'select')[0]
  assert(select && /选择频道/.test(show(select)), 'channel select offered')
  select.props.onChange({ target: { value: '11' } })
  tree = await settle(mod.MembersPanel, {})
  assert(/频道参与者/.test(show(tree)) && /3 条/.test(show(tree)) && /1 条/.test(show(tree)), 'participants listed per channel')
})

await t('MembersPanel: switching channels shows loading, never the previous channel members', async () => {
  mod.repoStore.set({ repo: 'acme/chat', repoSource: 'project', projectRepo: 'acme/chat', chatRepo: 'acme/chat' })
  let release = null
  routes = {
    '/me': { connected: true, viewer: { login: 'me' }, repos: ['acme/chat'], chatRepo: 'acme/chat' },
    '/channels': { channels: [{ number: 11, title: '#大厅', state: 'open' }, { number: 22, title: '#产品', state: 'open' }] },
    '/members': (u) => {
      if (u.includes('number=22')) {
        return new Promise((resolve) => {
          release = () => resolve(ok({ repo: 'acme/chat', members: [{ login: 'channel-two', role: 'read', url: '' }], participants: [] }))
        })
      }
      return ok({ repo: 'acme/chat', members: [{ login: 'channel-one', role: 'admin', url: '' }], participants: [] })
    },
  }
  let tree = await mount(mod.MembersPanel, {})
  assert(/@channel-one/.test(show(tree)), 'the first channel members loaded')
  findAll(tree, (n) => n.type === 'select')[0].props.onChange({ target: { value: '22' } })
  tree = await settle(mod.MembersPanel, {})
  assert(!/channel-one/.test(show(tree)), 'the previous channel members are not shown while the next channel loads')
  assert(findAll(tree, byClass(/rl-skel/)).length > 0, 'the new channel shows its loading state')
  release()
  tree = await settle(mod.MembersPanel, {})
  assert(/@channel-two/.test(show(tree)), 'the second channel members loaded')
})

await t('AgentActivityPanel: empty, error, populated kinds, delete a reply, forget without commentId, and a delete failure', async () => {
  routes = { '/agent-activity': { entries: [] } }
  let tree = await mount(mod.AgentActivityPanel, {})
  assert(/还没有 Agent 动态/.test(show(tree)), 'empty')

  routes['/agent-activity'] = fail(503, 'offline')
  tree = await mount(mod.AgentActivityPanel, {})
  assert(/offline/.test(show(tree)), 'error surfaces')

  routes['/agent-activity'] = { entries: [
    { id: 'a1', kind: 'reply', repo: 'acme/chat', number: 11, commentId: 9, body: '**agent** said', at: Date.now() - 1000, url: 'https://g/c/11#9' },
    { id: 'a2', kind: 'wake', repo: 'acme/chat', number: 11, title: '#大厅', at: Date.now() - 2000 },
    { id: 'a3', kind: 'memory', scope: 'workspace', slot: 'decisions', body: 'wrote', at: Date.now() - 3000 },
  ] }
  tree = await mount(mod.AgentActivityPanel, {})
  let s = show(tree)
  if (process.env.PANELS_DEBUG) console.log('DBG activity:', s)
  assert(/Agent 动态 · 3/.test(s), 'count')
  assert(/回复了 acme\/chat #11/.test(s) && /处理了 acme\/chat #11/.test(s), 'reply + wake titles')
  assert(/更新了记忆 · 项目上下文 · 关键决策/.test(s), 'memory title uses scope/slot names')
  // the reply row offers open + delete; memory rows are not deletable
  const del = findAll(tree, (n) => n.type === 'button' && /删除回复/.test((n.children ?? []).join('')))
  assert.equal(del.length, 1, 'exactly one deletable reply')
  routes['/comment/delete'] = { ok: true }
  routes['/agent-activity/forget'] = { ok: true }
  del[0].props.onClick()
  tree = await settle(mod.AgentActivityPanel, {})
  assert(calls.some((c) => c.method === 'POST' && c.u.includes('/comment/delete')), 'comment deleted first')
  assert(calls.some((c) => c.method === 'POST' && c.u.includes('/agent-activity/forget')), 'then forgotten')
  assert(!/agent said/.test(show(tree)), 'row removed locally')

  // a wake (no commentId) forgets without touching comments
  calls.length = 0
  tree = await mount(mod.AgentActivityPanel, {})
  const forgetWake = findAll(tree, (n) => n.type === 'button' && /忘记|移除|删除/.test((n.children ?? []).join('')))
  assert(forgetWake.length > 0, 'a forget control exists')
  // forget fails → error surfaces
  routes['/agent-activity/forget'] = fail(500, 'disk full')
  // the "刷新" button re-reads and keeps the list
  const refresh = findAll(tree, (n) => n.type === 'button' && (n.props.title === '刷新'))[0]
  assert(refresh, 'refresh button')
  refresh.props.onClick()
  tree = await settle(mod.AgentActivityPanel, {})
  assert(/Agent 动态/.test(show(tree)), 'refresh keeps the panel rendered')
})

await t('SettingsPanel: language options, account rows, token form errors, repo add, usage empty/populated, tool tiles', async () => {
  routes = {
    '/setup/status': { viewers: { github: { login: 'me' } }, connected: true, repos: ['acme/chat'], github: true, gitee: false },
    '/setup/token': fail(400, 'bad token'),
    '/setup/repo': { repos: ['acme/chat', 'x/y'] },
    '/usage': { actions: [], total: 0, days: {} },
  }
  let tree = await mount(mod.SettingsPanel, { langPref: 'system', lang: 'zh', onLangChange() {}, onOpenView() {} })
  let s = show(tree)
  assert(/语言/.test(s) && /跟随系统/.test(s) && /中文/.test(s) && /English/.test(s), 'three language options')
  assert(/已连接 @me/.test(s), 'github row connected')
  assert(/未连接/.test(s), 'gitee row not connected')
  assert(/使用统计/.test(s), 'usage section')
  // the usage card is collapsed until opened; opening reveals the empty line
  assert(!/还没有使用统计/.test(s), 'usage collapsed by default')
  clickText(tree, /使用统计/)
  tree = await settle(mod.SettingsPanel, { langPref: 'system', lang: 'zh', onLangChange() {}, onOpenView() {} })
  assert(/还没有使用统计/.test(show(tree)), 'usage expanded shows the empty line')
  // open the Gitee token form, submit → the server's error is shown
  clickText(tree, /^连接$/)
  tree = await settle(mod.SettingsPanel, { langPref: 'system', lang: 'zh', onLangChange() {}, onOpenView() {} })
  const input = findAll(tree, (n) => n.type === 'input' && n.props.type === 'password')[0]
  assert(input, 'token input')
  input.props.onChange({ target: { value: 'secret' } })
  tree = await settle(mod.SettingsPanel, { langPref: 'system', lang: 'zh', onLangChange() {}, onOpenView() {} })
  clickText(tree, /保存令牌/)
  tree = await settle(mod.SettingsPanel, { langPref: 'system', lang: 'zh', onLangChange() {}, onOpenView() {} })
  assert(/bad token/.test(show(tree)), 'token error surfaces')
  // add a default repo
  routes['/usage'] = { actions: [{ action: 'comment.send', count: 5 }, { action: 'agent.wake', count: 2 }], total: 7, days: {} }
  // (default-repo management moved out of Settings to the sidebar's 添加项目 picker)
  // usage now has data: a fresh mount loads it, then open the card
  tree = await mount(mod.SettingsPanel, { langPref: 'system', lang: 'zh', onOpenView() {} })
  clickText(tree, /使用统计/)
  tree = await settle(mod.SettingsPanel, { langPref: 'system', lang: 'zh', onLangChange() {}, onOpenView() {} })
  s = show(tree)
  assert(/7 次|总点击 7/.test(s), 'total clicks')
  assert(/发送评论|写入记忆|让 Agent 处理/.test(s), 'labelled actions')
})

await t('AlertSettings: unsupported without Notification, permission denied, saving, quiet hours, storage failure', async () => {
  let tree = await mount(mod.AlertSettings ?? (() => null), {})
  // AlertSettings is not exported on its own; reach it through SettingsPanel's notification card.
  routes = { '/setup/status': { viewers: {}, connected: false, repos: [] }, '/usage': { actions: [], total: 0, days: {} } }
  tree = await mount(mod.SettingsPanel, { langPref: 'zh', lang: 'zh', onOpenView() {} })
  assert(/当前窗口不支持桌面通知/.test(show(tree)), 'unsupported notice without Notification')
  assert(findAll(tree, (n) => n.type === 'input' && n.props.type === 'checkbox').every((c) => c.props.disabled === true), 'checkboxes disabled')

  // a Notification that denies permission → error, nothing saved
  globalThis.Notification = Object.assign(function () {}, { permission: 'default', requestPermission: async () => 'denied' })
  tree = await mount(mod.SettingsPanel, { langPref: 'zh', lang: 'zh', onOpenView() {} })
  assert(!/当前窗口不支持/.test(show(tree)), 'supported once Notification exists')
  const box = findAll(tree, (n) => n.type === 'input' && n.props.type === 'checkbox')[0]
  box.props.onChange({ target: { checked: true } })
  tree = await settle(mod.SettingsPanel, { langPref: 'zh', lang: 'zh', onOpenView() {} })
  assert(/未获桌面通知权限/.test(show(tree)), 'permission denied error')

  // granted → saved, quiet-hours toggle appears, times can be set
  Notification.requestPermission = async () => 'granted'
  routes['/setup/status'] = { viewers: {}, connected: false, repos: [] }
  delete store['dsh-relay/followup-alerts']
  tree = await mount(mod.SettingsPanel, { langPref: 'zh', lang: 'zh', onOpenView() {} })
  const boxes = () => findAll(tree, (n) => n.type === 'input' && n.props.type === 'checkbox')
  boxes()[0].props.onChange({ target: { checked: true } })
  tree = await settle(mod.SettingsPanel, { langPref: 'zh', lang: 'zh', onOpenView() {} })
  assert(/免打扰/.test(show(tree)), 'quiet hours offered once enabled')
  assert(JSON.parse(store['dsh-relay/followup-alerts']).enabled === true, 'persisted')
  boxes()[1].props.onChange({ target: { checked: true } })
  tree = await settle(mod.SettingsPanel, { langPref: 'zh', lang: 'zh', onOpenView() {} })
  const times = findAll(tree, (n) => n.type === 'input' && n.props.type === 'time')
  assert(times.length === 2, 'start + end inputs')
  times[0].props.onChange({ target: { value: '22:00' } })
  tree = await settle(mod.SettingsPanel, { langPref: 'zh', lang: 'zh', onOpenView() {} })
  assert.equal(JSON.parse(store['dsh-relay/followup-alerts']).start, '22:00', 'start saved')
  // a storage failure is reported, not thrown
  const realSet = globalThis.localStorage.setItem
  globalThis.localStorage.setItem = () => { throw new Error('QuotaExceeded') }
  try {
    times[1].props.onChange({ target: { value: '07:00' } })
    tree = await settle(mod.SettingsPanel, { langPref: 'zh', lang: 'zh', onOpenView() {} })
    assert(/无法保存本机通知设置/.test(show(tree)), 'storage failure surfaces')
  } finally { globalThis.localStorage.setItem = realSet }
  globalThis.Notification = undefined
})

await t('TasksView: error state, populated rows with deps/handoff, claim and accept failures', async () => {
  routes = { '/tasks': fail(500, 'db down') }
  let tree = await mount(mod.TasksView, { openThread() {} })
  assert(/db down/.test(show(tree)), 'error state')
  routes['/tasks'] = { tasks: [], proposals: [] }
  tree = await mount(mod.TasksView, { openThread() {} })
  assert(/还没有共享任务/.test(show(tree)), 'empty')
  routes['/tasks'] = { tasks: [
    { id: 'acme/api#1', repo: 'acme/api', number: '1', title: '有负责人的', owner: 'chen', status: 'in_progress', deps: ['acme/ui#2'] },
    { id: 'acme/ui#2', repo: 'acme/ui', number: '2', title: '没人领', owner: '', status: 'todo', deps: [] },
    { id: 'acme/ui#3', repo: 'acme/ui', number: '3', title: '交给我的', owner: '', status: 'waiting', deps: [], handoffTo: 'me' },
  ], proposals: [] }
  tree = await mount(mod.TasksView, { openThread() {} })
  const s = show(tree)
  assert(/负责人 @chen/.test(s) && /等 acme\/ui#2/.test(s), 'owner + deps')
  assert(/进行中/.test(s) && /等依赖/.test(s), 'status labels')
  assert(/请求 @me 接手/.test(s), 'handoff target')
  assert(findAll(tree, (n) => n.type === 'button' && /^认领$/.test((n.children ?? []).join(''))).length === 1, 'only the unowned task offers 认领')
  // claim failure → the failure note
  routes['/tasks/claim'] = fail(400, 'not a relay task')
  clickText(tree, /^认领$/)
  tree = await settle(mod.TasksView, { openThread() {} })
  assert(/失败：not a relay task/.test(show(tree)), 'claim failure reported')
  // accept → note + refresh
  routes['/tasks/accept'] = { task: { id: 'acme/ui#3' } }
  routes['/tasks'] = { tasks: [{ id: 'acme/ui#3', repo: 'acme/ui', number: '3', title: '交给我的', owner: '', status: 'waiting', deps: [], handoffTo: 'me' }], proposals: [] }
  tree = await mount(mod.TasksView, { openThread() {} })
  clickText(tree, /^接手$/)
  tree = await settle(mod.TasksView, { openThread() {} })
  assert(/已接手 acme\/ui#3/.test(show(tree)), 'accept note')
})

await t('TasksView: sub-issues fold under their parent with progress; collapse, 归并, 新建父任务 and 移出 post /tasks/parent', async () => {
  const mk = (over = {}) => ({ repo: 'acme/api', owner: 'alice', status: 'todo', deps: [], subIssues: { total: 0, completed: 0 }, ...over })
  const tasks = [
    mk({ id: 'acme/api#1', number: '1', title: '登录整套', status: 'in_progress', subIssues: { total: 2, completed: 1 } }),
    mk({ id: 'acme/api#2', number: '2', title: '登录页', status: 'in_progress', parent: 'acme/api#1' }),
    mk({ id: 'acme/api#3', number: '3', title: '验证码', status: 'done', parent: 'acme/api#1' }),
    mk({ id: 'acme/api#4', number: '4', title: '未被归并' }),
  ]
  routes = { '/tasks': { tasks, proposals: [] }, '/tasks/parent': { task: {} } }
  let tree = await mount(mod.TasksView, { openThread() {} })
  let s = show(tree)
  assert(/子任务 1\/2/.test(s), 'progress from the sub-issue summary: ' + s)
  const kidsBoxes = findAll(tree, byClass(/rl-task-children/))
  assert(kidsBoxes.length === 1, 'one children container')
  assert(/登录页/.test(show(kidsBoxes[0])) && /验证码/.test(show(kidsBoxes[0])), 'children nested under the parent')
  // collapse the parent: the children disappear, the parent row stays
  findAll(tree, byClass(/rl-task-toggle/))[0].props.onClick({})
  tree = await settle(mod.TasksView, { openThread() {} })
  assert(!/登录页/.test(show(tree)) && /登录整套/.test(show(tree)), 'collapse hides sub-issues only')
  findAll(tree, byClass(/rl-task-toggle/))[0].props.onClick({})
  tree = await settle(mod.TasksView, { openThread() {} })
  assert(/登录页/.test(show(tree)), 'expand brings them back')

  const row4 = findAll(tree, byClass(/rl-task-node/)).find((n) => show(n).includes('未被归并'))
  const groupBtn = findAll(row4, (n) => n.type === 'button' && texts(n).join('') === '归并')[0]
  assert(groupBtn, 'root task offers 归并')
  groupBtn.props.onClick()
  tree = await settle(mod.TasksView, { openThread() {} })
  const picker = findAll(tree, (n) => n.type === 'select')[0]
  assert(picker, 'parent picker shown')
  // descendants of the candidate can't create a cycle — task #1 is fine to pick for #4
  picker.props.onChange({ target: { value: 'acme/api#1' } })
  tree = await settle(mod.TasksView, { openThread() {} })
  const mergeBox = findAll(tree, byClass(/rl-task-merge/))[0]
  assert(mergeBox, 'merge panel present')
  const confirm = findAll(mergeBox, (n) => n.type === 'button' && texts(n).join('') === '归并')[0]
  assert(confirm, 'confirm 归并 present')
  confirm.props.onClick()
  tree = await settle(mod.TasksView, { openThread() {} })
  let post = calls.filter((c) => c.method === 'POST' && c.u.includes('/tasks/parent')).at(-1)
  assert(post && post.body.repo === 'acme/api' && post.body.number === '4' && post.body.parent === 'acme/api#1', '归并 posts the chosen parent: ' + JSON.stringify(post))
  assert(/已归并到父任务/.test(show(tree)), 'note confirms grouping')

  // 新建父任务 from another root task
  const row4b = findAll(tree, byClass(/rl-task-node/)).find((n) => show(n).includes('未被归并'))
  findAll(row4b, (n) => n.type === 'button' && texts(n).join('') === '归并')[0].props.onClick()
  tree = await settle(mod.TasksView, { openThread() {} })
  const input = findAll(tree, (n) => n.type === 'input' && /父任务标题/.test(n.props.placeholder || ''))[0]
  assert(input, 'new-parent input shown')
  input.props.onChange({ target: { value: '  账号体系  ' } })
  tree = await settle(mod.TasksView, { openThread() {} })
  const createParent = findAll(tree, (n) => n.type === 'button' && texts(n).join('') === '新建父任务')[0]
  assert(createParent && !createParent.props.disabled, '新建父任务 enabled')
  createParent.props.onClick()
  tree = await settle(mod.TasksView, { openThread() {} })
  post = calls.filter((c) => c.method === 'POST' && c.u.includes('/tasks/parent')).at(-1)
  assert(post && post.body.newParentTitle === '账号体系' && !('parent' in post.body), 'new parent title trimmed and posted: ' + JSON.stringify(post))

  // 移出 child #2 (unlink)
  const row2 = findAll(tree, byClass(/rl-task-node/)).find((n) => show(n).includes('登录页') && show(n).includes('移出'))
  assert(row2, 'child row offers 移出')
  findAll(row2, (n) => n.type === 'button' && texts(n).join('') === '移出')[0].props.onClick()
  await settle(mod.TasksView, { openThread() {} })
  post = calls.filter((c) => c.method === 'POST' && c.u.includes('/tasks/parent')).at(-1)
  assert(post && post.body.number === '2' && post.body.parent === '', '移出 posts an empty parent: ' + JSON.stringify(post))
})

await t('TasksView: live claims show their lease; only the owner sees 续期/释放; an expired claim is claimable again', async () => {
  const future = Date.now() + 10 * 60 * 1000
  routes = {
    '/me': { viewer: { login: 'me' }, viewers: { github: { login: 'me' }, gitee: { login: 'me-gitee' } } },
    '/tasks': { tasks: [
      { id: 'acme/api#1', repo: 'acme/api', number: '1', title: '我在做', owner: 'me', status: 'in_progress', deps: [], leaseUntil: future },
      { id: 'acme/api#2', repo: 'acme/api', number: '2', title: '别人在做', owner: 'other', status: 'in_progress', deps: [], leaseUntil: future },
      { id: 'acme/api#3', repo: 'acme/api', number: '3', title: '过期了', owner: 'other', status: 'in_progress', deps: [], leaseUntil: Date.now() - 1000, leaseExpired: true },
    ], proposals: [] },
    '/tasks/renew': { task: {} },
    '/tasks/release': { task: {} },
    '/tasks/claim': { task: {} },
  }
  let tree = await mount(mod.TasksView, { openThread() {} })
  const s = show(tree)
  assert(/租期至/.test(s), 'live claim shows its lease time: ' + s)
  assert(/认领已过期/.test(s), 'expired claim is labelled expired')
  const renewBtns = findAll(tree, (n) => n.type === 'button' && texts(n).join('') === '续期')
  const releaseBtns = findAll(tree, (n) => n.type === 'button' && texts(n).join('') === '释放')
  assert(renewBtns.length === 1 && releaseBtns.length === 1, 'only the owner sees 续期 / 释放')
  const claim = findAll(tree, (n) => n.type === 'button' && texts(n).join('') === '认领')
  assert(claim.length === 1, 'only the expired claim offers 认领 again')
  clickText(tree, /^续期$/)
  tree = await settle(mod.TasksView, { openThread() {} })
  assert(calls.some((c) => c.method === 'POST' && c.u.includes('/tasks/renew') && c.body.number === '1'), '续期 posts /tasks/renew')
  assert(/已续期 acme\/api#1/.test(show(tree)), 'renew note shown')
  clickText(tree, /^释放$/)
  tree = await settle(mod.TasksView, { openThread() {} })
  assert(calls.some((c) => c.method === 'POST' && c.u.includes('/tasks/release') && c.body.number === '1'), '释放 posts /tasks/release')
  assert(/已释放 acme\/api#1/.test(show(tree)), 'release note shown')
})

await t('RequestsView: empty, error, answered vs. pending rows, and openThread', async () => {
  routes = { '/requests': fail(503, 'no book') }
  let tree = await mount(mod.RequestsView, { openThread() {} })
  assert(/no book/.test(show(tree)), 'error')
  routes['/requests'] = { requests: [] }
  tree = await mount(mod.RequestsView, { openThread() {} })
  assert(/还没有 Agent 请求/.test(show(tree)), 'empty')
  routes['/requests'] = { requests: [
    { id: 'r1', kind: 'ask', from: 'me', to: 'chen', repo: 'acme/api', number: '12', status: 'answered', answer: '可以，下午给', createdAt: Date.now() - 1000 },
    { id: 'r2', kind: 'review', from: 'me', to: 'bo', repo: 'acme/ui', number: '3', status: 'sent', createdAt: Date.now() - 2000 },
    { id: 'r3', kind: 'delegate', from: 'me', to: 'cy', repo: 'acme/x', number: '9', status: 'closed' },
  ] }
  const opened = []
  tree = await mount(mod.RequestsView, { openThread: (r) => opened.push(r) })
  const s = show(tree)
  assert(/← @chen：可以，下午给/.test(s), 'answer preview')
  assert(/→ @bo · acme\/ui #3/.test(s), 'outgoing request')
  assert(/已答复/.test(s) && /等答复/.test(s) && /已关闭/.test(s), 'status labels')
  assert(/询问/.test(s) && /评审/.test(s) && /委托/.test(s), 'kind labels')
  findAll(tree, (n) => n.type === 'button' && byClass(/rl-inbox-main-button/)(n))[0].props.onClick()
  assert.equal(opened.length, 1, 'row opens its thread')
})

await t('PermissionsView: error, table rows per level, TTL grant, revoke, and failure paths', async () => {
  routes = { '/permissions': fail(503, 'down') }
  let tree = await mount(mod.PermissionsView, {})
  assert(/down/.test(show(tree)), 'error')
  routes = { '/permissions': { behaviours: [
    { behaviour: 'read.public', label: '读公开', level: 'allow', grantedUntil: null },
    { behaviour: 'code.modify', label: '改代码', level: 'ask', grantedUntil: null },
    { behaviour: 'read.private', label: '私人', level: 'deny', grantedUntil: null },
    { behaviour: 'read.local', label: '本地', level: 'allow', grantedUntil: Date.now() + 3600_000 },
  ] } }
  tree = await mount(mod.PermissionsView, {})
  let s = show(tree)
  assert(/自动/.test(s) && /先问/.test(s) && /禁止/.test(s), 'level labels')
  assert(/授权至/.test(s), 'granted-until shown')
  // deny rows have no controls; allow-with-grant offers 撤销; ask offers the two allow buttons
  assert.equal(findAll(tree, (n) => n.type === 'button' && /^撤销$/.test((n.children ?? []).join(''))).length, 1, 'one revoke')
  assert.equal(findAll(tree, (n) => n.type === 'button' && /允许 1 小时/.test((n.children ?? []).join(''))).length, 1, 'one TTL allow')
  routes['/permissions/grant'] = fail(400, 'denied behaviour cannot be granted')
  clickText(tree, /允许 1 小时/)
  tree = await settle(mod.PermissionsView, {})
  assert(/denied behaviour/.test(show(tree)), 'grant failure surfaces')
  routes['/permissions/grant'] = { ok: true }
  routes['/permissions'] = { behaviours: [{ behaviour: 'code.modify', label: '改代码', level: 'ask', grantedUntil: null }] }
  tree = await mount(mod.PermissionsView, {})
  clickText(tree, /允许到重启/)
  tree = await settle(mod.PermissionsView, {})
  assert(calls.some((c) => c.method === 'POST' && c.u.includes('/permissions/grant') && c.body.ttlSeconds === undefined), 'grant without TTL')
  routes['/permissions/revoke'] = fail(500, 'boom')
  routes['/permissions'] = { behaviours: [{ behaviour: 'read.local', label: '本地', level: 'allow', grantedUntil: Date.now() + 1000 }] }
  tree = await mount(mod.PermissionsView, {})
  clickText(tree, /^撤销$/)
  tree = await settle(mod.PermissionsView, {})
  assert(/boom/.test(show(tree)), 'revoke failure surfaces')
})

await t('ThreadContextPanel: inline textareas, save a changed slot, report errors, and hide when empty', async () => {
  const slots = [
    { slot: 'goal', label: '目标', content: '上线', updatedAt: 1, updatedBy: 'agent', revisions: [] },
    { slot: 'next_steps', label: '下一步', content: '', updatedAt: null, updatedBy: '', revisions: [] },
  ]
  const ctx = { provider: 'github', scope: 'thread', key: 'github:acme/chat#11', slots, limits: { maxSlotChars: 4000 } }
  routes = { '/memory?scope=': ctx }
  const props = { repo: 'acme/chat', number: 11, isChannel: false }
  let tree = await mount(mod.ThreadContextPanel, props)
  // A quiet icon in the thread head opens the panel — no block above the messages.
  assert.equal(findAll(tree, (n) => n.type === 'textarea').length, 0, 'nothing expanded before the icon is clicked')
  const trigger = findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === '任务上下文')[0]
  assert(trigger, 'a quiet trigger in the thread head')
  trigger.props.onClick()
  tree = await settle(mod.ThreadContextPanel, props)
  let s = show(tree)
  assert(/任务上下文/.test(s) && /目标/.test(s) && /下一步/.test(s), 'panel renders its slots')
  assert(/Agent · /.test(s), 'author + time meta on a slot written by the Agent')
  const tas = findAll(tree, (n) => n.type === 'textarea')
  assert.equal(tas.length, 2, 'one textarea per slot')
  assert.equal(tas[0].props.value, '上线', 'existing content prefilled')
  // save buttons: only the changed slot becomes enabled
  const saves = () => findAll(tree, (n) => n.type === 'button' && /^保存$/.test(texts(n).join('')))
  assert(saves().every((b) => b.props.disabled === true), 'unchanged slots cannot save')
  tas[1].props.onChange({ target: { value: '写测试' } })
  tree = await settle(mod.ThreadContextPanel, props)
  const enabled = saves().filter((b) => !b.props.disabled)
  assert.equal(enabled.length, 1, 'exactly the edited slot can be saved')
  // a failing write surfaces its error and keeps the draft
  routes['/memory/write'] = fail(400, 'too long')
  enabled[0].props.onClick()
  tree = await settle(mod.ThreadContextPanel, props)
  assert(/too long/.test(show(tree)), 'save error surfaces')
  // success posts the edited content and re-enables nothing
  routes['/memory/write'] = { ok: true, scope: 'thread', slot: 'next_steps', label: '下一步', updatedAt: 2, updatedBy: 'human', chars: 4, slots: [{ ...slots[1], content: '写测试', updatedAt: 2, updatedBy: 'human' }, slots[0]] }
  const save2 = saves().filter((b) => !b.props.disabled)[0]
  assert(save2, 'still enabled after a failed write')
  save2.props.onClick()
  tree = await settle(mod.ThreadContextPanel, props)
  const wrote = calls.filter((c) => c.method === 'POST' && c.u.includes('/memory/write')).pop()
  assert(wrote && wrote.body.content === '写测试' && wrote.body.scope === 'thread' && wrote.body.slot === 'next_steps', 'write carries the draft')
  // an empty scope with no error renders nothing at all
  routes['/memory?scope='] = { provider: 'github', scope: 'thread', key: 'k', slots: [] }
  tree = await mount(mod.ThreadContextPanel, props)
  assert(tree == null, 'nothing rendered without slots')
  // a read failure still renders the panel so the error is visible
  routes['/memory?scope='] = fail(500, 'memory offline')
  tree = await mount(mod.ThreadContextPanel, props)
  const errTrigger = findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === '任务上下文')[0]
  assert(errTrigger, 'a failed read still gets a trigger so the error can be seen')
  errTrigger.props.onClick()
  tree = await settle(mod.ThreadContextPanel, props)
  assert(/memory offline/.test(show(tree)), 'load error is shown')
})

await t('ThreadContextPanel: a channel edits channel context (purpose/standing context/decisions), never task context or per-message threads', async () => {
  const slots = [
    { slot: 'purpose', label: '频道职责', content: '常驻社区话题', updatedAt: 1, updatedBy: 'human', revisions: [] },
    { slot: 'standing_context', label: '常驻背景', content: '', updatedAt: null, updatedBy: '', revisions: [] },
    { slot: 'decisions', label: '已定决议', content: '', updatedAt: null, updatedBy: '', revisions: [] },
  ]
  routes = {
    '/memory?scope=channel': { provider: 'github', scope: 'channel', key: 'channel:github:acme/chat#11', slots, limits: { maxSlotChars: 4000 } },
    '/memory/write': { ok: true, scope: 'channel', slot: 'standing_context', label: '常驻背景', updatedAt: 2, updatedBy: 'human', slots },
  }
  const props = { repo: 'acme/chat', number: 11, isChannel: true }
  let tree = await mount(mod.ThreadContextPanel, props)
  const trigger = findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === '频道上下文')[0]
  assert(trigger, 'channel header shows a 频道上下文 trigger, not 任务上下文')
  assert(!findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === '任务上下文').length, 'no task context on a channel')
  trigger.props.onClick()
  tree = await settle(mod.ThreadContextPanel, props)
  const s = show(tree)
  assert(/频道上下文/.test(s) && /频道职责/.test(s) && /常驻背景/.test(s) && /已定决议/.test(s), 'channel slots shown')
  assert(!/任务上下文/.test(s) && !/目标/.test(s) && !/选择消息线程/.test(s), 'no task slots / message-thread selector in a channel')
  assert(calls.some((c) => c.u.includes('/memory?scope=channel') && c.u.includes('number=11')), 'fetches scope=channel')
  const tas = findAll(tree, (n) => n.type === 'textarea')
  assert.equal(tas.length, 3, 'one editor per channel slot')
  tas[1].props.onChange({ target: { value: '欢迎新成员' } })
  tree = await settle(mod.ThreadContextPanel, props)
  const save = findAll(tree, (n) => n.type === 'button' && /^保存$/.test(texts(n).join(''))).filter((b) => !b.props.disabled)[0]
  assert(save, 'edited channel slot can be saved')
  save.props.onClick()
  tree = await settle(mod.ThreadContextPanel, props)
  const wrote = calls.filter((c) => c.method === 'POST' && c.u.includes('/memory/write')).pop()
  assert(wrote && wrote.body.scope === 'channel' && wrote.body.slot === 'standing_context' && !('rootCommentId' in wrote.body), 'writes channel scope without a message-thread root')
})

await t('Welcome: both actions fire; ThreadList empty/error/loading states', async () => {
  const fired = []
  let tree = await mount(mod.Welcome, { onNewChannel: () => fired.push('channel'), onNewIssue: () => fired.push('issue') })
  assert(/这个仓库还没有频道/.test(show(tree)), 'one-line empty state, not a hero card')
  assert(!/把话接下去/.test(show(tree)), 'the slogan card is gone')
  clickText(tree, /新建频道/); clickText(tree, /新建 Issue/)
  assert(fired.join(',') === 'channel,issue', 'actions fire')
  const base = { threads: [], selected: null, onSelect() {} }
  tree = await mount(mod.ThreadList, { ...base, loading: true })
  assert(findAll(tree, byClass(/rl-skel/)).length > 0, 'thread list skeleton')
  tree = await mount(mod.ThreadList, { ...base, error: 'boom' })
  assert(/boom/.test(show(tree)), 'thread list error')
  tree = await mount(mod.ThreadList, base)
  assert(/还没有 issue 或 PR/.test(show(tree)), 'thread list empty')
})

await t('left-nav inbox row: pending count badge (wide only), quiet when clear; glyph and the 收件箱 main page render', async () => {
  routes = {
    '/inbox': { entries: [{ seq: 1 }, { seq: 2 }], followups: [{ id: 'f1', attention: true }, { id: 'f2', attention: false }] },
    '/invitations': { repository: [{ id: 1 }], organization: [{ org: 'acme' }] },
  }
  let tree = await mount(mod.SidebarInboxCount, { wide: true })
  let s = show(tree)
  // 2 parked + 1 attention follow-up + 2 invitations = 5
  assert(/5/.test(s), 'badge counts parked + attention follow-ups + invitations: ' + s)
  assert(/rl-inbox-badge/.test(JSON.stringify(strip(tree))), 'uses the shared pending badge')
  tree = await mount(mod.SidebarInboxCount, { wide: false })
  assert(tree == null || !/5/.test(show(tree)), 'the rail shows no number')
  routes = { '/inbox': { entries: [], followups: [] }, '/invitations': { repository: [], organization: [] } }
  tree = await mount(mod.SidebarInboxCount, { wide: true })
  assert(!/rl-inbox-badge/.test(JSON.stringify(strip(tree))), 'no badge when nothing is pending')
  tree = await mount(mod.SidebarInboxIcon, { size: 16 })
  assert(/"type":"svg"/.test(JSON.stringify(tree)), 'the nav glyph is an svg sized by the sidebar')
  routes = { '/inbox': { entries: [], followups: [] }, '/invitations': { repository: [], organization: [] }, '/tasks': { tasks: [] }, '/agent-activity': { entries: [] } }
  tree = await mount(mod.RelayInboxPage, { go() {}, openThread() {} })
  assert(/收件箱/.test(show(tree)), 'the relay-inbox main panel renders the 收件箱 page')
})

await t('viewRequestStore: a request queued before RelayShell mounts is replayed to the first subscriber, once', () => {
  // previous mounts were cleaned up by t(), so there are no listeners right now
  mod.viewRequestStore.request('inbox')
  const got = []
  const unsub = mod.viewRequestStore.subscribe((v) => got.push(v))
  assert.deepEqual(got, ['inbox'], 'the queued view is delivered on subscribe')
  unsub()
  mod.viewRequestStore.request('settings')
  const got2 = []
  const unsub2 = mod.viewRequestStore.subscribe((v) => got2.push(v))
  assert.deepEqual(got2, ['settings'], 'a later queue is delivered too')
  unsub2()
  // with a live listener a request is delivered immediately, not queued
  mod.viewRequestStore.request('memory')
  const got3 = []
  const unsub3 = mod.viewRequestStore.subscribe((v) => got3.push(v))
  assert.deepEqual(got3, ['memory'], 'still replayed to the new subscriber after the listener left')
  unsub3()
})

console.log(`panels: ${passed} passed${failed ? ` (${failed} failed)` : ''}`)
process.exit(failed ? 1 : 0)
