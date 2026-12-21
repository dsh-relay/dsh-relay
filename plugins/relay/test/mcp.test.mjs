import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import readline from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { startMockGitHub } from './mock-github.mjs'

const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

test('MCP server exposes the Relay toolset and can use offline memory', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-relay-mcp-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const child = spawn(process.execPath, [join(pluginRoot, 'mcp', 'server.mjs')], {
    env: { ...process.env, CODEX_RELAY_CONFIG: join(directory, 'config.json'), CODEX_RELAY_NO_GH: '1' },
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
  assert.equal(listed.result.tools.length, 20)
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
  assert.deepEqual(inboxPanel._meta['openai/ui'].entrypoints, [{ type: 'global' }])
  assert.equal(inboxPanel._meta['openai/iconStyle'], 'color')
  assert.equal(inboxPanel._meta['openai/outputTemplate'], 'ui://relay/inbox.html')
  assert.ok(listed.result.tools.some((tool) => tool.name === 'relay_request'))
  assert.ok(listed.result.tools.some((tool) => tool.name === 'relay_inbox'))
  for (const tool of listed.result.tools) {
    for (const key of ['readOnlyHint', 'destructiveHint', 'openWorldHint']) {
      assert.equal(typeof tool.annotations?.[key], 'boolean', `${tool.name} needs annotations.${key}`)
    }
  }
  const channelTool = listed.result.tools.find((tool) => tool.name === 'relay_channel')
  assert.ok(channelTool.inputSchema.properties.action.enum.includes('document_propose'))
  assert.ok(channelTool.inputSchema.properties.action.enum.includes('document_merge'))
  for (const key of ['document', 'op', 'target', 'replacement', 'baseRevision', 'baseHash', 'proposalCommentId', 'confirmed']) {
    assert.ok(channelTool.inputSchema.properties[key], `relay_channel schema needs ${key}`)
  }
  assert.match(channelTool.description, /confirmed=true/)
  assert.match(channelTool.description, /document_propose/)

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
    preferredDisplayMode: 'inline',
  })
  const resource = await request('resources/read', { uri: 'ui://relay/panel.html' })
  assert.match(resource.result.contents[0].text, /relay-shell/)
  assert.match(resource.result.contents[0].text, /window\.relayMcp/)
  assert.match(resource.result.contents[0].text, /relay-open-side/)
  assert.match(resource.result.contents[0].text, /requestDisplayMode/)
  assert.match(resource.result.contents[0].text, /rl-sidebar-nav/)
  assert.match(resource.result.contents[0].text, /data-nav="followups"/)
  assert.match(resource.result.contents[0].text, /收件箱与跟进/)
  assert.match(resource.result.contents[0].text, /频道文档/)
  assert.match(resource.result.contents[0].text, /document_propose/)
  assert.match(resource.result.contents[0].text, /document_merge/)
  assert.match(resource.result.contents[0].text, /data-doc-action/)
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
  assert.equal(typeof inboxPanelResult.result.structuredContent.connectionError, 'string')

  await call('relay_memory_write', {
    scope: 'personal', slot: 'collab_rules', content: '公开评论前先给本人看原文。',
  })
  const memory = await call('relay_memory_read', { scope: 'personal' })
  assert.match(memory.context[0].slots[0].content, /先给本人看原文/)
})

test('MCP relay_channel document actions round-trip through a mock GitHub', async (t) => {
  const mock = await startMockGitHub()
  t.after(() => mock.close())
  const directory = await mkdtemp(join(tmpdir(), 'codex-relay-mcp-docs-'))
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
    env: { ...process.env, CODEX_RELAY_CONFIG: configPath, CODEX_RELAY_NO_GH: '1' },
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

  await request('initialize', { protocolVersion: '2025-03-26' })
  const read = await call('relay_read', { number: '1' })
  assert.equal(read.channelDocument.revision, 1)
  assert.equal(read.channelDocument.body, '后端频道')
  const proposal = await call('relay_channel', {
    action: 'document_propose',
    number: '1',
    op: 'append',
    replacement: '每周五发版。',
    baseRevision: read.channelDocument.revision,
    baseHash: read.channelDocument.hash,
  })
  assert.equal(proposal.comment.docProposal.status, 'ready')
  assert.equal(mock.state.issues.get(1).body, '后端频道')

  const denied = await request('tools/call', {
    name: 'relay_channel',
    arguments: {
      action: 'document_merge',
      number: '1',
      proposalCommentId: String(proposal.comment.id),
    },
  })
  assert.equal(denied.result.isError, true)
  assert.match(denied.result.content[0].text, /confirmed=true/)

  const merged = await call('relay_channel', {
    action: 'document_merge',
    number: '1',
    proposalCommentId: String(proposal.comment.id),
    confirmed: true,
  })
  assert.equal(merged.document.revision, 2)
  assert.equal(merged.document.body, '后端频道\n\n每周五发版。')
  assert.equal(merged.proposal.docProposal.status, 'merged')
})
