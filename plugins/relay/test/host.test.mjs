import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { token } from '../scripts/gitee-issue.mjs'
import { defaultConfigPath, detectHost } from '../src/host.js'

test('the host is Codex unless Copilot plugin variables are present', () => {
  assert.deepEqual(detectHost({}), { id: 'codex', panel: true })
  assert.deepEqual(detectHost({ CODEX_HOME: '/tmp/codex-home' }), { id: 'codex', panel: true })
  assert.deepEqual(
    detectHost({ COPILOT_PLUGIN_ROOT: '/tmp/plugins/relay', PLUGIN_ROOT: '/tmp/plugins/relay' }),
    { id: 'copilot', panel: false },
  )
  assert.deepEqual(
    detectHost({ COPILOT_PLUGIN_DATA: '/tmp/plugin-data/awesome-copilot/relay' }),
    { id: 'copilot', panel: false },
  )
})

test('local state follows the host: ~/.codex/relay, or the Copilot home', () => {
  const codex = { CODEX_RELAY_CONFIG: '/custom/config.json' }
  assert.equal(defaultConfigPath({}, '/home/me'), join('/home/me', '.codex', 'relay', 'config.json'))
  assert.equal(defaultConfigPath(codex, '/home/me'), codex.CODEX_RELAY_CONFIG)
  const copilot = { ...codex, COPILOT_PLUGIN_ROOT: '/x' }
  assert.equal(defaultConfigPath(copilot, '/home/me'), join('/home/me', '.copilot', 'relay', 'config.json'))
  assert.equal(
    defaultConfigPath({ ...copilot, COPILOT_HOME: '/home/me/.copilot-alt' }, '/home/me'),
    join('/home/me', '.copilot-alt', 'relay', 'config.json'),
  )
  assert.equal(
    defaultConfigPath({ ...copilot, COPILOT_HOME: 'relative/path' }, '/home/me'),
    join('/home/me', '.copilot', 'relay', 'config.json'),
  )
})

test('the Gitee helper reads only the current host config when no env token is set', async (context) => {
  const home = await mkdtemp(join(tmpdir(), 'relay-gitee-config-'))
  context.after(() => rm(home, { recursive: true, force: true }))
  const env = { CODEX_RELAY_CONFIG: join(home, 'codex.json') }
  const copilot = { ...env, COPILOT_PLUGIN_ROOT: home, COPILOT_HOME: join(home, '.copilot') }
  await mkdir(join(home, '.copilot', 'relay'), { recursive: true })
  await writeFile(env.CODEX_RELAY_CONFIG, JSON.stringify({ giteeToken: 'mock-codex' }))
  await writeFile(join(home, '.copilot', 'relay', 'config.json'), JSON.stringify({ giteeToken: 'mock-copilot' }))
  assert.equal(token(env), 'mock-codex')
  assert.equal(token(copilot), 'mock-copilot')
  assert.equal(token({ ...copilot, GITEE_TOKEN: 'mock-env' }), 'mock-env')
})
