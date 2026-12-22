import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { DEFAULT_NOTIFICATION_PREFS, NotificationStore, normalizeNotificationPrefs } from '../lib/notifications.js'
import { RelayRuntime } from '../src/runtime.js'

test('desktop notifications are on by default and an explicit off is kept', async (t) => {
  assert.equal(DEFAULT_NOTIFICATION_PREFS.enabled, true)
  assert.equal(normalizeNotificationPrefs({}).enabled, true)
  assert.equal(normalizeNotificationPrefs({ enabled: false }).enabled, false)

  const directory = await mkdtemp(join(tmpdir(), 'codex-relay-notifications-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const fresh = new NotificationStore({ file: join(directory, 'fresh.json') })
  await fresh.load()
  assert.equal(fresh.prefs().enabled, true)

  const offFile = join(directory, 'off.json')
  await writeFile(offFile, JSON.stringify({ version: 1, prefs: { enabled: false }, seen: [] }))
  const off = new NotificationStore({ file: offFile })
  await off.load()
  assert.equal(off.prefs().enabled, false)
})

test('notifications report off when the system has no notifier', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-relay-notify-support-'))
  const unsupported = new RelayRuntime({
    configPath: join(directory, 'config.json'),
    home: directory,
    codexHome: join(directory, '.codex'),
    env: { CODEX_RELAY_NO_GH: '1' },
    platform: 'win32',
  })
  t.after(async () => {
    await unsupported.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  })
  await unsupported.init()
  const info = unsupported.notificationsInfo()
  assert.equal(info.support.supported, false)
  assert.equal(info.prefs.enabled, false)
  assert.equal(await unsupported.startBackground(), false)
})

test('default prefs start background notifications when a notifier is available', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-relay-notify-default-'))
  const runtime = new RelayRuntime({
    configPath: join(directory, 'config.json'),
    home: directory,
    codexHome: join(directory, '.codex'),
    env: { CODEX_RELAY_NO_GH: '1' },
    notify: async () => true,
  })
  t.after(async () => {
    await runtime.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  })
  await runtime.init()
  const info = runtime.notificationsInfo()
  assert.equal(info.support.supported, true)
  assert.equal(info.prefs.enabled, true)
  assert.equal(await runtime.startBackground(), true)
})
