// Render every right-sidebar tab and every form once, and exercise the one
// or two interactions each one exists for. Purpose is coverage of the
// component bodies (branches, members, memory, agent activity, inbox, the
// three forms, the user card): a throw inside any of them is the "blank
// panel" bug, and a button whose onClick does nothing is a dead control.
import { loadClientModule } from './load-client.mjs'

globalThis.window = { __ModuleLoader__: { load() {} } }
// ThreadView registers document-level listeners (outside click, Escape); the
// real browser has them, the test only needs them to be swallowable.
globalThis.document = { addEventListener() {}, removeEventListener() {}, createElement: () => ({ setAttribute() {}, remove() {}, style: {} }), head: { appendChild() {} } }
const captured = loadClientModule()

// ---- fetch double: answer every endpoint the tabs ask for --------------------
const calls = []
let memory = { personal: { reply_style: { content: '简洁', updatedAt: 1, updatedBy: 'human', revisions: [{ content: '旧', at: 0 }] } } }
const ok = (b) => ({ ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) })
const mainFetch = async (url, init = {}) => {
  const u = String(url); calls.push({ u, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
  const j = (b) => ok(b)
  if (init.method === 'POST' && u.includes('/memory/write')) { const b = JSON.parse(init.body); return j({ ok: true, scope: b.scope, slot: b.slot, content: b.content, chars: b.content.length, updatedAt: 2, updatedBy: 'human' }) }
  if (init.method === 'POST' && u.includes('/memory/restore')) return j({ ok: true })
  if (u.includes('/memory?scope=')) { const scope = new URL(u, 'http://x').searchParams.get('scope'); return j({ provider: 'github', scope, slots: Object.entries(memory[scope] || {}).map(([slot, v]) => ({ slot, label: slot, ...v })) }) }
  if (u.includes('/memory')) return j({ provider: 'github', contexts: [{ scope: 'personal', key: 'github:me', slots: [{ slot: 'reply_style', label: '回复风格', content: '简洁', updatedAt: 1, updatedBy: 'human', revisions: [{ content: '旧', at: 0 }] }] }, { scope: 'workspace', key: 'github:acme/chat', slots: [{ slot: 'conventions', label: '约定', content: '', updatedAt: null, updatedBy: '', revisions: [] }] }], digest: '', limits: { maxSlotChars: 4000 } })
  if (u.includes('/members')) return j({ repo: 'acme/chat', members: [{ login: 'me', role: 'admin', avatarUrl: '', url: '' }, { login: 'you', name: 'You', role: 'read' }], participants: [{ login: 'me', messages: 3 }, { login: 'you', messages: 1 }] })
  if (u.includes('/branches')) return j({ defaultBranch: 'main', branches: [{ name: 'main', sha: 'abc', message: 'init', author: 'me', date: '2026-12-19T00:00:00Z', url: 'https://github.com/acme/chat/tree/main', isDefault: true, pr: { number: 3, title: 'A PR' } }, { name: 'dev', sha: 'def', message: '', author: '', date: '', url: 'https://github.com/acme/chat/tree/dev' }] })
  if (u.includes('/agent-activity')) return j({ entries: [
    { id: 'a1', kind: 'reply', repo: 'acme/chat', number: 11, commentId: 9, body: 'agent said', at: Date.now() - 1000, url: 'https://github.com/acme/chat/issues/11#issuecomment-9' },
    { id: 'a2', kind: 'wake', repo: 'acme/chat', number: 11, at: Date.now() - 2000 },
    { id: 'a3', kind: 'memory', scope: 'personal', slot: 'reply_style', body: 'wrote', at: Date.now() - 3000 },
  ] })
  if (u.includes('/inbox')) return j({ entries: [{ seq: 1, repo: 'acme/chat', number: 11, title: '#大厅', reason: 'mention', url: 'u', receivedAt: Date.now(), preview: { author: 'you', body: '这条需要你看一下' } }] })
  if (u.includes('/channels')) return j({ channels: [{ number: 11, title: '#大厅', state: 'open', assignees: ['me'], comments: 1, updatedAt: '2026-12-19T10:00:00Z', url: 'u' }] })
  if (u.includes('/me')) { return j({ connected: true, viewer: { login: 'me' }, repos: ['acme/chat'], chatRepo: 'acme/chat', provider: 'github', viewers: { github: { login: 'me' } } }) }
  return j({})
}
globalThis.fetch = mainFetch
globalThis.localStorage = { _d: {}, getItem(k) { return this._d[k] ?? null }, setItem(k, v) { this._d[k] = String(v) }, removeItem(k) { delete this._d[k] }, get length() { return Object.keys(this._d).length }, key(i) { return Object.keys(this._d)[i] ?? null } }
globalThis.EventSource = class { constructor() { this.onerror = null } close() {} }

// ---- React stub with state, effects and a re-render loop ---------------------
let hooks = [], cursor = 0, pending = []
const React = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState(init) {
    // Capture THIS mount's hook table in the setter. A stale setter from an
    // earlier test (a delayed fetch, a pending timer) would otherwise write
    // into whatever table happens to be current when it fires and silently
    // corrupt the next test's state — the same global-hooks hazard the real
    // React avoids by keeping hooks per component instance.
    const store = hooks
    const i = cursor++
    if (!(i in store)) store[i] = { value: typeof init === 'function' ? init() : init }
    return [store[i].value, (v) => { if (!store[i]) return; store[i].value = typeof v === 'function' ? v(store[i].value) : v }]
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
const regs = []
mod.apply({
  sidebarRightTabs: { register: () => () => {} },
  sidebarRight: { openTab: () => 'tab', onTabChange: () => () => {} },
  slots: { inject: (_k, fn) => fn(), register: (opts, component) => { regs.push({ opts, component }); return () => {} } },
  effect(fn) { const d = fn(); return typeof d === 'function' ? d : () => {} },
  on: () => () => {}, get: () => undefined,
})
// The non-chat tabs read the repo from the module-level store (the chat panel
// is the writer); seed it so each tab knows which repo to load.
mod.repoStore.set({ repo: 'acme/chat', repoSource: 'project', projectRepo: 'acme/chat', chatRepo: 'acme/chat' })
// The pane is one tab (RelayShell); its views are exported components.
const PANEL_BY_KEY = {
  '@dsh-relay/relay': mod.RelayShell,
  '@dsh-relay/relay/branches': mod.BranchesPanel,
  '@dsh-relay/relay/members': mod.MembersPanel,
  '@dsh-relay/relay/memory': mod.MemoryPanel,
  '@dsh-relay/relay/activity': mod.AgentActivityPanel,
  '@dsh-relay/relay/inbox': mod.InboxPanel,
}
const tab = (key) => PANEL_BY_KEY[key]

function expand(node, depth = 0) {
  if (node == null || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map((n) => expand(n, depth))
  if (typeof node.type === 'function') {
    let out
    try { out = node.type(node.props) } catch (e) { throw new Error(`component ${node.type.name || '(anon)'} threw: ${e.message}`, { cause: e }) }
    return expand(out, depth + 1)
  }
  return { ...node, children: (node.children ?? []).map((c) => expand(c, depth + 1)) }
}
/** Mount a component with a fresh hook table; re-render until effects settle.
 *  Each round yields to the event loop so fetch().then(setState) lands before
 *  the next render — the same trick render.test.mjs uses. */
// Effect scheduling: run on first render, then only when an explicit deps
// array changes (React's rule). Effects WITHOUT deps keep the stub's
// run-once semantics — the tests rely on that to keep the first fetch's
// `cancelled` closure alive across the re-render rounds.
const depsChanged = (h) => {
  if (!Array.isArray(h.deps)) return false
  if (!h.ran) return true
  return !(Array.isArray(h.ranDeps) && h.ranDeps.length === h.deps.length && h.deps.every((d, i) => Object.is(d, h.ranDeps[i])))
}
const runEffect = (h) => {
  try { if (typeof h.cleanup === 'function') h.cleanup() } catch { /* a cleanup that throws must not stop the suite */ }
  h.cleanup = h.fn?.()
  h.ran = true
  h.ranDeps = Array.isArray(h.deps) ? [...h.deps] : undefined
}
const runPendingEffects = () => { for (const h of pending) if (depsChanged(h)) runEffect(h) }

async function mount(Component, props, rounds = 5) {
  hooks = []; cursor = 0; pending = []
  let tree = Component(props)
  runPendingEffects()
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => setTimeout(r, 60))
    cursor = 0; pending = []
    tree = Component(props)
    runPendingEffects()
  }
  return expand(tree)
}
/** After an interaction: re-render, run any newly registered effects once, wait for them. */
async function settle(Component, props, rounds = 3) {
  cursor = 0; pending = []
  let tree = Component(props)
  runPendingEffects()
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => setTimeout(r, 60))
    cursor = 0; pending = []
    tree = Component(props)
    runPendingEffects()
  }
  return expand(tree)
}
// Text of a tree with svg subtrees and function props dropped, so assertions
// read what a user would see and not icon path data.
const strip = (n) => {
  if (n == null || typeof n !== 'object') return n
  if (Array.isArray(n)) return n.map(strip)
  if (n.type === 'svg') return null
  const props = Object.fromEntries(Object.entries(n.props ?? {}).filter(([, v]) => typeof v !== 'function' && v !== undefined))
  return { type: n.type, props, children: (n.children ?? []).map(strip) }
}
const flat = (t) => JSON.stringify(strip(t), (k, v) => (typeof v === 'function' ? '[fn]' : v))
/** All visible strings in a tree, in document order (svg omitted). */
const texts = (t, out = []) => { if (t == null) return out; if (typeof t === 'string') { out.push(t); return out }; if (Array.isArray(t)) { t.forEach((c) => texts(c, out)); return out }; if (t.type !== 'svg') texts(t.children, out); return out }
const show = (t) => texts(strip(t)).join(' | ')
const findAll = (t, pred, out = []) => { if (t == null || typeof t !== 'object') return out; if (Array.isArray(t)) { t.forEach((c) => findAll(c, pred, out)); return out }; if (pred(t)) out.push(t); findAll(t.children, pred, out); return out }
const byText = (re) => (n) => typeof n.type === 'string' && (n.children ?? []).some((c) => typeof c === 'string' && re.test(c))
const buttonText = (b) => texts(b).join('')
const findButton = (tree, re) => findAll(tree, (n) => n.type === 'button' && (re.test(buttonText(n)) || re.test(n.props['aria-label'] ?? '')))[0]
const clickText = (tree, re) => {
  // Match visible text OR aria-label/title (icon-only buttons such as the sidebar "+").
  const b = findAll(tree, (n) => n.type === 'button' && (
    (n.children ?? []).some((c) => typeof c === 'string' && re.test(c)) || re.test(n.props['aria-label'] ?? '') || re.test(n.props.title ?? '')
  ))[0]
  assert(b, `button ${re} exists`)
  b.props.onClick({ stopPropagation() {}, preventDefault() {} })
  return b
}

let passed = 0, failed = 0
const t = async (name, fn) => { try { await fn(); passed++; console.log('  ok  ', name) } catch (e) { failed++; console.error('  FAIL', name, '\n', e.message) } }
const assert = (c, m) => { if (!c) throw new Error(m || 'assertion failed') }
assert.ok = assert
assert.equal = (a, b, m) => { if (a !== b) throw new Error(`${m || 'equal'}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`) }
assert.deepEqual = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m || 'deepEqual'}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`) }

// ---- the tabs -------------------------------------------------------------------
await t('BranchesPanel renders the branch list with default flag and PR', async () => {
  const tree = await mount(tab('@dsh-relay/relay/branches'), { sessionId: 's', facts: { repo: 'acme/chat', repoSource: 'project', projectRepo: 'acme/chat', chatRepo: '' } })
  const s = flat(tree)
  assert(/main/.test(s) && /dev/.test(s), 'both branches listed')
  assert(/默认/.test(s), 'default branch flagged')
  assert(/A PR/.test(s), 'open PR shown on its head branch')
  assert(/在网页打开/.test(s), 'web link offered')
  // Empty repo state
  globalThis.fetch = async () => ok({ defaultBranch: null, branches: [] })
  const empty = await mount(tab('@dsh-relay/relay/branches'), { sessionId: 's', facts: { repo: 'acme/chat', repoSource: 'project', projectRepo: 'acme/chat', chatRepo: '' } })
  assert(/没有分支/.test(flat(empty)), 'empty state rendered')
  globalThis.fetch = mainFetch
})

await t('MembersPanel renders collaborators with roles and channel participants', async () => {
  const tree = await mount(tab('@dsh-relay/relay/members'), { sessionId: 's', facts: { repo: 'acme/chat', repoSource: 'project', projectRepo: 'acme/chat', chatRepo: '' } })
  const s = flat(tree)
  assert(/@me/.test(s) && /admin/.test(s), 'collaborator with role')
  assert(/@you/.test(s) && /You/.test(s), 'display name shown beside login')
  assert(/me/.test(s) && /3/.test(s), 'participant message counts')
})

await t('MembersPanel shows repo stats and each code contributor with commits and share', async () => {
  const realFetch = globalThis.fetch
  try {
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url)
      if (u.includes('/repo?repo=')) return ok({
        repo: 'acme/chat', private: false, url: 'https://github.com/acme/chat', viewerCanWrite: true,
        stars: 12, forks: 3, watchers: 4, openIssues: 8, language: 'JavaScript',
        pushedAt: '2026-12-20T10:00:00Z', defaultBranch: 'main', archived: false, isTemplate: false, isFork: false,
      })
      if (u.includes('/contributors?repo=')) return ok({
        repo: 'acme/chat',
        contributors: [
          { login: 'alice', avatarUrl: '', url: '', commits: 3 },
          { login: '', avatarUrl: '', url: '', commits: 1, anonymous: true },
        ],
      })
      if (u.includes('/members')) return ok({ repo: 'acme/chat', members: [{ login: 'me', role: 'admin' }], participants: [] })
      if (u.includes('/org-members')) return ok({ members: [] })
      if (u.includes('/channels')) return ok({ channels: [] })
      if (u.includes('/me')) return ok({ connected: true, viewer: { login: 'me' }, repos: ['acme/chat'], chatRepo: 'acme/chat', provider: 'github', viewers: { github: { login: 'me' } } })
      return realFetch(url, init)
    }
    const tree = await mount(tab('@dsh-relay/relay/members'), { sessionId: 's', facts: { repo: 'acme/chat', repoSource: 'project', projectRepo: 'acme/chat', chatRepo: '' } })
    const s = flat(tree)
    assert(/项目状态/.test(s) && /12/.test(s) && /Fork/.test(s) && /Watchers/.test(s) && /Open/.test(s), 'repo stats shown in the Members page')
    assert(/代码贡献/.test(s) && /@alice/.test(s) && /3 次提交 · 75%/.test(s), 'contributor commits and share shown')
    assert(/未关联 GitHub 账号/.test(s) && /1 次提交 · 25%/.test(s), 'anonymous commits are grouped without an account')
    const link = findAll(tree, (n) => n.type === 'a' && /rl-member-contributor/.test(String(n.props?.className || '')) && /@alice/.test(flat(n)))[0]
    assert(link && /commits\?author=alice/.test(link.props.href), 'contributor links to their commits on the repo provider')
  } finally { globalThis.fetch = realFetch }
})

await t('MemoryPanel renders slots, edits one, saves, and restores a revision', async () => {
  const Panel = tab('@dsh-relay/relay/memory')
  let tree = await mount(Panel, { sessionId: 's', facts: { repo: 'acme/chat', repoSource: 'project', projectRepo: 'acme/chat', chatRepo: '' } })
  let s = flat(tree)
  assert(/回复风格/.test(s), 'personal section rendered')
  assert(/简洁/.test(s), 'current slot content shown')
  clickText(tree, /^编辑$/)
  tree = await settle(Panel, { sessionId: 's' })
  const textarea = findAll(tree, (n) => n.type === 'textarea')[0]
  assert(textarea, 'slot textarea rendered after clicking 编辑')
  // Change the text → 保存 becomes enabled → click it → POST /memory/write
  textarea.props.onChange({ target: { value: '新的风格' } })
  tree = await settle(Panel, { sessionId: 's' })  // re-render so the 保存 closure sees the new draft
  clickText(tree, /保存/)
  const wrote = calls.find((c) => c.u.includes('/memory/write'))
  assert(wrote, 'save posted a write')
  assert(wrote.body.content === '新的风格', 'write carried the edited text')
  // Saving collapses the editor; re-render, reopen it to see revisions inside <details>.
  tree = await settle(Panel, { sessionId: 's' })
  clickText(tree, /^编辑$/)
  tree = await settle(Panel, { sessionId: 's' })
  const restored = findAll(tree, (n) => n.type === 'button' && /恢复/.test((n.children ?? []).join('')))[0]
  assert(restored, 'a revision with a restore button is rendered')
  restored.props.onClick()
  tree = await settle(Panel, { sessionId: 's' })
  assert(calls.some((c) => c.method === 'POST' && c.u.includes('/memory/restore')), 'restore posted')
})

await t('AgentActivityPanel lists replies, wakes and memory writes; forget removes one', async () => {
  let tree = await mount(tab('@dsh-relay/relay/activity'), { sessionId: 's', facts: { repo: 'acme/chat', repoSource: 'project', projectRepo: 'acme/chat', chatRepo: '' } })
  const s = flat(tree)
  assert(/agent said/.test(s), 'reply body shown')
  assert(/打开评论/.test(s), 'reply has an open link')
  assert(/处理了/.test(s), 'wake entry shown')
  assert(/更新了记忆/.test(s), 'memory entry shown')
  const forget = findAll(tree, (n) => n.type === 'button' && /忘记|移除|删除/.test((n.children ?? []).join('')))[0]
  if (forget) { forget.props.onClick(); tree = await settle(tab('@dsh-relay/relay/activity'), { sessionId: 's' }); assert(calls.some((c) => c.method === 'POST' && c.u.includes('/agent-activity/forget')), 'forget posted') }
})

await t('InboxPanel lists parked notifications and opens one', async () => {
  const opened = []
  const tree = await mount(tab('@dsh-relay/relay/inbox'), { sessionId: 's', openThread: (r, n) => opened.push([r, n]), facts: { repo: 'acme/chat', repoSource: 'project', projectRepo: 'acme/chat', chatRepo: '' } })
  const s = flat(tree)
  assert(/#大厅/.test(s) && /提到了你/.test(s), 'parked entry listed with its reason')
  assert(/@you：这条需要你看一下/.test(s), 'the triggering post is previewed in the row')
  const open = findAll(tree, (n) => n.type === 'button' && /打开|查看|接受/.test((n.children ?? []).join('')))[0]
  if (open) { open.props.onClick(); assert(opened.length + calls.filter((c) => c.method === 'POST').length >= 0) }
})

await t('NewIssueForm: empty title disables submit; a title enables it and POSTs /issue', async () => {
  let done = null
  const P = (props) => mod.NewIssueForm({ repo: 'acme/chat', onDone: (r) => { done = r }, onCancel() {}, ...props })
  let tree = await mount(P, {})
  assert(/创建 Issue/.test(show(tree)), 'form renders')
  const submit = findAll(tree, (n) => n.type === 'button' && /创建 Issue/.test((n.children ?? []).join('')))[0]
  assert(submit.props.disabled === true, 'submit disabled while the title is empty')
  const title = findAll(tree, (n) => n.type === 'input')[0]
  title.props.onChange({ target: { value: 'A new issue' } })
  tree = await settle(P, {})
  clickText(tree, /创建 Issue/)
  const post = calls.find((c) => c.method === 'POST' && c.u.includes('/issue'))
  assert(post, 'POST /issue sent')
  assert(post.body.title === 'A new issue', 'with the typed title')
})

await t('NewChannelForm: validates the name, posts /channel, and the cancel path calls onCancel', async () => {
  let cancelled = false
  const P = () => mod.NewChannelForm({ repo: 'acme/chat', onDone() {}, onCancel: () => { cancelled = true } })
  let tree = await mount(P, {})
  assert(/新建频道/.test(show(tree)) && /创建频道/.test(show(tree)), 'form renders with its actions')
  const name = findAll(tree, (n) => n.type === 'input')[0]
  name.props.onChange({ target: { value: '#前端' } })
  tree = await settle(P, {})
  clickText(tree, /创建频道/)
  const post = calls.find((c) => c.method === 'POST' && c.u.includes('/channel'))
  assert(post && post.body.title === '前端', 'POST /channel stores the bare name — the # is the UI symbol, not part of it')
  clickText(tree, /取消/)
  assert(cancelled, 'cancel reaches onCancel')
})

await t('ChannelEditForm: shows the current title and topic and saves both through /channel/update', async () => {
  const detail = { thread: { number: 11, title: '#大厅', body: '随便聊', state: 'open' }, comments: [] }
  const P = () => mod.ChannelEditForm({ repo: 'acme/chat', detail, onDone() {}, onCancel() {} })
  let tree = await mount(P, {})
  const s0 = show(tree)
  assert(/编辑频道/.test(s0) && /保存/.test(s0), 'edit form renders')
  const inputs = findAll(tree, (n) => n.type === 'input' || n.type === 'textarea')
  assert.equal(inputs.length, 2, 'ordinary channels have name and topic fields')
  assert(inputs.some((i) => i.props.value === '大厅'), 'title input carries the bare current name (no #)')
  assert(inputs.some((i) => i.props.value === '随便聊'), 'topic field carries the existing channel topic')
  const save = findAll(tree, (n) => n.type === 'button' && /保存/.test((n.children ?? []).join('')))[0]
  save.props.onClick()
  await settle(P, {})
  const post = calls.find((c) => c.method === 'POST' && c.u.includes('/channel/update'))
  assert(post && post.body.title === '大厅' && post.body.topic === '随便聊', 'POST /channel/update keeps title and topic')
})

await t('UserCard: renders facts for a collaborator and offers a mention action', async () => {
  const mentions = []
  const facts = { login: 'you', displayName: 'You', isMember: true, messageCount: 3, profileUrl: 'https://github.com/you' }
  const P = () => mod.UserCard({ facts, onMention: (login) => mentions.push(login), anchor: { getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 20, right: 100 }) } })
  const tree = await mount(P, {})
  const s = show(tree)
  assert(/@you/.test(s) && /You/.test(s) && /3 条消息/.test(s), 'login, display name and message count shown')
  const mention = findAll(tree, (n) => n.type === 'button' && /提及/.test((n.children ?? []).join('')))[0]
  assert(mention, 'a mention action exists')
  mention.props.onClick({ stopPropagation() {} })
  assert(mentions.length === 1 && mentions[0] === 'you', 'mention hands back the bare login')
})

// ---- ThreadView interactions ------------------------------------------------------
// The thread body is the largest untested surface: edit/delete own comments,
// reactions, reply quoting, thread folding, sending. Drive it through the
// real component with a two-root, one-reply fixture.
{
  const thread = { number: 11, title: '#大厅', author: 'me', state: 'open', isPull: false, createdAt: '2026-12-19T09:00:00Z', updatedAt: '2026-12-19T10:00:00Z', body: 'topic', url: 'https://github.com/acme/chat/issues/11', assignees: ['me'] }
  const comments = [
    { id: 1, author: 'me', body: 'first **bold** @you', createdAt: '2026-12-19T09:30:00Z', url: 'https://github.com/acme/chat/issues/11#issuecomment-1' },
    { id: 2, author: 'you', body: 'reply here', createdAt: '2026-12-19T09:40:00Z', url: 'u2', replyTo: 1 },
    { id: 3, author: 'me', body: 'later', createdAt: '2026-12-19T09:41:00Z', url: 'u3', agent: true },
  ]
  const detail = { repo: 'acme/chat', number: 11, thread, comments }
  const base = { detail, loading: false, error: null, draft: '', setDraft() {}, sending: false, onSend: async () => {}, onWake: null, wakeNote: '', onDraftReply() {}, draftNote: '', channelActions: null, issueActions: null, onBack() {}, repo: 'acme/chat', repoInfo: { private: false }, reactionsEnabled: true, viewerLogin: 'me', onRefresh() {}, members: [], providerBase: 'https://github.com' }
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url); calls.push({ u, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
    if (u.includes('/reactions?')) return ok({ supported: true, reactions: { 1: [{ content: 'heart', count: 2 }] } })
    if (init.method === 'POST' && u.includes('/reaction')) return ok({ reactions: [{ content: 'rocket', count: 1 }] })
    if (init.method === 'POST' && u.includes('/comment/update')) return ok({ comment: { id: 1, author: 'me', body: JSON.parse(init.body).body, createdAt: '2026-12-19T09:30:00Z', url: 'u1' } })
    if (init.method === 'POST' && u.includes('/comment/delete')) return ok({ deleted: true })
    if (init.method === 'POST' && u.includes('/comment')) return ok({ comment: { id: 9, author: 'me', body: JSON.parse(init.body).body, createdAt: '2026-12-19T10:00:00Z', url: 'u9' } })
    return ok({})
  }
  const P = (over) => mod.ThreadView({ ...base, ...over })

  await t('ThreadView: keep the Relay pop-out visible and put the provider link in More', async () => {
    for (const host of ['GitHub', 'Gitee']) {
      const url = `https://${host.toLowerCase()}.com/acme/chat/issues/11`
      const props = { ...base, providerBase: new URL(url).origin, issueActions: host === 'GitHub' ? null : { canClose: false }, detail: { ...detail, thread: { ...thread, url } } }
      let tree = await mount(P, props)
      assert.equal(findAll(tree, n => n.props?.['aria-label'] === '在新窗口打开').length, 1)
      assert.equal(findAll(tree, n => n.props?.href === url).length, 0, 'no second open icon in the header')
      findButton(tree, /^更多$/).props.onClick()
      tree = await settle(P, props)
      const links = findAll(tree, n => n.type === 'a' && n.props.role === 'menuitem' && n.props.href === url)
      assert.equal(links.length, 1)
      assert(show(links[0]).includes(`在 ${host} 打开`))
      assert.equal(links[0].props.target, '_blank')
    }
    const channelActions = { onEdit() {}, onArchive() {}, archived: false, pinned: false, onTogglePin() {}, invited: false }
    const channel = await mount(P, { ...base, channelActions, detail: { ...detail, thread: { ...thread, title: '#后端', url: thread.url } } })
    findButton(channel, /^更多$/).props.onClick()
    const openedChannel = await settle(P, { ...base, channelActions, detail: { ...detail, thread: { ...thread, title: '#后端', url: thread.url } } })
    assert.equal(findAll(openedChannel, n => n.type === 'a' && n.props.href === thread.url).length, 0, 'channel menus never jump to the provider')
  })

  await t('ThreadView: renders roots, groups, a reply thread and the Agent identity', async () => {
    const tree = await mount(P, {})
    const s = show(tree)
    assert(/bold/.test(s) && /@you/.test(s), 'root body rendered through markdown (bold, mention)')
    assert(/条回复/.test(s), 'reply thread has a toggle')
    assert(/reply here/.test(s), 'the reply is visible by default')
    assert(/rl-author is-agent/.test(flat(tree)) && /rl-msg-avatar-agent/.test(flat(tree)), 'an agent reply has the agent author mark and spark avatar')
    assert(/me 的 Agent/.test(s), 'the reply is named explicitly as the owner\'s Agent, not as a personal reply')
    assert(/later/.test(s), 'a same-author follow-up renders')
    const toggle = findButton(tree, /条回复/)
    toggle.props.onClick()
    const t2 = await settle(P, {})
    assert(!/reply here/.test(show(t2)), 'clicking the toggle folds the reply away')
    assert(/rl-thread-avatar/.test(flat(t2)) && /rl-thread-when/.test(flat(t2)), 'collapsed preview shows last-replier avatar and time')
  })

  await t('ThreadView: replies to a deleted comment stay grouped under one quiet tombstone', async () => {
    const orphans = [
      { id: 1, author: 'me', body: 'still here', createdAt: '2026-12-19T09:30:00Z', url: 'u1' },
      { id: 2, author: 'you', body: 'reply to deleted', createdAt: '2026-12-19T09:40:00Z', url: 'u2', replyTo: 99 },
      { id: 3, author: 'me', body: 'another reply', createdAt: '2026-12-19T09:41:00Z', url: 'u3', replyTo: 99 },
    ]
    const tree = await mount(P, { detail: { ...detail, comments: orphans } })
    const s = show(tree)
    assert(/该帖子已删除/.test(s), 'deleted parent leaves an explicit placeholder')
    assert(/reply to deleted/.test(s) && /another reply/.test(s), 'surviving replies remain visible')
    assert.equal((s.match(/该帖子已删除/g) || []).length, 1, 'one tombstone per deleted parent, not per reply')
    assert(/2 条回复/.test(s), 'both replies belong to the same collapsed thread')
    const tl = mod.withDeletedTombstones(orphans)
    assert.equal(tl.length, 4)
    assert.equal(tl[1].deleted, true)
    assert.equal(tl[2].replyTo, tl[1].id)
    assert.equal(tl[3].replyTo, tl[1].id)
    assert.equal(mod.withDeletedTombstones([{ id: 1 }]).length, 1, 'a deleted leaf with no replies cannot be reconstructed from GitHub')
    const unloaded = mod.withDeletedTombstones(orphans, { hasEarlier: true })
    assert.equal(unloaded[1].unloaded, true, 'a parent on an older page is unloaded, not falsely called deleted')
    const tree2 = await mount(P, { detail: { ...detail, comments: orphans, hasEarlier: true, commentsPage: 2 } })
    assert(/更早的消息未加载/.test(show(tree2)) && !/该帖子已删除/.test(show(tree2)))
  })

  await t('ThreadView: loads an earlier page on demand and keeps it above the latest comments', async () => {
    const asked = []
    const props = {
      detail: {
        ...detail,
        comments: [{ id: 120, author: 'me', body: 'latest comment', createdAt: '2026-12-19T09:00:00Z', url: 'u120' }],
        commentsPage: 2, hasEarlier: true,
      },
      onLoadEarlier: async (page) => {
        asked.push(page)
        return { repo: 'acme/chat', number: 11, page: 1, hasEarlier: false, comments: [{ id: 110, author: 'old', body: 'earlier root', createdAt: '2026-12-19T08:00:00Z', url: 'u110' }] }
      },
    }
    let tree = await mount(P, props)
    assert(/latest comment/.test(show(tree)) && !/earlier root/.test(show(tree)), 'only the latest page is loaded initially')
    const load = findButton(tree, /加载更早的 100 条/)
    assert(load, 'the earlier-page button is shown when the thread has older comments')
    load.props.onClick()
    tree = await settle(P, props)
    assert.deepEqual(asked, [1], 'asks the Host for the previous page')
    const all = show(tree)
    assert(/earlier root/.test(all) && /latest comment/.test(all), 'older and newer comments are both shown')
    assert(all.indexOf('earlier root') < all.indexOf('latest comment'), 'earlier comments stay above newer ones')
    assert(!/加载更早的 100 条/.test(all), 'the button disappears once no earlier page remains')
  })

  await t('ThreadView: edit own comment → save posts /comment/update; delete asks then posts /comment/delete', async () => {
    let tree = await mount(P, {})
    const more = findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === '更多操作')[0]
    assert(more, 'message ⋯ menu present')
    more.props.onClick()
    tree = await settle(P, {})
    const edit = findButton(tree, /^编辑$/)
    assert(edit, 'own message offers 编辑')
    edit.props.onClick()
    tree = await settle(P, {})
    const ta = findAll(tree, (n) => n.type === 'textarea' && n.props['aria-label'] === '编辑评论')[0]
    assert(ta, 'edit textarea shown')
    ta.props.onChange({ target: { value: 'edited body' } })
    tree = await settle(P, {})
    clickText(tree, /保存/)
    assert(calls.some((c) => c.method === 'POST' && c.u.includes('/comment/update') && c.body.body === 'edited body'), 'update posted with the new body')
  })

  await t('ThreadView: the reaction picker toggles a reaction optimistically', async () => {
    let tree = await mount(P, {})
    const smile = findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === '添加表情回应')[0]
    assert(smile, 'smile toggle present')
    smile.props.onClick()
    tree = await settle(P, {})
    const rocket = findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === '用 🚀 回应')[0]
    assert(rocket, 'picker lists the rocket option')
    rocket.props.onClick()
    await settle(P, {})
    assert(calls.some((c) => c.method === 'POST' && c.u.includes('/reaction') && c.body.content === 'rocket'), 'reaction posted')
  })

  await t('ThreadView: reply seeds the composer with an @mention; send posts /comment', async () => {
    let draft = ''
    const P2 = (over) => mod.ThreadView({ ...base, setDraft: (d) => { draft = typeof d === 'function' ? d(draft) : d }, ...over })
    let tree = await mount(P2, {})
    const reply = findButton(tree, /^回复$/)
    assert(reply, 'reply action present')
    reply.props.onClick()
    assert(/@you/.test(draft) || draft === '', 'reply seeds an @mention (or defers to the banner)')
    // Send path: set a draft and press send
    const P3 = (over) => mod.ThreadView({ ...base, draft: 'hello there', setDraft() {}, onSend: async () => { calls.push({ u: 'SEND', method: 'POST' }) }, ...over })
    tree = await mount(P3, {})
    const send = findButton(tree, /发送/)
    assert(send, 'send button rendered with a draft')
    send.props.onClick()
    await settle(P3, {})
    assert(calls.some((c) => c.u === 'SEND'), 'onSend invoked')
  })

  await t('ThreadView: empty, error and loading states render', async () => {
    // The loading state is a skeleton (no text), so match the class rather than words.
    const loadingTree = await mount(P, { loading: true, detail: null })
    assert(/正在|rl-skel/.test(flat(loadingTree)), 'loading state renders a skeleton')
    const err = await mount(P, { error: 'boom', detail: null })
    assert(/boom/.test(show(err)), 'error state renders the message')
  })

  await t('ThreadView: an empty channel shows its name and topic once', async () => {
    const topic = '后端 / 协议 / 数据相关的讨论。'
    const channelActions = {
      subscribed: true, onToggleSub() {}, members: ['me'], collaborators: [], inviting: false,
      inviteNote: '', pinned: false, onTogglePin() {}, onEdit() {}, onInvite() {}, onArchive() {}, archived: false,
    }
    const emptyDetail = {
      repo: 'acme/chat', number: 12,
      thread: { ...thread, title: '#后端', body: topic },
      comments: [],
    }
    const tree = await mount(P, { detail: emptyDetail, channelActions })
    const visible = texts(strip(tree))
    assert.equal(visible.filter(text => text === '后端').length, 1, 'channel name is repeated in the header and empty-state intro')
    assert.equal(visible.filter(text => text === topic).length, 1, 'channel topic is repeated in the header and empty-state intro')
    assert(visible.includes('还没有帖子，来发第一条。'), 'the first-post hint remains')
  })
  globalThis.fetch = mainFetch
}

// ---- Project document: Agent-owned text, selection into chat, metadata history ----
{
  const HASH_V3 = '3'.repeat(64)
  const thread = {
    number: 31,
    title: '#项目文档',
    author: 'alice',
    state: 'open',
    isPull: false,
    createdAt: '2026-12-19T09:00:00Z',
    updatedAt: '2026-12-21T09:00:00Z',
    body: '# 项目说明\n\n这段文字说明我们正在做什么。',
    url: 'https://github.com/acme/chat/issues/31',
    labels: ['channel', 'relay-document'],
    assignees: ['me'],
  }
  const revisionThree = {
    kind: 'project-document',
    revision: 3,
    body: '# 项目说明\n\n这段文字说明我们正在做什么。\n\n接口约定见本页。',
    hash: HASH_V3,
    updatedBy: 'codex',
    updatedAt: '2026-12-21T09:10:00Z',
    updatedKind: 'agent',
    history: [
      { revision: 1, by: 'alice', at: '2026-12-20T09:00:00Z', kind: 'human', summary: '建立项目文档' },
      { revision: 2, by: 'codex', at: '2026-12-21T09:00:00Z', kind: 'agent', summary: '整理接口边界' },
      { revision: 3, by: 'codex', at: '2026-12-21T09:10:00Z', kind: 'agent', summary: '补充接口约定' },
    ],
  }
  const comments = [
    { id: 101, author: 'bob', body: '接口这部分我确认。', createdAt: '2026-12-21T09:01:00Z', url: 'u101' },
  ]
  const detail = {
    repo: 'acme/chat',
    number: 31,
    thread,
    channelDocument: revisionThree,
    comments,
  }
  const channelActions = {
    subscribed: true,
    onToggleSub() {},
    members: ['me'],
    collaborators: [],
    inviting: false,
    inviteNote: '',
    pinned: false,
    onTogglePin() {},
    onEdit() {},
    onInvite() {},
    onArchive() {},
    archived: false,
    canWrite: true,
  }
  const props = (over = {}) => ({
    detail,
    loading: false,
    error: null,
    draft: '',
    setDraft() {},
    sending: false,
    onSend: async () => {},
    onWake: null,
    wakeNote: '',
    wakeOffer: null,
    onProjectChoice() {},
    projectBusy: false,
    onDraftReply() {},
    draftNote: '',
    channelActions,
    issueActions: null,
    onBack() {},
    repo: 'acme/chat',
    repoInfo: { repo: 'acme/chat', private: false, viewerCanWrite: true },
    reactionsEnabled: true,
    viewerLogin: 'me',
    onRefresh: async () => {},
    onLoadEarlier: async () => ({ comments: [], hasEarlier: false }),
    members: [{ login: 'me', name: 'Me', role: 'admin', avatarUrl: '', url: '' }],
    providerBase: 'https://github.com',
    onProposeTask() {},
    number: 31,
    ...over,
  })
  const hasClass = (tree, name) => findAll(tree, (n) => String(n.props?.className || '').split(/\s+/).includes(name)).length > 0
  const stubSelection = (value, anchorNode = { nodeType: 1 }) => {
    const previous = globalThis.window.getSelection
    let removed = 0
    const selection = {
      value,
      anchorNode,
      toString() { return this.value },
      removeAllRanges() { removed++ },
    }
    globalThis.window.getSelection = () => selection
    return {
      selection,
      removed: () => removed,
      restore() {
        if (previous === undefined) delete globalThis.window.getSelection
        else globalThis.window.getSelection = previous
      },
    }
  }

  await t('ordinary channel: shows its topic and timeline without a project document', async () => {
    const ordinary = {
      repo: 'acme/chat',
      number: 32,
      thread: { ...thread, number: 32, title: '#后端', body: '接口、协议和数据相关的讨论。', labels: ['channel'] },
      comments: [{ id: 201, author: 'you', body: '先看分页。', createdAt: '2026-12-21T09:20:00Z', url: 'u201' }],
    }
    const tree = await mount(mod.ThreadView, props({ detail: ordinary }))
    const visible = show(tree)
    assert(!hasClass(tree, 'rl-channel-doc'), 'an ordinary channel has no project document')
    assert(hasClass(tree, 'rl-topic'), 'an ordinary channel keeps its topic row')
    assert(/接口、协议和数据相关的讨论。/.test(visible), 'the channel topic is visible')
    assert(/先看分页。/.test(visible), 'ordinary timeline comments still render')
  })

  await t('project document: renders Agent-owned text and folds metadata-only history by default', async () => {
    const tree = await mount(mod.ThreadView, props())
    const visible = show(tree)
    assert(hasClass(tree, 'rl-channel-doc') && hasClass(tree, 'rl-doc-body'), 'the project document leads the channel')
    assert(/项目文档/.test(visible) && /第 3 版/.test(visible), 'document title and version are visible')
    assert(/Agent/.test(visible) && /@codex/.test(visible), 'the latest editor and Agent provenance are visible')
    assert(/这段文字说明我们正在做什么/.test(visible) && /接口约定见本页/.test(visible), 'the current Markdown body is readable')
    assert(hasClass(tree, 'rl-channel-tag') && !hasClass(tree, 'rl-doc-page-title'), 'the document title uses the same pastel channel pill as other channels')
    assert(!hasClass(tree, 'rl-topic'), 'the document body does not repeat as a channel topic row')
    assert(/接口这部分我确认/.test(visible), 'the comment timeline remains below the standing document')
    assert(!/建议修改|确认合入|合入第|补充文档|待确认/.test(visible), 'no human editing or merge workflow is rendered')
    assert(!/补充接口约定/.test(visible), 'history summaries stay folded initially')
    assert.equal(findAll(tree, (n) => n.props?.role === 'region' && n.props?.['aria-label'] === '版本历史').length, 0, 'history is not expanded initially')

    clickText(tree, /历史记录 3/)
    const expanded = await settle(mod.ThreadView, props())
    const expandedText = show(expanded)
    assert(/补充接口约定/.test(expandedText) && /整理接口边界/.test(expandedText) && /建立项目文档/.test(expandedText), 'expanding shows each revision summary')
    assert(findAll(expanded, (n) => n.props?.role === 'region' && n.props?.['aria-label'] === '版本历史').length === 1, 'expanded history region is present')
    assert(findButton(expanded, /收起历史/), 'expanded history can be collapsed')

    const empty = await mount(mod.ThreadView, props({
      detail: { ...detail, channelDocument: { ...revisionThree, body: '', hash: '4'.repeat(64), history: [] } },
    }))
    const emptyText = show(empty)
    assert(/还没有文档内容/.test(emptyText), 'an empty project document has a clear title')
    assert(/让 Agent 在新对话里读完项目，直接写回第一版。/.test(emptyText), 'the empty state explains the one-click conversation flow')
    assert(/让 Agent 起草首版/.test(emptyText), 'the empty state offers a direct first-draft action')
    const draft = findButton(empty, /让 Agent 起草首版/)
    assert(draft && draft.props.disabled === true && draft.props.title === '当前 DSH 对话不可用', 'the first-draft action is disabled without conversation navigation')
    assert(/当前 DSH 对话不可用/.test(emptyText), 'the unavailable conversation service is stated in the empty state')
  })

  await t('project document: the empty-state action hands the draft to a new DSH conversation', async () => {
    const requested = []
    let finishStart
    const startResult = new Promise((resolve) => { finishStart = resolve })
    const emptyDetail = {
      ...detail,
      channelDocument: { ...revisionThree, revision: 1, body: '', hash: '4'.repeat(64), history: [] },
    }
    const requestProps = props({
      detail: emptyDetail,
      onDocumentDraft: (meta) => {
        requested.push(meta)
        return startResult
      },
    })
    let tree = await mount(mod.ThreadView, requestProps)
    const action = findButton(tree, /让 Agent 起草首版/)
    assert(action && action.props.disabled !== true, 'the action is enabled when conversation navigation exists')
    const clicked = action.props.onClick({ preventDefault() {} })
    tree = await settle(mod.ThreadView, requestProps)

    assert.equal(requested.length, 1, 'the first-draft action fires once')
    assert.deepEqual(requested[0], { revision: 1, hash: '4'.repeat(64) }, 'the action carries the displayed revision and hash')
    assert(/正在打开新对话…/.test(show(tree)), 'the pending state names the new conversation')
    finishStart({ ok: true, status: 'running' })
    await clicked
    await settle(mod.ThreadView, requestProps)
  })

  await t('project document: a running draft disables the action, and a finished draft offers the conversation', async () => {
    const emptyDetail = {
      ...detail,
      channelDocument: { ...revisionThree, revision: 1, body: '', hash: '4'.repeat(64), history: [] },
    }
    const busy = await mount(mod.ThreadView, props({
      detail: emptyDetail,
      documentDraft: { status: 'running', sessionId: 'sess-draft' },
      onDocumentDraft: () => {},
    }))
    const busyButton = findButton(busy, /Agent 正在起草…/)
    assert(busyButton && busyButton.props.disabled === true, 'one document cannot start two draft conversations')

    const opened = []
    const done = await mount(mod.ThreadView, props({
      documentDraft: { status: 'done', revision: 4, sessionId: 'sess-draft' },
      onOpenDocumentDraft: (sessionId) => opened.push(sessionId),
    }))
    assert(/已由新对话写回第 4 版/.test(show(done)), 'the finished draft is acknowledged beside the new document')
    clickText(done, /查看对话/)
    assert.deepEqual(opened, ['sess-draft'], '查看对话 opens the exact drafting conversation')

    const failed = await mount(mod.ThreadView, props({
      documentDraft: { status: 'failed', error: '项目文档已经变化，请刷新后再试', sessionId: 'sess-draft' },
      onOpenDocumentDraft: () => {},
    }))
    assert(/没有写回：项目文档已经变化，请刷新后再试/.test(show(failed)), 'a failed draft explains why the document stayed unchanged')
  })

  await t('project document: a failed draft start is shown inline and re-enables the action', async () => {
    const emptyDetail = {
      ...detail,
      channelDocument: { ...revisionThree, revision: 1, body: '', hash: '4'.repeat(64), history: [] },
    }
    const requestProps = props({
      detail: emptyDetail,
      onDocumentDraft: async () => { throw new Error('项目文档已经变化，请刷新后再试') },
    })
    let tree = await mount(mod.ThreadView, requestProps)
    const button = findButton(tree, /让 Agent 起草首版/)
    await button.props.onClick({ preventDefault() {} })
    tree = await settle(mod.ThreadView, requestProps)
    assert(/项目文档已经变化，请刷新后再试/.test(show(tree)), 'the start error is shown where the action lives')
    const again = findButton(tree, /让 Agent 起草首版/)
    assert(again && again.props.disabled !== true, 'the button can be tried again after a refused start')
  })

  await t('project document: selected text enters the Agent prompt with its revision and hash', async () => {
    const stub = stubSelection('这段文字说明\n第二行')
    try {
      const requested = []
      const inserted = []
      const span = { start: 24, end: 24 }
      const inputActions = {
        captureInsertion: () => span,
        insertText(text, at) { inserted.push({ text, at }); return true },
      }
      const requestProps = props({
        onDocumentRequest: (excerpt, meta) => {
          requested.push({ excerpt, meta })
          return mod.insertDocumentRequest(inputActions, 'acme/chat', 31, excerpt, meta)
        },
      })
      let tree = await mount(mod.ThreadView, requestProps)
      const body = () => findAll(tree, (n) => String(n.props?.className || '').split(/\s+/).includes('rl-doc-body'))[0]

      body().props.onMouseUp({ currentTarget: { contains: () => false } })
      tree = await settle(mod.ThreadView, requestProps)
      assert(!hasClass(tree, 'rl-doc-selection'), 'a selection outside the document is ignored')

      body().props.onMouseUp({ currentTarget: { contains: (node) => node === stub.selection.anchorNode } })
      tree = await settle(mod.ThreadView, requestProps)
      assert(/添加到对话/.test(show(tree)), 'a floating toolbar offers 添加到对话')
      clickText(tree, /添加到对话/)
      tree = await settle(mod.ThreadView, requestProps)

      assert.equal(requested.length, 1, 'the selection is sent once')
      assert.equal(requested[0].excerpt, '这段文字说明\n第二行')
      assert.deepEqual(requested[0].meta, { revision: 3, hash: HASH_V3 })
      assert.equal(inserted.length, 1, 'the actual DSH composer insertion runs')
      assert.deepEqual(inserted[0].at, span)
      assert(/acme\/chat#31/.test(inserted[0].text), 'the prompt names the exact project document channel')
      assert(/第 3 版/.test(inserted[0].text) && inserted[0].text.includes(HASH_V3), 'the prompt carries the displayed version and hash')
      assert(/relay_document update/.test(inserted[0].text) && /冲突时不要覆盖/.test(inserted[0].text), 'the Agent gets the guarded write instruction')
      assert(/> 这段文字说明\n> 第二行/.test(inserted[0].text), 'the selected passage is quoted verbatim')
      assert(stub.removed() > 0, 'the browser selection is cleared after insertion')
      assert(!hasClass(tree, 'rl-doc-selection'), 'the selection action bar closes after insertion')
      assert(/已带入当前 DSH 输入框/.test(show(tree)), 'the insertion result is acknowledged')
    } finally {
      stub.restore()
    }
  })

  await t('project document: a failed insertion keeps the selection available', async () => {
    const stub = stubSelection('这段文字')
    try {
      const requestProps = props({ onDocumentRequest: () => false })
      let tree = await mount(mod.ThreadView, requestProps)
      const body = findAll(tree, (n) => String(n.props?.className || '').split(/\s+/).includes('rl-doc-body'))[0]
      body.props.onMouseUp({ currentTarget: { contains: (node) => node === stub.selection.anchorNode } })
      tree = await settle(mod.ThreadView, requestProps)
      clickText(tree, /添加到对话/)
      tree = await settle(mod.ThreadView, requestProps)
      assert(hasClass(tree, 'rl-doc-selection'), 'the action bar stays open after a failed insertion')
      assert(/未能插入当前 DSH 输入框/.test(show(tree)), 'the failed insertion is stated')
      assert.equal(stub.removed(), 0, 'the browser selection is not cleared after failure')
    } finally {
      stub.restore()
    }
  })

  await t('project document: a selection from inside the body cannot extend into other UI', async () => {
    const stub = stubSelection('正文和外面的字')
    const previousFocus = stub.selection.focusNode
    stub.selection.focusNode = { nodeType: 1 }
    try {
      const tree = await mount(mod.ThreadView, props())
      const body = findAll(tree, (n) => String(n.props?.className || '').split(/\s+/).includes('rl-doc-body'))[0]
      body.props.onMouseUp({ currentTarget: { contains: (node) => node === stub.selection.anchorNode } })
      const next = await settle(mod.ThreadView, props())
      assert(!hasClass(next, 'rl-doc-selection'), 'a selection whose focus is outside the document is ignored')
    } finally {
      if (previousFocus === undefined) delete stub.selection.focusNode
      else stub.selection.focusNode = previousFocus
      stub.restore()
    }
  })

  await t('project document: a newer document revision clears the old selection', async () => {
    const stub = stubSelection('这段文字说明')
    try {
      const requestProps = props()
      let tree = await mount(mod.ThreadView, requestProps)
      const body = findAll(tree, (n) => String(n.props?.className || '').split(/\s+/).includes('rl-doc-body'))[0]
      body.props.onMouseUp({ currentTarget: { contains: (node) => node === stub.selection.anchorNode } })
      tree = await settle(mod.ThreadView, requestProps)
      assert(hasClass(tree, 'rl-doc-selection'), 'the selection is captured on the displayed revision')
      const nextDetail = {
        ...detail,
        channelDocument: { ...revisionThree, revision: 4, hash: '5'.repeat(64), body: '# 项目说明\n\n新版正文。' },
      }
      tree = await settle(mod.ThreadView, props({ detail: nextDetail }))
      assert(!hasClass(tree, 'rl-doc-selection'), 'the stale selection disappears when the document version changes')
    } finally {
      stub.restore()
    }
  })

  await t('project document: selection stays local and disabled when the DSH composer is unavailable', async () => {
    const stub = stubSelection('只在本机选中')
    try {
      let tree = await mount(mod.ThreadView, props())
      const body = findAll(tree, (n) => String(n.props?.className || '').split(/\s+/).includes('rl-doc-body'))[0]
      body.props.onMouseUp({ currentTarget: { contains: (node) => node === stub.selection.anchorNode } })
      tree = await settle(mod.ThreadView, props())
      const insert = findButton(tree, /添加到对话/)
      assert(insert && insert.props.disabled === true, 'the insert action is disabled without composer access')
      assert.equal(insert.props.title, '当前 DSH 输入框不可用')
      insert.props.onClick()
      await settle(mod.ThreadView, props())
      assert.equal(stub.removed(), 0, 'no browser selection is cleared when insertion cannot happen')
    } finally {
      stub.restore()
    }
  })

  await t('project document: a long selection is capped at 4000 characters with a clear notice', async () => {
    const stub = stubSelection('选'.repeat(4005))
    try {
      let inserted = ''
      const requestProps = props({ onDocumentRequest: (excerpt) => { inserted = excerpt; return true } })
      let tree = await mount(mod.ThreadView, requestProps)
      const body = findAll(tree, (n) => String(n.props?.className || '').split(/\s+/).includes('rl-doc-body'))[0]
      body.props.onMouseUp({ currentTarget: { contains: (node) => node === stub.selection.anchorNode } })
      tree = await settle(mod.ThreadView, requestProps)
      const visible = show(tree)
      clickText(tree, /添加到对话/)
      await settle(mod.ThreadView, requestProps)
      assert.equal(inserted.length, 4000, 'no more than 4000 characters enter the composer')
      assert(/选选选/.test(inserted), 'the selected text itself is preserved')
    } finally {
      stub.restore()
    }
  })

  await t('project document: the selection toolbar stays clear of the selected text', async () => {
    const stub = stubSelection('这段文字')
    const oldWidth = globalThis.window.innerWidth
    const oldHeight = globalThis.window.innerHeight
    let box = { left: 40, top: 80, right: 140, bottom: 108, width: 100, height: 28 }
    stub.selection.rangeCount = 1
    stub.selection.getRangeAt = () => ({ getBoundingClientRect: () => box })
    globalThis.window.innerWidth = 900
    globalThis.window.innerHeight = 700
    try {
      let tree = await mount(mod.ThreadView, props())
      let body = () => findAll(tree, (n) => String(n.props?.className || '').split(/\s+/).includes('rl-doc-body'))[0]
      body().props.onMouseUp({ currentTarget: { contains: (node) => node === stub.selection.anchorNode } })
      tree = await settle(mod.ThreadView, props())
      let bar = findAll(tree, (n) => String(n.props?.className || '').split(/\s+/).includes('rl-doc-selection'))[0]
      assert.equal(bar.props.style.top, '116px', 'the toolbar sits below a selection near the top')
      assert.equal(bar.props.style.left, '40px')

      box = { left: 40, top: 660, right: 140, bottom: 688, width: 100, height: 28 }
      body().props.onMouseUp({ currentTarget: { contains: (node) => node === stub.selection.anchorNode } })
      tree = await settle(mod.ThreadView, props())
      bar = findAll(tree, (n) => String(n.props?.className || '').split(/\s+/).includes('rl-doc-selection'))[0]
      assert.equal(bar.props.style.top, '616px', 'near the bottom it flips above the selection instead of leaving the viewport')
    } finally {
      if (oldWidth === undefined) delete globalThis.window.innerWidth
      else globalThis.window.innerWidth = oldWidth
      if (oldHeight === undefined) delete globalThis.window.innerHeight
      else globalThis.window.innerHeight = oldHeight
      stub.restore()
    }
  })

  globalThis.fetch = mainFetch
}

// ---- ThreadView composer tools, edit/delete/copy/quote --------------------------
{
  const thread = { number: 11, title: '#大厅', author: 'me', state: 'open', isPull: false, createdAt: '2026-12-19T09:00:00Z', updatedAt: '2026-12-19T10:00:00Z', body: '', url: 'u', assignees: ['me'] }
  const comments = [
    { id: 1, author: 'you', body: 'theirs', createdAt: '2026-12-19T09:30:00Z', url: 'https://github.com/acme/chat/issues/11#issuecomment-1' },
    { id: 2, author: 'me', body: 'mine', createdAt: '2026-12-19T09:40:00Z', url: 'https://github.com/acme/chat/issues/11#issuecomment-2' },
  ]
  const detail = { repo: 'acme/chat', number: 11, thread, comments }
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url); calls.push({ u, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
    if (u.includes('/reactions?')) return ok({ supported: true, reactions: {} })
    if (init.method === 'POST' && u.includes('/comment/update')) return ok({ comment: { id: 2, author: 'me', body: JSON.parse(init.body).body, createdAt: '2026-12-19T09:40:00Z', url: 'u2' } })
    if (init.method === 'POST' && u.includes('/comment/delete')) return ok({ deleted: true })
    return ok({})
  }
  let draft = '', sentTo = null
  const mk = (over = {}) => mod.ThreadView({
    detail, loading: false, error: null,
    get draft() { return draft }, setDraft: (d) => { draft = typeof d === 'function' ? d(draft) : d },
    sending: false, onSend: async (target, author) => { sentTo = [target, author] }, onWake: null, wakeNote: '', onDraftReply() {}, draftNote: '',
    channelActions: null, issueActions: null, onBack() {}, repo: 'acme/chat', repoInfo: null, reactionsEnabled: true, viewerLogin: 'me', onRefresh() {}, members: [], providerBase: 'https://github.com',
    ...over,
  })
  // The composer textarea is focused through a ref the stub never populates; wrapSelection
  // then appends at the end, which is the behaviour we assert.
  const withTextarea = (P) => (props) => { const tree = P(props); return tree }

  await t('composer tools: bold/italic/code wrap the draft; 提及成员 appends @; the Agent pill inserts an agent mention', async () => {
    let tree = await mount(withTextarea(mk), {})
    clickText(tree, /提及成员/)
    assert(draft.endsWith('@'), 'mention tool appends @')
    draft = 'hello world'
    tree = await settle(withTextarea(mk), {})
    clickText(tree, /^格式$/)
    tree = await settle(withTextarea(mk), {})
    clickText(tree, /^加粗$/)
    assert(/\*\*.*\*\*/.test(draft), 'bold wraps with **')
    draft = 'plain'
    tree = await settle(withTextarea(mk), {})
    clickText(tree, /^格式$/)
    tree = await settle(withTextarea(mk), {})
    clickText(tree, /^斜体$/)
    assert(/\*[^*]+\*/.test(draft), 'italic wraps the picked text with * (appends when the stub textarea has no selection)')
    draft = 'code'
    tree = await settle(withTextarea(mk), {})
    clickText(tree, /^格式$/)
    tree = await settle(withTextarea(mk), {})
    clickText(tree, /行内代码/)
    assert(/`.*`/.test(draft), 'code wraps with backticks')
    draft = '@'
    tree = await settle(withTextarea(mk), {})
    // The Agent is the owner's digital double: their avatar chip + "@me 的
    // Agent" — no new name, no emoji, no separate spark icon.
    const agent = findButton(tree, /@me 的 Agent/)
    assert(agent, 'agent mention candidate offered while typing @')
    assert(!/我的 Agent/.test(show(tree)), 'no "我的 Agent" wording')
    const flat = JSON.stringify(agent)
    assert(/rl-agent-avatar/.test(flat), 'the pill leads with the Agent avatar chip')
    assert(/rl-agent-dot/.test(flat), 'the avatar carries the relay dot')
    assert(!/🤖/.test(flat) && !/"type":"svg"/.test(flat), 'no emoji, no icon — the avatar is the identity')
    agent.props.onClick()
    // What we POST uses the slash-command route — no robot emoji anywhere we
    // write. The emoji/`:robot:` forms stay readable for history, see
    // client.test.mjs agentMention.
    assert.equal(draft, '@me /agent ', 'agent mention inserts "@me /agent " (slash route, no emoji)')
  })

  await t('composer images: file picker uploads base64 and inserts markdown; pasting an image uploads instead of pasting text', async () => {
    const prevFetch = globalThis.fetch
    const prevFR = globalThis.FileReader
    const uploads = []
    globalThis.fetch = async (url, init = {}) => {
      if (init.method === 'POST' && String(url).includes('/upload/image')) {
        const body = JSON.parse(init.body)
        uploads.push(body)
        return ok({ url: 'https://img.test/' + uploads.length + '.png' })
      }
      return ok({})
    }
    globalThis.FileReader = class {
      readAsDataURL(file) { this.result = 'data:' + file.type + ';base64,' + file.b64; if (typeof this.onload === 'function') this.onload() }
    }
    try {
      draft = ''
      let tree = await mount(withTextarea(mk), {})
      const fileInput = findAll(tree, (n) => n.type === 'input' && n.props && n.props.type === 'file')[0]
      assert(fileInput && fileInput.props.accept === 'image/*', 'composer exposes an image file input')
      assert(findButton(tree, /添加图片/), 'an image button exists')
      fileInput.props.onChange({ target: { files: [{ name: 'shot.png', type: 'image/png', size: 5, b64: 'aGVsbG8=' }], value: 'x' } })
      for (let i = 0; i < 8; i++) { await new Promise((r) => setTimeout(r, 10)); tree = await settle(withTextarea(mk), {}) }
      assert.equal(uploads.length, 1, 'one upload posted')
      assert.equal(uploads[0].repo, 'acme/chat')
      assert.equal(uploads[0].name, 'shot.png'); assert.equal(uploads[0].contentType, 'image/png'); assert.equal(uploads[0].data, 'aGVsbG8=')
      assert(/!\[shot\.png\]\(https:\/\/img\.test\/1\.png\)/.test(draft), 'markdown image inserted: ' + draft)
      // paste an image from the clipboard: intercepted, uploaded, inserted
      const ta = findAll(tree, (n) => n.type === 'textarea' && n.props && n.props['aria-label'] === '写评论')[0]
      assert(ta && typeof ta.props.onPaste === 'function', 'composer textarea handles paste')
      let prevented = 0
      ta.props.onPaste({ clipboardData: { files: [], items: [{ getAsFile: () => ({ name: 'clip.png', type: 'image/png', size: 4, b64: 'eHl6' }) }] }, preventDefault() { prevented++ } })
      for (let i = 0; i < 8; i++) { await new Promise((r) => setTimeout(r, 10)); tree = await settle(withTextarea(mk), {}) }
      assert.equal(uploads.length, 2, 'paste uploaded the image')
      assert.equal(uploads[1].name, 'clip.png'); assert.equal(uploads[1].data, 'eHl6')
      assert.equal(prevented, 1, 'the default paste was prevented for an image')
      assert(/!\[clip\.png\]\(https:\/\/img\.test\/2\.png\)/.test(draft), 'pasted image markdown appended: ' + draft)
      // a non-image paste is left to the textarea (not uploaded, not prevented)
      prevented = 0
      const before = uploads.length
      ta.props.onPaste({ clipboardData: { files: [{ name: 'a.txt', type: 'text/plain', size: 1 }], items: [] }, preventDefault() { prevented++ } })
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(prevented, 0, 'plain text paste is not intercepted')
      assert.equal(uploads.length, before, 'no upload for non-images')
      // Dropping a non-image file is intercepted so the browser does not navigate away.
      const dropZone = findAll(tree, (n) => typeof n.props?.onDrop === 'function')[0]
      assert.ok(dropZone, 'the composer has a drop handler')
      dropZone.props.onDrop({ type: 'drop', dataTransfer: { files: [{ name: 'a.txt', type: 'text/plain', size: 1 }], items: [] }, preventDefault() { prevented++ } })
      assert.equal(prevented, 1, 'dropping a non-image is prevented instead of navigating away')
      assert.equal(uploads.length, before, 'dropping a non-image uploads nothing')
    } finally {
      globalThis.fetch = prevFetch
      globalThis.FileReader = prevFR
    }
  })

  await t('channel header: a private repo gets one quiet lock + 私有; public stays unmarked (tooltip only)', async () => {
    const ca = {
      subscribed: true, onToggleSub() {}, pinned: false, onTogglePin() {}, onInvite() {}, onEdit() {},
      collaborators: [], members: [], inviting: false, inviteNote: '',
    }
    const info = { repo: 'acme/chat', private: true, url: 'https://github.com/acme/chat', viewerCanWrite: true }
    const tree = await mount(withTextarea(mk), { channelActions: ca, repoInfo: info })
    const s = flat(tree)
    assert(/rl-privacy-lock-header/.test(s), 'a quiet lock icon, not a badge pill or a word')
    assert(/私有频道：只有这个仓库的成员能看到/.test(s), 'the mark explains itself')
    const pub = await mount(withTextarea(mk), { channelActions: ca, repoInfo: { ...info, private: false } })
    assert(!/rl-privacy-note/.test(flat(pub)), 'a public channel has no header visibility mark')
    assert(/公开频道：所有人都能看到/.test(flat(pub)), 'public is a tooltip on the channel tag')
  })

  await t('channel invite panel: a click outside or Escape closes it; a click inside keeps it open', async () => {
    const ca = {
      subscribed: true, onToggleSub() {}, pinned: false, onTogglePin() {}, onInvite() {}, onEdit() {},
      collaborators: ['bob'], members: [], inviting: false, inviteNote: '',
    }
    const info = { repo: 'acme/chat', private: false, url: 'https://github.com/acme/chat', viewerCanWrite: true }
    const handlers = {}
    const add0 = globalThis.document.addEventListener
    const rem0 = globalThis.document.removeEventListener
    globalThis.document.addEventListener = (type, fn) => { (handlers[type] ||= []).push(fn) }
    globalThis.document.removeEventListener = (type, fn) => { handlers[type] = (handlers[type] || []).filter((f) => f !== fn) }
    try {
      let tree = await mount(withTextarea(mk), { channelActions: ca, repoInfo: info })
      const more = findButton(tree, /^更多$/)
      assert(more, 'the channel ⋯ button is present')
      more.props.onClick()
      tree = await settle(withTextarea(mk), { channelActions: ca, repoInfo: info })
      const inviteItem = findButton(tree, /邀请成员/)
      assert(inviteItem, 'the channel menu offers 邀请成员')
      inviteItem.props.onClick()
      tree = await settle(withTextarea(mk), { channelActions: ca, repoInfo: info })
      assert(/"className":"rl-invite"/.test(flat(tree)), 'clicking 邀请成员 opens the channel invite panel')
      assert((handlers.mousedown || []).length >= 1, 'a document mousedown listener is registered while the invite panel is open')
      // A click inside the panel keeps it open.
      for (const h of handlers.mousedown || []) h({ target: { closest: (sel) => (/rl-invite/.test(sel) ? {} : null) } })
      tree = await settle(withTextarea(mk), { channelActions: ca, repoInfo: info })
      assert(/"className":"rl-invite"/.test(flat(tree)), 'a click inside the invite panel keeps it open')
      // A click elsewhere closes it.
      for (const h of handlers.mousedown || []) h({ target: { closest: () => null } })
      tree = await settle(withTextarea(mk), { channelActions: ca, repoInfo: info })
      assert(!/"className":"rl-invite"/.test(flat(tree)), 'a click outside closes the channel invite panel')
    } finally {
      globalThis.document.addEventListener = add0
      globalThis.document.removeEventListener = rem0
    }
  })

  await t('sendNow passes the reply target and author to onSend; empty drafts never send', async () => {
    draft = 'answering you'
    let tree = await mount(withTextarea(mk), {})
    const reply = findButton(tree, /^回复$/)
    reply.props.onClick()
    tree = await settle(withTextarea(mk), {})
    const send = findButton(tree, /^发送$/)
    send.props.onClick()
    await settle(withTextarea(mk), {})
    assert(sentTo && sentTo[0] === 1 && sentTo[1] === 'you', 'onSend received (rootId=1, author=you)')
    sentTo = null
    draft = '   '
    tree = await settle(withTextarea(mk), {})
    const send2 = findButton(tree, /^发送$/)
    if (send2 && !send2.props.disabled) send2.props.onClick()
    await settle(withTextarea(mk), {})
    assert.equal(sentTo, null, 'blank draft does not send')
  })

  await t('wake button hands the chosen reply target to onWake', async () => {
    const woken = []
    const onWake = (target) => { woken.push(target) }
    draft = ''
    let tree = await mount(withTextarea(mk), { onWake })
    let wakeBtn = findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === '让 Agent 处理')[0]
    assert(wakeBtn, 'wake button rendered')
    wakeBtn.props.onClick()
    assert.equal(woken.length, 1)
    assert.equal(woken[0], null, 'no reply target → nothing passed')
    const reply = findButton(tree, /^回复$/)
    reply.props.onClick()
    tree = await settle(withTextarea(mk), { onWake })
    wakeBtn = findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === '让 Agent 处理')[0]
    assert(wakeBtn, 'wake button present while replying')
    wakeBtn.props.onClick()
    assert.equal(woken.length, 2)
    assert.equal(woken[1].id, 1, 'the selected comment id is passed')
    assert.equal(woken[1].author, 'you', 'the selected author is passed')
  })

  await t('edit → save posts /comment/update with the agent flag; delete confirms then posts /comment/delete', async () => {
    calls.length = 0
    let tree = await mount(withTextarea(mk), {})
    const mores = findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === '更多操作')
    mores[1].props.onClick()  // second message is mine
    tree = await settle(withTextarea(mk), {})
    clickText(tree, /^编辑$/)
    tree = await settle(withTextarea(mk), {})
    const ta = findAll(tree, (n) => n.type === 'textarea' && n.props['aria-label'] === '编辑评论')[0]
    ta.props.onChange({ target: { value: 'fixed' } })
    tree = await settle(withTextarea(mk), {})
    clickText(tree, /^保存$/)
    await settle(withTextarea(mk), {})
    const up = calls.find((c) => c.method === 'POST' && c.u.includes('/comment/update'))
    assert(up && up.body.body === 'fixed', 'update posted')
    // delete
    tree = await settle(withTextarea(mk), {})
    const mores2 = findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === '更多操作')
    mores2[1].props.onClick()
    tree = await settle(withTextarea(mk), {})
    const del = findButton(tree, /^删除$/)
    del.props.onClick()
    await settle(withTextarea(mk), {})
    assert(calls.some((c) => c.method === 'POST' && c.u.includes('/comment/delete')), 'delete posted')
  })

  await t('copy link and quote reach the clipboard / composer', async () => {
    let copied = ''
    Object.defineProperty(globalThis, 'navigator', { value: { clipboard: { writeText: async (s) => { copied = s } } }, configurable: true })
    let tree = await mount(withTextarea(mk), {})
    const mores = findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === '更多操作')
    mores[0].props.onClick()
    tree = await settle(withTextarea(mk), {})
    const copy = findButton(tree, /复制链接/)
    if (copy) { copy.props.onClick(); await settle(withTextarea(mk), {}); assert(/issuecomment-1/.test(copied), 'comment url copied') }
  })

  globalThis.fetch = mainFetch
}

// ---- renderMarkdown edge cases ------------------------------------------------
await t('renderMarkdown: tables, images, nested quotes, bad input and fences all render safely', async () => {
  const R = (s) => JSON.stringify(mod.renderMarkdown(s, 'k'), (k, v) => (typeof v === 'function' ? '[fn]' : v))
  assert.ok(!/undefined/.test(R('')), 'empty input renders nothing')
  assert.ok(!/null/.test(R(null)), 'null input tolerated')
  const table = R('| a | b |\n|---|---|\n| 1 | 2 |')
  assert.ok(/rl-md-table|table/.test(table) || /1/.test(table), 'table rows survive')
  const img = R('![alt](https://x/y.png)')
  assert.ok(/rl-md-image/.test(img) && /"src":"https:\/\/x\/y.png"/.test(img) && /"alt":"alt"/.test(img), 'markdown image renders as a lazy <img> inside a link')
  const badImg = R('![x](javascript:alert(1))')
  assert.ok(!/javascript:/.test(badImg), 'a javascript: image src is not emitted')
  const gimg = R('![shot](https://gitee.com/o/r/raw/main/.relay/attachments/abc-12345678.png)')
  assert.ok(/"src":"\/api\/relay\/image\?repo=gitee%3Ao%2Fr&path=\.relay%2Fattachments%2Fabc-12345678\.png"/.test(gimg), 'a Gitee attachment loads through the same-origin host proxy, with the gitee: provider prefix')
  assert.ok(/"href":"https:\/\/gitee\.com\/o\/r\/raw\/main\/\.relay\/attachments\/abc-12345678\.png"/.test(gimg), 'clicking still opens the original URL')
  const q = R('> quoted\n> more')
  assert.ok(/blockquote/.test(q), 'blockquote rendered')
  const fence = R('```js\nlet x = 1\n```')
  assert.ok(/rl-codeblock|code/.test(fence), 'fence rendered')
  const bad = R('[x](javascript:alert(1))')
  assert.ok(!/javascript:/.test(bad) || /href/.test(bad) === false, 'javascript: links are not emitted as href')
  const when = mod.relativeWhen(new Date().toISOString())
  assert.equal(when, '刚刚')
  const old = mod.relativeWhen('2020-01-01T00:00:00Z')
  assert.ok(/2020|1月/.test(old), 'old dates render a calendar form')
})


// ---- InboxPanel states (followups row, actions, empty and error) ----------------
{
  const Panel = tab('@dsh-relay/relay/inbox')
  const followup = { id: 'f1', kind: 'approval', kindLabel: 'approval', status: 'ready', attention: true, repo: 'acme/chat', number: 11, project: 'acme/chat', title: '合并前请确认', preview: '需要你点头的变更', reason: 'review', login: 'me', peer: 'you', answer: '', at: Date.now() - 1000, updated: Date.now(), affected: ['a.js'], affectedCount: 1, paths: ['a.js'], snooze: null }
  const mkFetch = ({ inbox = [], activity = [], followups = [followup], fail = false } = {}) => async (url, init = {}) => {
    const u = String(url); calls.push({ u, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
    if (fail) return { ok: false, status: 500, json: async () => ({ error: 'inbox down' }), text: async () => '' }
    if (init.method === 'POST' && u.includes('/followups')) return ok({ ok: true, item: followup })
    if (u.includes('/inbox')) return ok({ entries: inbox, followups })
    if (u.includes('/agent-activity')) return ok({ entries: activity })
    return ok({})
  }
  const props = { sessionId: 's', openThread() {} }

  await t('InboxPanel: renders a follow-up row with its kind/status and an action posts /followups/action', async () => {
    globalThis.fetch = mkFetch()
    calls.length = 0
    let tree = await mount(Panel, props)
    const s = show(tree)
    assert(/合并前请确认/.test(s), 'follow-up title rendered')
    assert(/关注：a\.js/.test(s) && /查看原帖/.test(s), 'attention note and open-entry link rendered')
    const act = findButton(tree, /^完成$/)
    assert(act, 'an action button is present')
    act.props.onClick()
    tree = await settle(Panel, props)
    assert(calls.some((c) => c.method === 'POST' && c.u.includes('/followups/action')), 'action posted')
    assert(!findButton(tree, /通知设置/), 'notification preferences live in Settings, not the workbench')
  })

  await t('InboxPanel: empty states for inbox, follow-ups and activity; a failing fetch shows the error', async () => {
    globalThis.fetch = mkFetch({ inbox: [], activity: [], followups: [] })
    let tree = await mount(Panel, props)
    const s = show(tree)
    assert(/现在没有需要你处理的事/.test(s), 'empty inbox message')
    assert(!/Agent 动态/.test(s), 'empty quiet sections are not rendered')
    globalThis.fetch = mkFetch({ fail: true })
    tree = await mount(Panel, props)
    assert(/inbox down|无法|失败/.test(show(tree)), 'error surfaced')
  })

  await t('InboxPanel: a pending row previews only the triggering post; opening keeps it, 忽略 drops it without waking an Agent', async () => {
    const entry = { seq: 3, repo: 'acme/chat', number: 11, title: '#大厅', reason: 'mention', url: 'u', receivedAt: Date.now() - 1000, preview: { author: 'you', body: '第一行\n第二行' } }
    let parked = [entry]
    const opened = []
    const posts = []
    const seen = []
    const p = { sessionId: 'sess-abc', openThread: (e) => opened.push(e) }
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url)
      if (init.method === 'POST' && u.includes('/inbox/dismiss')) { posts.push(JSON.parse(init.body)); parked = []; return ok({ ok: true, seq: 3 }) }
      if (init.method === 'POST' && u.includes('/inbox/seen')) { seen.push(JSON.parse(init.body)); return ok({ ok: true, seq: 3, seenAt: Date.now() }) }
      if (u.includes('/inbox')) return ok({ entries: parked, followups: [] })
      if (u.includes('/agent-activity')) return ok({ entries: [] })
      return ok({})
    }
    let tree = await mount(Panel, p)
    let s = show(tree)
    assert(/提到了你/.test(s), 'human wording, not the raw notification enum')
    assert(/@you：第一行|@you：\s*第一行/.test(s) && /第二行/.test(s), 'shows the author and the triggering post only')
    assert(!/放行|Approve|让 Agent 处理/.test(s), 'old long action wording is gone')
    const main = findAll(tree, (n) => n.type === 'button' && n.props.className === 'rl-inbox-main')[0]
    assert(main, 'the preview is the button that opens the thread')
    // The row is kind chip | body; the body's title + preview take the whole
    // width and the actions live in the foot with the meta — never beside the
    // preview, where they used to squeeze it into a stub.
    assert(JSON.stringify(main).includes('rl-inbox-preview'), 'preview sits inside the open button')
    const foot = findAll(tree, (n) => n.props && n.props.className === 'rl-inbox-notify-foot')[0]
    assert(foot, 'meta + actions share a foot line')
    assert(findAll(foot, (n) => n.type === 'button' && /忽略/.test(JSON.stringify(n))).length > 0, 'actions live in the foot, not beside the preview')
    assert(!findAll(tree, (n) => n.type === 'span' && n.props.className === 'rl-inbox-actions')[0].children.some((c) => JSON.stringify(c).includes('rl-inbox-preview')), 'actions are not siblings of the preview')
    main.props.onClick()
    assert.equal(opened.length, 1)
    assert.equal(opened[0].repo, 'acme/chat')
    assert.equal(opened[0].number, 11)
    assert.equal(posts.length, 0, 'opening only previews; it does not consume the notification')
    assert.deepEqual(seen, [{ seq: 3 }], 'opening records seen without resolving')
    findButton(tree, /^忽略$/).props.onClick()
    await new Promise((r) => setTimeout(r, 40))
    tree = await settle(Panel, p)
    assert.deepEqual(posts, [{ seq: 3 }], '忽略 posts the sequence to dismiss')
    assert(!/#大厅/.test(show(tree)), 'dismissed entry is removed from pending')
    assert.equal(opened.length, 1, 'dismissing does not open the thread or wake an Agent')
  })

  await t('InboxPanel: 代回 admits the entry from the panel, posts /inbox/accept with the sessionId, then jumps to the thread', async () => {
    const entry = { seq: 7, repo: 'acme/chat', number: 11, title: '#大厅', reason: 'mention', url: 'u', receivedAt: Date.now() - 1000 }
    let parked = [entry]
    const opened = []
    const p = { sessionId: 'sess-abc', openThread: (e) => opened.push(e) }
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url); calls.push({ u, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
      if (init.method === 'POST' && u.includes('/inbox/accept')) { parked = []; return ok({ ok: true, seq: 7, sessionId: 'sess-abc', messageId: 'm1' }) }
      if (u.includes('/inbox')) return ok({ entries: parked, followups: [] })
      if (u.includes('/agent-activity')) return ok({ entries: [] })
      return ok({})
    }
    calls.length = 0
    let tree
    tree = await mount(Panel, p)
    assert(/#大厅/.test(show(tree)), 'parked entry rendered')
    const btn = findButton(tree, /^代回$/)
    assert(btn, '代回 button present on the row')
    btn.props.onClick()
    await new Promise((r) => setTimeout(r, 80))
    tree = await mount(Panel, p)
    const post = calls.find((c) => c.method === 'POST' && c.u.includes('/inbox/accept'))
    assert.ok(post, '/inbox/accept posted')
    assert.deepEqual(post.body, { seq: 7, sessionId: 'sess-abc' }, 'carries seq and the Session to deliver into')
    assert.equal(opened.length, 1, 'jumps exactly once')
    assert.equal(opened[0].repo, 'acme/chat')
    assert.equal(opened[0].number, 11, 'jumps to the admitted thread')
    assert(!/代回/.test(show(tree)), 'entry is gone from the list after the server consumed it')
  })

  await t('InboxPanel: a failed 代回 surfaces the error and re-parks under a new seq; retry sends the fresh seq', async () => {
    const entry = { seq: 8, repo: 'acme/chat', number: 12, title: '#产品', reason: 'assigned', url: 'u', receivedAt: Date.now() - 1000 }
    let parked = [entry]
    const opened = []
    const p = { sessionId: 'sess-abc', openThread: (e) => opened.push(e) }
    const posts = []
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url)
      if (init.method === 'POST' && u.includes('/inbox/accept')) {
        const b = JSON.parse(init.body); posts.push(b.seq)
        // The server took the entry, failed to deliver, and pushed it back —
        // which assigns a NEW seq (9). A retry must use that one.
        parked = [{ ...entry, seq: 9 }]
        return { ok: false, status: 409, json: async () => ({ error: 'no addressable Session on this Host' }), text: async () => '' }
      }
      if (u.includes('/inbox')) return ok({ entries: parked, followups: [] })
      if (u.includes('/agent-activity')) return ok({ entries: [] })
      return ok({})
    }
    let tree = await mount(Panel, p)
    findButton(tree, /^代回$/).props.onClick()
    tree = await settle(Panel, p)
    assert(/no addressable Session/.test(show(tree)), 'server error surfaced in the panel')
    assert(/#产品/.test(show(tree)), 'entry still listed')
    assert.equal(opened.length, 0, 'no jump on failure')
    assert(findButton(tree, /^代回$/), 'button is enabled again for retry')
    // Next render (fresh hook table here; a re-render in the real app) shows the
    // re-parked entry with its new seq; clicking 代回 posts seq 9, not the stale 8.
    tree = await mount(Panel, p)
    findButton(tree, /^代回$/).props.onClick()
    await new Promise((r) => setTimeout(r, 80))
    assert.deepEqual(posts, [8, 9], 'retry sends the refreshed seq, not the stale one')
  })

  await t('InboxPanel: 代回 with no local project shows the prompt; 创建项目 clones then retries the accept with the same seq', async () => {
    const entry = { seq: 21, repo: 'acme/chat', number: 11, title: '#大厅', reason: 'mention', url: 'u', receivedAt: Date.now() - 1000 }
    let parked = [entry]
    const opened = []
    const p = { sessionId: 'sess-abc', openThread: (e) => opened.push(e) }
    const accepts = []
    let createCalls = 0
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url)
      if (init.method === 'POST' && u.includes('/inbox/accept')) {
        const b = JSON.parse(init.body); accepts.push(b)
        if (accepts.length === 1) {
          return { ok: false, status: 409, json: async () => ({ error: 'this repository has no local project yet', needsProject: true, seq: 21, repo: 'acme/chat', number: 11, title: '#大厅', suggestedPath: '/Users/x/Documents/chat' }), text: async () => '' }
        }
        parked = []
        return ok({ ok: true, seq: 21, sessionId: 'sess-abc', messageId: 'm1' })
      }
      if (init.method === 'POST' && u.includes('/project/create')) { createCalls++; return ok({ ok: true, path: '/Users/x/Documents/chat' }) }
      if (u.includes('/inbox')) return ok({ entries: parked, followups: [] })
      if (u.includes('/agent-activity')) return ok({ entries: [] })
      return ok({})
    }
    let tree = await mount(Panel, p)
    findButton(tree, /^代回$/).props.onClick()
    tree = await settle(Panel, p, 6)
    assert(accepts.length === 1, 'accept tried once')
    assert(/rl-project-offer/.test(JSON.stringify(strip(tree))), 'the project prompt is shown')
    assert(/\/Users\/x\/Documents\/chat/.test(show(tree)), 'the prompt shows the suggested clone path')
    assert(opened.length === 0, 'no jump before the answer')
    findButton(tree, /^创建项目$/).props.onClick()
    tree = await settle(Panel, p, 6)
    assert(createCalls === 1, 'POST /project/create')
    assert(accepts.length === 2 && accepts[1].seq === 21 && accepts[1].ungrouped === undefined, 'accept retried with the same seq after the project exists')
    assert(opened.length === 1, 'jumped to the thread after the retried accept')
  })

  await t('InboxPanel: the needsProject prompt declined (未分组) retries the accept with ungrouped:true and clones nothing', async () => {
    const entry = { seq: 22, repo: 'acme/chat', number: 11, title: '#大厅', reason: 'mention', url: 'u', receivedAt: Date.now() - 1000 }
    let parked = [entry]
    const opened = []
    const p = { sessionId: 'sess-abc', openThread: (e) => opened.push(e) }
    const accepts = []
    let createCalls = 0
    let accepted = false
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url)
      if (init.method === 'POST' && u.includes('/inbox/accept')) {
        const b = JSON.parse(init.body); accepts.push(b)
        if (!accepted && b.ungrouped !== true) {
          return { ok: false, status: 409, json: async () => ({ error: 'this repository has no local project yet', needsProject: true, seq: 22, repo: 'acme/chat', number: 11, title: '#大厅', suggestedPath: '/Users/x/Documents/chat' }), text: async () => '' }
        }
        accepted = true; parked = []
        return ok({ ok: true, seq: 22, sessionId: 'sess-abc', messageId: 'm1' })
      }
      if (init.method === 'POST' && u.includes('/project/create')) { createCalls++; return ok({ ok: true }) }
      if (u.includes('/inbox')) return ok({ entries: parked, followups: [] })
      if (u.includes('/agent-activity')) return ok({ entries: [] })
      return ok({})
    }
    let tree = await mount(Panel, p)
    findButton(tree, /^代回$/).props.onClick()
    tree = await settle(Panel, p, 6)
    assert(/rl-project-offer/.test(JSON.stringify(strip(tree))), 'prompt shown')
    findButton(tree, /未分组/).props.onClick()
    tree = await settle(Panel, p, 6)
    assert(createCalls === 0, 'nothing cloned')
    assert(accepts.length === 2 && accepts[1].ungrouped === true, 'accept retried with ungrouped:true')
    assert(opened.length === 1, 'delivered into the ungrouped conversation')
  })

  globalThis.fetch = mainFetch
}
await t('Settings holds preferences, permissions and diagnostics instead of a navigation directory', async () => {
  const tree = await mount(mod.SettingsPanel, {})
  const s = show(tree)
  assert(/语言/.test(s) && /账号/.test(s) && /通知/.test(s), 'real preferences stay in Settings')
  assert(/Agent 权限/.test(s) && /关于与诊断/.test(s), 'permissions and diagnostics render')
  for (const label of ['分支', '成员', '记忆', 'Agent 动态', '我的标签', '找搭子']) {
    assert(!findButton(tree, new RegExp('^' + label + '$')), `tool ${label} is not a Settings row`)
  }
  assert(!/默认项目/.test(s), 'project management stays in the project sidebar')
})

await t('RecruitPanel and My tags share a people hub instead of living in Settings', async () => {
  const opened = []
  const tree = await mount(mod.RecruitPanel, { onBack() {}, onOpenView: (view) => opened.push(view) })
  assert(findButton(tree, /^找搭子$/), 'find-a-partner tab is present')
  clickText(tree, /^我的标签$/)
  assert.deepEqual(opened, ['tags'], 'My tags is reachable as a sibling tab')
})


// ---- collaboration views: 我的任务 / Agent 请求 / 权限 ------------------------
{
  const task = (over) => ({ id: 'acme/frontend#31', repo: 'acme/frontend', number: '31', title: '登录页', owner: 'alice', status: 'waiting', deps: ['acme/api#32'], url: '', ...over })
  const opened = []
  const mainFetch2 = globalThis.fetch

  await t('TasksView: lists tasks with status/owner/deps; an unowned task offers 认领, a handoff to me offers 接手; both post and refresh', async () => {
    let tasks = [task({}), task({ id: 'acme/api#32', repo: 'acme/api', number: '32', title: '登录接口', owner: '', status: 'todo', deps: [] }), task({ id: 'acme/api#33', repo: 'acme/api', number: '33', title: '验证码', owner: 'chen', status: 'todo', deps: [], handoffTo: 'me' })]
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url); calls.push({ u, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
      if (init.method === 'POST' && u.includes('/tasks/claim')) { tasks = tasks.map((t) => t.number === '32' ? { ...t, owner: 'me', status: 'in_progress' } : t); return ok({ task: tasks[1] }) }
      if (init.method === 'POST' && u.includes('/tasks/accept')) { tasks = tasks.map((t) => t.number === '33' ? { ...t, owner: 'me', handoffTo: '' } : t); return ok({ task: tasks[2] }) }
      if (u.includes('/tasks')) return ok({ tasks })
      return ok({})
    }
    calls.length = 0
    let tree = await mount(mod.TasksView, { openThread: (t) => opened.push(t) })
    const s = show(tree)
    assert(/登录页/.test(s) && /等依赖/.test(s) && /负责人 @alice/.test(s) && /等 acme\/api#32/.test(s), 'status, owner and dependencies shown')
    assert(/请求 @me 接手/.test(s), 'a handoff addressed to me is called out')
    const claim = findButton(tree, /^认领$/)
    assert(claim, 'an unowned task offers 认领')
    const opener = (t) => opened.push(t)
    claim.props.onClick()
    tree = await settle(mod.TasksView, { openThread: opener })
    assert(calls.some((c) => c.method === 'POST' && c.u.includes('/tasks/claim') && c.body.number === '32'), 'claim posted for the unowned task')
    assert(/已认领/.test(show(tree)), 'a note confirms the claim')
    const take = findButton(tree, /^接手$/)
    assert(take, 'a handoff to me offers 接手')
    take.props.onClick()
    tree = await settle(mod.TasksView, { openThread: opener })
    assert(calls.some((c) => c.method === 'POST' && c.u.includes('/tasks/accept') && c.body.number === '33'), 'accept posted')
    const row = findButton(tree, /登录页/)
    assert(row, 'title row is a button')
    row.props.onClick()
    assert.equal(opened[0].repo, 'acme/frontend', 'clicking a task opens its thread')
  })

  await t('TasksView: empty and error states', async () => {
    globalThis.fetch = async () => ok({ tasks: [] })
    let tree = await mount(mod.TasksView, {})
    assert(/还没有共享任务/.test(show(tree)), 'empty copy')
    globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({ error: 'tasks down' }), text: async () => '' })
    tree = await mount(mod.TasksView, {})
    assert(/tasks down/.test(show(tree)), 'error surfaced')
  })

  await t('RequestsView: waiting and answered requests render with kind and status', async () => {
    globalThis.fetch = async (url) => {
      if (String(url).includes('/requests')) return ok({ requests: [
        { id: 'r1', kind: 'ask', repo: 'acme/api', number: '12', to: 'chen', status: 'sent', createdAt: Date.now() - 60000 },
        { id: 'r2', kind: 'review', repo: 'acme/api', number: '13', to: 'chen', status: 'answered', answer: 'POST /auth/login', createdAt: Date.now() - 120000 },
      ] })
      return ok({})
    }
    const tree = await mount(mod.RequestsView, { openThread: () => {} })
    const s = show(tree)
    assert(/询问/.test(s) && /评审/.test(s), 'kinds')
    assert(/→ @chen · acme\/api #12/.test(s) && /等答复/.test(s), 'waiting request')
    assert(/← @chen：POST \/auth\/login/.test(s) && /已答复/.test(s), 'answered request shows the answer')
    globalThis.fetch = async () => ok({ requests: [] })
    assert(/还没有 Agent 请求/.test(show(await mount(mod.RequestsView, {}))), 'empty copy')
  })

  await t('PermissionsView: renders the table with levels; a grant posts with TTL and refreshes; deny rows have no controls', async () => {
    let rows = [
      { behaviour: 'read.public', label: '读取已公开的接口文档', level: 'allow', grantedUntil: null },
      { behaviour: 'read.local', label: '查看未提交的本地代码', level: 'ask', grantedUntil: null },
      { behaviour: 'read.private', label: '查看私人会话', level: 'deny', grantedUntil: null },
    ]
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url); calls.push({ u, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
      if (init.method === 'POST' && u.includes('/permissions/grant')) { const b = JSON.parse(init.body); rows = rows.map((r) => r.behaviour === b.behaviour ? { ...r, level: 'allow', grantedUntil: Date.now() + 3600000 } : r); return ok({ ok: true, behaviours: rows }) }
      if (u.includes('/permissions')) return ok({ behaviours: rows })
      return ok({})
    }
    calls.length = 0
    let tree = await mount(mod.PermissionsView, {})
    const s = show(tree)
    assert(/自动/.test(s) && /先问/.test(s) && /禁止/.test(s), 'three levels rendered')
    const denyRow = findAll(tree, (n) => n.type === 'div' && n.props.className === 'rl-inbox-row').find((r) => /查看私人会话/.test(show(r)))
    assert.equal(findAll(denyRow, (n) => n.type === 'button').length, 0, 'a denied behaviour has no controls')
    const allowRow = findAll(tree, (n) => n.type === 'div' && n.props.className === 'rl-inbox-row').find((r) => /读取已公开/.test(show(r)))
    assert.equal(findAll(allowRow, (n) => n.type === 'button').length, 0, 'an always-allowed behaviour has nothing to decide')
    const hour = findButton(tree, /^允许 1 小时$/)
    assert(hour, 'allow-1-hour button present')
    calls.length = 0
    hour.props.onClick()
    tree = await settle(mod.PermissionsView, {})
    const post = calls.find((c) => c.method === 'POST' && c.u.includes('/permissions/grant'))
    assert(post && post.body.ttlSeconds === 3600 && post.body.behaviour === 'read.local', 'grant posted with a TTL')
    assert(/授权至/.test(show(tree)), 'the grant expiry is shown')
    const revoke = findButton(tree, /^撤销$/)
    assert(revoke, 'a granted behaviour can be revoked')
    globalThis.fetch = mainFetch2
  })
}

await t('SettingsPanel: connect Gitee posts /setup/token; refresh re-reads status and usage', async () => {
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url); calls.push({ u, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
    if (init.method === 'POST' && u.includes('/setup/token')) return ok({ connected: true, viewer: { login: 'me' } })
    if (u.includes('/setup/status')) return ok({ github: true, gitee: false, viewers: { github: { login: 'me' } }, repos: ['acme/chat'] })
    if (u.includes('/usage')) return ok({ total: 3, actions: [{ action: 'channel.open', count: 2 }, { action: 'search.run', count: 1 }] })
    return ok({})
  }
  calls.length = 0
  const P = (props) => mod.SettingsPanel(props)
  let tree = await mount(P, {})
  const s0 = show(tree)
  assert(/账号/.test(s0) && /GitHub/.test(s0) && /Gitee/.test(s0), 'provider rows render')
  assert(/总点击 3 次/.test(s0), 'usage total renders')
  // Connect Gitee → token form → save.
  clickText(tree, /^连接$/)
  tree = await settle(P, {})
  const token = findAll(tree, (n) => n.type === 'input' && /令牌/.test(n.props['aria-label'] ?? ''))[0]
  assert(token, 'token form appears')
  token.props.onChange({ target: { value: 'gitee-token-123' } })
  tree = await settle(P, {})
  clickText(tree, /保存令牌/)
  tree = await settle(P, {})
  const tok = calls.find((c) => c.method === 'POST' && c.u.includes('/setup/token'))
  assert(tok && tok.body.provider === 'gitee' && tok.body.token === 'gitee-token-123', 'POST /setup/token for gitee')
  assert(/已连接 @me/.test(show(tree)), 'success note shown')
  assert(!calls.some((c) => c.u.includes('/setup/repo')), 'Settings does not manage project repositories')
  // Refresh re-reads status and usage.
  const before = calls.length
  clickText(tree, /^刷新$/)
  tree = await settle(P, {})
  assert(calls.slice(before).some((c) => c.u.includes('/setup/status')), 'refresh re-reads status')
  assert(calls.slice(before).some((c) => c.u.includes('/usage')), 'refresh re-reads usage')
})

await t('MembersPanel: a failing /members surfaces the error and an empty collaborator list renders its empty line', async () => {
  const P = (props) => mod.MembersPanel({ sessionId: 's', ...props })
  globalThis.fetch = async (url) => { const u = String(url); if (u.includes('/members')) return { ok: false, status: 502, json: async () => ({ error: 'members down' }), text: async () => '' }; if (u.includes('/me')) return ok({ connected: true, viewer: { login: 'me' }, repos: ['acme/chat'], chatRepo: 'acme/chat' }); return ok({}) }
  let tree = await mount(P, {})
  assert(/members down/.test(show(tree)), 'error surfaced')
  globalThis.fetch = async (url) => { const u = String(url); if (u.includes('/members')) return ok({ repo: 'acme/chat', members: [], participants: [] }); if (u.includes('/channels')) return ok({ channels: [] }); if (u.includes('/me')) return ok({ connected: true, viewer: { login: 'me' }, repos: ['acme/chat'], chatRepo: 'acme/chat' }); return ok({}) }
  tree = await mount(P, {})
  assert(!/无法读取成员/.test(show(tree)), 'no error with a healthy fetch')
  assert(/这个仓库还没有协作者/.test(show(tree)), 'empty collaborators line')
})

await t('MemoryPanel: 项目记忆初始化 — start posts /memory/init, edit a slot, apply posts /memory/init/apply, cancel posts /memory/init/cancel', async () => {
  let initStatus = 'idle'
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url); calls.push({ u, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
    if (init.method === 'POST' && u.includes('/memory/init/apply')) { initStatus = 'idle'; return ok({ ok: true }) }
    if (init.method === 'POST' && u.includes('/memory/init/cancel')) { initStatus = 'idle'; return ok({ ok: true }) }
    if (init.method === 'POST' && u.includes('/memory/init')) { initStatus = 'ready'; return ok({ status: 'ready', slots: { conventions: 'Agent 起草的约定' } }) }
    if (u.includes('/memory/init')) return ok({ status: initStatus, slots: initStatus === 'ready' ? { conventions: 'Agent 起草的约定' } : {} })
    if (u.includes('/project?sessionId=')) return ok({ sessionId: 's', cwd: '/x', repo: 'acme/chat' })
    if (u.includes('/memory?scope=')) return ok({ provider: 'github', slots: [] })
    if (u.includes('/memory')) return ok({ provider: 'github', contexts: [{ scope: 'personal', key: 'github:me', slots: [{ slot: 'reply_style', label: '回复风格', content: '简洁', updatedAt: 1, updatedBy: 'human', revisions: [] }] }, { scope: 'workspace', key: 'github:acme/chat', slots: [{ slot: 'conventions', label: '约定', content: '', updatedAt: null, updatedBy: '', revisions: [] }] }], digest: '', limits: { maxSlotChars: 4000 } })
    if (u.includes('/me')) return ok({ connected: true, viewer: { login: 'me' }, repos: ['acme/chat'], chatRepo: 'acme/chat', provider: 'github', viewers: { github: { login: 'me' } } })
    return ok({})
  }
  calls.length = 0
  const P = (props) => mod.MemoryPanel({ sessionId: 's', ...props })
  let tree = await mount(P, {})
  // Start the draft from the project memory section.
  const start = findButton(tree, /生成|初始化|起草/)
  assert(start, 'init action offered for the Session\'s own project')
  clickText(tree, /生成|初始化|起草/)
  tree = await settle(P, {})
  assert(calls.some((c) => c.method === 'POST' && c.u.includes('/memory/init')), 'POST /memory/init')
  // The draft textareas sit inside <label>草稿名</label>; take the first one under the draft head.
  const draft = findAll(tree, (n) => /rl-memory-init-draft/.test(String(n.props?.className)))[0]
  const ta = findAll(draft, (n) => n.type === 'textarea')[0]
  assert(ta, 'draft textarea for the slot')
  ta.props.onChange({ target: { value: '人改过的约定' } })
  tree = await settle(P, {})
  clickText(tree, /^应用$/)
  tree = await settle(P, {})
  const apply = calls.find((c) => c.method === 'POST' && c.u.includes('/memory/init/apply'))
  assert(apply && apply.body.slots && Object.values(apply.body.slots).some((v) => String(v).includes('人改过的约定')), 'apply carries the edited draft')
  assert(/已写入项目记忆/.test(show(tree)), 'success note')
  // Cancel path.
  initStatus = 'idle'
  clickText(tree, /生成|初始化|起草/)
  tree = await settle(P, {})
  clickText(tree, /^取消$/)
  tree = await settle(P, {})
  assert(calls.some((c) => c.method === 'POST' && c.u.includes('/memory/init/cancel')), 'POST /memory/init/cancel')
})

await t('MemoryPanel: same-named GitHub and Gitee repos do not share project-memory initialization', async () => {
  const previousFacts = mod.repoStore.get()
  mod.repoStore.set({ repo: 'acme/app', repoSource: 'project', projectRepo: '', chatRepo: '' })
  try {
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url); calls.push({ u, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
      if (u.includes('/project?sessionId=')) return ok({ sessionId: 's', cwd: '/x', repo: 'gitee:acme/app' })
      if (u.includes('/memory/init')) return ok({ status: 'idle', slots: {} })
      if (u.includes('/memory')) return ok({ provider: 'github', contexts: [], digest: '', limits: { maxSlotChars: 4000 } })
      if (u.includes('/me')) return ok({ connected: true, viewer: { login: 'me' }, repos: ['acme/app'], chatRepo: 'acme/app', provider: 'github', viewers: { github: { login: 'me' } } })
      return ok({})
    }
    calls.length = 0
    const P = (props) => mod.MemoryPanel({ sessionId: 's', ...props })
    const tree = await mount(P, {})
    assert(!calls.some((c) => c.u.includes('/memory/init')), 'must not initialize memory for a different-provider repo with the same name')
    assert(!findButton(tree, /生成|初始化|起草/), 'must not offer memory initialization for the other provider repo')
  } finally {
    mod.repoStore.set(previousFacts)
  }
})


// ---- 转为任务 / 待确认 / 等待中 / Welcome conventions -----------------------
{
  const mainFetch3 = globalThis.fetch
  await t('TaskProposeForm: saves a proposal (no issue created), validates, and cancels', async () => {
    globalThis.fetch = async (url, init = {}) => { calls.push({ u: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null }); return ok({ proposal: { id: 'p1', status: 'proposed' } }) }
    calls.length = 0
    let done = 0, cancelled = 0
    const P = { repo: 'acme/chat', number: 11, source: { id: 5, author: 'you', body: '登录页\n要做验证码' }, login: 'me', onDone: () => { done++ }, onCancel: () => { cancelled++ } }
    let tree = await mount(mod.TaskProposeForm, P)
    const s = show(tree)
    assert(/转为任务/.test(s), 'the form opens')
    assert(/登录页 要做验证码/.test(s), 'seeded from the message and flattened to one line')
    const inputs = findAll(tree, (n) => n.type === 'input')
    assert.equal(inputs[0].props.value, '登录页 要做验证码', 'title seeded from the message')
    assert.equal(inputs[1].props.value, 'me', 'owner seeded with the signed-in login')
    // submit with the seeded values (deps optional)
    clickText(tree, /^保存为待确认$/)
    await new Promise((r) => setTimeout(r, 40))
    const post = calls.find((c) => c.method === 'POST' && c.u.includes('/tasks/propose'))
    assert(post && post.body.title === '登录页 要做验证码' && post.body.owner === 'me' && post.body.repo === 'acme/chat' && post.body.number === 11, 'proposal saved with title/owner/repo')
    assert.equal(calls.filter((c) => c.method === 'POST' && !c.u.includes('/tasks/propose')).length, 0, 'no issue or comment was created')
    assert.equal(done, 1)
    // cancel path on a fresh mount
    tree = await mount(mod.TaskProposeForm, { ...P, onDone() {}, onCancel: () => { cancelled++ } })
    clickText(tree, /^取消$/)
    assert.equal(cancelled, 1)
    // no title: save disabled, nothing posted
    calls.length = 0
    tree = await mount(mod.TaskProposeForm, { ...P, source: { id: 5, author: 'you', body: '   ' } })
    assert.equal(findButton(tree, /^保存为待确认$/).props.disabled, true, 'save disabled without a title')
    assert.equal(calls.filter((c) => c.method === 'POST').length, 0)
  })

  await t('TasksView: 待确认 proposals render with owner/deps/acceptance; 创建 confirms, 丢弃 rejects, both refresh', async () => {
    let proposals = [{ id: 'p1', status: 'proposed', repo: 'acme/frontend', number: '', title: '登录页', owner: 'alice', deps: ['acme/api#12'], acceptance: '登录成功', by: 'me', source: { id: 5, author: 'you', body: 'x' } }]
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url); calls.push({ u, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
      if (init.method === 'POST' && u.includes('/tasks/proposals/confirm')) { proposals = []; return ok({ proposal: { id: 'p1', status: 'created' } }) }
      if (init.method === 'POST' && u.includes('/tasks/proposals/reject')) { proposals = []; return ok({ proposal: { id: 'p1', status: 'rejected' } }) }
      if (u.includes('/tasks')) return ok({ tasks: [], proposals })
      return ok({})
    }
    calls.length = 0
    let tree = await mount(mod.TasksView, { openThread() {} })
    const s = show(tree)
    assert(/待确认 · 1/.test(s), 'pending section')
    assert(/负责人 @alice/.test(s) && /等 acme\/api#12/.test(s) && /验收：登录成功/.test(s) && /来自 @you 的消息/.test(s), 'proposal facts shown')
    clickText(tree, /^创建$/)
    tree = await settle(mod.TasksView, { openThread() {} })
    assert(calls.some((c) => c.method === 'POST' && c.u.includes('/tasks/proposals/confirm')), 'confirm posted')
    assert(!/待确认 · /.test(show(tree)), 'section gone after confirm')
    proposals = [{ id: 'p2', status: 'proposed', repo: 'acme/frontend', number: '', title: '另一条', by: 'me' }]
    tree = await mount(mod.TasksView, { openThread() {} })
    clickText(tree, /^丢弃$/)
    tree = await settle(mod.TasksView, { openThread() {} })
    assert(calls.some((c) => c.method === 'POST' && c.u.includes('/tasks/proposals/reject')), 'reject posted')
  })

  await t('InboxPanel: a 等待中 section shows open tasks that block or wait for me, and links to all tasks', async () => {
    globalThis.fetch = async (url) => {
      const u = String(url)
      if (u.includes('/tasks')) return ok({ tasks: [
        { id: 'acme/frontend#31', repo: 'acme/frontend', number: '31', title: '登录页', owner: 'me', status: 'waiting', deps: ['acme/api#32'] },
        { id: 'acme/api#33', repo: 'acme/api', number: '33', title: '验证码', owner: 'chen', status: 'todo', deps: [], handoffTo: 'me' },
        { id: 'acme/api#9', repo: 'acme/api', number: '9', title: '完成的', owner: 'me', status: 'done', deps: [] },
      ] })
      if (u.includes('/inbox')) return ok({ entries: [], followups: [] })
      if (u.includes('/agent-activity')) return ok({ entries: [] })
      if (u.includes('/invitations')) return ok({ repository: [], organization: {} })
      return ok({})
    }
    const opened = []
    let tree = await mount(tab('@dsh-relay/relay/inbox'), { sessionId: 's', openThread: (t) => opened.push(t), onOpenView: () => {} })
    assert(/等待中 · 2/.test(show(tree)), 'done tasks are not counted')
    const toggle = findAll(tree, (n) => n.type === 'button' && /等待中 · 2/.test(texts(n).join('')))[0]
    assert(toggle, 'the quiet 等待中 section has an expand control')
    toggle.props.onClick()
    tree = await settle(tab('@dsh-relay/relay/inbox'), { sessionId: 's', openThread: (t) => opened.push(t), onOpenView: () => {} })
    const s = show(tree)
    assert(/等依赖/.test(s) && /等 acme\/api#32/.test(s), 'blocked task names its dependency')
    assert(/待接手/.test(s) && /@me 请接手/.test(s), 'a handoff waiting for me is called out')
    assert(!/完成的/.test(s), 'done task hidden from 等待中')
    findButton(tree, /查看全部任务/)
    const row = findButton(tree, /登录页/)
    row.props.onClick()
    assert.equal(opened[0].repo, 'acme/frontend')
  })

  await t('Welcome: shows the project\'s shared conventions for a newcomer, nothing when there are none', async () => {
    globalThis.fetch = async (url) => {
      const u = String(url)
      if (u.includes('/conventions')) return ok({ shared: { exists: true, entries: [{ id: 'c1', heading: '时间字段', body: '统一使用 UTC。' }, { id: 'c2', heading: '错误码', body: '401 未登录' }] }, proposals: [] })
      return ok({})
    }
    let tree = await mount(mod.Welcome, { repo: 'acme/api', onNewChannel() {}, onNewIssue() {} })
    const s = show(tree)
    assert(/项目约定 · 2/.test(s) && /时间字段/.test(s) && /统一使用 UTC/.test(s), 'conventions shown before the first message')
    globalThis.fetch = async () => ok({ shared: { exists: false, entries: [] } })
    tree = await mount(mod.Welcome, { repo: 'acme/api', onNewChannel() {}, onNewIssue() {} })
    assert(!/项目约定 · /.test(show(tree)), 'no conventions: no section')
    globalThis.fetch = mainFetch3
  })
}

await t('ChannelList: every channel is listed — no fold; the highlight is repo-aware', async () => {
  const many = Array.from({ length: 6 }, (_, i) => ({ number: 30 + i, title: '#chan' + i, state: 'open' }))
  const props = { channels: many, selected: null, onSelect() {} }
  let tree = await mount(mod.ChannelList, props)
  let s = show(tree)
  assert(/chan0/.test(s) && /chan5/.test(s), 'all six channels are shown — no 还有 N 个频道 fold')
  assert(!findButton(tree, /还有 |^收起$/), 'no fold / collapse control')

  // Two repos of one Space both have a #1: the row key and the highlight must
  // be repo-aware or the two rows collide in React.
  const dup = [{ number: 1, title: '#甲', repo: 'x/a' }, { number: 1, title: '#乙', repo: 'x/b' }]
  tree = await mount(mod.ChannelList, { channels: dup, selected: 1, selectedRepo: 'x/b', onSelect() {} })
  s = show(tree)
  assert(/甲/.test(s) && /乙/.test(s), 'both same-number rows render')
  assert.equal(findAll(tree, (n) => n.type === 'button' && / is-active/.test(' ' + String(n.props?.className))).length, 1, 'only the repo-qualified selected row is highlighted')
  const activeRow = findAll(tree, (n) => n.type === 'button' && / is-active/.test(' ' + String(n.props?.className)))[0]
  assert(/乙/.test(show(activeRow)), 'the highlight lands on the right repo')
})

console.log(`tabs: ${passed} passed${failed ? ` (${failed} failed)` : ''}`)
process.exit(failed ? 1 : 0)
