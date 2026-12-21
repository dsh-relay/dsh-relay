// Startup and the Harness credential store. /setup/token keeps a provider
// token in the store, and startup reads it exactly once. In a real Host the
// credentials service is not visible yet when apply() runs: it stays
// invisible to ctx.get() until its file has loaded, a few hundred ms later,
// so the read has to wait for it. Cases that matter:
//   • a token kept in the store connects its provider at startup, with no
//     restart and no second save (Gitee: the gh CLI fallback cannot hide it),
//   • startup really waits: it does not conclude "no credentials" while the
//     store is still loading, and nothing is sent to the provider before the
//     token can be read,
//   • a store that is already visible costs no wait,
//   • a host that mounts no store is not held back past the grace period,
//   • a store that shows up only after the grace period still connects.
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

let passed = 0
const ok = (m) => { passed++; console.log('  ok  ', m) }
const t = async (m, fn) => { try { await fn(); ok(m) } catch (e) { console.error('  FAIL', m, '\n', e); process.exitCode = 1 } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-store-startup-'))

// ---- mock provider API: /user answers only to a token this file handed out ----

const LOGIN_BY_TOKEN = new Map([['stored-gitee-token', 'gitee-user'], ['cfg-token', 'tester']])

async function startMock() {
  const state = { tokens: [] }
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    // Gitee sends the token as a query parameter, GitHub as a header.
    const token = u.searchParams.get('access_token') ?? (req.headers.authorization ?? '').split(/\s+/).pop() ?? ''
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
    if (u.pathname === '/user') {
      state.tokens.push(token)
      const login = LOGIN_BY_TOKEN.get(token)
      return login ? send(200, { id: 7, login, name: login }) : send(401, { message: 'Bad credentials' })
    }
    if (u.pathname === '/notifications' || u.pathname === '/repos/acme/grepo/issues') return send(200, [])
    return send(404, { message: 'Not Found' })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, state, url: `http://127.0.0.1:${server.address().port}` }
}

// ---- minimal Cordis-like ctx whose credentials service appears later -----------
// Like the Host: ctx.get('credentials') answers undefined until the service is
// active, and only then does the body registered through ctx.inject run.

function makeWorld() {
  const services = {}
  const waiting = []
  const effects = []
  const logs = []
  const ctx = {
    logger: { info: (...a) => logs.push(['info', ...a]), warn: (...a) => logs.push(['warn', ...a]) },
    get: (k) => services[k],
    fiber: { entry: { id: 'entry-store' } },
    tools: { register: () => () => {}, guard: () => () => {} },
    commands: { register: () => () => {} },
    agents: { list: () => [], get: () => undefined },
    on: () => () => {},
    effect: (fn) => { const dispose = fn(); effects.push(dispose); return dispose },
    provide: (n, v) => { ctx[n] = v; return () => {} },
    webServer: { register: () => () => {} },
    inject: (names, fn) => (names.includes('credentials') && !services.credentials ? waiting.push(fn) : fn(ctx)),
  }
  return {
    ctx, logs, effects,
    /** The credentials service is already active when the plugin starts. */
    mountStore(store) { services.credentials = store },
    /** The credentials service becomes active, as it does once its file has loaded. */
    activateStore(store) { services.credentials = store; for (const fn of waiting.splice(0)) fn(ctx) },
  }
}

const storeWith = (values) => ({
  _values: new Map(Object.entries(values)),
  async resolve(name) { return this._values.has(name) ? { value: this._values.get(name) } : null },
})

// `gh auth token` would hand the plugin a real GitHub token on this machine,
// and the plugin's default dirs live under the home as well.
async function withFakeHome(fn) {
  const home = path.join(baseDir, 'fake-home')
  const prev = { HOME: process.env.HOME, PATH: process.env.PATH, GH: process.env.DSH_GH_BIN, GHT: process.env.GITHUB_TOKEN, GT: process.env.GITEE_TOKEN }
  process.env.HOME = home
  process.env.PATH = '/usr/bin:/bin'
  process.env.DSH_GH_BIN = '/usr/bin/false'
  delete process.env.GITHUB_TOKEN
  delete process.env.GITEE_TOKEN
  try { return await fn() } finally {
    for (const [key, name] of [['HOME', 'HOME'], ['PATH', 'PATH'], ['GH', 'DSH_GH_BIN'], ['GHT', 'GITHUB_TOKEN'], ['GT', 'GITEE_TOKEN']]) {
      if (prev[key] === undefined) delete process.env[name]; else process.env[name] = prev[key]
    }
  }
}

const giteeConfig = (url, dir) => ({
  provider: 'gitee', repos: ['gitee:acme/grepo'], apiBase: url, pollSeconds: 3600, watchSeconds: 3600,
  memoryFile: path.join(dir, 'memory.json'), memoryFilesDir: path.join(dir, 'files'),
})

console.log('credential store at startup')
const mock = await startMock()

await withFakeHome(async () => {
  // ---- the store shows up after apply(), as in the Host ----------------------

  const w = makeWorld()
  apply(w.ctx, giteeConfig(mock.url, path.join(baseDir, 'late-store')))
  const state = w.ctx.relay.state
  let settled = false
  state.ready.then(() => { settled = true }, () => {})

  await t('startup does not conclude while the store is still loading', async () => {
    await sleep(300)
    assert.equal(settled, false, 'state.ready settled before the store was visible')
    assert.equal(state.error, null, 'startup did not report missing credentials')
    assert.deepEqual(mock.state.tokens, [], 'nothing was sent to the provider before the token could be read')
  })

  await t('a token kept in the store connects Gitee at startup — no restart, no second save', async () => {
    w.activateStore(storeWith({ GITEE_TOKEN: 'stored-gitee-token' }))
    await state.ready
    assert.equal(state.error, null)
    assert.equal(state.provider, 'gitee')
    assert.ok(state.clients?.gitee, 'the Gitee client was built')
    assert.equal(state.viewers.gitee?.login, 'gitee-user', 'the viewer came from the stored token')
    assert.deepEqual(mock.state.tokens, ['stored-gitee-token'], 'exactly that token reached the provider')
    for (const d of w.effects) { try { d() } catch { /* already stopped */ } }
  })

  // ---- the store is already active when the plugin starts ---------------------

  await t('a store that is already visible costs no wait', async () => {
    const w2 = makeWorld()
    w2.mountStore(storeWith({ GITEE_TOKEN: 'stored-gitee-token' }))
    mock.state.tokens.length = 0
    const started = Date.now()
    apply(w2.ctx, giteeConfig(mock.url, path.join(baseDir, 'visible-store')))
    await w2.ctx.relay.state.ready
    const elapsed = Date.now() - started
    assert.equal(w2.ctx.relay.state.error, null)
    assert.equal(w2.ctx.relay.state.viewers.gitee?.login, 'gitee-user')
    assert.deepEqual(mock.state.tokens, ['stored-gitee-token'])
    assert.ok(elapsed < 1500, `startup took ${elapsed}ms: it waited for a store that was already there`)
    for (const d of w2.effects) { try { d() } catch { /* already stopped */ } }
  })

  // ---- a host that mounts no store at all --------------------------------------

  await t('a host that mounts no store still starts, once the grace period ends', async () => {
    const w3 = makeWorld()
    mock.state.tokens.length = 0
    const started = Date.now()
    apply(w3.ctx, {
      repos: ['acme/pair-mesh'], apiBase: mock.url, token: 'cfg-token', pollSeconds: 3600, watchSeconds: 3600,
      memoryFile: path.join(baseDir, 'no-store', 'memory.json'), memoryFilesDir: path.join(baseDir, 'no-store', 'files'),
    })
    await w3.ctx.relay.state.ready
    const elapsed = Date.now() - started
    assert.equal(w3.ctx.relay.state.error, null)
    assert.equal(w3.ctx.relay.state.viewers.github?.login, 'tester', 'the token from config connected GitHub as before')
    assert.ok(elapsed < 10000, `startup did not finish (${elapsed}ms)`)
    for (const d of w3.effects) { try { d() } catch { /* already stopped */ } }
  })

  // ---- the store shows up only after the grace period --------------------------

  await t('a store that shows up after the grace period still connects its provider', async () => {
    const w4 = makeWorld()
    mock.state.tokens.length = 0
    apply(w4.ctx, giteeConfig(mock.url, path.join(baseDir, 'very-late-store')))
    await w4.ctx.relay.state.ready
    assert.equal(w4.ctx.relay.state.viewers.gitee, undefined, 'startup did not wait forever for the store')
    w4.activateStore(storeWith({ GITEE_TOKEN: 'stored-gitee-token' }))
    for (let i = 0; i < 100 && !w4.ctx.relay.state.viewers.gitee; i++) await sleep(20)
    assert.equal(w4.ctx.relay.state.error, null)
    assert.equal(w4.ctx.relay.state.viewers.gitee?.login, 'gitee-user', 'the provider connected once the store was there')
    assert.deepEqual(mock.state.tokens, ['stored-gitee-token'], 'exactly that token reached the provider')
    for (const d of w4.effects) { try { d() } catch { /* already stopped */ } }
  })
})

mock.server.close()
console.log(`credential store at startup: ${passed} passed${process.exitCode ? ' (with failures)' : ''}`)
process.exit(process.exitCode ?? 0)
