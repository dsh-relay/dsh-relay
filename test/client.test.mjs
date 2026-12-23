// Client bundle smoke test: the browser module loads under the DSH module
// loader facade, contributes a right-sidebar tab plus a Session-header button
// (NOT a main panel that would hide the DSH conversation), and registers the
// tab body. No React runtime here — hooks are stubbed to check the initial tree.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { loadClientModule } from './load-client.mjs'

let passed = 0
const ok = (m) => { passed++; console.log('  ok  ', m) }
const t = async (m, fn) => { try { await fn(); ok(m) } catch (e) { console.error('  FAIL', m, '\n', e); process.exitCode = 1 } }

console.log('client module')

globalThis.window = { __ModuleLoader__: { load() {} } }
const captured = loadClientModule()
assert.ok(captured, 'window.__ModuleLoader__.load was called')

await t('loader registration uses the package name as id', () => {
  assert.equal(captured.id, '@dsh-relay/relay')
  assert.equal(typeof captured.factory, 'function')
})

const makeReact = () => {
  return {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useRef: (v) => ({ current: v }),
  }
}

/** Minimal client ctx double capturing tab definitions, slot registrations, effects and openTab calls. */
function makeClientCtx() {
  const defs = []
  const regs = []
  const effects = []
  const opened = []
  const ctx = {
    sidebarRightTabs: { register(def) { defs.push(def); return () => {} } },
    sidebarRight: { openTab(kind) { opened.push(kind); return 'tab-1' } },
    uiWorkspace: { openSession() {} },
    slots: {
      inject(_key, fn) { return fn() },
      register(opts, component) { regs.push({ opts, component }); return () => {} },
    },
    effect(fn) { const d = fn(); effects.push(d); return d },
  }
  return { ctx, defs, regs, effects, opened }
}

let mod = null
await t('factory returns a Cordis client plugin injecting the right-sidebar services', () => {
  mod = captured.factory((name) => {
    if (name === 'react') return makeReact()
    throw new Error('unexpected require: ' + name)
  })
  assert.deepEqual([...mod.inject].sort(), ['layout', 'sidebarRight', 'sidebarRightTabs', 'slots', 'uiWorkspace'])
  assert.equal(typeof mod.apply, 'function')
})

await t('a follow-up shows the exact public comment and distinguishes approval from a local snooze', () => {
  const actions = []
  const item = { id: 'a', repo: 'github:acme/api', number: '42', status: 'approval', title: '等接口',
    kind: 'ask', at: Date.now() + 60000, peer: 'chen', login: 'alice', preview: '@chen 这条现在进展如何？' }
  const render = row => mod.FollowupRow({ item: row, act: (id, action) => actions.push([id, action]) })
  const nodes = tree => [tree, ...(tree?.children || []).flat(Infinity).flatMap(nodes)]
  const tree = nodes(render(item))
  const labels = tree.filter(x => typeof x === 'string').join(' ')
  for (const label of ['@alice', 'acme/api', '#42', item.preview, '可见']) assert.ok(labels.includes(label), label)
  tree.find(x => x?.type === 'button' && x.children.includes('允许一次')).props.onClick()
  const local = nodes(render({ ...item, kind: 'remind', status: 'ready', reason: 'due', attention: true, preview: '' }))
  assert.ok(!local.includes('允许一次'))
  local.find(x => x?.type === 'button' && x.children.includes('1 小时后')).props.onClick()
  assert.deepEqual(actions, [['a', 'approve'], ['a', 'snooze']])
})

await t('desktop alerts respect quiet hours and notify only once per reminder or snooze', () => {
  const prefs = { enabled: true, quiet: true, start: '22:00', end: '08:00' }
  const due = { id: '1', updated: 11, attention: true, title: 'private', status: 'ready' }
  const check = (time, seen = [], row = due) => mod.alertKeys([row, { id: '2', attention: false }], prefs, time, seen)
  assert.deepEqual(check('22:00'), []); assert.deepEqual(check('07:59'), [])
  const shown = check('08:00')
  assert.equal(shown.length, 1); assert.ok(!shown[0].includes('private'))
  assert.deepEqual(check('10:00', shown), [])
  assert.equal(check('11:00', shown, { ...due, snooze: 1000 }).length, 1)
  prefs.start = '12:00'; prefs.end = '13:00'
  assert.deepEqual(check('12:40'), [])
  prefs.enabled = false; assert.deepEqual(check('09:00'), [])
})

await t('a handoff remains a request; changed files and project are shown after merge', () => {
  const render = item => JSON.stringify(mod.FollowupRow({ item }))
  const item = { status: 'ready', attention: true, updated: Date.now(), title: '联调', repo: 'github:a/b', number: '42', project: '登录系统' }
  assert.match(render({ ...item, reason: 'published', kind: 'handoff', peer: 'chen' }), /已请求 @chen 接手/)
  const result = render({ ...item, reason: 'merged', paths: ['src/'], affected: ['src/a.js'], affectedCount: 1 })
  assert.match(result, /登录系统/); assert.match(result, /src\/a.js/)
  assert.match(render({ ...item, reason: 'merged', paths: ['src/'], affected: null }), /未能核对/)
})

await t('registers exactly ONE right-sidebar tab (接力): the views are navigation inside it, not sibling tabs', () => {
  const c = makeClientCtx()
  mod.apply(c.ctx)
  assert.equal(c.defs.length, 1, `one tab type, got ${c.defs.map((d) => d.kind).join(', ')}`)
  const def = c.defs[0]
  assert.equal(def.kind, 'relay')
  assert.equal(def.title(), '接力')
  assert.equal(def.guide.length, 1)
  assert.equal(def.guide[0].title(), '接力')
  const bodies = c.regs.filter((r) => r.opts.name === 'sidebar.right.pane.tab')
  assert.equal(bodies.length, 1, `one pane body, got ${bodies.map((r) => r.opts.key).join(', ')}`)
  assert.equal(bodies[0].opts.key, '@dsh-relay/relay')
  assert.equal(typeof bodies[0].component, 'function')
  assert.equal(bodies[0].opts.inject, undefined, 'retired document drafting is not injected into the pane')
  // The only main-panel occupant is the inbox page keyed relay-inbox (the
  // global 收件箱 nav row); the conversation panel itself is untouched.
  assert.deepEqual(c.regs.filter((r) => r.opts.name === 'main').map((r) => r.opts.key), ['relay-inbox'])
  assert.deepEqual(c.regs.filter((r) => r.opts.name === 'sidebar.panellist').map((r) => r.opts.id), ['relay-inbox'])
})
await t('global inbox: a left-nav row below Automation tasks (order 20) opens the relay-inbox main panel; no footer entry', () => {
  const c = makeClientCtx()
  mod.apply(c.ctx)
  const nav = c.regs.find((r) => r.opts.name === 'sidebar.panellist')
  assert.ok(nav, 'sidebar.panellist registered')
  assert.equal(nav.opts.id, 'relay-inbox')
  assert.equal(nav.opts.order, 20, 'after Plugins (0) and Automation tasks (10)')
  assert.equal(nav.opts.label, '收件箱')
  assert.equal(typeof nav.component, 'function')
  const count = c.regs.find((r) => r.opts.name === 'sidebar.panellist.trailing')
  assert.ok(count, 'pending count registered for the nav row')
  assert.equal(count.opts.id, 'relay-inbox')
  const main = c.regs.find((r) => r.opts.name === 'main')
  assert.ok(main, 'main panel registered')
  assert.equal(main.opts.key, 'relay-inbox')
  assert.equal(typeof main.component, 'function')
  const injected = main.opts.inject()
  assert.equal(typeof injected.go, 'function')
  assert.equal(typeof injected.openThread, 'function')
  const got = []
  const unsub = mod.viewRequestStore.subscribe((v) => got.push(v))
  injected.go('tasks')
  unsub()
  assert.deepEqual(c.opened, ['relay'], 'shortcuts open the Relay tab')
  assert.ok(got.includes('tasks'), 'and ask it for the requested view')
  assert.equal(c.regs.some((r) => r.opts.name === 'sidebar.footer.action'), false, 'the old footer entry is gone')
  // sidebar.toggle.badge is a single slot whose built-in occupant is the
  // desktop update badge; registering there at priority 0 broke the whole
  // client plugin. The rail has no separate dot on this nav row.
  assert.equal(c.regs.some((r) => r.opts.name === 'sidebar.toggle.badge'), false, 'does not occupy the built-in single sidebar.toggle.badge slot')
  assert.equal(c.regs.some((r) => r.opts.name === 'sidebar'), false, 'does not replace the whole left sidebar')
})

await t('global inbox: opening a thread returns to the current Conversation before opening the Relay tab', async () => {
  const c = makeClientCtx()
  const calls = []
  let screen = 'global' // the global Inbox main panel fills the centre: no Session is on screen
  c.ctx.sidebarRight = {
    mounted: { getSnapshot: () => (screen === 'mounted' ? 'sess-1' : undefined) },
    openTab(kind) {
      if (screen !== 'mounted') throw new Error('sidebarRight: no session surface is mounted')
      calls.push(['openTab', kind])
      c.opened.push(kind)
      return 'tab-1'
    },
  }
  c.ctx.layout = {
    selectPanel(id) {
      calls.push(['selectPanel', id])
      if (id === null) setTimeout(() => { screen = 'mounted' }, 5)
    },
  }
  mod.apply(c.ctx)
  const main = c.regs.find((r) => r.opts.name === 'main')
  const injected = main.opts.inject()
  const got = []
  const unsub = mod.viewRequestStore.subscribe((v) => got.push(v))
  injected.openThread({ repo: 'dsh-relay/community', number: 1, title: '#社区' })
  assert.deepEqual(calls, [['selectPanel', null]], 'first returns to the current Conversation (the current Session)')
  assert.equal(c.opened.length, 0, 'does not call openTab while no Session surface is mounted')
  await new Promise((r) => setTimeout(r, 90))
  unsub()
  assert.deepEqual(c.opened, ['relay'], 'opens Relay once the Session surface exists')
  assert.ok(got.includes('chat'), 'asks the Relay tab for the chat view')
})

await t('the Session-header action opens the one tab', () => {
  const c = makeClientCtx()
  mod.apply(c.ctx)
  const action = c.regs.find((r) => r.opts.id === 'relay-open')
  assert.ok(action)
  const tree = action.component(action.opts.inject())
  assert.equal(tree.type, 'button')
  tree.props.onClick()
  assert.deepEqual(c.opened, ['relay'])
})

// ---- channel name vs. channel label (pure) --------------------------------------

await t('channelName strips the leading # the user typed, so storage never carries the UI symbol', () => {
  assert.equal(mod.channelName('#后端'), '后端')
  assert.equal(mod.channelName('  ##大厅  '), '大厅')
  assert.equal(mod.channelName('产品'), '产品')
  assert.equal(mod.channelName('#'), '')
  assert.equal(mod.channelName('C#'), 'C#', 'a # inside the name is part of the name')
  assert.equal(mod.channelName('issue #12 修复'), 'issue #12 修复')
})

// ---- repository selection precedence (pure) --------------------------------

await t('project context distinguishes checkouts, providers and thread numbers without losing the Session', () => {
  const context = { cwd: '/work/login/web', workspace: { title: '登录系统' }, session: { title: '登录页' }, repo: 'acme/web', repos: ['acme/web', 'acme/api'] }
  const show = (props) => JSON.stringify(mod.ProjectContextLine({ context, activeRepo: 'github:ACME/api', number: 42, ...props }))
  for (const fragment of ['登录系统', '登录页', 'login/web', 'ACME/api#42', '项目内']) assert.ok(show().includes(fragment), fragment)
  assert.match(show({ activeRepo: 'gitee:acme/web' }), /外部线程/)
  assert.match(show({ provider: 'gitee', activeRepo: 'gitee:acme/api' }), /项目内/)
  assert.match(show({ provider: 'gitee' }), /外部线程/)
  assert.match(show({ context: { workspace: context.workspace, cwd: '/work/login' }, activeRepo: '' }), /登录系统/)
  assert.doesNotMatch(show({ number: null }), /当前线程/)
  assert.equal(mod.ProjectContextLine({ context: null }), null)
})

await t('a local workspace without a remote never selects the unrelated default chat repository', () => {
  assert.deepEqual(mod.chooseRepo({ hasSession: true, hasWorkspace: true, chatRepo: 'outside/chat', repos: ['x/y'] }), { repo: '', source: '' })
})

await t('chooseRepo: a manual pick wins over everything and sticks', () => {
  const r = mod.chooseRepo({ chatRepo: 'acme/chat', repos: ['a/b'], projectRepo: 'x/y', manual: 'me/picked', hasSession: true })
  assert.deepEqual(r, { repo: 'me/picked', source: 'manual' })
})
await t('chooseRepo: a project remote wins over chatRepo — different projects have different channels', () => {
  const r = mod.chooseRepo({ chatRepo: 'acme/chat', repos: ['a/b'], projectRepo: 'x/y', manual: '', hasSession: true })
  assert.deepEqual(r, { repo: 'x/y', source: 'project' })
  const r2 = mod.chooseRepo({ chatRepo: 'acme/chat', repos: ['a/b'], projectRepo: 'gitee:o/r', manual: '', hasSession: true })
  assert.deepEqual(r2, { repo: 'gitee:o/r', source: 'project' })
})
await t('chooseRepo: a Space channel from another org repo keeps that repo; without teamRepo it falls back to chatRepo', () => {
  assert.deepEqual(mod.chooseRepo({ chatRepo: 'dsh-relay/dsh-chat', repos: ['dsh-relay/community', 'dsh-relay/dsh-chat'], projectRepo: 'x/y', manual: '', hasSession: true, team: true, teamRepo: 'dsh-relay/community' }), { repo: 'dsh-relay/community', source: 'team' })
  assert.deepEqual(mod.chooseRepo({ chatRepo: 'dsh-relay/dsh-chat', repos: [], projectRepo: 'x/y', manual: '', hasSession: true, team: true }), { repo: 'dsh-relay/dsh-chat', source: 'team' })
})

await t('chooseRepo: chatRepo is the fallback for Sessions without a project remote', () => {
  const r = mod.chooseRepo({ chatRepo: 'acme/chat', repos: ['a/b'], projectRepo: '', manual: '', hasSession: true })
  assert.deepEqual(r, { repo: 'acme/chat', source: 'default' })
})
await t('chooseRepo: otherwise a Session follows its own git remote', () => {
  const r = mod.chooseRepo({ chatRepo: '', repos: ['a/b'], projectRepo: 'x/y', manual: '', hasSession: true })
  assert.deepEqual(r, { repo: 'x/y', source: 'project' })
})
await t('chooseRepo: two unrelated non-git Sessions both resolve to nothing, never to repos[0]', () => {
  const r = mod.chooseRepo({ chatRepo: '', repos: ['a/b'], projectRepo: '', manual: '', hasSession: true })
  assert.deepEqual(r, { repo: '', source: '' })
})
await t('chooseRepo: only a panel with no Session falls back to config.repos[0]', () => {
  assert.deepEqual(mod.chooseRepo({ chatRepo: '', repos: ['a/b', 'c/d'], projectRepo: '', manual: '', hasSession: false }), { repo: 'a/b', source: 'default' })
  assert.deepEqual(mod.chooseRepo({ chatRepo: '', repos: [], projectRepo: '', manual: '', hasSession: false }), { repo: '', source: '' })
})
await t('chooseRepo is exported for the derived effect', () => {
  assert.equal(typeof mod.chooseRepo, 'function')
})

// ---- pinned channels (pure) ------------------------------------------------

await t('togglePinned: adds an unpinned key and keeps existing order', () => {
  assert.deepEqual(mod.togglePinned(['a#1', 'b#2'], 'c#3'), ['a#1', 'b#2', 'c#3'])
})
await t('togglePinned: removes a pinned key', () => {
  assert.deepEqual(mod.togglePinned(['a#1', 'b#2'], 'a#1'), ['b#2'])
})
await t('togglePinned: ignores duplicates and non-strings', () => {
  assert.deepEqual(mod.togglePinned(['a#1', 'a#1', 42, null], 'a#1'), [])
  assert.deepEqual(mod.togglePinned(undefined, 'x#1'), ['x#1'])
})

await t('renderMarkdown: with a mention renderer, @names become whatever it returns (bare login, no @)', () => {
  const made = []
  const tree = mod.renderMarkdown('ping @alice and @bob.x', 'k', { mention: (login) => { made.push(login); return { type: 'AuthorButton', props: { login } } } })
  assert.deepEqual(made, ['alice', 'bob.x'])
  const json = JSON.stringify(tree)
  assert.ok(json.includes('"type":"AuthorButton"'))
  assert.ok(!json.includes('"className":"rl-mention"'), 'the plain mention span is gone when a renderer is given')
})
await t('renderMarkdown: without a mention renderer, @names stay the plain span (other callers unchanged)', () => {
  const tree = mod.renderMarkdown('hi @alice', 'k')
  assert.ok(JSON.stringify(tree).includes('rl-mention'))
})
await t('spacesOf: a Space is { name, orgs }; legacy repo strings fold to their owner; falls back to [chatRepo]; never null', () => {
  assert.deepEqual(mod.spacesOf({ spaces: [{ name: '团队', orgs: ['dsh-relay', 'Levinthal'] }] }), [{ name: '团队', orgs: ['dsh-relay', 'Levinthal'] }])
  assert.deepEqual(mod.spacesOf({ spaces: ['a/chat', 'b/chat'] }), [{ name: '', orgs: ['a'] }, { name: '', orgs: ['b'] }], 'legacy repo list → its owners')
  assert.deepEqual(mod.spacesOf({ chatRepo: 'a/chat' }), [{ name: '', orgs: ['a'] }], 'older Host without spaces → one from chatRepo')
  assert.deepEqual(mod.spacesOf({ spaces: [' ', 'a/chat', ''] }), [{ name: '', orgs: ['a'] }], 'blanks dropped')
  assert.deepEqual(mod.spacesOf({}), [], 'nothing configured → empty array, not null')
  assert.deepEqual(mod.spacesOf(null), [])
})

await t('spaceLabel: strips the provider prefix only', () => {
  assert.equal(mod.spaceLabel('dsh-relay/dsh-chat'), 'dsh-relay/dsh-chat')
  assert.equal(mod.spaceLabel('gitee:example-org/project'), 'example-org/project')
  assert.equal(mod.spaceLabel('github:a/b'), 'a/b')
})

await t('agentMention: @login followed by an Agent mark is one token; the renderer gets agent:true and the mark never renders', () => {
  const made = []
  // renderInline calls mention(login, key, agent).
  const r = (login, _key, agent) => { made.push([login, agent]); return { type: 'Chip', props: { login, agent } } }
  // /agent is what we write; 🤖 and :robot: are still read for history.
  for (const body of ['@octocat /agent 看一下', '@octocat 🤖 看一下', '@octocat :robot: 看一下', '/agent @octocat 看一下', '🤖 @octocat 看一下']) {
    made.length = 0
    const tree = mod.renderMarkdown(body, 'k', { mention: r })
    const json = JSON.stringify(tree)
    assert.deepEqual(made, [['octocat', true]], 'one agent mention in: ' + body)
    assert.ok(json.includes('"agent":true'), 'renderer output carries agent:true')
    assert.ok(!json.includes('🤖') && !json.includes(':robot:') && !json.includes('/agent'), 'the routing mark is consumed, not shown: ' + json)
    assert.ok(json.includes('看一下'), 'the rest of the text stays')
  }
  // A bare @login is still a plain person mention.
  made.length = 0
  mod.renderMarkdown('问 @octocat 一下', 'k', { mention: r })
  assert.deepEqual(made, [['octocat', false]], 'bare mention → agent:false')
  // The word "agent" after a mention is NOT a mark (only the slash form is).
  made.length = 0
  mod.renderMarkdown('@octocat agent 请看', 'k', { mention: r })
  assert.deepEqual(made, [['octocat', false]], 'the bare word "agent" does not trigger the agent route')
})
await t('agentMentionBody: the text we POST uses the slash route — never a robot emoji', () => {
  assert.equal(mod.agentMentionBody('octocat'), '@octocat /agent ')
  assert.equal(mod.agentMentionBody('  octocat  '), '@octocat /agent ', 'login is trimmed')
  assert.equal(mod.agentMentionBody('octocat').includes('🤖'), false, 'no emoji in what we write')
})

await t('renderMarkdown: a Gitee upload (.relay/attachments) is proxied with the gitee: repo prefix', () => {
  const tree = mod.renderMarkdown('![image.png](https://gitee.com/o/r/raw/master/.relay/attachments/abc-123.png)', 'k')
  const json = JSON.stringify(tree)
  assert.ok(json.includes('/image?repo=gitee%3Ao%2Fr&path='), 'proxied as gitee:o/r, not a bare repo (which would route to GitHub): ' + json.slice(0, 300))
  assert.ok(json.includes(encodeURIComponent('.relay/attachments/abc-123.png')))
})
await t('renderMarkdown: GitHub user-attachments load through the authenticated Host image proxy', () => {
  const tree = mod.renderMarkdown('![image.png](https://github.com/user-attachments/assets/021d90ac-dd69-445d-895b-60b6cf2f8d81)', 'k')
  const json = JSON.stringify(tree)
  assert.ok(json.includes('/image?url='), 'proxied through the Host')
  assert.ok(json.includes(encodeURIComponent('https://github.com/user-attachments/assets/021d90ac-dd69-445d-895b-60b6cf2f8d81')))
  const external = JSON.stringify(mod.renderMarkdown('![x](https://example.com/a.png)', 'k'))
  assert.ok(external.includes('https://example.com/a.png'), 'ordinary external images stay direct')
})

await t('renderMarkdown renders headings, bold, code, lists, fences, quotes and mentions', () => {
  const tree = mod.renderMarkdown('## 标题\n\n**bold** and `code` @bob\n\n- one\n- two\n\n```js\nlet x = 1\n```\n\n> quote')
  const json = JSON.stringify(tree)
  assert.ok(json.includes('strong'))
  assert.ok(json.includes('rl-codeblock'))
  assert.ok(json.includes('blockquote'))
  assert.ok(json.includes('ul'))
  assert.ok(json.includes('rl-mention'))
  assert.ok(json.includes('rl-md-heading'))
  assert.ok(json.includes('标题'))
})

await t('renderMarkdown keeps heading levels, table cells and horizontal rules distinct', () => {
  const headings = JSON.stringify(mod.renderMarkdown('# One\n\n## Two\n\n### Three\n\n#### Four', 'h'))
  for (const level of [1, 2, 3, 4]) {
    assert.ok(headings.includes('rl-md-h' + level), 'heading level ' + level + ' is carried into the class list')
  }
  assert.ok(headings.includes('"role":"heading"') && headings.includes('"aria-level":1'), 'headings expose their semantic level')

  const table = JSON.stringify(mod.renderMarkdown('| Name | Status | Note |\n| :--- | ---: | :---: |\n| API | ready | `a|b` |\n| UI | soon | left \\| right |', 't'))
  assert.ok(table.includes('rl-md-table-wrap') && table.includes('rl-md-table'), 'a pipe table renders as a scrollable table')
  assert.ok(table.includes('"type":"thead"') && table.includes('"type":"tbody"') && table.includes('"type":"th"') && table.includes('"type":"td"'), 'table sections and cells are real elements')
  assert.ok(table.includes('"textAlign":"left"') && table.includes('"textAlign":"right"') && table.includes('"textAlign":"center"'), 'column alignment survives')
  assert.ok(table.includes('rl-inline-code') && table.includes('left | right'), 'cell inline Markdown and escaped pipes stay readable')
  assert.equal(table.includes('rl-md-p'), false, 'table source lines do not fall back to raw paragraphs')

  const rule = JSON.stringify(mod.renderMarkdown('above\n\n---\n\nbelow', 'r'))
  assert.ok(rule.includes('"type":"hr"') && rule.includes('rl-md-hr'), 'a thematic break renders as a horizontal rule')
})

// ---- relative time (pure) -------------------------------------------------

// Wall-clock times built in the machine's own zone, so the expectations hold
// wherever the suite runs (CI is UTC).
const local = (y, mo, d, h, mi, s = 0) => new Date(y, mo - 1, d, h, mi, s).toISOString()

await t('relativeWhen: minutes and hours read as relative, with a full-time fallback', () => {
  const now = Date.parse(local(2026, 12, 19, 21, 30))
  const at = (iso) => mod.relativeWhen(iso, now)
  assert.equal(at(local(2026, 12, 19, 21, 29, 40)), '刚刚')
  assert.equal(at(local(2026, 12, 19, 21, 12)), '18 分钟前')
  assert.equal(at(local(2026, 12, 19, 21, 31)), '刚刚', 'a slightly future timestamp (clock skew) is not negative')
  // Same calendar day → clock time even when hours old (Slack rule) …
  assert.equal(at(local(2026, 12, 19, 8, 5)), '08:05')
  assert.equal(at(local(2026, 12, 19, 14, 30)), '14:30')
  // … yesterday but within 24h → hours, not a bare clock time …
  // (only reachable shortly after midnight, so pivot the clock there)
  assert.equal(mod.relativeWhen(local(2026, 12, 18, 22, 0), Date.parse(local(2026, 12, 19, 2, 0))), '4 小时前')
  // … older → date + clock time, with the year only when it differs.
  assert.equal(at(local(2026, 12, 17, 8, 5)), '12-17 08:05')
  assert.equal(at(local(2025, 12, 17, 8, 5)), '2025-12-17 08:05')
})
await t('relativeWhen: empty and garbage input render as empty, never "Invalid Date"', () => {
  assert.equal(mod.relativeWhen(''), '')
  assert.equal(mod.relativeWhen(null), '')
  assert.equal(mod.relativeWhen('not-a-date'), '')
})

// ---- day dividers (pure) ---------------------------------------------------

// ---- user card placement (pure) -------------------------------------------------

await t('userCardAnchor: opens below the name when there is room', () => {
  const a = mod.userCardAnchor({ top: 100, bottom: 118, left: 40 }, 1000, 800)
  assert.equal(a.flip, false)
  assert.equal(a.top, 124)
  assert.equal(a.left, 40)
})
await t('userCardAnchor: flips above when the card would run off the bottom', () => {
  const a = mod.userCardAnchor({ top: 700, bottom: 718, left: 40 }, 1000, 760)
  assert.equal(a.flip, true)
  assert.equal(a.top, 700 - 6 - mod.USER_CARD_H)
})
await t('userCardAnchor: is nudged left so it never leaves the viewport, and never goes negative', () => {
  assert.equal(mod.userCardAnchor({ top: 10, bottom: 28, left: 950 }, 1000, 800).left, 1000 - 288 - 8)
  assert.equal(mod.userCardAnchor({ top: 10, bottom: 28, left: -50 }, 1000, 800).left, 8)
})

// ---- repo web URL (pure) -------------------------------------------------------

await t('repoWebUrl: bare owner/name goes to github.com', () => {
  assert.equal(mod.repoWebUrl('acme/widget'), 'https://github.com/acme/widget')
})
await t('repoWebUrl: a gitee: prefix goes to gitee.com and is stripped from the path', () => {
  assert.equal(mod.repoWebUrl('gitee:acme/widget'), 'https://gitee.com/acme/widget')
  assert.equal(mod.repoWebUrl('github:acme/widget'), 'https://github.com/acme/widget')
})
await t('repoWebUrl: an empty repo yields no link', () => {
  assert.equal(mod.repoWebUrl(''), '')
  assert.equal(mod.repoWebUrl(null), '')
})

// ---- user card (pure) ---------------------------------------------------------

// ---- message authorship marks (pure) -------------------------------------------

await t('messageMarks: a human message has no agent mark', () => {
  assert.equal(mod.messageMarks({ author: 'octocat', agent: false }).agent, false)
  assert.equal(mod.messageMarks({ author: 'octocat' }).agent, false)
})
await t('messageMarks: an Agent-drafted reply is marked — the author is still the user, so the name and avatar stay theirs', () => {
  const m = mod.messageMarks({ author: 'octocat', agent: true })
  assert.equal(m.agent, true)
  assert.equal(m.author, 'octocat')
})
await t('messageMarks: a grouped follow-up from the same author is still marked when it is the Agent\'s', () => {
  // Grouping hides the avatar and name; the mark must ride on the row instead of the hidden head.
  const m = mod.messageMarks({ author: 'octocat', agent: true }, { grouped: true })
  assert.equal(m.agent, true)
  assert.equal(m.grouped, true)
})

await t('userCardFacts: counts a member\'s messages in the current thread and resolves their profile', () => {
  const comments = [
    { author: 'octocat', body: 'a' }, { author: 'alice', body: 'b' }, { author: 'octocat', body: 'c' },
  ]
  const members = [{ login: 'octocat', name: 'Octo', avatarUrl: 'https://a/x.png', url: 'https://github.com/octocat' }]
  const f = mod.userCardFacts('octocat', comments, members)
  assert.equal(f.login, 'octocat')
  assert.equal(f.displayName, 'Octo')
  assert.equal(f.avatarUrl, 'https://a/x.png')
  assert.equal(f.profileUrl, 'https://github.com/octocat')
  assert.equal(f.messageCount, 2)
})
await t('userCardFacts: a non-collaborator still gets a profile URL from the provider base, never an avatar', () => {
  const f = mod.userCardFacts('bob', [{ author: 'bob' }], [], 'https://gitee.com')
  assert.equal(f.avatarUrl, '')
  assert.equal(f.displayName, 'bob')
  assert.equal(f.profileUrl, 'https://gitee.com/bob')
  assert.equal(f.messageCount, 1)
})
await t('userCardFacts: an empty or missing login yields null so no card is shown', () => {
  assert.equal(mod.userCardFacts('', [], []), null)
  assert.equal(mod.userCardFacts(null, [], []), null)
})

// ---- thread actions (pure) --------------------------------------------------

await t('threadActions: a channel gets edit/pin/subscribe AND archive (local); still no GitHub close', () => {
  const a = mod.threadActions('channels', { number: 7, state: 'open', title: '#lobby' }, {})
  assert.ok(a.channel)
  assert.equal(typeof a.channel.onEdit, 'function')
  assert.equal(typeof a.channel.onTogglePin, 'function')
  assert.equal(a.channel.pinned, false)
  // Archive is a local, personal list preference — so it exists for channels
  // too, and needs no write permission on the repo.
  assert.equal(typeof a.channel.onArchive, 'function')
  assert.equal(a.channel.archived, false)
  assert.equal(a.channel.canClose, false, 'closing the underlying issue is not offered for a channel')
  assert.equal(a.issue, null)
})
await t('threadActions: an issue gets close/reopen; a PR gets it too', () => {
  const h = {}
  const issue = mod.threadActions('threads', { number: 12, state: 'open', isPull: false }, h)
  assert.ok(issue.issue)
  assert.equal(issue.issue.closed, false)
  assert.equal(typeof issue.issue.onToggle, 'function')
  assert.equal(typeof issue.issue.onArchive, 'function', 'issues can be archived locally as well')
  assert.equal(issue.issue.archived, false)
  assert.equal(issue.channel, null)
  const pr = mod.threadActions('threads', { number: 13, state: 'closed', isPull: true }, h)
  assert.ok(pr.issue)
  assert.equal(pr.issue.closed, true)
})
await t('threadActions: state closed or rejected both read as closed', () => {
  assert.equal(mod.threadActions('threads', { number: 1, state: 'rejected' }, {}).issue.closed, true)
})
await t('threadActions: the GitHub close action is hidden when the viewer cannot write', () => {
  // In someone else's repo (push: false) "关闭 Issue" would 404/403; only the
  // local archive is offered.
  const a = mod.threadActions('threads', { number: 12, state: 'open' }, { canWrite: false })
  assert.equal(a.issue.canClose, false)
  assert.equal(typeof a.issue.onArchive, 'function')
  const w = mod.threadActions('threads', { number: 12, state: 'open' }, { canWrite: true })
  assert.equal(w.issue.canClose, true)
})
await t('threadActions: archived reflects the caller-supplied local state', () => {
  const a = mod.threadActions('threads', { number: 12, state: 'open' }, { archived: true })
  assert.equal(a.issue.archived, true)
  const c = mod.threadActions('channels', { number: 7, state: 'open' }, { archived: true })
  assert.equal(c.channel.archived, true)
})

// ---- "open on provider" link title (pure) ------------------------------------

await t('openLinkTitle: a public repo gets the plain hint', () => {
  assert.equal(mod.openLinkTitle({ provider: 'github', private: false }), '在 GitHub 打开')
  assert.equal(mod.openLinkTitle({ provider: 'gitee', private: false }), '在 Gitee 打开')
})
await t('openLinkTitle: a private repo warns that the browser must be signed in, naming the account', () => {
  const t = mod.openLinkTitle({ provider: 'github', private: true, login: 'octocat' })
  assert.match(t, /私有仓库/)
  assert.match(t, /已登录/)
  assert.match(t, /octocat/)
  // Without a known login the warning still appears; no dangling parentheses.
  const anon = mod.openLinkTitle({ provider: 'github', private: true })
  assert.match(anon, /私有仓库/)
  assert.equal(/\(\s*\)|（\s*）/.test(anon), false)
})
await t('openLinkTitle: unknown privacy (facts not loaded yet) reads as public — never a false warning', () => {
  assert.equal(mod.openLinkTitle({ provider: 'github' }), '在 GitHub 打开')
})

// ---- archive store (pure + localStorage) -------------------------------------

await t('toggleArchived: adds and removes a repo-scoped key', () => {
  assert.deepEqual(mod.toggleArchived(['a#1'], 'b#2'), ['a#1', 'b#2'])
  assert.deepEqual(mod.toggleArchived(['a#1', 'b#2'], 'a#1'), ['b#2'])
  assert.deepEqual(mod.toggleArchived(undefined, 'x#1'), ['x#1'])
})
await t('archivedStore: persists under its own localStorage key, separate from pinned', () => {
  const store = {}
  const prev = globalThis.localStorage
  globalThis.localStorage = {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v) },
  }
  try {
    const s = mod.archivedStore()
    assert.deepEqual(s.read(), [])
    s.write(['a#1', 'b#2'])
    assert.deepEqual(s.read(), ['a#1', 'b#2'])
    assert.ok('dsh-relay/archived' in store, 'its own key')
    assert.equal('dsh-relay/pinned' in store, false, 'pinned untouched')
  } finally {
    if (prev === undefined) delete globalThis.localStorage
    else globalThis.localStorage = prev
  }
})
await t('sortChannels: pinned first, then most recent activity; archived last', () => {
  const rows = [
    { number: 1, updatedAt: '2026-12-19T10:00:00Z' },
    { number: 2, updatedAt: '2026-12-19T09:00:00Z', archived: true },
    { number: 3, updatedAt: '2026-12-19T08:00:00Z' },
    { number: 4, updatedAt: '2026-12-18T08:00:00Z' },
  ]
  const sorted = mod.sortChannels(rows, (n) => n === 4, (n) => n === 2).map((r) => r.number)
  assert.deepEqual(sorted, [4, 1, 3, 2], 'pinned first, then newest updatedAt, archived last')
})
await t('sortForList: pinned first, then subscribed, then the rest; archived last', () => {
  const rows = [
    { number: 1, title: 'plain', subscribed: false },
    { number: 2, title: 'arch', subscribed: true },
    { number: 3, title: 'sub', subscribed: true },
    { number: 4, title: 'pin', subscribed: false },
  ]
  const isPinned = (n) => n === 4
  const isArchived = (n) => n === 2
  const sorted = mod.sortForList(rows, isPinned, isArchived).map((r) => r.number)
  assert.deepEqual(sorted, [4, 3, 1, 2])
})
await t('project drag order: saved order wins, new refs stay at the end, move lands on target position', () => {
  assert.deepEqual(mod.orderProjects(['a', 'b', 'c'], ['c', 'a']), ['c', 'a', 'b'])
  assert.deepEqual(mod.orderProjects(['a', 'b', 'c'], []), ['a', 'b', 'c'])
  assert.deepEqual(mod.moveProjectInOrder(['a', 'b', 'c'], 'a', 'c'), ['b', 'c', 'a'])
  assert.deepEqual(mod.moveProjectInOrder(['a', 'b', 'c'], 'c', 'a'), ['c', 'a', 'b'])
  assert.deepEqual(mod.moveProjectInOrder(['a', 'b', 'c'], 'a', 'a'), ['a', 'b', 'c'])
})

await t('workspace project order: changing the active project never moves it to the front', () => {
  const base = ['github:acme/alpha', 'github:acme/beta', 'github:acme/gamma']
  const alpha = mod.workspaceProjectRefs(base, 'github:acme/alpha', 'github:acme/alpha')
  const beta = mod.workspaceProjectRefs(base, 'github:acme/beta', 'github:acme/beta')
  assert.deepEqual(alpha, base)
  assert.deepEqual(beta, base)
  assert.notDeepEqual(beta, ['github:acme/beta', ...base.filter((r) => r !== 'github:acme/beta')])
})

await t('workspaceProjectRefs: the same owner/name on GitHub and Gitee stays two projects', () => {
  const refs = mod.workspaceProjectRefs(['acme/app', 'gitee:acme/app'], '', '')
  assert.deepEqual(refs, ['acme/app', 'gitee:acme/app'])
})

await t('partitionByArchive: hidden archive count is reported so the list can offer "已归档 · N"', () => {
  const rows = [{ number: 1 }, { number: 2 }, { number: 3 }]
  const isArchived = (n) => n !== 1
  const { visible, archived } = mod.partitionByArchive(rows, isArchived)
  assert.deepEqual(visible.map((r) => r.number), [1])
  assert.equal(archived.length, 2)
})

// ---- reply banner (pure) ---------------------------------------------------

await t('replyBannerLabel: names the author AND the message being answered, not the author alone', () => {
  assert.equal(mod.replyBannerLabel({ author: 'octocat', body: 'i2' }), 'octocat：i2')
})
await t('replyBannerLabel: collapses whitespace and clips long bodies to one line', () => {
  assert.equal(mod.replyBannerLabel({ author: 'a', body: '  first\n  second   line  ' }), 'a：first second line')
  const long = 'x'.repeat(200)
  const label = mod.replyBannerLabel({ author: 'a', body: long })
  assert.ok(label.length < 100, 'clipped: ' + label.length)
  assert.ok(label.endsWith('…'))
})
await t('replyBannerLabel: an empty body still names the author', () => {
  assert.equal(mod.replyBannerLabel({ author: 'a', body: '' }), '回复 a')
  assert.equal(mod.replyBannerLabel({ author: 'a' }), '回复 a')
})

await t('replyBody: a reply opens with "@author" so GitHub notifies them; nothing else changes', () => {
  assert.equal(mod.replyBody('这个不对', 1, 'sergey'), '@sergey 这个不对')
  // Not a reply → untouched.
  assert.equal(mod.replyBody('这个不对', undefined, 'sergey'), '这个不对')
  // Reply but author unknown → untouched (never invent a mention).
  assert.equal(mod.replyBody('这个不对', 1, ''), '这个不对')
  assert.equal(mod.replyBody('这个不对', 1, undefined), '这个不对')
  // Already opens with that mention → not doubled.
  assert.equal(mod.replyBody('@sergey 这个不对', 1, 'sergey'), '@sergey 这个不对')
  // A different leading mention is the user's and stays; ours goes in front.
  assert.equal(mod.replyBody('@mira 看', 1, 'sergey'), '@sergey @mira 看')
  // A quote seeded by "引用原文" still gets the mention first so the strip
  // on read keeps working.
  assert.equal(mod.replyBody('> huh\n\n嗯', 1, 'sergey'), '@sergey > huh\n\n嗯')
})

await t('replyBody ⇄ parseReplyMarker round-trip: the mention is write-only', async () => {
  const { parseReplyMarker } = await import('../lib/chat-service.js')
  const marker = '\n\n<!-- dsh-reply-to:9 -->'
  const cases = ['这个不对', '> huh\n\n嗯', '@mira 看', '👍']
  for (const text of cases) {
    const stored = mod.replyBody(text, 9, 'sergey') + marker
    const back = parseReplyMarker({ id: 1, body: stored })
    assert.equal(back.replyTo, 9, 'replyTo survives: ' + JSON.stringify(stored))
    assert.equal(back.body, text, 'body round-trips: ' + JSON.stringify(stored))
  }
})

await t('wakeBody: a reply target and unsent draft ride along; an ordinary wake stays unchanged', () => {
  assert.deepEqual(mod.wakeBody('acme/a', 1, 's1', { id: 7883353689, author: 'Lei9476' }, ''),
    { repo: 'acme/a', number: 1, sessionId: 's1', replyTo: 7883353689 })
  assert.deepEqual(mod.wakeBody('acme/a', 1, 's1', { id: 7, author: 'you' }, '  欢迎，说说你做什么的  '),
    { repo: 'acme/a', number: 1, sessionId: 's1', replyTo: 7, draft: '欢迎，说说你做什么的' })
  assert.deepEqual(mod.wakeBody('acme/a', 1, 's1', null, '   '),
    { repo: 'acme/a', number: 1, sessionId: 's1' })
})

await t('wakeBody carries an explicit note; conflictWakeNote names the PR, base and head without prescribing merge vs rebase', () => {
  assert.deepEqual(mod.wakeBody('acme/a', 1, 's1', null, '', '  fix the conflict  '),
    { repo: 'acme/a', number: 1, sessionId: 's1', note: 'fix the conflict' })
  const note = mod.conflictWakeNote({ number: 7, baseRef: 'main', headRef: 'feat/x' })
  assert.match(note, /PR #7/)
  assert.match(note, /base: main/)
  assert.match(note, /head: feat\/x/)
  assert.match(note, /解决冲突/)
  assert.match(note, /不要直接合并 PR/)
  // missing branch names fall back to words a human can still act on
  assert.match(mod.conflictWakeNote({ number: 1 }), /base: base/)
  assert.equal(mod.conflictWakeNote(null), '')
})

await t('pickDefaultSelection: last opened → first unread channel → first channel → first thread; archived/closed skipped', () => {
  const repo = 'acme/chat'
  const channels = [
    { number: 1, state: 'open', updatedAt: '2026-12-20T10:00:00Z' },
    { number: 2, state: 'open', updatedAt: '2026-12-20T11:00:00Z' },
  ]
  const threads = [{ number: 3, state: 'open' }, { number: 4, state: 'closed' }]
  const read = { 'github:acme/chat#1': Date.parse('2026-12-20T12:00:00Z'), 'github:acme/chat#2': Date.parse('2026-12-20T12:00:00Z') }
  // The last opened item wins when it still exists and is open.
  assert.deepEqual(mod.pickDefaultSelection({ repo, last: { mode: 'channels', number: 1 }, channels, threads, readMap: read, archived: [] }), { mode: 'channels', number: 1 })
  // No last → first unread channel.
  assert.deepEqual(mod.pickDefaultSelection({ repo, last: null, channels, threads, readMap: { 'github:acme/chat#1': read['github:acme/chat#1'] }, archived: [] }), { mode: 'channels', number: 2 })
  // Everything read → first channel.
  assert.deepEqual(mod.pickDefaultSelection({ repo, last: null, channels, threads, readMap: read, archived: [] }), { mode: 'channels', number: 1 })
  // No open channels → first open thread (closed skipped).
  assert.deepEqual(mod.pickDefaultSelection({ repo, last: null, channels: [], threads, readMap: {}, archived: [] }), { mode: 'threads', number: 3 })
  // Last points at an archived or closed item → falls through.
  assert.deepEqual(mod.pickDefaultSelection({ repo, last: { mode: 'channels', number: 2 }, channels, threads, readMap: read, archived: ['github:acme/chat#2'] }), { mode: 'channels', number: 1 })
  // Nothing to open → null (the one-line empty state).
  assert.equal(mod.pickDefaultSelection({ repo, last: null, channels: [], threads: [], readMap: {}, archived: [] }), null)
  assert.equal(mod.pickDefaultSelection({ repo, last: { mode: 'channels', number: 99 }, channels: [], threads: [], readMap: {}, archived: [] }), null, 'a stale last does not invent a selection')
})

await t('sameSelection: repeated clicks on the selected issue are detected (string/number tolerated)', () => {
  assert.equal(mod.sameSelection(12, 12), true)
  assert.equal(mod.sameSelection('12', 12), true)
  assert.equal(mod.sameSelection(12, 13), false)
  assert.equal(mod.sameSelection(null, null), false)
  assert.equal(mod.sameSelection(0, null), false)
})
await t('bilingual: English preference translates list UI and dynamic relative time; restore zh', () => {
  const realNow = Date.now
  Date.now = () => Date.parse('2026-12-19T21:30:00+08:00')
  try {
    mod.setLangPref('en')
    assert.equal(mod.tr('频道'), 'Channels')
    const empty = JSON.stringify(mod.ThreadList({ threads: [], selected: null, onSelect() {}, loading: false, error: null }))
    assert.ok(empty.includes('No issues or PRs in this repository yet.'), 'English empty state')
    const row = JSON.stringify(mod.ThreadList({ threads: [{ number: 1, title: 'x', author: 'a', updatedAt: '2026-12-19T21:12:00+08:00' }], selected: null, onSelect() {}, loading: false, error: null }))
    assert.ok(row.includes('18 min ago'), 'English relative time: ' + row.slice(0, 300))
    assert.ok(!row.includes('分钟前'), 'no Chinese relative-time leakage')
  } finally {
    Date.now = realNow
    mod.setLangPref('zh')
  }
})
await t('bilingual: user-authored content is not translated, while new UI copy is', () => {
  mod.setLangPref('en')
  try {
    assert.equal(mod.tr('意图'), 'Intent')
    assert.equal(mod.tr('看细节'), 'Details')
    assert.equal(mod.tr('合并'), 'Merge')
    assert.equal(mod.tr('有冲突'), 'Conflicts')
    const md = JSON.stringify(mod.renderMarkdown('回复', 'x'))
    assert.ok(md.includes('回复') && !md.includes('Reply'), 'a comment body equal to a UI key stays verbatim: ' + md)
    const list = JSON.stringify(mod.ThreadList({
      threads: [{ number: 1, title: '保存', author: 'a', updatedAt: '2026-12-19T21:12:00+08:00' }],
      selected: null, onSelect() {}, loading: false, error: null,
    }))
    assert.ok(list.includes('保存') && !list.includes('Save'), 'an issue title equal to a UI key stays verbatim: ' + list)
    const chan = JSON.stringify(mod.ChannelList({
      channels: [{ number: 2, title: '#保存', updatedAt: '2026-12-19T21:12:00+08:00' }],
      selected: null, onSelect() {}, loading: false, error: null,
    }))
    assert.ok(chan.includes('保存') && !chan.includes('Save'), 'a channel name equal to a UI key stays verbatim: ' + chan)
  } finally {
    mod.setLangPref('zh')
  }
})
await t('ThreadList meta: rows stay title-only; author, comments and relative time sit in the hover title', () => {
  const threads = [
    { number: 12, title: '重设计消息行', author: 'octocat', comments: 3, updatedAt: '2026-12-19T21:12:00+08:00', state: 'open' },
    { number: 7, title: '另一个', author: 'mira', comments: 0, updatedAt: '2026-12-19T21:31:00+08:00', state: 'open', isPull: true },
  ]
  const nodes = (tree) => [tree, ...(tree?.children || []).flat(Infinity).flatMap(nodes)]
  const realNow = Date.now
  Date.now = () => Date.parse('2026-12-19T21:30:00+08:00')
  try {
    const tree = mod.ThreadList({ threads, selected: 12, onSelect() {}, loading: false, error: null })
    const buttons = nodes(tree).filter((n) => n?.type === 'button' && /rl-item/.test(String(n.props?.className || '')))
    const visible = JSON.stringify(buttons.map((b) => b.children))
    assert.ok(!visible.includes('条评论'), 'comment count is gone from the row')
    assert.ok(!visible.includes('@octocat') && !visible.includes('@mira'), 'author is no longer shown in list rows')
    assert.ok(!visible.includes('分钟前') && !visible.includes('刚刚'), 'relative time no longer crowds the title row')
    const hover = buttons.map((b) => String(b.props.title || ''))
    assert.ok(/重设计消息行[\s\S]*#12[\s\S]*@octocat[\s\S]*3 条评论[\s\S]*更新于 18 分钟前/.test(hover[0]), 'hover carries the full metadata: ' + hover[0])
    assert.ok(/更新于 刚刚/.test(hover[1]), 'a just-updated thread reads 刚刚 in the hover title')
  } finally {
    Date.now = realNow
  }
  // Bad/missing dates never crash the list.
  const missing = JSON.stringify(mod.ThreadList({ threads: [{ number: 1, title: 'x', author: 'a', comments: 1 }], selected: 0, onSelect() {}, loading: false, error: null }))
  assert.ok(!missing.includes('Invalid Date'), 'missing updatedAt renders no garbage')
})

await t('dayDividers: a pill sits before the first root of each new day, but never before the very first root', () => {
  const now = Date.parse(local(2026, 12, 19, 21, 30))
  const roots = [
    { id: 1, createdAt: local(2026, 12, 17, 10, 0) },
    { id: 2, createdAt: local(2026, 12, 17, 18, 0) },
    { id: 3, createdAt: local(2026, 12, 18, 9, 0) },
    { id: 4, createdAt: local(2026, 12, 19, 20, 0) },
    { id: 5, createdAt: local(2026, 12, 19, 21, 0) },
  ]
  assert.deepEqual(mod.dayDividers(roots, now), new Map([
    [2, '昨天'],
    [3, '今天'],
  ]))
})
await t('dayDividers: a single day of messages shows no pill at all', () => {
  const now = Date.parse(local(2026, 12, 19, 21, 30))
  assert.deepEqual(mod.dayDividers([{ id: 1, createdAt: local(2026, 12, 19, 8, 0) }, { id: 2, createdAt: local(2026, 12, 19, 9, 0) }], now), new Map())
  assert.deepEqual(mod.dayDividers([{ id: 1, createdAt: local(2026, 12, 18, 9, 0) }], now), new Map())
  assert.deepEqual(mod.dayDividers([{ id: 1, createdAt: local(2025, 3, 5, 9, 0) }], now), new Map())
})
await t('dayDividers: when the day does change, labels read 昨天 / 今天 / full date with weekday', () => {
  const now = Date.parse(local(2026, 12, 19, 21, 30))
  const two = [{ id: 1, createdAt: local(2026, 12, 18, 9, 0) }, { id: 2, createdAt: local(2026, 12, 19, 9, 0) }]
  assert.equal(mod.dayDividers(two, now).get(1), '今天')
  const old = [{ id: 1, createdAt: local(2025, 3, 5, 9, 0) }, { id: 2, createdAt: local(2026, 12, 19, 9, 0) }]
  assert.equal(mod.dayDividers(old, now).get(1), '今天')
})
await t('dayDividers: empty, missing and invalid dates never throw and never add a pill', () => {
  assert.deepEqual(mod.dayDividers([], 0), new Map())
  assert.deepEqual(mod.dayDividers([{ id: 1 }, { id: 2, createdAt: 'nope' }], 0), new Map())
})

// ---- repo status strip (pure) ---------------------------------------------

await t('repoStatus: following the project is the anchor — accent tone, project label', () => {
  const s = mod.repoStatus({ repo: 'x/y', repoSource: 'project', projectRepo: 'x/y' })
  assert.equal(s.tone, 'anchor')
  assert.equal(s.label, '当前项目')
  assert.equal(s.showBack, false)
})
await t('repoStatus: the configured default is an anchor too, but labelled default', () => {
  const s = mod.repoStatus({ repo: 'acme/chat', repoSource: 'default', projectRepo: '' })
  assert.equal(s.tone, 'anchor')
  assert.equal(s.label, '默认')
  assert.equal(s.showBack, false)
})
await t('repoStatus: a manual pick with a project to return to is a deviation — quiet tone, back action', () => {
  const s = mod.repoStatus({ repo: 'me/other', repoSource: 'manual', projectRepo: 'x/y' })
  assert.equal(s.tone, 'deviated')
  assert.equal(s.label, '已切换')
  assert.equal(s.showBack, true)
  assert.equal(s.backTo, 'x/y')
})
await t('repoStatus: in a non-git Session the configured default is the anchor to return to', () => {
  // Review P0: the default repo must be a return target, otherwise re-picking
  // it from the select lands on "已切换" with the anchor look unreachable.
  const s = mod.repoStatus({ repo: 'me/other', repoSource: 'manual', projectRepo: '', chatRepo: 'acme/chat' })
  assert.equal(s.tone, 'deviated')
  assert.equal(s.showBack, true)
  assert.equal(s.backTo, 'acme/chat')
  assert.equal(s.backLabel, '← 回到默认')
})
await t('repoStatus: the project wins over the default as the return target', () => {
  const s = mod.repoStatus({ repo: 'me/other', repoSource: 'manual', projectRepo: 'x/y', chatRepo: 'acme/chat' })
  assert.equal(s.backTo, 'x/y')
  assert.equal(s.backLabel, '← 回到当前项目')
})
await t('repoStatus: a manual pick with no project and no default is quiet and offers no dead back action', () => {
  const s = mod.repoStatus({ repo: 'me/other', repoSource: 'manual', projectRepo: '' })
  assert.equal(s.tone, 'deviated')
  assert.equal(s.showBack, false)
})
await t('repoStatus: expose which repo/source the back action restores so the picker can reuse it', () => {
  const s = mod.repoStatus({ repo: 'me/other', repoSource: 'manual', projectRepo: '', chatRepo: 'acme/chat' })
  assert.deepEqual(s.anchor, { repo: 'acme/chat', source: 'default' })
  const p = mod.repoStatus({ repo: 'me/other', repoSource: 'manual', projectRepo: 'x/y', chatRepo: 'acme/chat' })
  assert.deepEqual(p.anchor, { repo: 'x/y', source: 'project' })
  assert.equal(mod.repoStatus({ repo: 'me/other', repoSource: 'manual', projectRepo: '', chatRepo: '' }).anchor, null)
})
await t('repoStatus: an empty repo renders nothing', () => {
  assert.equal(mod.repoStatus({ repo: '', repoSource: '', projectRepo: 'x/y' }).tone, 'none')
})
await t('repoStatus: following the project while the Host has not answered yet is still the anchor', () => {
  // repoSource 'project' is only ever set with projectRepo, but the strip must
  // not crash or flip tone while facts are still arriving.
  const s = mod.repoStatus({ repo: 'x/y', repoSource: 'project', projectRepo: '' })
  assert.equal(s.tone, 'anchor')
  assert.equal(s.label, '当前项目')
})

// ---- shared repo state across the three tabs ---------------------------------

await t('repoStore: ChatPanel publishes repo facts; branches and members tabs receive them', () => {
  const seen = []
  const off = mod.repoStore.subscribe((s) => seen.push(s))
  mod.repoStore.set({ repo: 'a/b', repoSource: 'project', projectRepo: 'a/b', chatRepo: 'acme/chat' })
  off()
  assert.equal(seen.length, 1)
  assert.deepEqual(seen[0], { repo: 'a/b', repoSource: 'project', projectRepo: 'a/b', chatRepo: 'acme/chat' })
  assert.deepEqual(mod.repoStore.get(), { repo: 'a/b', repoSource: 'project', projectRepo: 'a/b', chatRepo: 'acme/chat' })
})
await t('repoStore: an unsubscribed listener is not called again', () => {
  let calls = 0
  const off = mod.repoStore.subscribe(() => { calls++ })
  mod.repoStore.set({ repo: 'c/d', repoSource: 'manual', projectRepo: 'a/b' })
  off()
  mod.repoStore.set({ repo: 'e/f', repoSource: 'manual', projectRepo: 'a/b' })
  assert.equal(calls, 1)
})
await t('repoStore: setting the same facts again does not notify (no refetch storm)', () => {
  let calls = 0
  const off = mod.repoStore.subscribe(() => { calls++ })
  const facts = { repo: 'g/h', repoSource: 'manual', projectRepo: 'a/b' }
  mod.repoStore.set(facts)
  mod.repoStore.set({ ...facts })
  off()
  assert.equal(calls, 1)
})
await t('repoStore: back() returns to the project when no chat panel is mounted', () => {
  let seen = null
  const off = mod.repoStore.subscribe((s) => { seen = s })
  mod.repoStore.set({ repo: 'me/other', repoSource: 'manual', projectRepo: 'x/y', chatRepo: '' })
  mod.repoStore.back()
  off()
  assert.deepEqual(seen, { repo: 'x/y', repoSource: 'project', projectRepo: 'x/y', chatRepo: '' })
})
await t('repoStore: back() falls back to the configured default in a non-git Session', () => {
  let seen = null
  const off = mod.repoStore.subscribe((s) => { seen = s })
  mod.repoStore.set({ repo: 'me/other', repoSource: 'manual', projectRepo: '', chatRepo: 'acme/chat' })
  mod.repoStore.back()
  off()
  assert.deepEqual(seen, { repo: 'acme/chat', repoSource: 'default', projectRepo: '', chatRepo: 'acme/chat' })
})
await t('repoStore: back() prefers the chat panel\'s registered handler', () => {
  let viaHandler = 0
  const offHandler = mod.repoStore.onBack(() => { viaHandler++ })
  mod.repoStore.back()
  offHandler()
  assert.equal(viaHandler, 1)
  // after unmount the store falls back to publishing directly
  const off = mod.repoStore.subscribe(() => {})
  mod.repoStore.set({ repo: 'me/other', repoSource: 'manual', projectRepo: 'x/y', chatRepo: '' })
  off()
  assert.equal(mod.repoStore.get().repoSource, 'manual')
  mod.repoStore.back()
  assert.equal(mod.repoStore.get().repoSource, 'project')
})

// ---- draft-a-reply prompt (pure) ---------------------------------------------

await t('repoStatus: the team is an anchor in its own right, not a deviation, with the way back to the project', () => {
  const s = mod.repoStatus({ repo: 'acme/team', repoSource: 'team', projectRepo: 'x/y', chatRepo: 'acme/team' })
  assert.equal(s.tone, 'anchor', 'team reads as an anchor, not 已切换')
  assert.equal(s.label, 'Space')
  assert.equal(s.showBack, true, 'offers the way back to the project')
  assert.equal(s.backTo, 'x/y')
  assert.match(s.backLabel, /回到当前项目/)
  // In a Session without a project, the team is simply the anchor — no back.
  const s2 = mod.repoStatus({ repo: 'acme/team', repoSource: 'team', projectRepo: '', chatRepo: 'acme/team' })
  assert.equal(s2.tone, 'anchor'); assert.equal(s2.showBack, false)
})

await t('isChannelUnread: unread when never read or updated after the last read; no updatedAt = read', () => {
  const upd = '2026-12-19T10:00:00Z'
  assert.equal(mod.isChannelUnread({ number: 1, updatedAt: upd }, 'r#1', {}), true, 'never read → unread')
  assert.equal(mod.isChannelUnread({ number: 1, updatedAt: upd }, 'r#1', { 'r#1': Date.parse(upd) }), false, 'read exactly at updatedAt → read')
  assert.equal(mod.isChannelUnread({ number: 1, updatedAt: upd }, 'r#1', { 'r#1': Date.parse(upd) - 1 }), true, 'updated after last read → unread')
  assert.equal(mod.isChannelUnread({ number: 1, updatedAt: '' }, 'r#1', {}), false, 'no updatedAt → never unread')
})
await t('teamUnreadCount: counts unread team channels by their repo-scoped key', () => {
  const upd = '2026-12-19T10:00:00Z'
  const list = [{ number: 1, updatedAt: upd }, { number: 2, updatedAt: upd }, { number: 3, updatedAt: '' }]
  assert.equal(mod.teamUnreadCount(list, 'acme/chat', { 'github:acme/chat#1': Date.parse(upd) }), 1, 'only #2 is unread; #3 has no updatedAt')
  assert.equal(mod.teamUnreadCount(list, 'acme/chat', {}), 2)
  assert.equal(mod.teamUnreadCount([], 'acme/chat', {}), 0)
})

await t('isChannelUnread: a verdict settles a row bumped by the viewer\'s own comment; a newer bump falls back to unread', () => {
  const upd = '2026-12-24T00:36:20+08:00'
  const at = Date.parse(upd)
  const read = { 'github:acme/chat#1': at - 60000 }
  assert.equal(mod.isChannelUnread({ number: 1, updatedAt: upd }, 'github:acme/chat#1', read, { 'github:acme/chat#1': { at, unread: false } }), false, 'own comment after the read → read')
  assert.equal(mod.isChannelUnread({ number: 1, updatedAt: upd }, 'github:acme/chat#1', read, { 'github:acme/chat#1': { at, unread: true } }), true, 'someone else wrote → unread')
  assert.equal(mod.isChannelUnread({ number: 1, updatedAt: upd }, 'github:acme/chat#1', read, { 'github:acme/chat#1': { at: at - 1000, unread: false } }), true, 'a verdict for an older updatedAt does not settle a newer bump')
  assert.equal(mod.isChannelUnread({ number: 1, updatedAt: upd }, 'github:acme/chat#1', {}, { 'github:acme/chat#1': { at, unread: false } }), true, 'never read stays unread')
})

await t('unreadVerdictFromDetail: only another person\'s comment after seenAt makes a read thread unread', () => {
  const seenAt = Date.parse('2026-12-24T00:35:00+08:00')
  const updatedAt = '2026-12-24T00:36:20+08:00'
  const own = { author: 'whbpt', createdAt: '2026-12-24T00:36:20+08:00' }
  const other = { author: 'yintingchen', createdAt: '2026-12-24T00:33:07+08:00' }
  // `/thread` answers { thread, comments }; `relay_read` in the Codex panel is flat.
  assert.deepEqual(mod.unreadVerdictFromDetail({ thread: { updatedAt }, comments: [other, own] }, { seenAt, updatedAt, logins: ['whbpt'] }), { unread: false }, 'the only newer comment is the viewer\'s own (agent reply) → read')
  const newer = { author: 'yintingchen', createdAt: '2026-12-24T00:38:00+08:00' }
  assert.deepEqual(mod.unreadVerdictFromDetail({ thread: { updatedAt: newer.createdAt }, comments: [other, own, newer] }, { seenAt, updatedAt: newer.createdAt, logins: ['whbpt'] }), { unread: true }, 'someone else commented after the read')
  assert.deepEqual(mod.unreadVerdictFromDetail({ thread: { updatedAt: '2026-12-24T00:40:00+08:00' }, comments: [other, own] }, { seenAt, updatedAt: '2026-12-24T00:40:00+08:00', logins: ['whbpt'] }), { unread: false }, 'an edit or label bump with no newer comment is not unread')
  assert.deepEqual(mod.unreadVerdictFromDetail({ thread: { updatedAt }, comments: [{ author: 'WHBPT', createdAt: own.createdAt }] }, { seenAt, updatedAt, logins: ['whbpt', 'another-account'] }), { unread: false }, 'login match ignores case and accepts any of the viewer\'s accounts')
  assert.deepEqual(mod.unreadVerdictFromDetail({ updatedAt, comments: [own] }, { seenAt, updatedAt, logins: ['whbpt'] }), { unread: false }, 'a flat thread read (relay_read shape) reads the same')
  assert.equal(mod.unreadVerdictFromDetail({ thread: { updatedAt: '2026-12-24T00:33:07+08:00' }, comments: [other] }, { seenAt, updatedAt, logins: ['whbpt'] }), null, 'a thread read older than the row cannot answer yet')
  assert.equal(mod.unreadVerdictFromDetail({ thread: { updatedAt }, comments: [own] }, { seenAt, updatedAt, logins: [] }), null, 'no login → cannot tell own from others')
})

await t('shouldGroup: roots need the same author within 5 minutes; replies in one thread group by author regardless of time', () => {
  const a = { author: 'me', createdAt: '2026-12-20T10:00:00Z' }
  assert.equal(mod.shouldGroup(a, { author: 'me', createdAt: '2026-12-20T10:04:00Z' }, { depth: 0 }), true)
  assert.equal(mod.shouldGroup(a, { author: 'me', createdAt: '2026-12-20T10:07:00Z' }, { depth: 0 }), false, 'root: 7 minutes apart stays separate')
  assert.equal(mod.shouldGroup(a, { author: 'you', createdAt: '2026-12-20T10:01:00Z' }, { depth: 0 }), false, 'another author never groups')
  assert.equal(mod.shouldGroup(a, { author: 'me', createdAt: '2026-12-20T10:37:00Z' }, { depth: 1 }), true, 'reply in a thread: same author groups however long later')
  assert.equal(mod.shouldGroup(a, { author: 'me', agent: true, createdAt: '2026-12-20T10:01:00Z' }, { depth: 0 }), false, 'the Agent posts from the same account but is a different speaker')
  assert.equal(mod.shouldGroup({ ...a, agent: true }, { author: 'me', agent: true, createdAt: '2026-12-20T10:37:00Z' }, { depth: 1 }), true, 'an Agent reply in the thread groups with the previous Agent reply, no matter the gap')
  assert.equal(mod.shouldGroup(a, { author: 'me', createdAt: '2026-12-20T10:01:00Z' }, { depth: 0 }), true)
  assert.equal(mod.shouldGroup(null, a, { depth: 1 }), false)
})
await t('agentLabel: every Agent is named after its owner — including my own', () => {
  assert.equal(mod.agentLabel('whbpt', 'whbpt'), 'whbpt 的 Agent')
  assert.equal(mod.agentLabel('mira', 'whbpt'), 'mira 的 Agent')
  assert.equal(mod.agentLabel('mira', ''), 'mira 的 Agent')
  assert.equal(mod.agentLabel('', 'whbpt'), 'Agent')
})

await t('chooseRepo: a team pick is a deliberate choice that outranks project and default, and sticks', () => {
  // Clicking a team channel is "take me to the team repo"; it must win over
  // the project anchor for that Session and survive re-renders, but the
  // anchor itself is unchanged so "back" still returns to the project.
  const r = mod.chooseRepo({ chatRepo: 'acme/team', repos: ['a/b'], projectRepo: 'x/y', manual: '', team: true, hasSession: true })
  assert.deepEqual(r, { repo: 'acme/team', source: 'team' })
  // Without a team pick nothing changes: project still wins over chatRepo.
  assert.deepEqual(mod.chooseRepo({ chatRepo: 'acme/team', repos: [], projectRepo: 'x/y', manual: '', team: false, hasSession: true }), { repo: 'x/y', source: 'project' })
  // A manual pick still outranks the team flag (user typed a repo).
  assert.deepEqual(mod.chooseRepo({ chatRepo: 'acme/team', repos: [], projectRepo: 'x/y', manual: 'me/picked', team: true, hasSession: true }), { repo: 'me/picked', source: 'manual' })
  // team without chatRepo is a no-op, never a blank repo.
  assert.deepEqual(mod.chooseRepo({ chatRepo: '', repos: [], projectRepo: 'x/y', manual: '', team: true, hasSession: true }), { repo: 'x/y', source: 'project' })
})

await t('effects dispose cleanly', () => {
  const c = makeClientCtx()
  const listeners = new Set()
  globalThis.Notification = class { static permission = 'default' }
  window.addEventListener = (name, fn) => { if (name === 'relay-alerts') listeners.add(fn) }
  window.removeEventListener = (_, fn) => listeners.delete(fn)
  try {
    mod.apply(c.ctx)
    assert.equal(listeners.size, 1)
  } finally {
    for (const d of c.effects) if (typeof d === 'function') d()
    delete globalThis.Notification
    delete window.addEventListener
    delete window.removeEventListener
  }
  assert.equal(listeners.size, 0)
})

console.log(`client module: ${passed} passed${process.exitCode ? ' (with failures)' : ''}`)
await t('migrateStoragePrefix: moves the former dsh-github-chat/ keys to dsh-relay/ once, then drops the old ones', () => {
  const store = {
    'dsh-github-chat/pinned': '["a#1"]',
    'dsh-github-chat/archived': '["b#2"]',
    'dsh-github-chat/read': '{"a#1":1}',
    'dsh-github-chat:last:o/r': '{"mode":"channels","number":3}',
    'unrelated/key': 'keep',
  }
  const prev = globalThis.localStorage
  globalThis.localStorage = {
    get length() { return Object.keys(store).length },
    key: (i) => Object.keys(store)[i] ?? null,
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v) },
    removeItem: (k) => { delete store[k] },
  }
  try {
    mod.migrateStoragePrefix()
    assert.deepEqual(store, {
      'dsh-relay/pinned': '["a#1"]',
      'dsh-relay/archived': '["b#2"]',
      'dsh-relay/read': '{"a#1":1}',
      'dsh-relay:last:o/r': '{"mode":"channels","number":3}',
      'unrelated/key': 'keep',
    })
    // Idempotent: a second run finds nothing to move and changes nothing.
    mod.migrateStoragePrefix()
    assert.equal(store['dsh-relay/pinned'], '["a#1"]')
    assert.equal(Object.keys(store).some((k) => k.startsWith('dsh-github-chat/')), false)
  } finally {
    if (prev === undefined) delete globalThis.localStorage
    else globalThis.localStorage = prev
  }
})
await t('migrateStoragePrefix: a value already under the new key wins over the stale old one', () => {
  const store = { 'dsh-github-chat/pinned': '["old#1"]', 'dsh-relay/pinned': '["new#1"]' }
  const prev = globalThis.localStorage
  globalThis.localStorage = {
    get length() { return Object.keys(store).length },
    key: (i) => Object.keys(store)[i] ?? null,
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v) },
    removeItem: (k) => { delete store[k] },
  }
  try {
    mod.migrateStoragePrefix()
    assert.equal(store['dsh-relay/pinned'], '["new#1"]')
    assert.equal('dsh-github-chat/pinned' in store, false, 'old key still dropped')
  } finally {
    if (prev === undefined) delete globalThis.localStorage
    else globalThis.localStorage = prev
  }
})

console.log(`client module: ${passed} passed${process.exitCode ? ' (with failures)' : ''}`)
