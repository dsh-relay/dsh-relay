// Host-level check for automatic workspace memory: the real plugin entry,
// a git checkout registered as a DSH workspace, and the HTTP routes the
// panel calls (/memory, /memory/write, /memory/sync).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { Readable } from 'node:stream'

import { apply } from '../index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let passed = 0
const ok = (m) => { passed++; console.log('  ok  ', m) }
const t = async (m, fn) => { try { await fn(); ok(m) } catch (e) { console.error('  FAIL', m, '\n', e); process.exitCode = 1 } }
const waitFor = async (fn, ms = 4000) => {
  const start = Date.now()
  while (Date.now() - start < ms) {
    if (await fn()) return true
    await sleep(25)
  }
  return false
}

function makeCtx(workspaces) {
  const routes = []
  const effects = []
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    get: (key) => (key === 'workspaceRegistry' ? { list: () => workspaces, create: async () => null } : undefined),
    tools: { register: () => () => {}, guard: () => () => {} },
    commands: { register: () => () => {} },
    agents: { list: () => [], get: () => undefined },
    on: () => () => {},
    effect: (fn) => { const dispose = fn(); effects.push(dispose); return dispose },
    inject: (_names, fn) => fn(ctx),
    provide: (name, value) => { ctx[name] = value; return () => {} },
    webServer: { register: (route) => { routes.push(route); return () => {} } },
  }
  return { ctx, routes, effects }
}

function mockReqRes(routePath, init = {}) {
  const body = init.body === undefined ? '' : JSON.stringify(init.body)
  const req = Object.assign(new Readable({ read() { this.push(body); this.push(null) } }), {
    method: init.method || 'GET', url: '/api/relay' + routePath, headers: { 'content-type': 'application/json' },
  })
  const res = {
    headersSent: false, __body: undefined,
    writeHead(status, headers) { this.status = status; this.headers = headers },
    end(chunk) { this.__body = chunk ? JSON.parse(chunk) : undefined },
  }
  return { req, res }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-memsync-host-'))
const memoryDir = path.join(root, 'state')
const repoDir = path.join(root, 'workspace', 'pair-mesh')
fs.mkdirSync(memoryDir, { recursive: true })
fs.mkdirSync(repoDir, { recursive: true })
execFileSync('git', ['-C', repoDir, 'init', '-q'])
execFileSync('git', ['-C', repoDir, 'remote', 'add', 'origin', 'https://github.com/acme/pair-mesh.git'])
fs.writeFileSync(path.join(repoDir, 'DESIGN.md'), '# Pair Mesh\n\n## 设计方向\n\nPOV：两个人各带一个 Agent，在同一张纸上接力。\n\n## 色彩 Tokens\n\n- Primary #1E22AA\n')
fs.writeFileSync(path.join(repoDir, 'PRODUCT.md'), '# Pair Mesh\n\n## 目的\n\n- 让下一位知道上一次停在哪里。\n\n## 边界\n\n- 不代发公开评论。\n')
fs.writeFileSync(path.join(repoDir, 'AGENTS.md'), '# Agents\n\n## 约定\n\n- 每次提交加 `-s`。\n\n## 测试\n\n```bash\nnode --test test/*.test.mjs\n```\n')
fs.writeFileSync(path.join(repoDir, 'README.md'), '# Pair Mesh\n\n## 简介\n\n把 issue 当频道。\n')

const world = makeCtx([{ id: 'ws-pair', path: repoDir, title: '配对项目' }])
apply(world.ctx, {
  repos: ['acme/pair-mesh'], token: 'test-token', apiBase: 'http://127.0.0.1:9',
  pollSeconds: 3600, watchSeconds: 0, inbound: 'inbox', httpApi: true,
  memoryFile: path.join(memoryDir, 'memory.json'), memoryFilesDir: path.join(memoryDir, 'files'),
})
const gc = world.ctx.relay
const workspaceKey = 'workspace:github:acme/pair-mesh'
const call = async (routePath, init) => { const { req, res } = mockReqRes(routePath, init); await world.routes[0].handler(req, res); return res }

await t('startup refreshes workspace memory from the checkout once the plugin is ready', async () => {
  assert.ok(gc.memorySync, 'relay handle exposes memorySync')
  assert.equal(gc.memorySync.stateFile, path.join(memoryDir, 'memory-sync.json'))
  await gc.state.ready
  const synced = await waitFor(() => gc.memorySync.info(workspaceKey).status === 'synced')
  assert.equal(synced, true, `startup sync did not run: ${JSON.stringify(gc.memorySync.info(workspaceKey))}`)
  const info = gc.memorySync.info(workspaceKey)
  assert.deepEqual(info.sources, ['DESIGN.md', 'PRODUCT.md', 'AGENTS.md', 'README.md'])
  assert.equal(info.path, repoDir)
  const slot = gc.memoryStore.getSlot(workspaceKey, 'design_style')
  assert.equal(slot.updatedBy, 'auto')
  assert.match(slot.content, /同一张纸上接力/)
  assert.match(gc.memoryStore.getSlot(workspaceKey, 'conventions').content, /node --test/)
})

await t('GET /memory carries autoSync and the auto-written slots', async () => {
  const res = await call('/memory?repo=acme%2Fpair-mesh')
  assert.equal(res.status, 200)
  assert.equal(res.__body.autoSync.status, 'synced')
  assert.equal(res.__body.autoSync.sources.includes('DESIGN.md'), true)
  const workspace = res.__body.contexts.find((ctx) => ctx.scope === 'workspace')
  assert.equal(workspace.slots.every((slot) => slot.updatedBy === 'auto' && slot.content.length > 0), true)
})

await t('POST /memory/sync keeps a human-written slot and refreshes the rest after documents change', async () => {
  const write = await call('/memory/write', { method: 'POST', body: { repo: 'acme/pair-mesh', scope: 'workspace', slot: 'design_style', content: '手写的设计方向' } })
  assert.equal(write.status, 200)
  assert.equal(write.__body.slots.find((slot) => slot.slot === 'design_style').updatedBy, 'human')

  fs.writeFileSync(path.join(repoDir, 'PRODUCT.md'), '# Pair Mesh\n\n## 目的\n\n- 让三个人也能接着做。\n\n## 边界\n\n- 不代发公开评论。\n')
  const sync = await call('/memory/sync', { method: 'POST', body: { repo: 'acme/pair-mesh' } })
  assert.equal(sync.status, 200)
  assert.ok(['synced', 'partial'].includes(sync.__body.panel.autoSync.status))
  assert.deepEqual(sync.__body.panel.autoSync.manual, ['design_style'])
  const workspace = sync.__body.panel.contexts.find((ctx) => ctx.scope === 'workspace')
  const design = workspace.slots.find((slot) => slot.slot === 'design_style')
  const requirements = workspace.slots.find((slot) => slot.slot === 'requirements')
  assert.equal(design.content, '手写的设计方向', 'human text survives the refresh')
  assert.equal(design.updatedBy, 'human')
  assert.match(requirements.content, /三个人也能接着做/, 'auto slots follow the edited document')
  assert.equal(requirements.updatedBy, 'auto')
})

await t('a second sync with unchanged documents leaves memory alone', async () => {
  const before = gc.memoryStore.getSlot(workspaceKey, 'requirements')
  const again = await gc.syncMemoryProjects()
  const row = again.results.find((item) => item.repo === 'acme/pair-mesh')
  assert.equal(row.status, 'unchanged')
  assert.equal(gc.memoryStore.getSlot(workspaceKey, 'requirements').updatedAt, before.updatedAt)
  await world.ctx.relay.state.ready
})

// Dispose the plugin's timers so the test process exits on its own.
for (const dispose of world.effects) { try { if (typeof dispose === 'function') dispose() } catch { /* best effort */ } }
fs.rmSync(root, { recursive: true, force: true })
console.log(`\nmemory sync host: ${passed} passed`)
