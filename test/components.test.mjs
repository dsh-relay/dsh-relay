// Shell view switching, the create/edit forms, the follow-up form and the
// small workspace chrome. Same doubles as panels.test.mjs, but every component
// here is driven through its own props so a throw or a dead control shows up.
// (Kept separate from tabs.test.mjs, which other work keeps changing.)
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
    // A child component's hooks must not land in the parent's table: the
    // shell swaps views, so a child's slot would shift the parent's state.
    const H = hooks, C = cursor, P = pending
    hooks = []; cursor = 0; pending = []
    let out
    try { out = node.type(node.props) } catch (e) { throw new Error(`component ${node.type.name || '(anon)'} threw: ${e.message}`, { cause: e }) }
    finally { hooks = H; cursor = C; pending = P }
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
const texts = (t, out = []) => { if (t == null) return out; if (typeof t === 'string') { out.push(t); return out }; if (Array.isArray(t)) { t.forEach((c) => texts(c, out)); return out }; if (t.props?.hidden === true) return out; if (t.type !== 'svg') texts(t.children, out); return out }
const show = (t) => texts(strip(t)).join(' | ')
const findAll = (t, pred, out = []) => { if (t == null || typeof t !== 'object') return out; if (Array.isArray(t)) { t.forEach((c) => findAll(c, pred, out)); return out }; if (t.props?.hidden === true) return out; if (pred(t)) out.push(t); findAll(t.children, pred, out); return out }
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


console.log('components')
await t('RelayShell: starts on the stored view, back returns to chat, settings opens from the gear, views persist', async () => {
  routes = {
    '/me': fail(401, 'nope'),
    '/setup/status': { viewers: {}, connected: false, repos: [], github: false, gitee: false },
    '/usage': { actions: [], total: 0, days: {} },
    '/agent-activity': { entries: [] },
    '/inbox': { entries: [], followups: [] },
    '/invitations': { repository: [], organization: [] },
    '/memory': { provider: 'github', contexts: [], digest: '', limits: { maxSlotChars: 4000 } },
    '/tasks': { tasks: [], proposals: [] },
    '/requests': { requests: [] },
  }
  store['dsh-relay/view'] = 'branches'
  let tree = await mount(mod.RelayShell, { sessionId: 's1' })
  let s = show(tree)
  // The way back is the page bar's first button: a line icon + 聊天, named
  // 回到聊天 (the redesign replaced the "← 聊天" text glyph with an icon).
  const back = (t) => findAll(t, (n) => n.type === 'button' && n.props['aria-label'] === '回到聊天')
  assert(back(tree).length === 1, 'a way back from a non-chat view')
  // Child effects do not run while the tree is inspected, so the branches
  // view can only be in its first state: the skeleton (or an error text).
  assert(/无法读取分支|加载分支/.test(s) || findAll(tree, byClass(/rl-skel/)).length > 0, 'branches view is mounted by the shell')
  assert(findAll(tree, byClass(/^rl-page-bar$/)).length === 1, 'page bar present')
  // back button → chat view
  clickText(tree, /回到聊天/)
  tree = await settle(mod.RelayShell, { sessionId: 's1' })
  assert(back(tree).length === 0, 'back in chat: no back button')
  assert.equal(store['dsh-relay/view'], 'chat', 'view choice persisted')
  // the gear opens settings; the gear is marked current there
  const fab = findAll(tree, (n) => n.type === 'button' && /rl-settings-gear/.test(String(n.props?.className ?? '')))[0]
  assert(fab, 'settings gear')
  fab.props.onClick()
  tree = await settle(mod.RelayShell, { sessionId: 's1' })
  s = show(tree)
  assert(/设置/.test(s) && /语言/.test(s) && /账号/.test(s), 'settings view: ' + s.slice(0, 80))
  const fab2 = findAll(tree, (n) => n.type === 'button' && /rl-settings-gear/.test(String(n.props?.className ?? '')))[0]
  assert(/is-active/.test(fab2.props.className) && fab2.props['aria-current'] === 'page', 'gear marked current in settings')
  assert.equal(store['dsh-relay/view'], 'settings', 'settings view persisted')

  // every other view name resolves through the shell (a stored view that is unknown falls back to chat)
  for (const view of ['members', 'activity', 'inbox', 'memory']) {
    store['dsh-relay/view'] = view
    tree = await mount(mod.RelayShell, { sessionId: 's1' })
    assert(back(tree).length === 1, view + ' view keeps the way back')
    assert(findAll(tree, byClass(/^rl-page-bar$/)).length === 1, view + ' has the page bar')
  }
  store['dsh-relay/view'] = 'no-such-view'
  tree = await mount(mod.RelayShell, { sessionId: 's1' })
  assert(back(tree).length === 0, 'unknown stored view falls back to chat')
  delete store['dsh-relay/view']
})

await t('RelayInboxPage: the global Follow-ups page has a back control to Relay chat', async () => {
  routes = { '/inbox': { entries: [], followups: [] }, '/invitations': { repository: [], organization: [] } }
  const went = []
  const tree = await mount(mod.RelayInboxPage, { go: (v) => went.push(v), openThread() {} })
  const back = findAll(tree, (n) => n.type === 'button' && n.props?.['aria-label'] === '回到聊天')[0]
  assert(back, 'back button is present on the global Follow-ups page')
  back.props.onClick()
  assert.deepEqual(went, ['chat'])
})

await t('NewIssueForm: submit disabled while empty, posts title/body, surfaces errors, cancel fires', async () => {
  let done = null, cancelled = 0
  routes = { '/issue': (u, init) => { const b = JSON.parse(init.body); return ok({ issue: { number: 5, title: b.title } }) } }
  const props = { repo: 'acme/chat', onDone: (r) => { done = r }, onCancel: () => { cancelled++ } }
  let tree = await mount(mod.NewIssueForm, props)
  const create = () => findAll(tree, (n) => n.type === 'button' && /创建 Issue|创建中/.test(texts(n).join('')))[0]
  assert(create().props.disabled === true, 'empty title disables 创建')
  const title = findAll(tree, (n) => n.type === 'input' && n.props['aria-label'] === '标题')[0]
  const body = findAll(tree, (n) => n.type === 'textarea' && n.props['aria-label'] === '正文')[0]
  title.props.onChange({ target: { value: 'New issue' } }); body.props.onChange({ target: { value: 'with body' } })
  tree = await settle(mod.NewIssueForm, props)
  create().props.onClick()
  tree = await settle(mod.NewIssueForm, props)
  const post = calls.find((c) => c.u.endsWith('/issue') && c.method === 'POST')
  assert.deepEqual(post.body, { repo: 'acme/chat', title: 'New issue', body: 'with body' })
  assert.equal(done.number, 5, 'onDone got the issue')
  clickText(tree, /^取消$/); assert.equal(cancelled, 1)
  // a failing POST shows 创建失败 + the server message and does not call onDone
  routes['/issue'] = fail(400, 'title is invalid')
  tree = await mount(mod.NewIssueForm, props)
  findAll(tree, (n) => n.type === 'input' && n.props['aria-label'] === '标题')[0].props.onChange({ target: { value: 'x' } })
  tree = await settle(mod.NewIssueForm, props)
  create().props.onClick()
  tree = await settle(mod.NewIssueForm, props)
  assert(/创建失败：title is invalid/.test(show(tree)), 'failure surfaced')
})

await t('NewChannelForm: strips the leading #, posts title and topic, surfaces errors, cancel fires', async () => {
  let done = null, cancelled = 0
  routes = { '/channel': (u, init) => { const b = JSON.parse(init.body); return ok({ issue: { number: 9, title: '#' + b.title } }) } }
  const props = { repo: 'acme/chat', onDone: (r) => { done = r }, onCancel: () => { cancelled++ } }
  let tree = await mount(mod.NewChannelForm, props)
  const btn = () => findAll(tree, (n) => n.type === 'button' && /创建频道|创建中/.test(texts(n).join('')))[0]
  assert(btn().props.disabled === true, 'empty name disables 创建频道')
  const nameInput = findAll(tree, (n) => n.type === 'input' && n.props['aria-label'] === '频道名')[0]
  nameInput.props.onChange({ target: { value: '##后端' } })
  tree = await settle(mod.NewChannelForm, props)
  findAll(tree, (n) => n.type === 'textarea' && n.props['aria-label'] === '话题')[0].props.onChange({ target: { value: '接口与数据约定' } })
  tree = await settle(mod.NewChannelForm, props)
  btn().props.onClick()
  tree = await settle(mod.NewChannelForm, props)
  const post = calls.find((c) => c.u.endsWith('/channel') && c.method === 'POST')
  assert.deepEqual(post.body, { repo: 'acme/chat', title: '后端', topic: '接口与数据约定' }, 'leading # stripped and the ordinary channel topic posted')
  assert.equal(done.number, 9)
  clickText(tree, /^取消$/); assert.equal(cancelled, 1)
  routes['/channel'] = fail(500, 'boom')
  tree = await mount(mod.NewChannelForm, props)
  findAll(tree, (n) => n.type === 'input' && n.props['aria-label'] === '频道名')[0].props.onChange({ target: { value: '后端' } })
  tree = await settle(mod.NewChannelForm, props)
  btn().props.onClick()
  tree = await settle(mod.NewChannelForm, props)
  assert(/创建失败：boom/.test(show(tree)), 'channel create failure surfaced')
})

await t('ChannelEditForm: edits an ordinary channel name and topic, and keeps document channels to rename only', async () => {
  let done = null, cancelled = 0
  const detail = { number: 11, thread: { title: '#产品', body: 'old topic' } }
  routes = { '/channel/update': (u, init) => ok({ issue: JSON.parse(init.body) }) }
  const props = { repo: 'acme/chat', detail, onDone: (r) => { done = r }, onCancel: () => { cancelled++ } }
  let tree = await mount(mod.ChannelEditForm, props)
  const nameInput = findAll(tree, (n) => n.type === 'input' && n.props['aria-label'] === '频道名')[0]
  const topicInput = findAll(tree, (n) => n.type === 'textarea' && n.props['aria-label'] === '话题')[0]
  assert.equal(nameInput.props.value, '产品', 'title prefilled without the #')
  assert.equal(topicInput.props.value, 'old topic', 'ordinary channel topic prefilled')
  nameInput.props.onChange({ target: { value: '#产品2' } })
  topicInput.props.onChange({ target: { value: 'new topic' } })
  tree = await settle(mod.ChannelEditForm, props)
  clickText(tree, /^保存$/)
  tree = await settle(mod.ChannelEditForm, props)
  const post = calls.find((c) => c.u.endsWith('/channel/update') && c.method === 'POST')
  assert.deepEqual(post.body, { repo: 'acme/chat', number: 11, title: '产品2', topic: 'new topic' })
  assert.equal(done.title, '产品2')
  clickText(tree, /^取消$/); assert.equal(cancelled, 1)

  calls.length = 0
  const documentDetail = {
    number: 12,
    thread: { title: '#项目文档', body: '# 产品\n\n正文' },
    channelDocument: { kind: 'project-document', revision: 3, hash: 'a'.repeat(64), body: '# 产品\n\n正文' },
  }
  tree = await mount(mod.ChannelEditForm, { ...props, detail: documentDetail })
  assert.equal(findAll(tree, (n) => n.type === 'textarea').length, 0, 'project document body is not an ordinary topic field')
  findAll(tree, (n) => n.type === 'input' && n.props['aria-label'] === '频道名')[0].props.onChange({ target: { value: '项目说明' } })
  tree = await settle(mod.ChannelEditForm, { ...props, detail: documentDetail })
  clickText(tree, /^保存$/)
  await settle(mod.ChannelEditForm, { ...props, detail: documentDetail })
  const documentPost = calls.find((c) => c.u.endsWith('/channel/update') && c.method === 'POST')
  assert.deepEqual(documentPost.body, { repo: 'acme/chat', number: 12, title: '项目说明' }, 'document channel save omits the Agent-owned body')

  routes['/channel/update'] = fail(403, 'not allowed')
  tree = await mount(mod.ChannelEditForm, props)
  clickText(tree, /^保存$/)
  tree = await settle(mod.ChannelEditForm, props)
  assert(/保存失败：not allowed/.test(show(tree)), 'edit failure surfaced')
})

await t('TaskProposeForm: seeded title, flattened source preview, validates, posts the proposal, surfaces errors, cancels', async () => {
  let done = 0, cancelled = 0
  routes = { '/tasks/propose': ok({ proposal: { id: 'p1' } }) }
  const source = { id: 5, author: 'you', body: '登录页\n\n要做 验证码' }
  const props = { repo: 'acme/frontend', number: 11, source, login: 'me', onDone: () => { done++ }, onCancel: () => { cancelled++ } }
  let tree = await mount(mod.TaskProposeForm, props)
  let s = show(tree)
  assert(/转为任务/.test(s), 'form title')
  assert(/来源：@you：登录页 要做 验证码/.test(s), 'source preview flattened to one line')
  const inputs = findAll(tree, (n) => n.type === 'input')
  assert.equal(inputs[0].props.value, '登录页 要做 验证码', 'title seeded and flattened')
  assert.equal(inputs[1].props.value, 'me', 'owner defaults to the login')
  inputs[2].props.onChange({ target: { value: 'acme/api#12' } })
  inputs[3].props.onChange({ target: { value: '登录成功' } })
  tree = await settle(mod.TaskProposeForm, props)
  clickText(tree, /^保存为待确认$/)
  tree = await settle(mod.TaskProposeForm, props)
  const post = calls.find((c) => c.u.includes('/tasks/propose') && c.method === 'POST')
  assert.equal(post.body.repo, 'acme/frontend'); assert.equal(post.body.title, '登录页 要做 验证码')
  assert.equal(post.body.deps, 'acme/api#12'); assert.equal(post.body.acceptance, '登录成功'); assert.equal(post.body.owner, 'me')
  assert.deepEqual(post.body.source, { id: 5, author: 'you', body: '登录页\n\n要做 验证码' })
  assert.equal(done, 1)
  clickText(tree, /^取消$/); assert.equal(cancelled, 1)
  // failing server call surfaces the message; empty title refuses to submit
  routes['/tasks/propose'] = fail(400, 'title must be 1-160')
  tree = await mount(mod.TaskProposeForm, props)
  clickText(tree, /^保存为待确认$/)
  tree = await settle(mod.TaskProposeForm, props)
  assert(/title must be 1-160/.test(show(tree)), 'proposal error surfaced')
  tree = await mount(mod.TaskProposeForm, { ...props, source: { id: 1, author: 'a', body: '   ' } })
  const save = findAll(tree, (n) => n.type === 'button' && /保存为待确认/.test(texts(n).join('')))[0]
  assert.equal(save.props.disabled, true, 'no title → no submit')
})

await t('FollowupForm: kind switches the fields; future time required; ISO time sent; @ stripped from peer; errors shown', async () => {
  // FormData over the fake event: read the flat values map the test hands in.
  const realFormData = globalThis.FormData
  globalThis.FormData = class { constructor(el) { return { [Symbol.iterator]: () => Object.entries(el.__values || {})[Symbol.iterator]() } } }
  try {
    const saved = []
    let cancelled = 0
    let tree = await mount(mod.FollowupForm, { onSave: async (d) => { saved.push(d) }, onCancel: () => { cancelled++ }, busy: false })
    let forms = findAll(tree, (n) => n.type === 'form')
    const selectOf = () => findAll(tree, (n) => n.type === 'select' && n.props.className === 'rl-select')[0]
    // default kind=remind: title + 提醒时间, no repo/peer/answer
    let fieldNames = findAll(tree, (n) => n.type === 'input').map((i) => i.props.name)
    assert(fieldNames.includes('title') && fieldNames.includes('at') && !fieldNames.includes('repo'), 'remind shows title + at')
    // switch to 'ask': repo, number, peer, at appear
    selectOf().props.onChange({ target: { value: 'ask' } })
    tree = await settle(mod.FollowupForm, { onSave: async (d) => { saved.push(d) }, onCancel: () => { cancelled++ }, busy: false })
    fieldNames = findAll(tree, (n) => n.type === 'input').map((i) => i.props.name)
    assert(['title', 'repo', 'number', 'peer', 'at'].every((n) => fieldNames.includes(n)), 'ask shows repo/number/peer/at: ' + fieldNames)
    // share → answer + deadline
    selectOf().props.onChange({ target: { value: 'share' } })
    tree = await settle(mod.FollowupForm, { onSave: async () => {}, onCancel: () => {}, busy: false })
    fieldNames = findAll(tree, (n) => n.type === 'input').map((i) => i.props.name)
    assert(fieldNames.includes('answer') && fieldNames.includes('at') && fieldNames.includes('peer'), 'share shows answer+peer+deadline')
    // merge → paths + PR number
    selectOf().props.onChange({ target: { value: 'merge' } })
    tree = await settle(mod.FollowupForm, { onSave: async () => {}, onCancel: () => {}, busy: false })
    fieldNames = findAll(tree, (n) => n.type === 'input').map((i) => i.props.name)
    assert(fieldNames.includes('paths') && fieldNames.includes('repo') && fieldNames.includes('number') && !fieldNames.includes('at'), 'merge shows paths, no time')
    // submit: a past time is rejected before onSave
    selectOf().props.onChange({ target: { value: 'remind' } })
    tree = await settle(mod.FollowupForm, { onSave: async (d) => { saved.push(d) }, onCancel: () => {}, busy: false })
    forms = findAll(tree, (n) => n.type === 'form')
    assert.equal(forms.length, 1, 'one form')
    const submit = async (values) => { await forms[0].props.onSubmit({ preventDefault() {}, currentTarget: { __values: values } }) }
    await submit({ title: 'x', at: '2000-01-01T00:00' })
    tree = await settle(mod.FollowupForm, { onSave: async (d) => { saved.push(d) }, onCancel: () => {}, busy: false })
    assert(/请选择将来的时间/.test(show(tree)), 'past time rejected')
    assert.equal(saved.length, 0)
    // valid future time → ISO string; peer @ stripped
    // datetime-local is interpreted in the machine's timezone: build it from
    // local fields, not from the UTC ISO slice.
    const ft = new Date(Date.now() + 3600_000)
    const p2 = (n) => String(n).padStart(2, '0')
    const future = `${ft.getFullYear()}-${p2(ft.getMonth() + 1)}-${p2(ft.getDate())}T${p2(ft.getHours())}:${p2(ft.getMinutes())}`
    selectOf().props.onChange({ target: { value: 'ask' } })
    tree = await settle(mod.FollowupForm, { onSave: async (d) => { saved.push(d) }, onCancel: () => {}, busy: false })
    forms = findAll(tree, (n) => n.type === 'form')
    await forms[0].props.onSubmit({ preventDefault() {}, currentTarget: { __values: { title: '问进度', repo: 'acme/a', number: '12', peer: '@chen', at: future } } })
    tree = await settle(mod.FollowupForm, { onSave: async (d) => { saved.push(d) }, onCancel: () => {}, busy: false })
    assert.equal(saved.length, 1, 'saved once')
    assert.equal(saved[0].kind, 'ask')
    assert.equal(saved[0].peer, 'chen', '@ stripped')
    assert.match(saved[0].at, /^\d{4}-\d{2}-\d{2}T.*Z$/, 'time converted to ISO')
    // onSave throwing shows the error
    tree = await mount(mod.FollowupForm, { onSave: async () => { throw new Error('save failed') }, onCancel: () => {}, busy: false })
    forms = findAll(tree, (n) => n.type === 'form')
    await forms[0].props.onSubmit({ preventDefault() {}, currentTarget: { __values: { title: 'x', at: future } } })
    tree = await settle(mod.FollowupForm, { onSave: async () => {}, onCancel: () => { cancelled++ }, busy: false })
    assert(/save failed/.test(show(tree)), 'onSave rejection shown')
    // cancel button
    clickText(tree, /^取消$/); assert.equal(cancelled, 1)
  } finally {
    if (realFormData === undefined) delete globalThis.FormData
    else globalThis.FormData = realFormData
  }
})

await t('WorkspacePicker & RepoStatusStrip: select/other/manual events, inline strip, link vs. plain name, back button', async () => {
  const picks = [], others = [], cancels = []
  const groups = { github: ['acme/chat', 'github:acme/api'], gitee: ['gitee:org/room'] }
  const stripInfo = { tone: 'anchor', label: '当前项目', backTo: 'acme/chat' }
  let tree = await mount(mod.WorkspacePicker, { repo: 'acme/chat', groups, strip: stripInfo, otherRepo: false, repoDraft: '', setRepoDraft() {}, onPick: (r) => picks.push(r), onOther: () => others.push(1), onCancelOther: () => cancels.push(1), onBack() {}, identity: 'me' })
  let s = show(tree)
  assert(/@me/.test(s), 'identity pill')
  let select = findAll(tree, (n) => n.type === 'select')[0]
  select.props.onChange({ target: { value: 'gitee:org/room' } })
  select.props.onChange({ target: { value: '__other__' } })
  select.props.onChange({ target: { value: '' } })
  assert.deepEqual(picks, ['gitee:org/room'], 'a real repo fires onPick')
  assert.equal(others.length, 1, '__other__ fires onOther')
  // otherRepo: manual input Enter/Escape + buttons
  tree = await mount(mod.WorkspacePicker, { repo: 'acme/chat', groups: { github: [], gitee: [] }, strip: stripInfo, otherRepo: true, repoDraft: ' acme/new ', setRepoDraft() {}, onPick: (r) => picks.push(r), onOther() {}, onCancelOther: () => cancels.push(1), onBack() {}, identity: '' })
  const input = findAll(tree, (n) => n.type === 'input')[0]
  input.props.onKeyDown({ key: 'Enter' })
  input.props.onKeyDown({ key: 'Escape' })
  input.props.onKeyDown({ key: 'a' })
  findAll(tree, (n) => n.type === 'button' && /^打开$/.test(texts(n).join('')))[0].props.onClick()
  clickText(tree, /^取消$/)
  assert.deepEqual(picks.slice(1), ['acme/new', 'acme/new'], 'Enter and 打开 both pick the trimmed draft')
  assert.equal(cancels.length, 2, 'Escape and 取消 both cancel the manual entry')
  // a missing repo shows the placeholder option
  tree = await mount(mod.WorkspacePicker, { repo: '', groups, strip: { tone: 'none' }, otherRepo: false, repoDraft: '', setRepoDraft() {}, onPick() {}, onOther() {}, onCancelOther() {}, onBack() {} })
  assert(/选择工作区…/.test(show(tree)), 'placeholder option when no repo')

  // RepoStatusStrip
  assert.equal(mod.RepoStatusStrip({ tone: 'none' }), null, 'tone none renders nothing')
  tree = await mount((p) => mod.RepoStatusStrip(p), { tone: 'deviated', label: '当前项目', showBack: true, backTo: 'acme/chat', repo: 'github:acme/api', onBack() {}, backLabel: '回到项目', variant: 'inline' })
  s = show(tree)
  assert(/项目仓库 acme\/chat|回到项目/.test(s) || /回到项目/.test(s), 'deviated strip with a back control')
  tree = await mount((p) => mod.RepoStatusStrip(p), { tone: 'deviated', label: '当前项目', showBack: true, backTo: 'acme/chat', repo: 'github:acme/api', onBack() {} })
  s = show(tree)
  assert(/项目仓库 acme\/chat/.test(s), 'non-inline deviated strip names the project repo')
  // The arrow is a line icon now, so the label reads without its "← " prefix.
  assert(/回到当前项目/.test(s), 'default back label in the wide strip')
  assert(/GitHub/.test(s) || /acme\/api/.test(s), 'repo name shown')
  // a repo ref without a usable web URL renders a span, not a link
  tree = await mount((p) => mod.RepoStatusStrip(p), { tone: 'anchor', label: '当前项目', showBack: false, repo: '', variant: 'inline' })
  assert(/rl-repo-name/.test(JSON.stringify(strip(tree))), 'strip still shows the repo name slot')
})

await t('pure helpers: dayDividers, renderMarkdown inline shapes, /agent chip, tr with active lang', async () => {
  const now = Date.parse('2026-12-21T12:00:00+08:00')
  const roots = [
    { createdAt: '2026-12-21T09:00:00+08:00' },
    { createdAt: '2026-12-20T09:00:00+08:00' },
    { createdAt: '2026-12-18T09:00:00+08:00' },
    { createdAt: '2025-12-01T09:00:00+08:00' },
    { createdAt: 'not-a-date' },
  ]
  let map = mod.dayDividers(roots, now)
  assert.equal(map.get(0), undefined, 'the first root has no pill')
  assert.equal(map.get(1), '昨天')
  const third = map.get(2) || ''
  assert(/12.*18|12.*月/.test(third), 'older date label: ' + third)
  const old = map.get(3) || ''
  assert(/2025/.test(old), 'previous year keeps the year: ' + old)
  assert.equal(map.get(4), undefined, 'invalid date skipped')
  assert.equal(mod.dayDividers([], now).size, 0)

  // markdown inline: strong, em, code, del, link, bare url, headings/lists/quotes
  const md = mod.renderMarkdown('**bold** and *em* and `code` and ~~old~~ and [link](https://x.test) and https://y.test\n\n- one\n- two\n\n1. first\n\n> quoted\n\n# Heading', 't')
  const s = JSON.stringify(strip({ type: 'div', props: {}, children: md }))
  assert(/rl-md-link/.test(s) && /rl-md-quote/.test(s) && /rl-md-list/.test(s) && /rl-md-heading/.test(s) && /rl-inline-code/.test(s), 'all block/inline forms rendered')
  // /agent standalone renders as a command chip, @name /agent as a mention + agent mark
  const agentMd = JSON.stringify(strip({ type: 'div', props: {}, children: mod.renderMarkdown('do it /agent now', 't') }))
  assert(/rl-agent-command/.test(agentMd), 'standalone /agent chip')
  const mentionMd = JSON.stringify(strip({ type: 'div', props: {}, children: mod.renderMarkdown('@alice /agent ping', 't') }))
  assert(/rl-mention/.test(mentionMd) && !/rl-agent-command/.test(mentionMd), '@alice /agent is a mention, not a stray chip')

  // tr in English mode: dictionary hit, rule hit, pass-through
  const was = mod.activeLang()
  try {
    mod.setLangPref('en')
    assert.equal(mod.tr('频道'), 'Channels')
    assert.equal(mod.tr('刚刚'), 'just now')
    assert.equal(mod.tr('1 条回复'), '1 reply')
    assert.equal(mod.tr('hello'), 'hello')
    assert.equal(mod.tr('{n} 条跟进待处理', { n: 2 }), '2 follow-ups need attention')
  } finally { mod.setLangPref(was === 'en' ? 'en' : 'zh') }
})

console.log(`components: ${passed} passed${failed ? ` (${failed} failed)` : ''}`)
process.exit(failed ? 1 : 0)
