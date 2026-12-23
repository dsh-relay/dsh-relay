import { execFile, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const HHMM = /^(?:[01]\d|2[0-3]):[0-5]\d$/

export const DEFAULT_NOTIFICATION_PREFS = Object.freeze({
  enabled: true,
  quiet: false,
  start: '22:00',
  end: '08:00',
})

const asBool = (value, fallback) => typeof value === 'boolean' ? value : fallback
const asTime = (value, fallback) => HHMM.test(String(value ?? '')) ? String(value) : fallback

export function normalizeNotificationPrefs(input = {}, fallback = DEFAULT_NOTIFICATION_PREFS) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const enabled = asBool(source.enabled, fallback.enabled)
  return {
    enabled,
    quiet: enabled ? asBool(source.quiet, fallback.quiet) : false,
    start: asTime(source.start, fallback.start),
    end: asTime(source.end, fallback.end),
  }
}

export function localHHMM(date = new Date()) {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

export function inQuietHours(prefs, time) {
  if (!prefs?.quiet || !HHMM.test(prefs.start || '') || !HHMM.test(prefs.end || '')) return false
  return prefs.start <= prefs.end
    ? time >= prefs.start && time < prefs.end
    : time >= prefs.start || time < prefs.end
}

function whichBinary(name) {
  if (!name) return ''
  if (name.includes('/')) return existsSync(name) ? name : ''
  try {
    const probe = spawnSync('which', [name], { encoding: 'utf8', timeout: 1000 })
    if (probe.status === 0) return String(probe.stdout || '').trim().split(/\r?\n/)[0] || ''
  } catch { /* missing lookup tool */ }
  return ''
}

function firstBinary(names) {
  for (const name of names) {
    const found = whichBinary(name)
    if (found) return found
  }
  return ''
}

export function findNotifier({ env = process.env, platform = process.platform, home = homedir() } = {}) {
  if (platform === 'darwin') {
    const terminalNotifier = firstBinary([
      env.CODEX_RELAY_TERMINAL_NOTIFIER,
      'terminal-notifier',
      '/opt/homebrew/bin/terminal-notifier',
      '/usr/local/bin/terminal-notifier',
      join(home, '.homebrew/bin/terminal-notifier'),
    ])
    if (terminalNotifier) {
      return { supported: true, platform, tool: 'terminal-notifier', command: terminalNotifier }
    }
    const osascript = firstBinary([env.CODEX_RELAY_OSASCRIPT, '/usr/bin/osascript', 'osascript'])
    if (osascript) return { supported: true, platform, tool: 'osascript', command: osascript }
  }
  if (platform === 'linux') {
    const notifySend = firstBinary([
      env.CODEX_RELAY_NOTIFY_SEND,
      'notify-send',
      '/usr/bin/notify-send',
      '/usr/local/bin/notify-send',
    ])
    if (notifySend) return { supported: true, platform, tool: 'notify-send', command: notifySend }
  }
  return { supported: false, platform, tool: '', command: '' }
}

const clip = (value, max) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

const shellQuote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`

export function notificationCommand(notifier, { title = '接力', body = '', clickUrl = '' } = {}) {
  if (!notifier?.supported || !notifier.command) return null
  const safeTitle = clip(title, 60) || '接力'
  const safeBody = clip(body, 240)
  if (notifier.tool === 'terminal-notifier') {
    const jump = clickUrl ? ['-execute', `/usr/bin/open ${shellQuote(clickUrl)}`] : []
    return {
      command: notifier.command,
      args: ['-title', safeTitle, '-message', safeBody, '-group', 'relay', '-activate', 'com.openai.codex', '-sound', 'default', ...jump],
    }
  }
  if (notifier.tool === 'osascript') {
    const appleString = (value) => String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]+/g, ' ')
    return {
      command: notifier.command,
      args: ['-e', `display notification "${appleString(safeBody)}" with title "${appleString(safeTitle)}" sound name "default"`],
    }
  }
  if (notifier.tool === 'notify-send') {
    return { command: notifier.command, args: ['-a', 'Relay', '-u', 'normal', safeTitle, safeBody] }
  }
  return null
}

export async function sendNativeNotification(notifier, payload, exec = execFileAsync) {
  const command = notificationCommand(notifier, payload)
  if (!command) return false
  try {
    await exec(command.command, command.args, { timeout: 5000 })
    return true
  } catch {
    return false
  }
}

export class NotificationStore {
  #file
  #prefs = { ...DEFAULT_NOTIFICATION_PREFS }
  #seen = new Set()
  #tail = Promise.resolve()

  constructor({ file }) {
    this.#file = file
  }

  async load() {
    try {
      const parsed = JSON.parse(await readFile(this.#file, 'utf8'))
      if (parsed && typeof parsed === 'object') {
        this.#prefs = normalizeNotificationPrefs(parsed.prefs || parsed)
        this.#seen = new Set(
          (Array.isArray(parsed.seen) ? parsed.seen : [])
            .filter((key) => typeof key === 'string' && key)
            .slice(-800),
        )
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.#prefs = { ...DEFAULT_NOTIFICATION_PREFS }
        this.#seen = new Set()
      }
    }
  }

  prefs() {
    return { ...this.#prefs }
  }

  seen() {
    return new Set(this.#seen)
  }

  /** Re-read what another Codex process wrote before claiming a new alert. */
  async reload() {
    try {
      const parsed = JSON.parse(await readFile(this.#file, 'utf8'))
      if (!parsed || typeof parsed !== 'object') return
      this.#prefs = normalizeNotificationPrefs(parsed.prefs || parsed)
      const merged = new Set(this.#seen)
      for (const key of Array.isArray(parsed.seen) ? parsed.seen : []) {
        if (typeof key === 'string' && key) merged.add(key)
      }
      this.#seen = new Set([...merged].slice(-800))
    } catch { /* keep the local state when the shared file is absent or unreadable */ }
  }

  async update(patch = {}) {
    if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') throw new Error('enabled must be a boolean')
    if (patch.quiet !== undefined && typeof patch.quiet !== 'boolean') throw new Error('quiet must be a boolean')
    for (const key of ['start', 'end']) {
      if (patch[key] !== undefined && !HHMM.test(String(patch[key]))) throw new Error(`${key} must be HH:MM`)
    }
    const next = normalizeNotificationPrefs({ ...this.#prefs, ...patch }, this.#prefs)
    this.#prefs = next
    return this.#save().then(() => ({ ...next }))
  }

  markSeen(keys = [], activeKeys = []) {
    for (const key of keys) {
      if (typeof key === 'string' && key) this.#seen.add(key)
    }
    if (this.#seen.size > 500) {
      const keep = new Set([...this.#seen].slice(-500))
      for (const key of activeKeys) {
        if (typeof key === 'string' && key) keep.add(key)
      }
      this.#seen = new Set([...keep].slice(-800))
    }
    return this.#save()
  }

  flush() {
    return this.#tail.catch(() => {})
  }

  #save() {
    this.#tail = this.#tail.catch(() => {}).then(async () => {
      await mkdir(dirname(this.#file), { recursive: true, mode: 0o700 })
      const temporary = `${this.#file}.${randomUUID()}.tmp`
      await writeFile(temporary, JSON.stringify({
        version: 1,
        prefs: this.#prefs,
        seen: [...this.#seen],
      }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      try {
        await rename(temporary, this.#file)
      } catch (error) {
        await unlink(temporary).catch(() => {})
        throw error
      }
    })
    return this.#tail
  }
}
