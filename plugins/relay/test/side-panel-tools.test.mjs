// The right-side panel page talks to this process through the loopback bridge,
// which only forwards tools allowed by isSidePanelToolAllowed(). A tool the
// panel calls but the bridge refuses surfaces as 「工具不可用：<name>」 with an
// empty list behind it. The panel's own call sites are the source of truth:
// every tool it calls (and every relay_setup action it sends) must pass here.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { closeSidePanelServer, ensureSidePanelServer, isSidePanelToolAllowed } from '../mcp/side-jump.mjs'

const panel = readFileSync(new URL('../src/widget/panel.js', import.meta.url), 'utf8')

// relay_open_side_panel sends the user from the standalone inbox page to the
// right sidebar. The side page hides that control and its handler returns
// before calling, so the loopback bridge keeps it closed.
const NEVER_FROM_THE_SIDE_PAGE = new Set(['relay_open_side_panel'])

const calledTools = [...new Set([...panel.matchAll(/\bcall\('([a-z_]+)'/g)].map((match) => match[1]))]
const setupActions = [...new Set(
  [...panel.matchAll(/\bcall\('relay_setup',\s*\{\s*action:\s*'([a-z_]+)'/g)].map((match) => match[1]),
)]

test('every tool the panel calls is reachable from the right-side panel bridge', () => {
  assert.ok(calledTools.includes('relay_list'), 'the scan still sees the panel calls')
  for (const name of calledTools) {
    if (NEVER_FROM_THE_SIDE_PAGE.has(name)) continue
    assert.equal(isSidePanelToolAllowed(name, {}), true, `${name} is called by the panel but blocked by the side-panel bridge`)
  }
})

test('every relay_setup action the panel sends is allowed, and the rest stay closed', () => {
  assert.ok(setupActions.includes('configure'), 'the scan still sees relay_setup configure')
  for (const action of setupActions) {
    assert.equal(isSidePanelToolAllowed('relay_setup', { action }), true, `relay_setup ${action} is sent by the panel but blocked`)
  }
  assert.equal(isSidePanelToolAllowed('relay_setup', { action: 'configure' }), true)
  assert.equal(isSidePanelToolAllowed('relay_setup', { action: 'unknown' }), false)
  assert.equal(isSidePanelToolAllowed('relay_reply', {}), false)
  assert.equal(isSidePanelToolAllowed('relay_open_side_panel', {}), false)
})

test('the loopback bridge forwards relay_list instead of answering 工具不可用', async (t) => {
  const server = await ensureSidePanelServer({
    html: '<!doctype html><title>relay</title>',
    callTool: async (name, args) => ({ name, args }),
  })
  t.after(() => closeSidePanelServer())
  const post = (body) => fetch(`${server.url}rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then((response) => response.json())
  const listed = await post({ name: 'relay_list', arguments: { repo: 'gitee:Levinthal/trace', state: 'all' } })
  assert.equal(listed.isError, undefined)
  assert.equal(listed.structuredContent.name, 'relay_list')
  assert.equal(listed.structuredContent.args.repo, 'gitee:Levinthal/trace')
  const closed = await post({ name: 'relay_open_side_panel', arguments: {} })
  assert.equal(closed.isError, true)
  assert.match(closed.content[0].text, /工具不可用：relay_open_side_panel/)
})
