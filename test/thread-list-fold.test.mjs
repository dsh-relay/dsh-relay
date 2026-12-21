// Long Issue / PR lists show five rows first, then reveal the rest on demand.
import assert from 'node:assert/strict'
import { loadClientModule } from './load-client.mjs'

globalThis.window = { __ModuleLoader__: { load() {} } }
globalThis.document = {
  createElement: () => ({ setAttribute() {}, remove() {}, style: {} }),
  head: { appendChild() {} },
  addEventListener() {},
  removeEventListener() {},
}
const captured = loadClientModule()

const slots = []
let cursor = 0
const React = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState(init) {
    const i = cursor++
    if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init
    return [slots[i], (next) => { slots[i] = typeof next === 'function' ? next(slots[i]) : next }]
  },
  useEffect() {},
  useCallback: (fn) => fn,
  useRef: (v) => ({ current: v }),
}
const mod = captured.factory((name) => {
  if (name === 'react') return React
  throw new Error('unexpected require: ' + name)
})

const render = (props) => {
  cursor = 0
  return mod.ThreadList({ loading: false, error: null, onSelect() {}, ...props })
}
const find = (node, pred) => {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, pred)
      if (hit) return hit
    }
    return null
  }
  if (pred(node)) return node
  return find(node.children, pred)
}
const rows = (tree) => find(tree, (n) => n.type === 'div' && String(n.props.className || '').split(' ').includes('rl-thread-list'))
  .children[0].filter((n) => n && n.type === 'button' && n.props.className.startsWith('rl-item'))
const fold = (tree) => find(tree, (n) => n.type === 'button' && n.props.className === 'rl-show-more')

const many = Array.from({ length: 10 }, (_, i) => ({
  number: i + 1, title: 'Thread ' + (i + 1), state: 'open', updatedAt: '2026-12-20T08:00:00Z', author: 'alice', comments: i + 1,
}))

let tree = render({ threads: many, selected: null })
assert.equal(rows(tree).length, 5, 'the first five threads are shown')
assert.ok(fold(tree), 'a show-more control is present')
assert.ok(JSON.stringify(fold(tree).children).includes('显示其余 5 个'), 'the control names the hidden count')
const firstRow = rows(tree)[0]
assert.ok(!JSON.stringify(firstRow.children).includes('rl-item-number'), 'the row does not show an issue number')
assert.ok(!JSON.stringify(firstRow.children).includes('rl-item-time'), 'the row does not show a timestamp')
const hover = JSON.stringify(firstRow.props.title)
assert.ok(/Thread 1/.test(hover) && /#1/.test(hover) && /Issue/.test(hover), 'hover names the full title, number and type')
assert.ok(/@alice/.test(hover) && /1 条评论/.test(hover) && /更新于/.test(hover), 'hover includes author, comments and update time')

fold(tree).props.onClick()
tree = render({ threads: many, selected: null })
assert.equal(rows(tree).length, 10, 'show-more expands the full list')
assert.ok(JSON.stringify(fold(tree).children).includes('收起'), 'expanded list can collapse again')
fold(tree).props.onClick()
tree = render({ threads: many, selected: null })
assert.equal(rows(tree).length, 5, 'collapse returns to five rows')

tree = render({ threads: many, selected: 9 })
assert.equal(rows(tree).length, 10, 'a selected thread beyond the fold keeps the whole list visible')
assert.equal(rows(tree)[8].props.className.includes('is-active'), true, 'the selected thread is highlighted in place')

tree = render({ threads: [], selected: null })
assert.ok(JSON.stringify(tree).includes('这个仓库还没有 issue 或 PR'))

console.log('thread list: folds long lists and expands on demand')
