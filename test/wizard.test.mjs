// First-run setup wizard, built around the activation milestone: the user
// sees their own repositories and taps one. Cases that matter:
//   • a provider that is already signed in collapses to a line, no token
//     field ever flashes (status starts as null, not false),
//   • the repository list renders real repos with private/configured badges,
//     newest pushed first, and tapping one POSTs /setup/repo then onDone,
//   • the current Session's git remote is offered as a one-tap row,
//   • manual entry stays available but folded,
//   • a provider with no login shows the token form, and a bad token keeps
//     the form with an error while the typed value is cleared after success.
import assert from 'node:assert/strict'
import fs from 'node:fs'

let captured = null
globalThis.window = { __ModuleLoader__: { load(def) { captured = def } } }
new Function(fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8'))()

const calls = []
let status = { github: false, gitee: false, connected: false, repos: [], viewers: {} }
let repoList = [
  { name: 'me/new', private: true, pushedAt: '2026-12-19T00:00:00Z', description: 'd', fork: false, url: 'u2', provider: 'github', ref: 'me/new', configured: false },
  { name: 'me/old', private: false, pushedAt: '2026-01-01T00:00:00Z', description: '', fork: false, url: 'u1', provider: 'github', ref: 'me/old', configured: true },
]
let projectRepo = null
globalThis.fetch = async (url, init = {}) => {
  const u = String(url)
  calls.push({ u: u.replace(/^.*\/api\/relay/, ''), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : undefined })
  const j = (b) => ({ ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) })
  if (u.includes('/setup/status')) return j(status)
  if (u.includes('/setup/repos')) return j({ repos: repoList })
  if (u.includes('/project?sessionId=')) return j({ sessionId: 'sess-1', cwd: '/x', repo: projectRepo })
  if (u.includes('/setup/token')) {
    if (init.body && JSON.parse(init.body).token === 'bad') return { ok: false, status: 400, json: async () => ({ error: 'Bad credentials' }), text: async () => '{"error":"Bad credentials"}' }
    status = { ...status, github: true, connected: true, viewers: { github: { login: 'me' } } }
    return j({ provider: 'github', connected: true, viewer: { login: 'me' } })
  }
  if (u.includes('/setup/repo')) return j({ repos: [JSON.parse(init.body).repo] })
  return j({})
}
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} }

let hooks = [], cursor = 0, pending = []
const React = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState(init) {
    const i = cursor++
    if (!(i in hooks)) hooks[i] = { value: typeof init === 'function' ? init() : init }
    const slot = hooks[i]
    return [slot.value, (v) => { slot.value = typeof v === 'function' ? v(slot.value) : v }]
  },
  useEffect(fn) { const i = cursor++; if (!(i in hooks)) hooks[i] = {}; hooks[i].fn = fn; pending.push(hooks[i]) },
  useCallback: (fn) => fn,
  useRef: (v) => { const i = cursor++; if (!(i in hooks)) hooks[i] = { current: v }; return hooks[i] },
}
const mod = captured.factory((name) => {
  if (name === 'react') return React
  if (name === '@deepseek-ai/dsh-client-ui-sidebar' || name === '@deepseek-ai/dsh-client-ui-layout') return {}
  throw new Error('unexpected require: ' + name)
})

const apiCalls = []
const api = async (path, init) => {
  const b = init && init.body
  apiCalls.push({ path, method: (init && init.method) || 'GET', body: b === undefined ? undefined : (typeof b === 'string' ? JSON.parse(b) : b) })
    // Mirror the real api(): the body object is serialized before fetch.
  const wire = init && { ...init, body: init.body !== undefined ? JSON.stringify(init.body) : undefined }
  const r = await fetch('/api/relay' + path, wire)
  const d = await r.json()
  if (!r.ok) throw new Error(d.error)
  return d
}
let doneCount = 0
let props = { api, onDone: () => { doneCount++ }, sessionId: 'sess-1' }
const render = () => { cursor = 0; pending = []; const t = mod.SetupWizard(props); for (const h of pending) h.fn(); return t }
const expand = (n) => {
  if (n == null || typeof n !== 'object') return n
  if (Array.isArray(n)) return n.map(expand)
  if (typeof n.type === 'function') return expand(n.type(n.props))
  return { ...n, children: (n.children ?? []).map(expand) }
}
const find = (n, pred) => {
  if (n == null || typeof n !== 'object') return null
  if (typeof n.type === 'function') return find(expand(n), pred)
  if (Array.isArray(n)) { for (const c of n) { const r = find(c, pred); if (r) return r } return null }
  if (pred(n)) return n
  for (const c of n.children ?? []) { const r = find(c, pred); if (r) return r }
  return null
}
const findAll = (n, pred, out = []) => {
  if (n == null || typeof n !== 'object') return out
  if (typeof n.type === 'function') return findAll(expand(n), pred, out)
  if (Array.isArray(n)) { for (const c of n) findAll(c, pred, out); return out }
  if (pred(n)) out.push(n)
  for (const c of n.children ?? []) findAll(c, pred, out)
  return out
}
const texts = (n) => { const t = expand(n); const out = []; (function w(x) { if (x == null) return; if (typeof x === 'string') { out.push(x); return } if (typeof x !== 'object') return; if (Array.isArray(x)) { x.forEach(w); return } w(x.children) })(t); return out.join(' ') }
const settle = async () => { render(); await new Promise((r) => setTimeout(r, 25)); return render() }

let passed = 0
const assert_ = (c, m) => { if (!c) { console.error('  FAIL', m); process.exitCode = 1 } else { passed++; console.log('  ok  ', m) } }
console.log('setup wizard')

// ---- Case 1: nothing connected → token form, no repo picker yet ----------------
let tree = await settle()
let text = texts(tree)
assert_(/把仓库讨论搬进右侧栏/.test(text), 'headline states the value, not the product name')
assert_(/账号/.test(text) && /GitHub/.test(text) && /Gitee/.test(text), 'both providers are listed')
assert_(find(tree, (n) => n.type === 'input' && n.props?.type === 'password'), 'no login → token form is shown')
assert_(!find(tree, (n) => n.type === 'button' && /rl-repo-row/.test(String(n.props?.className)) && /me\/new/.test(texts(n))), 'repo picker is not offered before any account is connected')
// No flash: before status resolves there is no password input (status === null renders a skeleton).
assert_(calls.some((c) => c.u === '/setup/status'), 'probes provider status on mount')

// ---- Case 2: GitHub already connected → line with handle, no token field ------
status = { ...status, github: true, connected: true, viewers: { github: { login: 'octocat' } } }
tree = await settle(); text = texts(tree)
assert_(/已连接\s+@octocat/.test(text), 'connected provider collapses to a line with the handle')
assert_(!find(tree, (n) => n.type === 'input' && n.props?.type === 'password'), 'no token field when a provider is already connected')
assert_(find(tree, (n) => n.type === 'button' && (n.children ?? []).some((c) => typeof c === 'string' && c === '连接')), 'the other provider still offers 连接')

// ---- Case 3: repo picker — real repos, newest first, tap = milestone ------------
assert_(find(tree, (n) => n.type === 'button' && /rl-repo-row/.test(String(n.props?.className)) && /me\/new/.test(texts(n))), 'repo list shows the account repositories')
const rows = findAll(tree, (n) => n.type === 'button' && typeof n.props?.className === 'string' && n.props.className.includes('rl-repo-row') && !n.props.className.includes('project'))
assert_(rows.length === 2, 'one row per repository')
assert_(texts(rows[0]).includes('me/new') && texts(rows[1]).includes('me/old'), 'newest pushed first')
assert_(texts(rows[0]).includes('private'), 'private repositories are badged')
assert_(texts(rows[1]).includes('已配置'), 'already-configured repositories are badged')
projectRepo = 'org/cur'
tree = await settle(); text = texts(tree)
assert_(/org\/cur/.test(text) && /当前项目/.test(text), "the Session's git remote is offered as a one-tap row")
projectRepo = null
tree = await settle()
const pickRow = find(tree, (n) => n.type === 'button' && /rl-repo-row/.test(String(n.props?.className)) && /me\/new/.test(texts(n)) && !/project/.test(String(n.props.className)))
calls.length = 0
const __r = pickRow.props.onClick()
await __r
await new Promise((r) => setTimeout(r, 25))
const post = apiCalls.find((c) => c.path === '/setup/repo' && c.method === 'POST')
assert_(post && post.body?.repo === 'me/new', 'tapping a repository POSTs /setup/repo with its ref')
assert_(doneCount === 1, 'onDone fires so the panel re-handshakes into the milestone')

// ---- Case 4: manual entry is folded until asked -------------------------------
tree = render()
assert_(!find(tree, (n) => n.type === 'input' && n.props?.['aria-label'] === '仓库'), 'manual repo input is hidden by default')
const manualLink = find(tree, (n) => n.type === 'button' && (n.children ?? []).includes('手动输入仓库'))
assert_(manualLink, 'a link reveals manual entry')
manualLink.props.onClick(); tree = render()
assert_(find(tree, (n) => n.type === 'input' && n.props?.['aria-label'] === '仓库'), 'manual repo input appears on request')

// ---- Case 5: no login + bad token keeps the form with an error -----------------
status = { github: false, gitee: false, connected: false, repos: [], viewers: {} }
hooks = []; tree = await settle()
const pw = find(tree, (n) => n.type === 'input' && n.props?.type === 'password')
pw.props.onChange({ target: { value: 'bad' } }); tree = render()
const saveBtn = find(tree, (n) => n.type === 'button' && (n.children ?? []).includes('保存'))
await saveBtn.props.onClick(); await new Promise((r) => setTimeout(r, 25)); tree = render()
assert_(/Bad credentials/.test(texts(tree)), 'a rejected token surfaces the upstream error and keeps the form')
assert_(find(tree, (n) => n.type === 'input' && n.props?.type === 'password'), 'form still present after failure')
// Now a good token: form disappears, repo picker appears.
const pw2 = find(tree, (n) => n.type === 'input' && n.props?.type === 'password')
pw2.props.onChange({ target: { value: 'good' } }); tree = render()
await find(tree, (n) => n.type === 'button' && (n.children ?? []).includes('保存')).props.onClick()
await new Promise((r) => setTimeout(r, 25)); tree = render(); text = texts(tree)
assert_(!find(tree, (n) => n.type === 'input' && n.props?.type === 'password'), 'token field gone after a successful connect')
assert_(!/good/.test(text), 'the typed token never appears in the tree')
assert_(/me\/new/.test(text), 'repository picker appears right after connecting')

// ---- Case 6: the wizard is not a wall — it can be skipped ----------------
{
  let skipped = 0
  hooks = []; cursor = 0; pending = []
  const t = mod.SetupWizard({ api, onDone: () => {}, onSkip: () => { skipped++ }, sessionId: null })
  for (const h of pending) h.fn()
  const skip = find(t, (n) => n.type === 'button' && (n.children ?? []).includes('跳过'))
  assert_(skip, 'a skip link exists at the bottom of the wizard')
  skip.props.onClick()
  assert_(skipped === 1, 'clicking it calls onSkip')
}
// ---- Case 7: the skipped panel says what is missing and re-offers connect ----
{
  let connects = 0, inbox = 0
  const t = mod.DisconnectedPanel({ onConnect: () => { connects++ }, openInbox: () => { inbox++ } })
  const text2 = texts(t)
  assert_(/还没有连接代码托管账号/.test(text2), 'the skipped panel says what is missing')
  const c = find(t, (n) => n.type === 'button' && (n.children ?? []).includes('连接账号'))
  assert_(c, 'it offers a 连接账号 button')
  c.props.onClick(); assert_(connects === 1, 'the button re-opens the wizard')
  const i = find(t, (n) => n.type === 'button' && (n.children ?? []).includes('打开收件箱'))
  assert_(i, 'inbox stays reachable while disconnected')
  i.props.onClick(); assert_(inbox === 1, 'inbox button works')
}

console.log(`setup wizard: ${passed} passed${process.exitCode ? ' (with failures)' : ''}`)
process.exit(process.exitCode ?? 0)
