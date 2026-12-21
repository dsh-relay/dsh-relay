import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import readline from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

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
  const listed = await request('tools/list', {})
  assert.equal(listed.result.tools.length, 19)
  assert.equal(listed.result.tools[0].name, 'relay_panel')
  assert.equal(listed.result.tools[0]._meta.ui.resourceUri, 'ui://relay/panel.html')
  assert.ok(listed.result.tools.some((tool) => tool.name === 'relay_request'))
  assert.ok(listed.result.tools.some((tool) => tool.name === 'relay_inbox'))
  for (const tool of listed.result.tools) {
    for (const key of ['readOnlyHint', 'destructiveHint', 'openWorldHint']) {
      assert.equal(typeof tool.annotations?.[key], 'boolean', `${tool.name} needs annotations.${key}`)
    }
  }

  const resources = await request('resources/list', {})
  assert.equal(resources.result.resources[0].uri, 'ui://relay/panel.html')
  assert.deepEqual(resources.result.resources[0]._meta['openai/ui'], {
    availableDisplayModes: ['inline', 'fullscreen'],
    preferredDisplayMode: 'fullscreen',
  })
  const resource = await request('resources/read', { uri: 'ui://relay/panel.html' })
  assert.match(resource.result.contents[0].text, /relay-shell/)
  assert.match(resource.result.contents[0].text, /window\.relayMcp/)
  assert.match(resource.result.contents[0].text, /relay-open-side/)
  assert.match(resource.result.contents[0].text, /requestDisplayMode/)
  assert.deepEqual(resource.result.contents[0]._meta['openai/ui'], {
    availableDisplayModes: ['inline', 'fullscreen'],
    preferredDisplayMode: 'fullscreen',
  })

  const panel = await request('tools/call', { name: 'relay_panel', arguments: {} })
  assert.equal(panel.result.structuredContent.repo, '')
  assert.ok(Array.isArray(panel.result.structuredContent.inbox))

  await call('relay_memory_write', {
    scope: 'personal', slot: 'collab_rules', content: '公开评论前先给本人看原文。',
  })
  const memory = await call('relay_memory_read', { scope: 'personal' })
  assert.match(memory.context[0].slots[0].content, /先给本人看原文/)
})
