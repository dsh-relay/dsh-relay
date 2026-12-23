import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { MemoryStore, scopeKey } from '../lib/memory-store.js'
import {
  MEMORY_SYNC_SLOTS, MEMORY_SYNC_VERSION, MemorySync,
  extractProjectMemory, parseMarkdownDoc,
} from '../lib/memory-sync.js'

let passed = 0
const t = async (m, fn) => { try { await fn(); passed++; console.log('  ok  ', m) } catch (e) { console.error('  FAIL', m, '\n', e); process.exitCode = 1 } }
const tmpDir = (prefix = 'rl-memsync-') => mkdtemp(join(tmpdir(), prefix))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const writeTree = async (root, files) => {
  for (const [rel, text] of Object.entries(files)) {
    const full = join(root, rel)
    await mkdir(dirname(full), { recursive: true })
    await writeFile(full, text)
  }
}

const DESIGN = `---
name: demo-design
description: 清爽的工作台设计语言
---

# Demo Design

POV：像一张工作台，把当前任务摆在最上面，其余收进侧栏。

- 留白大，层级靠字重
- 蓝色只给主操作

## 色彩 Tokens

| Token | Value | Use |
| --- | --- | --- |
| Primary | #1E22AA | 主操作 |
| Neutral | #F5F6F8 | 背景 |

### Primary

主按钮与链接用标准蓝。

## 字体 Typography

- 标题用 Poppins
- 正文用系统无衬线

## 布局 Layout

- 12 列网格，卡片间距 12px

## 圆角 Radius

- 卡片 10px

## 禁忌 Don't

- 不用渐变按钮
- 不用纯黑文字

## 阴影 Elevation

- 浮层用一级阴影

## 动效 Motion

- 过渡 120ms

## 图标 Imagery

- 线性图标 16px

## 可访问性 Accessibility

- 焦点环 2px

## 兼容 assistant workspace

旧说明，不该被采用。
`

const PRODUCT = `# Demo Product

## Purpose 目的

- 帮两个人接上同一件事。

## Direction 方向

- codex-first，单仓库。

## Users 用户

- 各自带着 Agent 的协作者。

## Boundaries 边界

- 不代发评论。

## Positioning 定位

- 仓库里的协作层。

## Principles 原则

- 人签字。

## Handoff 交接

- 交接写清验收条件。

## 什么算成了

- 新人能接着做。

## Operating 场景

- 异步协作。

## Features 功能

- 频道、请求、记忆。
`

const AGENTS = `# Agents

## What this repository is

dsh-relay 是一个双宿主仓库：DSH 插件在根目录，Codex 插件在 plugins/relay。

## Conventions 约定

- DCO：每次提交加 \`-s\`
- 中文优先，具体到句子

## Run tests 测试

\`\`\`bash
node --test test/*.test.mjs
npm --prefix plugins/relay test
\`\`\`

## Where things live 目录结构

- lib/ 放共享模块

## Read first

- 先读 README.md（这一节不进入约定）
`

const CONTRIBUTING = `# Contributing

## 开发与测试

| 命令 | 说明 |
| --- | --- |
| \`npm test\` | 跑测试 |
| \`go test ./...\` | Go 测试 |

## 开发约定

- 先开 issue。
`

const README = `# Demo

## 简介

Demo 把 issue 当频道，两个人各带一个 Agent 接着做。

## 代码结构

\`\`\`
lib/        shared modules
index.js    DSH entry
client.js   DSH panel
plugins/    Codex plugin
\`\`\`

## 开发与测试

- 运行 node --test test/*.test.mjs

## Usage

\`\`\`bash
node index.js
codex plugin add relay@personal
npm --prefix plugins/relay test
\`\`\`
`

const FULL_TREE = {
  'DESIGN.md': DESIGN,
  'BRAND.md': '# Brand\n\n## Logo\n\n- 标志用单色\n',
  'PRODUCT.md': PRODUCT,
  'AGENTS.md': AGENTS,
  'CONTRIBUTING.md': CONTRIBUTING,
  'DECISIONS.md': '# Decisions\n\n## 方向\n\n一句话：先做本地记忆。\n\n## 已经落地\n\n- 四槽位记忆。\n',
  'README.md': README,
  'docs/design-tokens.md': '# Tokens\n\n## Palette\n\n- 主色 #1E22AA\n',
  'docs/requirements-notes.md': '# Notes\n\n## Direction 方向\n\n- 本地优先。\n',
  'docs/architecture.md': '# 架构\n\n## 一句话\n\n本地状态放在 ~/.dsh/relay。\n\n## 已经落地\n\n- 单仓库双宿主。\n',
  'docs/CI.md': '# CI\n\n## 跑什么\n\n| 检查 | 命令 |\n| --- | --- |\n| 单测 | npm test |\n| 构建 | go build ./... |\n',
  'docs/adr/0001-local-memory.md': '# ADR 0001\n\n- 决定：记忆只放本机。\n',
  'package.json': JSON.stringify({ engines: { node: '>=20' }, scripts: { test: 'node --test test/*.test.mjs', lint: 'eslint .', validate: 'node scripts/validate.mjs' } }),
  'backend-go/go.mod': 'module demo\n\ngo 1.27\n',
}

console.log('memory sync')

await t('parseMarkdownDoc reads frontmatter, heading paths, leaves, tables, code fences and prose', () => {
  const doc = parseMarkdownDoc('---\r\nname: demo\r\ndescription: "带引号的说明"\r\n---\r\n# Title\r\n\r\nOpening paragraph.\r\n\r\n- item one\r\n  continued\r\n- item two\r\n\r\n## Tokens\r\n\r\n| A | B |\r\n| --- | --- |\r\n| 1 | 2 |\r\n\r\n```bash\r\necho hi\r\n```\r\n\r\n### Primary\r\n\r\nChild text.\r\n')
  assert.equal(doc.front.name, 'demo')
  assert.equal(doc.front.description, '带引号的说明')
  assert.equal(doc.title, 'Title')
  const tokens = doc.sections.find((s) => s.heading === 'Tokens')
  assert.equal(tokens.leaf, false, 'a parent section with children is not a leaf')
  assert.equal(tokens.tables[0].rows[0].join(' '), '1 2')
  const primary = doc.sections.find((s) => s.heading === 'Primary')
  assert.equal(primary.leaf, true)
  assert.deepEqual(primary.path, ['Title', 'Tokens', 'Primary'])
  assert.match(primary.pathText, /Tokens Primary/)
  const listBlock = doc.sections.find((s) => s.heading === 'Title')
  assert.ok(listBlock.items.some((item) => item.text === 'item one continued'))
  const fenced = doc.sections.find((s) => s.heading === 'Tokens')
  assert.equal(fenced.code[0].lang, 'bash')
  assert.match(fenced.code[0].text, /echo hi/)

  const long = parseMarkdownDoc('# T\n\n' + '这是一个很长的句子。'.repeat(40) + '\n\n<!-- hidden -->\n\n---\n')
  const items = long.sections.find((s) => s.heading === 'T').items
  assert.ok(items.length > 1, 'a long paragraph is split into sentence-sized items')
  assert.ok(items.every((item) => item.text.length <= 280))
  assert.equal(parseMarkdownDoc('').sections.length, 1)
})

await t('extractProjectMemory returns empty for missing or doc-less directories', async () => {
  const root = await tmpDir()
  try {
    assert.deepEqual(await extractProjectMemory(''), { fingerprint: '', sources: [], slots: {} })
    assert.deepEqual(await extractProjectMemory(join(root, 'nope')), { fingerprint: '', sources: [], slots: {} })
    const file = join(root, 'plain.txt')
    await writeFile(file, 'hello')
    assert.deepEqual(await extractProjectMemory(file), { fingerprint: '', sources: [], slots: {} })
    await writeFile(join(root, 'notes.md'), '# just notes')
    assert.deepEqual(await extractProjectMemory(root), { fingerprint: '', sources: [], slots: {} })
  } finally { await rm(root, { recursive: true, force: true }) }
})

await t('extractProjectMemory fills all four slots from a full project tree and is deterministic', async () => {
  const root = await tmpDir()
  try {
    await writeTree(root, FULL_TREE)
    const first = await extractProjectMemory(root)
    assert.deepEqual(Object.keys(first.slots).sort(), [...MEMORY_SYNC_SLOTS].sort())
    assert.ok(first.sources.includes('DESIGN.md'))
    assert.ok(first.sources.includes('PRODUCT.md'))
    assert.ok(first.sources.includes('AGENTS.md'))
    assert.ok(first.sources.includes('README.md'))
    assert.ok(first.sources.includes('docs/adr/0001-local-memory.md'))
    assert.equal(first.slots.design_style.includes('清爽的工作台设计语言'), true, 'frontmatter description leads the design slot')
    assert.equal(first.slots.design_style.includes('Poppins'), true)
    assert.equal(first.slots.design_style.includes('#1E22AA'), true)
    assert.equal(first.slots.design_style.includes('色彩 Tokens / Primary'), true, 'a colour leaf keeps its parent label')
    assert.equal(first.slots.design_style.includes('旧说明'), false, 'compat sections are skipped')
    assert.equal(first.slots.requirements.includes('帮两个人接上同一件事'), true)
    assert.equal(first.slots.requirements.includes('codex-first'), true)
    assert.equal(first.slots.conventions.includes('DCO'), true)
    assert.equal(first.slots.conventions.includes('node --test test/*.test.mjs'), true)
    assert.equal(first.slots.conventions.includes('先读 README.md'), false, 'read-first sections are not conventions')
    assert.equal(first.slots.conventions.includes('Go 1.27'), true)
    assert.equal(first.slots.conventions.includes('node >=20'), true)
    assert.equal(first.slots.decisions.includes('0001-local-memory'), true)
    assert.equal(first.slots.decisions.includes('本地状态放在 ~/.dsh/relay'), true)
    for (const slot of MEMORY_SYNC_SLOTS) assert.ok(first.slots[slot].length <= 1100, `${slot} respects its budget`)
    const second = await extractProjectMemory(root)
    assert.deepEqual(second, first)
  } finally { await rm(root, { recursive: true, force: true }) }
})

await t('extractProjectMemory falls back to README and brand docs, caps extras, and skips oversized files', async () => {
  const root = await tmpDir()
  try {
    await writeTree(root, {
      'README.md': README,
      'BRAND.md': '# Brand\n\n## 颜色 Tokens\n\n- Primary #1E22AA\n',
      'docs/brand-guide.md': '# Brand Guide\n\n## Palette\n\n- 辅助色灰蓝\n',
      'docs/a-design.md': '# A\n\n## Palette\n\n- 主色红\n',
      'docs/architecture.md': '# 架构\n\n## 一句话\n\n读本地文档就够。\n',
      'docs/design-1.md': '# 1\n\n## Palette\n\n- a\n',
      'docs/design-2.md': '# 2\n\n## Palette\n\n- b\n',
      'docs/design-3.md': '# 3\n\n## Palette\n\n- c\n',
      'docs/unrelated.md': '# Unrelated\n\n- nothing\n',
      'package.json': '{not json',
    })
    const extracted = await extractProjectMemory(root)
    assert.equal(extracted.sources[0], 'BRAND.md')
    const docFiles = extracted.sources.filter((file) => file.startsWith('docs/')).map((file) => file.toLowerCase())
    assert.ok(docFiles.length <= 6, `brand primary plus at most five docs/ extras, got ${docFiles.length}`)
    assert.equal(docFiles.includes('docs/unrelated.md'), false)
    assert.equal(new Set(docFiles).size, docFiles.length, 'no file is loaded twice through a case variant')
    assert.ok(extracted.slots.design_style.includes('单色') || extracted.slots.design_style.includes('#1E22AA'))
    assert.equal(Object.prototype.hasOwnProperty.call(extracted.slots, 'requirements'), true, 'README feeds requirements when PRODUCT.md is absent')
    assert.equal(Object.prototype.hasOwnProperty.call(extracted.slots, 'conventions'), true, 'README code block feeds conventions')
    assert.match(extracted.slots.conventions, /代码结构|node --test/)
    assert.equal(extracted.slots.decisions.includes('读本地文档就够'), true)

    const big = await tmpDir()
    try {
      await writeTree(big, {
        'README.md': README,
        'docs/architecture.md': '# Big\n\n' + '决策说明。'.repeat(12000),
      })
      const capped = await extractProjectMemory(big)
      assert.equal(capped.sources.includes('docs/architecture.md'), false, 'a docs extra over 30KB is skipped')
      const huge = join(big, 'design')
      await mkdir(huge)
      await writeFile(join(huge, 'DESIGN.md'), '# Huge\n\n' + 'x'.repeat(200_001))
      assert.equal((await extractProjectMemory(huge)).sources.includes('DESIGN.md'), false, 'a primary doc over 200KB is skipped')
    } finally { await rm(big, { recursive: true, force: true }) }
  } finally { await rm(root, { recursive: true, force: true }) }
})

const makeStore = async (dir, name = 'memory.json') => {
  const store = new MemoryStore({ file: join(dir, name), mirrorDir: join(dir, 'mirror') })
  await store.load()
  return store
}
const makeSync = (dir, store, now = () => 1_700_000_000_000) => new MemorySync({
  store,
  stateFile: join(dir, 'memory-sync.json'),
  now,
})

await t('syncRepo writes all four slots as auto, leaves a revision trail, and skips unchanged documents', async () => {
  const root = await tmpDir()
  const state = await tmpDir('rl-memsync-state-')
  try {
    await writeTree(root, FULL_TREE)
    const store = await makeStore(state)
    const sync = makeSync(state, store)
    const key = scopeKey({ scope: 'workspace', repo: 'acme/demo' })
    assert.equal(sync.info(key).status, 'idle')

    const first = await sync.syncRepo({ key, repo: 'acme/demo', path: root })
    assert.equal(first.status, 'synced')
    assert.deepEqual(first.wrote.sort(), [...MEMORY_SYNC_SLOTS].sort())
    assert.deepEqual(first.kept, [])
    for (const slot of MEMORY_SYNC_SLOTS) {
      const rec = store.getSlot(key, slot)
      assert.equal(rec.updatedBy, 'auto')
      assert.ok(rec.content.length > 20)
    }
    assert.equal(sync.info(key).status, 'synced')
    assert.equal(sync.info(key).sources.includes('DESIGN.md'), true)
    assert.equal(sync.snapshot().version, MEMORY_SYNC_VERSION)
    const updatedAt = store.getSlot(key, 'design_style').updatedAt

    const disk = JSON.parse(await readFile(join(state, 'memory-sync.json'), 'utf8'))
    assert.equal(disk.repos[key].status, 'synced')
    const stateMtime = (await stat(join(state, 'memory-sync.json'))).mtimeMs

    const second = await sync.syncRepo({ key, repo: 'acme/demo', path: root })
    assert.equal(second.status, 'unchanged')
    assert.deepEqual(second.wrote, [])
    assert.equal(store.getSlot(key, 'design_style').updatedAt, updatedAt, 'unchanged documents do not touch memory')
    assert.equal((await stat(join(state, 'memory-sync.json'))).mtimeMs, stateMtime, 'unchanged documents do not rewrite state')

    const forced = await sync.syncRepo({ key, repo: 'acme/demo', path: root, force: true })
    assert.equal(forced.status, 'synced')
    assert.deepEqual(forced.wrote, [], 'force re-reads even when the state fingerprint matches, but identical text is not rewritten')
    assert.equal(forced.fingerprint, first.fingerprint)

    const missing = await sync.syncRepo({ key: 'workspace:github:acme/ghost', repo: 'acme/ghost', path: '' })
    assert.equal(missing.status, 'no-path')
    assert.equal(sync.info('workspace:github:acme/ghost').status, 'no-path')

    await mkdir(join(root, 'empty'))
    const noDocs = await sync.syncRepo({ key: 'workspace:github:acme/empty', repo: 'acme/empty', path: join(root, 'empty') })
    assert.equal(noDocs.status, 'no-docs')
    assert.equal(sync.info('workspace:github:acme/empty').status, 'no-docs')
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(state, { recursive: true, force: true })
  }
})

await t('changed documents refresh auto and agent slots, keep human-written slots, and stay out of the way of manual edits', async () => {
  const root = await tmpDir()
  const state = await tmpDir('rl-memsync-state-')
  try {
    await writeTree(root, FULL_TREE)
    const store = await makeStore(state)
    const sync = makeSync(state, store)
    const key = scopeKey({ scope: 'workspace', repo: 'acme/demo' })
    await sync.syncRepo({ key, repo: 'acme/demo', path: root })

    await store.write({ key, slot: 'requirements', content: '我自己写的需求', by: 'human' })
    await store.write({ key, slot: 'conventions', content: 'Agent 旧约定', by: 'agent' })
    await writeFile(join(root, 'PRODUCT.md'), PRODUCT.replace('帮两个人接上同一件事', '帮三个人接上同一件事'))
    await writeFile(join(root, 'AGENTS.md'), AGENTS.replace('DCO：每次提交加 `-s`', 'DCO：每次提交加 `-s`，并写清理由'))

    const updated = await sync.syncRepo({ key, repo: 'acme/demo', path: root })
    assert.equal(updated.status, 'partial')
    assert.deepEqual(updated.kept, ['requirements'])
    assert.equal(store.getSlot(key, 'requirements').content, '我自己写的需求')
    assert.equal(store.getSlot(key, 'requirements').updatedBy, 'human')
    assert.match(store.getSlot(key, 'conventions').content, /并写清理由/, 'an agent-written slot refreshes')
    assert.equal(store.getSlot(key, 'conventions').updatedBy, 'auto')
    assert.match(store.getSlot(key, 'conventions').content, /DCO/)
    assert.equal(store.getSlot(key, 'conventions').revisions.at(-1).content, 'Agent 旧约定', 'the replaced agent slot lands in revision history')
    assert.equal(store.getSlot(key, 'conventions').revisions.at(-1).by, 'agent')
    assert.deepEqual(sync.info(key).manual, ['requirements'])
    assert.equal(sync.info(key).status, 'partial')

    await store.write({ key, slot: 'requirements', content: '我自己写的需求 v2', by: 'human' })
    const afterManualEdit = await sync.syncRepo({ key, repo: 'acme/demo', path: root })
    assert.ok(['unchanged', 'partial'].includes(afterManualEdit.status))
    assert.equal(store.getSlot(key, 'requirements').content, '我自己写的需求 v2')
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(state, { recursive: true, force: true })
  }
})

await t('a write racing with a human edit is kept instead of overwritten', async () => {
  const root = await tmpDir()
  const state = await tmpDir('rl-memsync-state-')
  try {
    await writeTree(root, FULL_TREE)
    const store = await makeStore(state)
    const sync = makeSync(state, store)
    const key = scopeKey({ scope: 'workspace', repo: 'acme/demo' })
    await sync.syncRepo({ key, repo: 'acme/demo', path: root })
    // First sync stores design_style with updatedAt = 1_700_000_000_000. Change
    // the clock so the new content differs and then make the write race: the
    // real store is reloaded through a proxy that writes as the human first.
    await writeFile(join(root, 'DESIGN.md'), DESIGN.replace('Poppins', 'Source Han Sans'))
    let raced = false
    const proxy = {
      reload: () => store.reload(),
      getSlot: (k, slot) => {
        if (!raced && k === key && slot === 'design_style') {
          raced = true
          // The human saves while sync is about to write: same baseUpdatedAt
          // the sync read, so the store rejects with "changed since".
          store.write({ key, slot, content: '人写的设计', by: 'human' }).catch(() => {})
        }
        return store.getSlot(k, slot)
      },
      write: (args) => store.write(args).catch(async (error) => {
        await store.reload()
        const fresh = store.getSlot(args.key, args.slot)
        if (fresh && fresh.content.trim() === args.content.trim()) return fresh
        throw error
      }),
    }
    const racing = new MemorySync({ store: proxy, stateFile: join(state, 'memory-sync.json'), now: () => 1_700_000_100_000 })
    const result = await racing.syncRepo({ key, repo: 'acme/demo', path: root, force: true })
    assert.equal(raced, true)
    assert.ok(result.kept.includes('design_style') || store.getSlot(key, 'design_style').updatedBy === 'human')
    assert.equal(store.getSlot(key, 'design_style').content === '人写的设计' || result.kept.includes('design_style'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(state, { recursive: true, force: true })
  }
})

await t('two MemorySync instances sharing one state file both finish with the same result', async () => {
  const root = await tmpDir()
  const state = await tmpDir('rl-memsync-state-')
  try {
    await writeTree(root, FULL_TREE)
    const key = scopeKey({ scope: 'workspace', repo: 'acme/demo' })
    const storeA = await makeStore(state)
    const storeB = await makeStore(state)
    const syncA = new MemorySync({ store: storeA, stateFile: join(state, 'memory-sync.json'), now: () => 1_700_000_000_000 })
    const syncB = new MemorySync({ store: storeB, stateFile: join(state, 'memory-sync.json'), now: () => 1_700_000_000_100 })
    const [a, b] = await Promise.all([
      syncA.syncRepo({ key, repo: 'acme/demo', path: root }),
      syncB.syncRepo({ key, repo: 'acme/demo', path: root }),
    ])
    assert.equal(a.status, 'synced')
    assert.ok(['synced', 'unchanged'].includes(b.status), `second writer sees the first one's result, got ${b.status}`)
    assert.deepEqual(syncA.info(key).sources, syncB.info(key).sources)
    const disk = JSON.parse(await readFile(join(state, 'memory-sync.json'), 'utf8'))
    assert.equal(disk.repos[key].status, 'synced')
    const fresh = await makeStore(state)
    for (const slot of MEMORY_SYNC_SLOTS) assert.equal(fresh.getSlot(key, slot).updatedBy, 'auto')
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(state, { recursive: true, force: true })
  }
})

await t('a stale lock is reclaimed, a fresh lock reports busy, and write errors are recorded then cleared', async () => {
  const root = await tmpDir()
  const state = await tmpDir('rl-memsync-state-')
  try {
    await writeTree(root, FULL_TREE)
    const key = scopeKey({ scope: 'workspace', repo: 'acme/demo' })
    const store = await makeStore(state)
    const sync = makeSync(state, store)

    const lock = join(state, 'memory-sync.json.lock')
    await mkdir(lock)
    const old = new Date(Date.now() - 60_000)
    await utimes(lock, old, old)
    const reclaimed = await sync.syncRepo({ key, repo: 'acme/demo', path: root })
    assert.equal(reclaimed.status, 'synced', 'a stale lock is removed and the sync proceeds')

    await mkdir(lock)
    const busy = await sync.syncRepo({ key, repo: 'acme/demo', path: root, force: true })
    assert.equal(busy.status, 'busy')
    assert.match(busy.error, /timed out/)
    await rm(lock, { recursive: true, force: true })

    const failing = new MemorySync({
      store: {
        getSlot: (k, slot) => store.getSlot(k, slot),
        write: async () => { throw new Error('disk full') },
      },
      stateFile: join(state, 'memory-sync.json'),
      now: () => 1_700_000_200_000,
    })
    await writeFile(join(root, 'DESIGN.md'), DESIGN.replace('Poppins', 'Other Sans'))
    const failed = await failing.syncRepo({ key, repo: 'acme/demo', path: root, force: true })
    assert.equal(failed.status, 'error')
    assert.match(failed.error, /disk full/)
    assert.equal(failing.info(key).status, 'error')
    assert.match(failing.info(key).error, /disk full/)
    const recovered = await sync.syncRepo({ key, repo: 'acme/demo', path: root, force: true })
    assert.equal(recovered.status, 'synced')
    assert.equal(sync.info(key).error, '')
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(state, { recursive: true, force: true })
  }
})

await t('corrupt sync state falls back to a clean state and markMissing never discards a good row', async () => {
  const state = await tmpDir('rl-memsync-state-')
  try {
    const store = await makeStore(state)
    await writeFile(join(state, 'memory-sync.json'), '{not json')
    const sync = makeSync(state, store)
    await sync.load()
    assert.deepEqual(sync.snapshot().repos, {})
    assert.equal(sync.info('workspace:github:acme/demo').status, 'idle')

    await writeFile(join(state, 'memory-sync.json'), JSON.stringify({ version: 999, repos: { a: {} } }))
    await sync.load()
    assert.deepEqual(sync.snapshot().repos, {})
    await writeFile(join(state, 'memory-sync.json'), JSON.stringify({ version: 1, repos: [] }))
    await sync.load()
    assert.deepEqual(sync.snapshot().repos, {})

    sync.markMissing('workspace:github:acme/demo', 'acme/demo')
    assert.equal(sync.info('workspace:github:acme/demo').status, 'no-path')
    assert.equal(sync.markMissing('', 'x'), undefined)
  } finally { await rm(state, { recursive: true, force: true }) }
})

await t('README, CONTRIBUTING, BRAND and package scripts feed the slots they belong to', async () => {
  const root = await tmpDir()
  try {
    await writeTree(root, {
      'README.md': README + '\n## Codex 插件\n\nCodex 版运行在 MCP 进程里。\n',
      'CONTRIBUTING.md': CONTRIBUTING,
      'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    })
    const readmeOnly = await extractProjectMemory(root)
    assert.equal(readmeOnly.slots.requirements.includes('issue 当频道'), true)
    assert.equal(readmeOnly.slots.conventions.includes('代码结构'), true)
    assert.equal(readmeOnly.slots.conventions.includes('lib/'), true)
    assert.equal(readmeOnly.slots.conventions.includes('npm test'), true, 'CONTRIBUTING tables with commands are kept')
    assert.equal(readmeOnly.slots.conventions.includes('先开 issue'), true, 'a contributing section without commands keeps its prose')
    assert.equal(readmeOnly.slots.conventions.includes('test: node --test'), true)
    assert.equal(readmeOnly.slots.decisions.includes('MCP 进程'), true, 'README sections about Codex land in decisions')
    assert.equal(Object.prototype.hasOwnProperty.call(readmeOnly.slots, 'design_style'), false)

    const noScripts = await tmpDir()
    try {
      await writeTree(noScripts, { 'README.md': README, 'package.json': JSON.stringify({ name: 'no-scripts' }) })
      const plain = await extractProjectMemory(noScripts)
      assert.equal(plain.slots.conventions.includes('package.json'), false, 'a package.json without engines or scripts adds nothing')
    } finally { await rm(noScripts, { recursive: true, force: true }) }
  } finally { await rm(root, { recursive: true, force: true }) }

  const brandOnly = await tmpDir()
  try {
    await writeTree(brandOnly, {
      'BRAND.md': '# Brand\n\n## 概述\n\n品牌给一线操作员用，字要大，颜色要少。\n\n- 暖色\n- 手写感\n\n## 色彩\n\n- Primary #123456\n',
    })
    const brand = await extractProjectMemory(brandOnly)
    assert.ok(brand.slots.design_style.length > 0, 'BRAND.md alone feeds the design slot')
    assert.match(brand.slots.design_style, /特点|暖色|手写感/)
    assert.match(brand.slots.design_style, /#123456/)
    assert.equal(Object.prototype.hasOwnProperty.call(brand.slots, 'requirements'), false, 'no PRODUCT.md or README means no requirements slot')
  } finally { await rm(brandOnly, { recursive: true, force: true }) }

  const agentsOnly = await tmpDir()
  try {
    await writeFile(join(agentsOnly, 'AGENTS.md'), '# A\n\n## 说明\n\n- 随便一条\n')
    const only = await extractProjectMemory(agentsOnly)
    assert.deepEqual(only.sources, ['AGENTS.md'])
    assert.equal(Object.prototype.hasOwnProperty.call(only.slots, 'requirements'), false)
    assert.ok(only.slots.conventions)
  } finally { await rm(agentsOnly, { recursive: true, force: true }) }
})

await t('a parent section with its own prose is used and a long design doc is cut at its budget', async () => {
  const root = await tmpDir()
  try {
    const sections = ['# Long\n\n## 设计方向\n\nPOV：一张工作台。\n']
    sections.push('## 布局 Layout\n\n版面按三步走，先说做什么，再说为什么，最后说做完是什么样。\n\n### 网格\n\n- 12 列\n')
    sections.push('## 字体 Typography\n\n- 标题用 Poppins，正文用系统无衬线，字号阶梯只有四档。\n')
    sections.push('## 禁忌 Don\'t\n\n- 不用渐变按钮，不用纯黑文字，不用圆角超过 16px 的卡片。\n- 不用阴影表达层级之外的东西。\n')
    sections.push('## 阴影 Elevation\n\n- 浮层用一级阴影，弹层用二级阴影，不加彩色阴影。\n')
    sections.push('## 动效 Motion\n\n- 过渡 120ms，只动透明度和位移，不动尺寸。\n')
    sections.push('## 图标 Imagery\n\n- 线性图标 16px，描边 1.5px，只用单色。\n')
    sections.push('## 可访问性 Accessibility\n\n- 焦点环 2px，对比度至少 4.5:1。\n')
    for (let i = 0; i < 24; i++) {
      sections.push(`## 色彩 Tokens ${i}\n\n- 主色 ${i} 号 #1E22${String(i).padStart(2, '0')}AA\n- 背景 ${i} 号 #F5F6F${i % 10}\n- 边框 ${i} 号 #E5E7EB\n`)
    }
    await writeFile(join(root, 'DESIGN.md'), sections.join('\n'))
    const out = await extractProjectMemory(root)
    assert.match(out.slots.design_style, /版面按三步走/, 'a non-leaf section that carries its own paragraph is kept')
    assert.ok(out.slots.design_style.length <= 1100, `design slot stops at its budget, got ${out.slots.design_style.length}`)
    assert.equal(out.slots.design_style.includes('#1E2223AA'), false, 'sections after the budget are dropped')
  } finally { await rm(root, { recursive: true, force: true }) }
})

await t('MemorySync validates its inputs and tolerates sparse or partial state rows', async () => {
  assert.throws(() => new MemorySync({ stateFile: '/tmp/x.json' }), /needs a memory store/)
  assert.throws(() => new MemorySync({ store: {} }), /needs a state file/)
  const dir = await tmpDir('rl-memsync-state-')
  try {
    const store = await makeStore(dir)
    const sync = new MemorySync({ store, stateFile: join(dir, 'memory-sync.json') })
    await assert.rejects(() => sync.syncRepo({ path: '/tmp' }), /needs a workspace key/)
    await writeFile(join(dir, 'memory-sync.json'), JSON.stringify({ version: 1, repos: { 'workspace:github:acme/sparse': { key: 'workspace:github:acme/sparse' } } }))
    await sync.load()
    const info = sync.info('workspace:github:acme/sparse')
    assert.equal(info.status, 'idle')
    assert.deepEqual(info.sources, [])
    assert.deepEqual(info.manual, [])
    assert.equal(info.at, null)
    const docs = await tmpDir()
    const empty = await tmpDir()
    try {
      await writeFile(join(docs, 'README.md'), README)
      const ok = await sync.syncRepo({ key: 'workspace:github:acme/docs', repo: 'acme/docs', path: docs })
      assert.equal(ok.status, 'synced')
      assert.equal(typeof sync.info('workspace:github:acme/docs').at, 'number', 'sync stamps its own clock when none is injected')
      const first = await sync.syncRepo({ key: 'workspace:github:acme/empty', repo: 'acme/empty', path: empty })
      assert.equal(first.status, 'no-docs')
      const stateAfterFirst = await stat(join(dir, 'memory-sync.json'))
      await sleep(20)
      const second = await sync.syncRepo({ key: 'workspace:github:acme/empty', repo: 'acme/empty', path: empty })
      assert.equal(second.status, 'no-docs')
      assert.equal((await stat(join(dir, 'memory-sync.json'))).mtimeMs, stateAfterFirst.mtimeMs, 'a repeated no-docs result does not rewrite state')
    } finally {
      await rm(docs, { recursive: true, force: true })
      await rm(empty, { recursive: true, force: true })
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

await t('an error on a fresh key is recorded, and a conflict with identical text counts as synced', async () => {
  const root = await tmpDir()
  const state = await tmpDir('rl-memsync-state-')
  try {
    await writeTree(root, { 'DESIGN.md': DESIGN })
    const extracted = await extractProjectMemory(root)
    const key = scopeKey({ scope: 'workspace', repo: 'acme/demo' })
    const store = await makeStore(state)
    const failing = new MemorySync({
      store: { getSlot: () => null, write: async () => { throw new Error('boom') } },
      stateFile: join(state, 'memory-sync.json'),
    })
    const failed = await failing.syncRepo({ key, repo: 'acme/demo', path: root })
    assert.equal(failed.status, 'error')
    assert.equal(failing.info(key).status, 'error')
    assert.match(failing.info(key).error, /boom/)

    let firstRead = true
    const racingStore = {
      reload: async () => { firstRead = false },
      getSlot: (k, slot) => {
        if (slot !== 'design_style') return store.getSlot(k, slot)
        if (firstRead) return { content: 'old text', updatedBy: 'auto', updatedAt: 1 }
        return { content: extracted.slots.design_style, updatedBy: 'human', updatedAt: 2 }
      },
      write: async () => { throw new Error('memory slot changed since 1') },
    }
    const racing = new MemorySync({ store: racingStore, stateFile: join(state, 'memory-sync.json'), now: () => 1_700_000_300_000 })
    const result = await racing.syncRepo({ key, repo: 'acme/demo', path: root, force: true })
    assert.ok(['synced', 'partial'].includes(result.status))
    assert.equal(result.kept.includes('design_style'), false, 'identical text written by someone else is not counted as kept')
    assert.equal(racing.info(key).status === 'synced' || racing.info(key).status === 'partial', true)
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(state, { recursive: true, force: true })
  }
})

console.log(`\nmemory sync: ${passed} passed`)
