// Long histories should open at the latest window, not render hundreds of
// nodes. Earlier messages and PR files are revealed on demand.
import assert from 'node:assert/strict'
import { loadClientModule } from './load-client.mjs'

globalThis.window = { __ModuleLoader__: { load() {} } }
globalThis.document = {
  createElement: () => ({ setAttribute() {}, remove() {}, style: {} }),
  head: { appendChild() {} }, addEventListener() {}, removeEventListener() {},
}
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} }
const captured = loadClientModule()

let fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '{}' })
globalThis.fetch = (url, init) => fetchImpl(url, init)

let hooks = [], cursor = 0, pending = []
const React = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState(init) {
    const i = cursor++
    if (!(i in hooks)) hooks[i] = { value: typeof init === 'function' ? init() : init }
    return [hooks[i].value, (v) => { hooks[i].value = typeof v === 'function' ? v(hooks[i].value) : v }]
  },
  useEffect(fn, deps) {
    const i = cursor++
    const h = (hooks[i] ??= { first: true })
    const same = !h.first && Array.isArray(deps) && Array.isArray(h.deps) && deps.length === h.deps.length && deps.every((d, k) => Object.is(d, h.deps[k]))
    if (!same) { h.first = false; h.deps = deps; pending.push(fn) }
  },
  useCallback(fn) { cursor++; return fn },
  useRef(v) { const i = cursor++; if (!(i in hooks)) hooks[i] = { current: v }; return hooks[i] },
}
const mod = captured.factory((name) => {
  if (name === 'react') return React
  throw new Error('unexpected require: ' + name)
})

function baseProps(detail) {
  return {
    detail, loading: false, error: null, draft: '', setDraft() {}, sending: false,
    onSend: async () => {}, onWake: null, wakeNote: '', channelActions: null, issueActions: null,
    onBack: null, repo: 'acme/chat', repoInfo: null, reactionsEnabled: false, viewerLogin: 'me',
    onRefresh: () => {}, members: [], providerBase: 'https://github.com',
  }
}
function render(props) {
  cursor = 0; pending = []
  const tree = mod.ThreadView(props)
  for (const fn of pending.splice(0)) fn()
  return tree
}
async function settle(props, rounds = 5) {
  let tree = render(props)
  for (let i = 0; i < rounds; i++) { await new Promise((r) => setTimeout(r, 0)); tree = render(props) }
  return tree
}
const findAll = (node, pred, out = []) => {
  if (node == null || typeof node !== 'object') return out
  if (Array.isArray(node)) { node.forEach((c) => findAll(c, pred, out)); return out }
  if (pred(node)) out.push(node)
  findAll(node.children, pred, out)
  return out
}
const text = (node) => {
  if (node == null) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(text).join('')
  return text(node.children)
}
const messageNodes = (tree) => findAll(tree, (n) => /^rl-msg(?:\s|$)/.test(String(n.props?.className || '')))
const moreButton = (tree) => findAll(tree, (n) => n.type === 'button' && /^rl-show-more(?:\s|$)/.test(String(n.props?.className || '')))[0]
const byText = (tree, re) => findAll(tree, (n) => n.type === 'button' && re.test(text(n)))[0]
const fresh = () => { hooks = []; cursor = 0; pending = [] }
const at = (i) => new Date(Date.UTC(2026, 11, 20, 8, 0, i)).toISOString()
const body = (prefix, i) => prefix + '-' + String(i).padStart(2, '0')

// ---- roots: newest 30 first, earlier ones on demand ------------------------
fresh()
const manyRoots = Array.from({ length: 40 }, (_, i) => ({
  id: i + 1, author: i % 2 ? 'mira' : 'you', body: body('root', i), createdAt: at(i),
}))
const rootsDetail = {
  repo: 'acme/chat', number: 11, comments: manyRoots,
  thread: { number: 11, title: '#大厅', state: 'open', author: 'me', body: '', createdAt: at(0) },
}
let tree = await settle(baseProps(rootsDetail))
assert.equal(messageNodes(tree).length, 30, 'a long thread opens on its latest 30 messages')
assert.equal(JSON.stringify(tree).includes('root-00'), false, 'oldest messages are not rendered yet')
let more = moreButton(tree)
assert(more && text(more) === '显示更早的 10 条消息', 'the top offers the next older page')
more.props.onClick()
tree = render(baseProps(rootsDetail))
assert.equal(messageNodes(tree).length, 40, 'revealing earlier fills in all 40 roots')
assert.equal(moreButton(tree), undefined, 'no fold remains once the beginning is visible')

// ---- replies: keep the latest 10 expanded, earlier on demand ----------------
fresh()
const replyRoot = { id: 100, author: 'you', body: 'thread-root', createdAt: at(0) }
const replies = Array.from({ length: 15 }, (_, i) => ({
  id: 101 + i, author: i % 2 ? 'mira' : 'you', replyTo: 100, body: body('reply', i), createdAt: at(i + 1),
}))
const replyDetail = {
  repo: 'acme/chat', number: 12, comments: [replyRoot, ...replies],
  thread: { number: 12, title: '#大厅', state: 'open', author: 'me', body: '', createdAt: at(0) },
}
tree = await settle(baseProps(replyDetail))
assert.equal(messageNodes(tree).length, 11, 'an expanded thread shows its root plus the latest 10 replies')
assert.equal(JSON.stringify(tree).includes('reply-00'), false, 'old replies do not render before asked for')
more = moreButton(tree)
assert(more && text(more) === '显示更早的 5 条回复', 'replies offer their own older page')
more.props.onClick()
tree = render(baseProps(replyDetail))
assert.equal(messageNodes(tree).length, 16, 'revealing earlier adds all 15 replies')
assert.equal(moreButton(tree), undefined, 'reply fold disappears once all are visible')

// ---- PR files: open the details, page through the file list ----------------
fresh()
const files = Array.from({ length: 25 }, (_, i) => ({ filename: 'file-' + String(i).padStart(2, '0') + '.js', status: 'modified', additions: 1, deletions: 0 }))
fetchImpl = async (url) => {
  const u = String(url)
  const j = (b) => ({ ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) })
  if (u.includes('/pr?')) return j({ repo: 'acme/chat', number: 7, pr: { number: 7, title: 'Big change', state: 'open', mergeable: true, additions: 25, deletions: 0, changedFiles: 25 }, files })
  if (u.includes('/reactions')) return j({ supported: false, reactions: {} })
  return j({})
}
const prDetail = {
  repo: 'acme/chat', number: 7, comments: [],
  thread: { number: 7, title: 'Big change', state: 'open', isPull: true, author: 'mira', body: 'Many files', createdAt: at(0) },
}
let props = baseProps(prDetail)
tree = await settle(props)
const details = byText(tree, /看细节/)
assert(details, 'PR details toggle exists')
details.props.onClick()
tree = render(props)
let rendered = JSON.stringify(tree)
assert(rendered.includes('file-00.js') && rendered.includes('file-11.js'), 'the first page of files renders')
assert.equal(rendered.includes('file-12.js'), false, 'the rest of the files wait behind the fold')
more = moreButton(tree)
assert(more && text(more) === '还有 13 个文件', 'the remaining files are counted')
more.props.onClick()
tree = render(props)
rendered = JSON.stringify(tree)
assert(rendered.includes('file-23.js') && !rendered.includes('file-24.js'), 'one click reveals the next file page')
assert.equal(text(moreButton(tree)), '还有 1 个文件')
moreButton(tree).props.onClick()
tree = render(props)
assert.equal(moreButton(tree), undefined, 'the file fold disappears when every file is shown')
assert(JSON.stringify(tree).includes('file-24.js'), 'the last file is visible')

// ---- failed send keeps the reply target/quote; success clears them ----------
fresh()
const replyFixture = {
  repo: 'acme/chat', number: 12, comments: [
    { id: 501, author: 'mira', body: 'what do you think?', createdAt: at(0) },
  ],
  thread: { number: 12, title: '#大厅', state: 'open', author: 'me', body: '', createdAt: at(0) },
}
let sendResult = false
let sendDraft = ''
const sendProps = {
  ...baseProps(replyFixture),
  get draft() { return sendDraft },
  setDraft(v) { sendDraft = typeof v === 'function' ? v(sendDraft) : v },
  onSend: async () => sendResult,
}
tree = await settle(sendProps)
const replyBtn = findAll(tree, (n) => n.type === 'button' && /\brl-msg-act-reply\b/.test(String(n.props?.className || '')))[0]
assert.ok(replyBtn, 'a message reply button exists')
replyBtn.props.onClick()
tree = render(sendProps)
assert.ok(findAll(tree, (n) => /rl-reply-banner/.test(String(n.props?.className || ''))).length, 'reply banner is shown')
sendDraft = 'my answer'
tree = render(sendProps)
const sendBtn = findAll(tree, (n) => n.type === 'button' && /rl-send/.test(String(n.props?.className || '')))[0]
assert.ok(sendBtn, 'send button exists')
sendBtn.props.onClick()
await new Promise((r) => setTimeout(r, 0))
tree = render(sendProps)
assert.ok(findAll(tree, (n) => /rl-reply-banner/.test(String(n.props?.className || ''))).length, 'failed send keeps reply target')
assert.equal(sendDraft, 'my answer', 'failed send keeps the draft')
sendResult = true
sendBtn.props.onClick()
await new Promise((r) => setTimeout(r, 0))
tree = render(sendProps)
assert.equal(findAll(tree, (n) => /rl-reply-banner/.test(String(n.props?.className || ''))).length, 0, 'success clears reply target')

console.log('thread windows: ok')
