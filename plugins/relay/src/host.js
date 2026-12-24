import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

export function detectHost(env = process.env) {
  const copilot = Boolean(env.COPILOT_PLUGIN_ROOT || env.COPILOT_PLUGIN_DATA)
  return copilot ? { id: 'copilot', panel: false } : { id: 'codex', panel: true }
}

export function defaultConfigPath(env = process.env, home = homedir()) {
  if (detectHost(env).id === 'copilot') {
    const root = String(env.COPILOT_HOME || '').trim()
    return join(isAbsolute(root) ? root : join(home, '.copilot'), 'relay', 'config.json')
  }
  return String(env.CODEX_RELAY_CONFIG || '').trim() || join(home, '.codex', 'relay', 'config.json')
}
