import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import readline from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { startMockGitHub } from './mock-github.mjs'

const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

async function disableNotifications(directory) {
  await writeFile(join(directory, 'notifications.json'), JSON.stringify({
    version: 1,
    prefs: { enabled: false, quiet: false, start: '22:00', end: '08:00' },
    seen: [],
  }))
}

test('MCP server exposes the Relay toolset and can use offline memory', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-relay-mcp-'))
  await disableNotifications(directory)
  t.after(() => rm(directory, { recursive: true, force: true }))
  const child = spawn(process.execPath, [join(pluginRoot, 'mcp', 'server.mjs')], {
    env: {
      ...process.env,
      HOME: directory,
      DSH_HOME: join(directory, '.dsh'),
      CODEX_RELAY_CONFIG: join(directory, 'config.json'),
      CODEX_RELAY_NO_GH: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => child.kill())
  const lines = readline.createInterface({ input: child.stdout })
  const pending = new Map()
  lines.on('line', (line) => {
    const message = JSON.parse(line)
    pending.get(message.id)?.(message)
    pending.delete(message.id)
  })
  let id = 0
  const request = (method, params) => new Promise((resolve, reject) => {
    id += 1
    pending.set(id, resolve)
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    setTimeout(() => reject(new Error(`timeout: ${method}`)), 3000).unref()
  })
  const call = async (name, args) => {
    const response = await request('tools/call', { name, arguments: args })
    if (response.result.isError) throw new Error(response.result.content[0].text)
    return JSON.parse(response.result.content[0].text)
  }

  const initialized = await request('initialize', { protocolVersion: '2025-03-26' })
  assert.equal(initialized.result.serverInfo.name, 'relay')
  assert.equal(initialized.result.serverInfo.title, '接力 Relay')
  assert.match(initialized.result.serverInfo.icons?.[0]?.src, /^data:image\/svg\+xml;base64,/)
  const listed = await request('tools/list', {})
  assert.equal(listed.result.tools.length, 22)
  assert.equal(listed.result.tools[0].name, 'relay_panel')
  assert.equal(listed.result.tools[0].title, '接力 Relay')
  assert.match(listed.result.tools[0].icons?.[0]?.src, /^data:image\/svg\+xml;base64,/)
  assert.equal(listed.result.tools[0]._meta.ui.resourceUri, 'ui://relay/panel.html')
  assert.deepEqual(listed.result.tools[0]._meta['openai/ui'].entrypoints, [{ type: 'thread' }])
  assert.equal(listed.result.tools[0]._meta['openai/iconStyle'], 'color')
  const inboxPanel = listed.result.tools.find((tool) => tool.name === 'relay_inbox_panel')
  assert.ok(inboxPanel)
  assert.equal(inboxPanel.title, '接力收件箱')
  assert.match(inboxPanel.icons?.[0]?.src, /^data:image\/svg\+xml;base64,/)
  assert.equal(inboxPanel._meta.ui.resourceUri, 'ui://relay/inbox.html')
  assert.deepEqual(inboxPanel._meta['openai/ui'].entrypoints, [{ type: 'thread' }, { type: 'global' }])
  assert.equal(inboxPanel._meta['openai/iconStyle'], 'color')
  assert.equal(inboxPanel._meta['openai/outputTemplate'], 'ui://relay/inbox.html')
  assert.ok(listed.result.tools.find((tool) => tool.name === 'relay_setup').inputSchema.properties.action.enum.includes('project_context'))
  assert.ok(listed.result.tools.some((tool) => tool.name === 'relay_request'))
  assert.ok(listed.result.tools.some((tool) => tool.name === 'relay_inbox'))
  for (const tool of listed.result.tools) {
    for (const key of ['readOnlyHint', 'destructiveHint', 'openWorldHint']) {
      assert.equal(typeof tool.annotations?.[key], 'boolean', `${tool.name} needs annotations.${key}`)
    }
  }
  const channelTool = listed.result.tools.find((tool) => tool.name === 'relay_channel')
  assert.deepEqual(channelTool.inputSchema.properties.action.enum, ['list', 'create', 'update', 'subscribe', 'search', 'issue', 'close'])
  assert.equal(channelTool.inputSchema.properties.document, undefined)
  assert.equal(channelTool.inputSchema.properties.baseRevision, undefined)
  assert.equal(listed.result.tools.some((tool) => tool.name === 'relay_document'), false)
  assert.equal(listed.result.tools.some((tool) => tool.name === 'relay_conventions'), false)

  const resources = await request('resources/list', {})
  assert.equal(resources.result.resources.length, 2)
  assert.equal(resources.result.resources[0].uri, 'ui://relay/panel.html')
  assert.deepEqual(resources.result.resources[0]._meta['openai/ui'], {
    availableDisplayModes: ['inline', 'fullscreen'],
    preferredDisplayMode: 'fullscreen',
  })
  const inboxListed = resources.result.resources.find((resource) => resource.uri === 'ui://relay/inbox.html')
  assert.ok(inboxListed)
  assert.equal(inboxListed.title, '接力收件箱')
  assert.deepEqual(inboxListed._meta['openai/ui'], {
    availableDisplayModes: ['inline', 'fullscreen'],
    preferredDisplayMode: 'fullscreen',
  })
  const resource = await request('resources/read', { uri: 'ui://relay/panel.html' })
  assert.match(resource.result.contents[0].text, /relay-shell/)
  assert.match(resource.result.contents[0].text, /window\.relayMcp/)
  assert.match(resource.result.contents[0].text, /relay-open-side/)
  assert.match(resource.result.contents[0].text, /requestDisplayMode/)
  assert.match(resource.result.contents[0].text, /rl-sidebar-nav/)
  assert.match(resource.result.contents[0].text, /navButton\('inbox', '收件箱'/)
  assert.match(resource.result.contents[0].text, /aria-label="收件箱"/)
  assert.match(resource.result.contents[0].text, /data-project-toggle=/)
  assert.match(resource.result.contents[0].text, /rl-thread-list/)
  assert.match(resource.result.contents[0].text, /relay_list/)
  assert.match(resource.result.contents[0].text, /显示其余/)
  assert.match(resource.result.contents[0].text, /data-toggle-project-threads/)
  assert.match(resource.result.contents[0].text, /rl-msg-actions/)
  assert.match(resource.result.contents[0].text, /rl-project-context/)
  assert.match(resource.result.contents[0].text, /relay\/archived-projects/)
  assert.match(resource.result.contents[0].text, /data-archive-project=/)
  assert.match(resource.result.contents[0].text, /data-toggle-archived-projects/)
  assert.match(resource.result.contents[0].text, /rl-new-below/)
  assert.match(resource.result.contents[0].text, /data-dismiss-welcome/)
  assert.match(resource.result.contents[0].text, /作为请求答复/)
  assert.match(resource.result.contents[0].text, /rl-request-link/)
  assert.match(resource.result.contents[0].text, /request_link_answer/)
  assert.doesNotMatch(resource.result.contents[0].text, /relay_document|project-document|data-doc-action|找搭子|conventions-proposals|文档频道|共享约定|\.pair\/CONVENTIONS\.md/)
  assert.deepEqual(resource.result.contents[0]._meta['openai/ui'], {
    availableDisplayModes: ['inline', 'fullscreen'],
    preferredDisplayMode: 'fullscreen',
  })
  const inboxResource = await request('resources/read', { uri: 'ui://relay/inbox.html' })
  const inboxHtml = inboxResource.result.contents[0].text
  assert.match(inboxHtml, /relay-shell/)
  assert.match(inboxHtml, /window\.relayMcp/)
  assert.match(inboxHtml, /window\.__RELAY_PANEL_CONFIG__/)
  assert.match(inboxHtml, /"defaultView":"inbox"/)
  assert.match(inboxHtml, /"initialTool":"relay_inbox_panel"/)
  assert.match(inboxHtml, /"autoPollSeconds":20/)
  assert.match(inboxHtml, /"autoFullscreen":false/)
  assert.doesNotMatch(inboxHtml, /\/\*__RELAY_PANEL_CSS__\*\/|\/\*__RELAY_PANEL_JS__\*\//)

  const panel = await request('tools/call', { name: 'relay_panel', arguments: {} })
  assert.equal(panel.result.structuredContent.repo, '')
  assert.ok(Array.isArray(panel.result.structuredContent.inbox))
  assert.equal(panel.result._meta['openai/outputTemplate'], 'ui://relay/panel.html')
  const inboxPanelResult = await request('tools/call', { name: 'relay_inbox_panel', arguments: {} })
  assert.equal(inboxPanelResult.result._meta['openai/outputTemplate'], 'ui://relay/inbox.html')
  assert.ok(Array.isArray(inboxPanelResult.result.structuredContent.inbox))
  assert.ok(Array.isArray(inboxPanelResult.result.structuredContent.followups))
  assert.ok(Array.isArray(inboxPanelResult.result.structuredContent.tasks))
  assert.equal(typeof inboxPanelResult.result.structuredContent.polledAt, 'string')
  assert.equal(inboxPanelResult.result.structuredContent.hasCredentials, false)
  assert.deepEqual(inboxPanelResult.result.structuredContent.credentialProviders, [])
  assert.equal(typeof inboxPanelResult.result.structuredContent.connectionError, 'string')

  await call('relay_memory_write', {
    scope: 'personal', slot: 'collab_rules', content: '公开评论前先给本人看原文。',
  })
  const memory = await call('relay_memory_read', { scope: 'personal' })
  assert.match(memory.context[0].slots[0].content, /先给本人看原文/)
})

test('MCP channels round-trip a topic through a mock GitHub without creating extra issues', async (t) => {
  const mock = await startMockGitHub()
  t.after(() => mock.close())
  const directory = await mkdtemp(join(tmpdir(), 'codex-relay-mcp-docs-'))
  await disableNotifications(directory)
  t.after(() => rm(directory, { recursive: true, force: true }))
  const configPath = join(directory, 'config.json')
  await writeFile(configPath, JSON.stringify({
    provider: 'github',
    repos: ['acme/demo'],
    chatRepo: 'acme/demo',
    token: 'test-token',
    apiBase: mock.url,
    cacheSeconds: 0,
  }))
  const child = spawn(process.execPath, [join(pluginRoot, 'mcp', 'server.mjs')], {
    env: {
      ...process.env,
      HOME: directory,
      DSH_HOME: join(directory, '.dsh'),
      CODEX_RELAY_CONFIG: configPath,
      CODEX_RELAY_NO_GH: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => child.kill())
  const lines = readline.createInterface({ input: child.stdout })
  const pending = new Map()
  lines.on('line', (line) => {
    const message = JSON.parse(line)
    pending.get(message.id)?.(message)
    pending.delete(message.id)
  })
  let id = 0
  const request = (method, params) => new Promise((resolve, reject) => {
    id += 1
    pending.set(id, resolve)
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    setTimeout(() => reject(new Error(`timeout: ${method}`)), 3000).unref()
  })
  const call = async (name, args) => {
    const response = await request('tools/call', { name, arguments: args })
    if (response.result.isError) throw new Error(response.result.content[0].text)
    return JSON.parse(response.result.content[0].text)
  }

  const initialized = await request('initialize', { protocolVersion: '2025-03-26' })
  assert.equal(initialized.result.serverInfo.version, '0.2.10')
  const issueCount = mock.state.issues.size
  const panel = await call('relay_panel', {})
  await call('relay_inbox_panel', {})
  assert.equal(mock.state.issues.size, issueCount)
  assert.equal(panel.channels.some((channel) => channel.isDocument), false)
  const created = await call('relay_channel', { action: 'create', title: '#发布', topic: '每周五发版。' })
  const number = String(created.issue.number)
  const read = await call('relay_read', { number })
  assert.equal(read.body, '每周五发版。')
  assert.equal('channelDocument' in read, false)
  await call('relay_channel', { action: 'update', number, title: '#发布节奏', topic: '改过的话题' })
  const listed = await call('relay_channel', { action: 'list' })
  assert.equal(listed.channels.find((channel) => String(channel.number) === number).topic, '改过的话题')
  const asked = await call('relay_request', { action: 'ask', number, to: 'bob', text: '帮我看下发布节奏。' })
  const askedComment = mock.state.comments.get(Number(number)).at(-1)
  assert.match(askedComment.body, /relay-request/)
  const afterAsk = await call('relay_read', { number })
  assert.equal(afterAsk.comments.some((comment) => /relay-request/.test(comment.body)), false)
  assert.equal(afterAsk.comments.find((comment) => String(comment.id) === String(askedComment.id)).body, '@bob 帮我看下发布节奏。')
  await call('relay_comment', {
    action: 'update', repo: 'acme/demo', number, commentId: String(askedComment.id),
    body: '@bob 帮我看下发布节奏和回滚。', agent: true,
  })
  assert.match(mock.state.comments.get(Number(number)).find((comment) => String(comment.id) === String(askedComment.id)).body, /<!-- relay-request /)
  const missing = await request('tools/call', { name: 'relay_document', arguments: { action: 'read' } })
  assert.equal(missing.result.isError, true)
})

test('MCP project_context maps the calling thread GitHub remote with empty repos', async (t) => {
  const mock = await startMockGitHub()
  const directory = await mkdtemp(join(tmpdir(), 'codex-relay-mcp-project-'))
  await disableNotifications(directory)
  const threadId = '11111111-2222-4333-8444-555555555555'
  const codexHome = join(directory, 'codex-home')
  const checkout = join(directory, 'workspace', 'demo')
  await mkdir(checkout, { recursive: true })
  execFileSync('git', ['init', '-q', checkout])
  execFileSync('git', ['-C', checkout, 'remote', 'add', 'origin', 'https://github.com/acme/demo.git'])
  const sessionDir = join(codexHome, 'sessions', '2026', '12', '21')
  await mkdir(sessionDir, { recursive: true })
  await writeFile(join(sessionDir, `rollout-2026-12-21T10-00-00-${threadId}.jsonl`), JSON.stringify({
    type: 'session_meta',
    payload: { id: threadId, cwd: checkout, title: '登录页修复' },
  }) + '\n')
  const configPath = join(directory, 'config.json')
  await writeFile(configPath, JSON.stringify({
    provider: 'github',
    repos: [],
    token: 'test-token',
    apiBase: mock.url,
    cacheSeconds: 0,
  }))
  const child = spawn(process.execPath, [join(pluginRoot, 'mcp', 'server.mjs')], {
    env: {
      ...process.env,
      HOME: directory,
      DSH_HOME: join(directory, '.dsh'),
      CODEX_RELAY_CONFIG: configPath,
      CODEX_RELAY_STATE_DIR: directory,
      CODEX_HOME: codexHome,
      CODEX_RELAY_NO_GH: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(async () => {
    child.kill()
    await mock.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  })
  const lines = readline.createInterface({ input: child.stdout })
  const pending = new Map()
  lines.on('line', (line) => {
    const message = JSON.parse(line)
    pending.get(message.id)?.(message)
    pending.delete(message.id)
  })
  let id = 0
  const request = (method, params) => new Promise((resolve, reject) => {
    id += 1
    pending.set(id, resolve)
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    setTimeout(() => reject(new Error(`timeout: ${method}`)), 3000).unref()
  })
  const call = async (name, args, meta = {}) => {
    const response = await request('tools/call', {
      name,
      arguments: args,
      _meta: { threadId, ...meta },
    })
    if (response.result.isError) throw new Error(response.result.content[0].text)
    return JSON.parse(response.result.content[0].text)
  }

  await request('initialize', { protocolVersion: '2025-03-26' })
  const mapped = await call('relay_setup', { action: 'project_context' })
  assert.equal(mapped.source, 'thread')
  assert.equal(mapped.repo, 'acme/demo')
  assert.equal(mapped.projectRepo, 'acme/demo')

  const panel = await call('relay_panel', {})
  assert.deepEqual(panel.repos, [])
  assert.equal(panel.repo, 'acme/demo')
  assert.equal(panel.projectContext.repo, 'acme/demo')
  assert.equal(panel.hasCredentials, true)
  assert.deepEqual(panel.credentialProviders, ['github'])
  assert.ok(panel.channels.some((channel) => channel.title === '#后端'))
})
