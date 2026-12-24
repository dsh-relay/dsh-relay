import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { DEFAULT_NOTIFICATION_PREFS, NotificationStore, normalizeNotificationPrefs, notificationCommand } from '../lib/notifications.js'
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

test('terminal-notifier opens the jump link when the notification is clicked', () => {
  const notifier = { supported: true, tool: 'terminal-notifier', command: '/opt/homebrew/bin/terminal-notifier' }
  const url = "codex://threads/abc?browserUrl=http://127.0.0.1:1/i/t/c/x/?repo=o%2Fr&number=IL5D4T&comment=90"
  const command = notificationCommand(notifier, { title: '接力', body: '新消息', clickUrl: url })
  assert.ok(command)
  const at = command.args.indexOf('-execute')
  assert.ok(at >= 0, 'a clickable link adds -execute')
  assert.ok(command.args[at + 1].startsWith('/usr/bin/open '), 'click action opens the deep link')
  assert.ok(command.args[at + 1].includes(url), 'the deep link carries the thread and comment')
  assert.equal(notificationCommand(notifier, { title: '接力', body: '新消息' }).args.includes('-execute'), false, 'no link: plain notification')
})

test('Copilot CLI polls on demand and does not start desktop notifications', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'copilot-relay-notify-'))
  const runtime = new RelayRuntime({
    home: directory,
    env: { COPILOT_PLUGIN_ROOT: directory, CODEX_RELAY_NO_GH: '1' },
    notify: async () => assert.fail('CLI should not send desktop notifications'),
  })
  context.after(async () => {
    await runtime.close()
    await rm(directory, { recursive: true, force: true })
  })
  assert.equal(await runtime.startBackground(), false)
  assert.equal(runtime.notificationsInfo().prefs.enabled, false)
  assert.equal(runtime.connectionPromise, null)
})

test('a single notification carries its inbox target and resolves a click URL', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-relay-notify-jump-'))
  const delivered = []
  const runtime = new RelayRuntime({
    configPath: join(directory, 'config.json'),
    home: directory,
    codexHome: join(directory, '.codex'),
    env: { CODEX_RELAY_NO_GH: '1' },
    notify: async (payload) => { delivered.push(payload); return true },
  })
  runtime.notificationJumpResolver = async (jump) => `codex://threads/test?browserUrl=http://127.0.0.1/i/?repo=${encodeURIComponent(jump.repo)}&number=${jump.number}&comment=${jump.commentId}`
  t.after(async () => {
    await runtime.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  })
  await runtime.init()
  runtime.inbox.push({ repo: 'Levinthal/trace', number: 'IL5D4T', title: 'Random', reason: 'mention', triggerId: '90' })
  await runtime.notifyPendingOnce()
  assert.equal(delivered.length, 1)
  assert.deepEqual(delivered[0].jump, { repo: 'Levinthal/trace', number: 'IL5D4T', commentId: '90' })
  assert.match(delivered[0].clickUrl, /number=IL5D4T&comment=90/)
})

test('two processes deliver one desktop notification for the same mention', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-relay-notify-shared-'))
  const delivered = []
  const make = () => new RelayRuntime({
    configPath: join(directory, 'config.json'),
    home: directory,
    codexHome: join(directory, '.codex'),
    env: { CODEX_RELAY_NO_GH: '1' },
    notify: async (payload) => { delivered.push(payload); return true },
  })
  const first = make()
  const second = make()
  t.after(async () => {
    await first.close().catch(() => {})
    await second.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  })
  await first.init()
  await second.init()
  const mention = { repo: 'acme/demo', number: 1, reason: 'mention', title: 'one', triggerId: '90' }
  first.inbox.push(mention)
  second.inbox.push(mention)
  await Promise.all([first.persistInbox(), second.persistInbox()])
  await Promise.all([first.notifyPendingOnce(), second.notifyPendingOnce()])
  assert.equal(delivered.length, 1, 'the shared seen list stops the second process from alerting again')
})
