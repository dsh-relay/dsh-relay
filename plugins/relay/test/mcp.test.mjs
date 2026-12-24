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

function startServer(directory, overrides = {}) {
  const child = spawn(process.execPath, [join(pluginRoot, 'mcp', 'server.mjs')], {
    env: {
      PATH: process.env.PATH,
      HOME: directory,
      DSH_HOME: join(directory, '.dsh'),
      CODEX_RELAY_CONFIG: join(directory, 'config.json'),
      CODEX_RELAY_NO_GH: '1',
      ...overrides,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const closed = new Promise((resolve) => child.once('close', resolve))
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
    const response = await request('tools/call', { name, arguments: args, _meta: meta })
    if (response.result.isError) throw new Error(response.result.content[0].text)
    return JSON.parse(response.result.content[0].text)
  }
  const close = async () => {
    if (!child.stdin.writableEnded) child.stdin.end()
    await closed
  }
  return { request, call, close }
}

test('MCP server exposes the Relay toolset and can use offline memory', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-relay-mcp-'))
  await disableNotifications(directory)
  const { request, call, close } = startServer(directory)
  t.after(async () => {
    await close()
    await rm(directory, { recursive: true, force: true })
  })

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
  const configPath = join(directory, 'config.json')
  await writeFile(configPath, JSON.stringify({
    provider: 'github',
    repos: ['acme/demo'],
    chatRepo: 'acme/demo',
    token: 'test-token',
    apiBase: mock.url,
    cacheSeconds: 0,
  }))
  const { request, call, close } = startServer(directory)
  t.after(async () => {
    await close()
    await rm(directory, { recursive: true, force: true })
  })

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
  const { request, call, close } = startServer(directory, { CODEX_HOME: codexHome })
  t.after(async () => {
    await close()
    await mock.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  })

  await request('initialize', { protocolVersion: '2025-03-26' })
  const mapped = await call('relay_setup', { action: 'project_context' }, { threadId })
  assert.equal(mapped.source, 'thread')
  assert.equal(mapped.repo, 'acme/demo')
  assert.equal(mapped.projectRepo, 'acme/demo')

  const panel = await call('relay_panel', {}, { threadId })
  assert.deepEqual(panel.repos, [])
  assert.equal(panel.repo, 'acme/demo')
  assert.equal(panel.projectContext.repo, 'acme/demo')
  assert.equal(panel.hasCredentials, true)
  assert.deepEqual(panel.credentialProviders, ['github'])
  assert.ok(panel.channels.some((channel) => channel.title === '#后端'))
})

async function copilotFixture(context) {
  const directory = await mkdtemp(join(tmpdir(), 'copilot-relay-mcp-'))
  const copilotHome = join(directory, 'copilot-home')
  const dataDirectory = join(copilotHome, 'relay')
  await mkdir(dataDirectory, { recursive: true })
  const servers = []
  context.after(async () => {
    await Promise.all(servers.map((server) => server.close()))
    await rm(directory, { recursive: true, force: true })
  })
  const start = () => {
    const server = startServer(directory, {
      COPILOT_HOME: copilotHome,
      COPILOT_PLUGIN_ROOT: pluginRoot,
      COPILOT_PLUGIN_DATA: join(copilotHome, 'plugin-data', 'awesome-copilot', 'relay'),
      PLUGIN_ROOT: pluginRoot,
    })
    servers.push(server)
    return server
  }
  return { directory, dataDirectory, start }
}

test('Copilot CLI exposes only tools usable without the Codex panel', async (context) => {
  const { directory, dataDirectory, start } = await copilotFixture(context)
  const threadId = '11111111-2222-4333-8444-555555555555'
  const sessionDir = join(directory, '.codex', 'sessions', '2026', '12', '21')
  await mkdir(sessionDir, { recursive: true })
  await writeFile(join(sessionDir, `rollout-2026-12-21T10-00-00-${threadId}.jsonl`), JSON.stringify({
    type: 'session_meta', payload: { id: threadId, cwd: directory },
  }) + '\n')
  await writeFile(join(directory, 'config.json'), JSON.stringify({ repos: ['other/private'] }))
  const { request, call } = start()
  const initialized = await request('initialize', { protocolVersion: '2025-03-26' })
  assert.equal(initialized.result.serverInfo.name, 'relay')
  assert.equal(initialized.result.capabilities.resources, undefined)
  const listed = await request('tools/list', {})
  const names = listed.result.tools.map((tool) => tool.name)
  assert.equal(names.length, 16)
  for (const name of ['relay_panel', 'relay_inbox_panel', 'relay_open_side_panel', 'relay_comment', 'relay_memory_draft', 'relay_workbench']) {
    assert.equal(names.includes(name), false, `${name} needs the Codex panel`)
    await assert.rejects(call(name, {}), /Unknown tool/)
  }
  for (const name of ['relay_setup', 'relay_inbox', 'relay_request', 'relay_task', 'relay_memory_search']) {
    assert.ok(names.includes(name), `${name} works without a panel`)
  }
  assert.equal(listed.result.tools.some((tool) => tool._meta), false, 'no Codex widget metadata on other hosts')
  const resources = await request('resources/list', {})
  assert.deepEqual(resources.result.resources, [])
  const panel = await request('resources/read', { uri: 'ui://relay/panel.html' })
  assert.equal(panel.error.code, -32602)

  const status = await call('relay_setup', { action: 'status' })
  assert.equal(status.configPath, join(dataDirectory, 'config.json'))
  assert.equal(status.dataDirectory, dataDirectory)
  assert.doesNotMatch(status.connectionError, /面板/)
  const project = await call('relay_setup', { action: 'project_context' }, { threadId })
  assert.equal(project.cwd, '')
  assert.equal(project.activeRepo, '')
})

test('Copilot handoff: a teammate answers on GitHub while Relay is offline', async (context) => {
  const mock = await startMockGitHub()
  context.after(() => mock.close())
  const { dataDirectory, start } = await copilotFixture(context)
  await writeFile(join(dataDirectory, 'config.json'), JSON.stringify({
    provider: 'github', token: 'mock-only', apiBase: mock.url, cacheSeconds: 0,
  }))
  const first = start()
  await first.request('initialize', {})
  const listed = await first.request('tools/list', {})
  const schema = listed.result.tools.find((tool) => tool.name === 'relay_request').inputSchema
  assert.ok(schema.properties.action.enum.includes('link_answer'))
  assert.equal(mock.state.requests.length, 0, 'installation and tool discovery do not contact GitHub')
  const thread = { repo: 'acme/demo', number: '1' }
  await assert.rejects(first.call('relay_request', { action: 'ask', number: '1', to: 'bob', text: 'Check?' }), /repo is required/)
  const sent = await first.call('relay_request', {
    ...thread, action: 'ask', to: 'bob', text: 'Can you reproduce the page reset with 300 comments?',
  })
  assert.equal(sent.request.status, 'sent')
  assert.match(mock.state.comments.get(1).at(-1).body, /@bob Can you reproduce/)
  await first.close()

  const reply = {
    id: 701, user: { login: 'bob' }, body: 'After a refresh, comments 201–300 are replaced by 1–100.',
    html_url: 'https://github.com/acme/demo/issues/1#issuecomment-701',
    created_at: '2026-12-21T11:00:00Z', updated_at: '2026-12-21T11:00:00Z',
  }
  mock.state.comments.get(1).push(reply)
  mock.state.issues.get(1).comments += 1
  const second = start()
  await second.request('initialize', {})
  const read = await second.call('relay_read', thread)
  assert.equal(read.comments.at(-1).body, reply.body)
  const { requests } = await second.call('relay_request', { action: 'list', repo: thread.repo })
  assert.equal(requests[0].status, 'sent', 'a plain comment is not automatically treated as the answer')
  const link = { action: 'link_answer', id: requests[0].id, commentId: String(reply.id) }
  await assert.rejects(second.call('relay_request', { ...link, commentId: '999' }), /not found/)
  const linked = await second.call('relay_request', link)
  assert.equal(linked.request.id, sent.request.id)
  assert.equal(linked.request.status, 'answered')
  assert.equal(linked.request.replyAuthor, 'bob')
  assert.equal(linked.request.replyUrl, reply.html_url)
  assert.equal(linked.request.answer, reply.body)
  assert.equal((await second.call('relay_request', link)).duplicate, true)
  const inbox = await second.call('relay_inbox', { action: 'list' })
  assert.equal(inbox.items.length, 1)
  assert.equal(inbox.items[0].requestId, sent.request.id)
  assert.doesNotMatch(inbox.items[0].handoffPrompt, /Codex|代回/)
  assert.deepEqual(mock.state.requests.filter(({ method, path }) => method !== 'GET' && path !== '/graphql')
    .map(({ method, path }) => `${method} ${path}`), ['POST /repos/acme/demo/issues/1/comments'])
})
