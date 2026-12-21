// Host slash commands (/relay help, /relay-doctor and the inbox gate), the
// bundled skills + systemPrompt registration, the external-wake read-only
// sandbox, listCommentsPage's Link-header pagination and the panel routes /
// GitHub edges the older suites do not reach.
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { apply } from '../index.js'
import { GitHubClient, GitHubError, normalizeRepo } from '../lib/github.js'
import { createApiHandler } from '../lib/http-api.js'
import { Inbox } from '../lib/inbox.js'

let passed = 0
const ok = (m) => { passed++; console.log('  ok  ', m) }
const t = async (m, fn) => { try { await fn(); ok(m) } catch (e) { console.error('  FAIL', m, '\n', e); process.exitCode = 1 } }

// /relay-doctor reads ~/.dsh/.credentials.yaml: point $HOME at a temp dir so
// the real one is never touched.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-cmds-home-'))
process.env.HOME = home

// ---- mock GitHub REST server --------------------------------------------------

const threadIssue = {
  number: 12, title: '后端通讯协议', state: 'open', user: { login: 'xiaoli' }, comments: 1, id: 7012,
  created_at: '2026-12-18T10:00:00Z', updated_at: '2026-12-19T10:00:00Z',
  html_url: 'https://github.com/acme/pair-mesh/issues/12', body: '先聊协议', labels: [], assignees: [],
}
const channelIssue = { ...threadIssue, number: 11, title: '#入门', id: 7011, html_url: 'https://github.com/acme/pair-mesh/issues/11', labels: [{ name: 'channel' }] }
const mockState = {
  latest12: { id: 501, user: { login: 'xiaoli' }, body: '@tester 你怎么看？', created_at: '2026-12-19T09:59:00Z', html_url: 'https://github.com/acme/pair-mesh/issues/12#issuecomment-501' },
  thread12: null,
  thread11: null,
  posted: [],
}
const mock = await new Promise((resolve) => {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    const p = u.pathname
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
    if (req.method === 'GET' && p === '/user') return send(200, { id: 123, login: 'tester', name: 'Tester' })
    if (req.method === 'GET' && p === '/notifications') return send(200, [])
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh') return send(200, { id: 9001, full_name: 'acme/pair-mesh', private: true, html_url: 'https://github.com/acme/pair-mesh', permissions: { push: true } })
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh/contents/.pair/CONVENTIONS.md') return send(500, { message: 'conventions backend down' })
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh/issues') return send(200, [threadIssue])
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh/issues/12') return send(200, threadIssue)
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh/issues/12/comments') return send(200, mockState.thread12 ?? [mockState.latest12].filter(Boolean))
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh/issues/11') return send(200, channelIssue)
    if (req.method === 'GET' && p === '/repos/acme/pair-mesh/issues/11/comments') return send(200, mockState.thread11 ?? [])
    if (req.method === 'POST' && p === '/repos/acme/pair-mesh/issues/12/comments') {
      let raw = ''; req.on('data', (c) => { raw += c }); req.on('end', () => {
        const parsed = JSON.parse(raw || '{}')
        const c = { id: 600 + mockState.posted.length, user: { login: 'tester' }, body: parsed.body, created_at: `2026-12-19T11:00:0${mockState.posted.length}Z`, html_url: `posted-${600 + mockState.posted.length}`, replyTo: null }
        mockState.posted.push(c)
        send(201, c)
      })
      return
    }
    send(404, { message: 'Not Found' })
  })
  server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }))
})

// ---- minimal Cordis-like ctx (records skills / systemPrompt / commands) -------

function makeCtx() {
  const tools = []
  const commands = new Map()
  const handlers = new Map()
  const effects = []
  const skills = []
  const sections = []
  const agentMap = new Map()
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    get: () => undefined,
    fiber: undefined,
    tools: { register: (tool) => { tools.push(tool); return () => {} }, guard: () => () => {} },
    commands: { register: (def) => { commands.set(def.name, def); return () => commands.delete(def.name) } },
    agents: { list: () => [...agentMap.values()], get: (id) => agentMap.get(id), currentInitiator: () => { throw new Error('no initiator context') } },
    on: (ev, fn) => { if (!handlers.has(ev)) handlers.set(ev, []); handlers.get(ev).push(fn); return () => {} },
    effect: (fn) => { const dispose = fn(); effects.push(dispose); return dispose },
    inject: (_names, fn) => fn(ctx),
    provide: (n, v) => { ctx[n] = v; return () => {} },
    webServer: { register: () => {} },
    skills: { register: (s) => skills.push(s) },
    systemPrompt: { section: (s) => sections.push(s) },
  }
  return { ctx, tools, commands, handlers, effects, skills, sections, agentMap }
}
const fire = (world, ev, payload) => (world.handlers.get(ev) || []).forEach((fn) => fn(payload))

const baseConfig = (dir, extra = {}) => ({
  repos: ['acme/pair-mesh', 'acme/ui'], chatRepo: 'acme/chat', channelLabel: 'channel',
  apiBase: mock.url, token: 'test-token', pollSeconds: 3600, watchSeconds: 3600,
  memoryFile: path.join(dir, 'memory.json'), memoryFilesDir: path.join(dir, 'files'),
  followupFile: path.join(dir, 'followups.json'), usageFile: path.join(dir, 'usage.json'),
  ...extra,
})

console.log('host commands coverage')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-cmds-'))
const world = makeCtx()
apply(world.ctx, baseConfig(dir))
const gc = world.ctx.relay
await gc.state.ready
assert.equal(gc.state.error, null, 'startup should connect to the mock')
const cmd = (n) => world.commands.get(n)
const tool = (n) => world.tools.find((x) => x.name === n)
const steeredA = []
assert.ok(cmd('relay') && cmd('relay-doctor'), 'the two commands are registered on ctx.commands')

await t('bundled skills are registered from the plugin directory with their frontmatter', () => {
  assert.deepEqual(world.skills.map((s) => s.name).sort(), ['gitee-issue', 'github-issue', 'relay', 'relay-project-document'])
  for (const s of world.skills) {
    assert.equal(s.source, 'bundled', s.name)
    assert.ok(s.description.length > 20, s.name + ' has the frontmatter description')
    assert.ok(s.content.startsWith('#'), s.name + ' keeps the markdown body')
    assert.ok(s.path.endsWith(path.join('skills', s.name, 'SKILL.md')), s.name + ' points at its file')
    assert.equal(s.resourceBase.kind, 'directory')
  }
  const section = world.sections.find((x) => x.name === 'relay:issues-api-only')
  assert.equal(section.order, 50)
  assert.match(section.text, /gh issue create/)
  assert.match(section.text, /never computer use/i)
})

await t('/relay explains the views, tools and commands of this Host', async () => {
  const r = await cmd('relay').handler({})
  assert.equal(r.kind, 'success')
  for (const needle of ['relay_task', '/relay-doctor', 'relay_request', 'docs/ONBOARDING.md', '@login']) {
    assert.ok(r.text.includes(needle), 'mentions ' + needle)
  }
})

await t('/relay-doctor reports the connection, repos and token sources', async () => {
  const prevGh = process.env.GITHUB_TOKEN, prevGitee = process.env.GITEE_TOKEN
  const prevDshHome = process.env.DSH_HOME
  delete process.env.GITHUB_TOKEN
  delete process.env.GITEE_TOKEN
  process.env.DSH_HOME = path.join(home, '.dsh')
  try {
    fs.rmSync(path.join(home, '.dsh', '.credentials.yaml'), { force: true })
    const r1 = await cmd('relay-doctor').handler({})
    assert.equal(r1.kind, 'success')
    assert.match(r1.text, /connection: OK — @tester/)
    assert.match(r1.text, /repos: acme\/pair-mesh, acme\/ui/)
    assert.match(r1.text, /chatRepo: acme\/chat/)
    assert.match(r1.text, /GITHUB_TOKEN: not found \(gh CLI may still work/)
    assert.match(r1.text, /GITEE_TOKEN: not found/)
    assert.equal(r1.text.includes('Tip:'), false, 'no tip when connected')

    fs.mkdirSync(path.join(home, '.dsh'), { recursive: true })
    fs.writeFileSync(path.join(home, '.dsh', '.credentials.yaml'), 'GITHUB_TOKEN: ghp_ref\nGITEE_TOKEN: gts_ref\n')
    const r2 = await cmd('relay-doctor').handler({})
    assert.match(r2.text, /GITHUB_TOKEN: credentials ref/)
    assert.match(r2.text, /GITEE_TOKEN: credentials ref/)

    process.env.GITEE_TOKEN = 'env-token'
    const r3 = await cmd('relay-doctor').handler({})
    assert.match(r3.text, /GITEE_TOKEN: env/)
  } finally {
    if (prevGh === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = prevGh
    if (prevGitee === undefined) delete process.env.GITEE_TOKEN; else process.env.GITEE_TOKEN = prevGitee
    if (prevDshHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevDshHome
  }
})

await t('/relay-doctor reports a failed connection with a tip', async () => {
  const badWorld = makeCtx()
  const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-cmds-off-'))
  apply(badWorld.ctx, baseConfig(badDir, { repos: ['oops no slash'] }))
  await badWorld.ctx.relay.state.ready
  assert.match(badWorld.ctx.relay.state.error, /invalid repository/)
  const r = await badWorld.commands.get('relay-doctor').handler({})
  assert.equal(r.kind, 'error')
  assert.match(r.text, /connection: FAILED — invalid repository/)
  assert.match(r.text, /Tip: check the token/)
  for (const d of badWorld.effects) { try { d() } catch { /* already stopped */ } }
})

await t('a plain @mention parks a preview in the inbox and /relay-inbox lists it', async () => {
  assert.equal((await cmd('relay-inbox').handler({})).text, 'No follow-ups waiting.')
  await gc.onEvent({ repo: 'acme/pair-mesh', number: 12, reason: 'mention', title: '后端通讯协议', url: 'u12', updatedAt: '2026-12-19T10:00:00Z', type: 'Issue' })
  const [entry] = gc.inbox.list()
  assert.equal(entry.repo, 'acme/pair-mesh')
  assert.equal(entry.reason, 'mention')
  assert.equal(entry.preview.author, 'xiaoli')
  assert.equal(entry.preview.body, '@tester 你怎么看？')
  assert.equal(entry.triggerId, '501')
  const listed = await cmd('relay-inbox').handler({})
  assert.match(listed.text, /acme\/pair-mesh#12/)
})

await t('/relay-dismiss drops a parked notification; bad input answers usage', async () => {
  const seq = gc.inbox.list()[0].seq
  assert.equal((await cmd('relay-dismiss').handler({})).text, 'Usage: /relay-dismiss <number>', 'a missing argument answers usage too')
  assert.equal((await cmd('relay-dismiss').handler({ rawInput: 'x' })).text, 'Usage: /relay-dismiss <number>')
  const r = await cmd('relay-dismiss').handler({ rawInput: String(seq) })
  assert.equal(r.kind, 'success')
  assert.match(r.text, new RegExp(`Discarded #${seq} \\(acme/pair-mesh#12\\)`))
  assert.equal((await cmd('relay-dismiss').handler({ rawInput: String(seq) })).kind, 'error')
  assert.deepEqual(gc.inbox.list(), [])
})

await t('/relay-accept delivers into the Session, keeps the entry on failure', async () => {
  mockState.latest12 = { ...mockState.latest12, id: 502, body: '@tester /agent 请总结这个线程', created_at: '2026-12-19T10:05:00Z' }
  await gc.onEvent({ repo: 'acme/pair-mesh', number: 12, reason: 'mention', title: '后端通讯协议', url: 'u12', type: 'Issue' })
  const seq = gc.inbox.list()[0].seq
  const noAgent = { id: 'agent-1', session: { header: { origin: 'main' } }, steer: () => { throw 'boom' } }
  fire(world, 'agent/created', { agent: noAgent })

  assert.match((await cmd('relay-accept').handler({})).text, /Usage: \/relay-accept/)
  assert.match((await cmd('relay-accept').handler({ rawInput: 'x' })).text, /Usage: \/relay-accept/)
  assert.equal((await cmd('relay-accept').handler({ rawInput: String(seq) })).text, 'No Session to deliver into: run /relay-accept from a Session composer.')
  assert.match((await cmd('relay-accept').handler({ agent: noAgent, rawInput: '999' })).text, /No parked GitHub notification #999/)
  const failed = await cmd('relay-accept').handler({ agent: noAgent, rawInput: String(seq) })
  assert.match(failed.text, new RegExp(`Could not deliver #${seq}: boom`))
  assert.equal(gc.inbox.list().length, 1, 'the parked entry is back for a retry')

  const good = { id: 'agent-1', session: { header: { origin: 'main' } }, steer: (m) => steeredA.push(m) }
  fire(world, 'agent/created', { agent: good })
  const retriedSeq = gc.inbox.list()[0].seq
  const done = await cmd('relay-accept').handler({ agent: good, rawInput: String(retriedSeq) })
  assert.equal(done.kind, 'success')
  assert.match(done.text, new RegExp(`Delivered #${retriedSeq} \\(acme/pair-mesh#12\\) into its thread conversation \\(agent-1\\)`))
  assert.equal(steeredA.length, 1, 'the Agent received the parked event')
  assert.equal(gc.inbox.list().length, 0)
})

await t('/relay-permit grants, revokes and validates; /relay-revoke answers both ways', async () => {
  assert.match((await cmd('relay-permit').handler({})).text, /Usage: \/relay-permit/)
  assert.match((await cmd('relay-permit').handler({ rawInput: '' })).text, /Usage: \/relay-permit/)
  assert.match((await cmd('relay-permit').handler({ rawInput: 'bogus' })).text, /Unknown behaviour bogus/)
  assert.match((await cmd('relay-permit').handler({ rawInput: 'code.modify abc' })).text, /minutes must be a positive number/)
  const forever = await cmd('relay-permit').handler({ rawInput: 'code.modify' })
  assert.match(forever.text, /Allowed code\.modify until restart/)
  const timed = await cmd('relay-permit').handler({ rawInput: 'code.modify 5' })
  assert.match(timed.text, /Allowed code\.modify until .+ \/relay-permit code\.modify 0 revokes\./)
  assert.match((await cmd('relay-permit').handler({ rawInput: 'code.modify 0' })).text, /Revoked code\.modify\./)
  assert.match((await cmd('relay-revoke').handler({})).text, /Usage: \/relay-revoke/)
  assert.match((await cmd('relay-revoke').handler({ rawInput: 'bogus' })).text, /Usage: \/relay-revoke/)
  assert.match((await cmd('relay-revoke').handler({ rawInput: 'code.modify' })).text, /code\.modify had no grant\./)
})

await t('an Agent Request marker parks for human admission even when its kind is permitted', async () => {
  const inboxLen = gc.inbox.list().length
  const steeredBefore = steeredA.length
  const marker = (kind) => `<!-- relay-request {"id":"ra1b2c3d4e5","kind":"${kind}","from":"xiaoli","to":"tester","at":1766000000000} -->`
  await cmd('relay-permit').handler({ rawInput: 'read.public' })

  mockState.latest12 = { id: 700, user: { login: 'xiaoli' }, body: '@tester 请帮我 review 协议\n\n' + marker('review'), created_at: '2026-12-19T10:20:00Z', html_url: '' }
  await gc.onEvent({ repo: 'acme/pair-mesh', number: 12, reason: 'mention', title: '后端通讯协议', url: 'u12', type: 'Issue' })
  assert.equal(gc.inbox.list().length, inboxLen + 1, 'a request marker is public text that anyone can forge: even a permitted kind parks')
  assert.equal(steeredA.length, steeredBefore, 'nothing is delivered before the human admits it')
  const parked = gc.inbox.list().at(-1)
  assert.equal(parked.reason, 'request')
  assert.equal(parked.requestId, 'ra1b2c3d4e5')
  assert.equal(parked.requestKind, 'review')
  assert.equal(parked.from, 'xiaoli')
  assert.equal(parked.preview.author, 'xiaoli')

  // Admission is the human's /relay-accept; the wake still runs in the request sandbox.
  const admitted = { id: 'agent-1', session: { header: { origin: 'main' } }, steer: (m) => steeredA.push(m) }
  const accepted = await cmd('relay-accept').handler({ agent: admitted, rawInput: String(parked.seq) })
  assert.equal(accepted.kind, 'success')
  assert.equal(steeredA.length, steeredBefore + 1, 'the admitted request reaches the Session')
  assert.equal(gc.requestWindows.get('agent-1').reason, 'request', 'the request wake is sandboxed as a request')
  assert.match(steeredA.at(-1).content.map((c) => c.text || '').join('\n'), /请帮我 review 协议/)

  mockState.latest12 = { ...mockState.latest12, id: 701, body: '@tester 接手这个任务\n\n' + marker('handoff'), created_at: '2026-12-19T10:25:00Z', html_url: '' }
  await gc.onEvent({ repo: 'acme/pair-mesh', number: 12, reason: 'mention', title: '后端通讯协议', url: 'u12', type: 'Issue' })
  const handoff = gc.inbox.list().find((e) => e.reason === 'request')
  assert.ok(handoff, 'a handoff parks the same way, for the human')
  assert.equal(handoff.requestId, 'ra1b2c3d4e5')
  assert.equal(handoff.from, 'xiaoli')
  assert.equal(handoff.preview.author, 'xiaoli')
  assert.equal(steeredA.length, steeredBefore + 1, 'a handoff is never delivered on its own')
  gc.requestWindows.close('agent-1')
})

await t('a reply to a sent request is routed back into the asking Session', async () => {
  const steeredBefore = steeredA.length
  const asked = await tool('relay_request').execute({ action: 'ask', repo: 'acme/pair-mesh', number: '12', to: 'alice', text: '帮我看看协议' }, { agent: { id: 'agent-1' } })
  const parent = mockState.posted.at(-1)
  assert.ok(parent.body.includes(asked.request.id), 'the posted comment carries the request marker')
  mockState.thread12 = [
    parent,
    { id: 710, user: { login: 'alice' }, body: '@tester 答复来了\n\n<!-- dsh-reply-to:' + parent.id + ' -->', created_at: '2026-12-19T11:30:00Z' },
  ]
  await gc.onEvent({ repo: 'acme/pair-mesh', number: 12, reason: 'mention', title: '后端通讯协议', url: 'u12', type: 'Issue' })
  assert.equal(steeredA.length, steeredBefore + 1, 'the answer is delivered into the asking Session')
  assert.match(steeredA.at(-1).content.map((c) => c.text || '').join('\n'), /答复来了/)
  assert.equal(gc.requestWindows.get('agent-1').reason, 'answered')
  gc.requestWindows.close('agent-1')
  mockState.thread12 = null
})

await t('a mention on a provider that is not connected parks for the human, it is not lost', async () => {
  const before = gc.inbox.list().length
  await gc.onEvent({ repo: 'gitee:acme/pair-mesh', number: 5, reason: 'mention', title: 'gitee 线程', url: 'u', type: 'Issue' })
  assert.equal(gc.inbox.list().length, before + 1, 'a routing failure parks the notification instead of dropping it')
  const parked = gc.inbox.list().at(-1)
  assert.equal(parked.repo, 'gitee:acme/pair-mesh')
  assert.equal(parked.number, 5)
  assert.equal(parked.reason, 'mention')
})

await t('mention routing survives a reply whose parent is missing and parks it for the human', async () => {
  mockState.thread12 = [{ id: 900, user: { login: 'alice' }, body: '@tester 看看这里\n\n<!-- dsh-reply-to:99999 -->', created_at: '2026-12-19T12:00:00Z', html_url: 'c900' }]
  await gc.onEvent({ repo: 'acme/pair-mesh', number: 12, reason: 'mention', title: '后端通讯协议', url: 'u12', type: 'Issue' })
  const parked = gc.inbox.list().at(-1)
  assert.equal(parked.reason, 'mention', 'a reply to a vanished comment is still a human mention')
  assert.equal(parked.preview.author, 'alice')
  mockState.thread12 = null
})

await t('a channel-thread reply walk keeps the root comment on the wake', async () => {
  const body = (id, parent) => '麻烦 @tester /agent 答疑\n\n<!-- dsh-reply-to:' + parent + ' -->'
  mockState.thread11 = [
    { id: 4001, user: { login: 'bob' }, body: '怎么开始？', created_at: '2026-12-19T08:00:00Z', html_url: 'c4001' },
    { id: 4002, user: { login: 'carol' }, body: body(4002, 4001), created_at: '2026-12-19T08:05:00Z', html_url: 'c4002' },
    { id: 4003, user: { login: 'dave' }, body: body(4003, 4002), created_at: '2026-12-19T08:10:00Z', html_url: 'c4003' },
  ]
  await gc.onEvent({ repo: 'acme/pair-mesh', number: 11, reason: 'mention', title: '#入门', url: 'u11', type: 'Issue' })
  const parked = gc.inbox.list().at(-1)
  assert.equal(parked.number, 11)
  assert.equal(parked.rootCommentId, '4001', 'the walk reaches the root of the reply chain')
  assert.equal(parked.isChannel, true, 'a labelled channel thread stays channel-scoped')
  mockState.thread11 = null
})

await t('own comments and comment-less threads enrich the parked entry differently', async () => {
  const before = gc.inbox.list().length
  mockState.latest12 = { id: 800, user: { login: 'tester' }, body: '自己补一句', created_at: '2026-12-19T12:10:00Z', html_url: 'c800' }
  await gc.onEvent({ repo: 'acme/pair-mesh', number: 12, reason: 'comment', title: '后端通讯协议', url: 'u12', type: 'Issue' })
  assert.equal(gc.inbox.list().length, before, 'my own comment is never news for me')

  mockState.thread12 = []
  await gc.onEvent({ repo: 'acme/pair-mesh', number: 12, reason: 'comment', title: '后端通讯协议', url: 'u12', type: 'Issue' })
  const parked = gc.inbox.list().at(-1)
  assert.equal(gc.inbox.list().length, before + 1, 'a notification with no comments still parks')
  assert.equal(parked.preview.body, '先聊协议', 'the thread body stands in for the missing comments')
  mockState.thread12 = null
})

await t('an answer to an agent-less request parks in the inbox instead of steering', async () => {
  const asked = await tool('relay_request').execute({ action: 'ask', repo: 'acme/pair-mesh', number: '12', to: 'alice', text: '没有会话的请求' }, {})
  const parent = mockState.posted.at(-1)
  mockState.thread12 = [
    parent,
    { id: 810, user: { login: 'alice' }, body: '@tester 稍后答复\n\n<!-- dsh-reply-to:' + parent.id + ' -->', created_at: '2026-12-19T12:20:00Z', html_url: 'c810' },
  ]
  fire(world, 'agent/disposed', { agent: { id: 'agent-1' } })
  await gc.onEvent({ repo: 'acme/pair-mesh', number: 12, reason: 'mention', title: '后端通讯协议', url: 'u12', type: 'Issue' })
  const answered = gc.inbox.list().find((e) => e.reason === 'answered')
  assert.ok(answered, 'no addressable Session means the answer waits in the inbox')
  assert.equal(answered.requestId, asked.request.id)
  mockState.thread12 = null
})

// ---- external-wake sandbox (every wake opens a read-only window) --------------

const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-cmds-b-'))
const worldB = makeCtx()
apply(worldB.ctx, baseConfig(dirB, { inbound: 'steer', readOnlyMaxSteps: 2 }))
const gcB = worldB.ctx.relay
await gcB.state.ready
const steeredB = []
const agent2 = { id: 'agent-2', session: { header: { origin: 'main' } }, steer: (m) => steeredB.push(m) }
fire(worldB, 'agent/created', { agent: agent2 })

await t('an accepted @mention wake steers the Agent and sandboxes it (no local file tools)', async () => {
  mockState.latest12 = { id: 502, user: { login: 'xiaoli' }, body: '@tester /agent 请总结这个线程', created_at: '2026-12-19T10:05:00Z', html_url: 'c502' }
  await gcB.onEvent({ repo: 'acme/pair-mesh', number: 12, reason: 'mention', title: '后端通讯协议', url: 'u12', type: 'Issue' })
  assert.equal(steeredB.length, 1, 'inbound=steer wakes the default Session directly')
  const text = steeredB[0].content.map((c) => c.text || '').join('\n')
  assert.match(text, /acme\/pair-mesh#12/)

  const win = gcB.requestWindows.get('agent-2')
  assert.ok(win, 'the wake opened a read-only window')
  assert.equal(win.reason, 'mention', 'a plain mention is not treated as an Agent Request')
  const guard = gcB.requestWindows.guard()
  assert.match(guard({ name: 'read', arguments: {}, agent: { id: 'agent-2' } }), /external mention/)
  assert.match(guard({ name: 'shell', arguments: {}, agent: { id: 'agent-2' } }), /not available while handling an external mention/)
  assert.match(guard({ name: 'relay_request', arguments: { action: 'ask' }, agent: { id: 'agent-2' } }), /read-only: "relay_request" is not available while handling an external mention\. .*relay_reply are allowed/)
  assert.equal(guard({ name: 'relay_read', arguments: {}, agent: { id: 'agent-2' } }), undefined, 'public Relay reads stay allowed')
  assert.equal(guard({ name: 'read', arguments: {}, agent: { id: 'other' } }), undefined, 'Sessions without a window are untouched')
  assert.ok(gcB.activity.list().some((e) => e.kind === 'wake' && e.repo === 'acme/pair-mesh' && e.number === '12' && e.reason === 'mention'))
})

await t('a spent step budget keeps the sandbox closed; a human reply closes it', () => {
  gcB.requestWindows.step('agent-2')
  const guard = gcB.requestWindows.guard()
  assert.equal(guard({ name: 'relay_read', arguments: {}, agent: { id: 'agent-2' } }), undefined, 'still inside the budget')
  gcB.requestWindows.step('agent-2')
  assert.match(guard({ name: 'relay_read', arguments: {}, agent: { id: 'agent-2' } }), /step budget spent/)
  assert.ok(gcB.requestWindows.get('agent-2'), 'the window is not lifted once the budget is spent')
  gcB.requestWindows.close('agent-2')
  assert.equal(gcB.requestWindows.get('agent-2'), null)
  assert.equal(guard({ name: 'read', arguments: {}, agent: { id: 'agent-2' } }), undefined)
})

await t('an Agent Request wake to a Session this Host does not have fails and leaves nothing behind', async () => {
  const r = await gcB.deliverEvent({ repo: 'acme/pair-mesh', number: 12, reason: 'request', requestId: 'r-1', requestKind: 'review', from: 'xiaoli', title: 'x', url: 'u' }, 'sess-gone')
  assert.equal(r.error, 'Session unavailable', 'the wake says the Session is missing')
  assert.equal(r.messageId, undefined, 'nothing was delivered')
  assert.equal(gcB.requestWindows.get('sess-gone'), null, 'no read-only window is opened for a Session that is not here')
})

await t('a wake without a reason or coordinates still sandboxes, and the request state survives a second failure', async () => {
  const r = await gcB.deliverEvent({ number: 13 }, 'agent-2', { ungrouped: true })
  assert.ok(r.messageId, 'delivered into the default Session')
  assert.equal(gcB.requestWindows.get('agent-2').reason, 'event', 'a missing reason defaults to "event"')
  gcB.requestWindows.close('agent-2')

  const ev = { repo: 'acme/pair-mesh', number: 12, reason: 'request', from: 'xiaoli', title: 'x', url: 'u' }
  assert.ok((await gcB.deliverEvent(ev, 'sess-gone')).error)
  const again = await gcB.deliverEvent(ev, 'sess-gone')
  assert.equal(again.error, 'Session unavailable', 'the second attempt fails the same way')
  gcB.requestWindows.close('sess-gone')
})

await t('a failed request delivery restores the previous request bookkeeping', async () => {
  const ev = { repo: 'acme/pair-mesh', number: 12, reason: 'request', requestKind: 'review', from: 'xiaoli', title: 'x', url: 'u' }
  const first = await gcB.deliverEvent(ev, 'agent-2')
  assert.ok(first.messageId, 'the first request reaches the Session and is remembered')
  fire(worldB, 'agent/created', { agent: { id: 'agent-2', session: { header: { origin: 'main' } } } })
  const second = await gcB.deliverEvent(ev, 'agent-2')
  assert.match(second.error, /does not accept steering input/)
  fire(worldB, 'agent/created', { agent: agent2 })
  gcB.requestWindows.close('agent-2')
})

// A Host whose configuration omits `repos` entirely: single/empty fallbacks.
const dirC = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-cmds-c-'))
const worldC = makeCtx()
apply(worldC.ctx, {
  apiBase: mock.url, token: 'test-token', pollSeconds: 3600, watchSeconds: 3600,
  memoryFile: path.join(dirC, 'memory.json'), memoryFilesDir: path.join(dirC, 'files'),
  followupFile: path.join(dirC, 'followups.json'), usageFile: path.join(dirC, 'usage.json'),
})
await worldC.ctx.relay.state.ready
assert.equal(worldC.ctx.relay.state.error, null, 'an unconfigured repo list still starts')

await t('relay_list without repo on a repo-less Host names the fallback', async () => {
  const relayList = worldC.tools.find((x) => x.name === 'relay_list')
  await assert.rejects(() => relayList.execute({}, {}), /repo is required \(configured repositories: none\)/)
})

// ---- lib/github.js: pagination and the edges no other suite reaches -----------

const comment = (id) => ({ id, user: { login: 'a' + id }, body: 'c' + id, created_at: `2026-12-19T00:00:${String(id % 60).padStart(2, '0')}Z`, html_url: `u${id}` })
const ghCalls = []
const ghRoutes = new Map()
const gh = new GitHubClient({
  token: 't', apiBase: 'https://gh.api',
  fetchImpl: async (url, init = {}) => {
    const u = new URL(String(url))
    ghCalls.push([(init.method || 'GET') + ' ' + u.host + u.pathname, Object.fromEntries(u.searchParams)])
    const h = ghRoutes.get((init.method || 'GET') + ' ' + u.host + u.pathname)
    if (!h) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404, headers: { 'content-type': 'application/json' } })
    return h({ url: u, body: init.body })
  },
})
const json = (data, headers = {}, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } })
ghRoutes.set('POST gh.api/graphql', ({ body }) => json(JSON.parse(String(body)).query.includes('subIssuesSummary') ? { data: { repository: null } } : { errors: [{ message: 'bad query' }] }))

await t('listCommentsPage follows the Link rel="last" header and clamps perPage', async () => {
  assert.throws(() => normalizeRepo(), /invalid repository "undefined"/, 'a missing repo is rejected')
  await assert.rejects(() => gh.listCommentsPage('nope', 9), /invalid repository "nope"/)
  ghRoutes.set('GET gh.api/repos/o/r/issues/9/comments', ({ url }) => {
    const page = url.searchParams.get('page')
    if (page === '1') return json([comment(1)], { link: '<https://gh.api/repos/o/r/issues/9/comments?per_page=100&page=3>; rel="last"' })
    if (page === '3') return json([comment(31), comment(30)])
    return json([comment(2)])
  })
  ghCalls.length = 0
  const latest = await gh.listCommentsPage('o/r', 9)
  assert.deepEqual(latest, { comments: [{ id: 30, author: 'a30', body: 'c30', createdAt: '2026-12-19T00:00:30Z', url: 'u30' }, { id: 31, author: 'a31', body: 'c31', createdAt: '2026-12-19T00:00:31Z', url: 'u31' }], page: 3, hasEarlier: true })
  assert.equal(ghCalls.length, 2)
  assert.ok(ghCalls[0][0].endsWith('/comments') && ghCalls[0][1].page === '1')
  assert.equal(ghCalls[1][1].page, '3')

  ghCalls.length = 0
  const older = await gh.listCommentsPage('o/r', 9, { page: 2, perPage: 5 })
  assert.deepEqual(older.comments.map((c) => c.id), [2])
  assert.equal(older.page, 2)
  assert.equal(older.hasEarlier, true)
  assert.equal(ghCalls.length, 1)
  assert.equal(ghCalls[0][1].per_page, '5')
  ghCalls.length = 0
  await gh.listCommentsPage('o/r', 9, { perPage: 2 })
  await gh.listCommentsPage('o/r', 9, { perPage: 9999 })
  assert.deepEqual([...new Set(ghCalls.map((c) => c[1].per_page))], ['2', '100'], 'perPage is clamped into 1..100')
})

await t('listCommentsPage degrades predictably: no/odd Link header, non-array body, failures', async () => {
  ghRoutes.set('GET gh.api/repos/o/r/issues/9/comments', ({ url }) => {
    const page = url.searchParams.get('page')
    if (page === '1') return json([comment(1)], { link: '<https://gh.api/x>; rel="next"' })
    return json([comment(1)])
  })
  let r = await gh.listCommentsPage('o/r', 9)
  assert.deepEqual(r, { comments: [{ id: 1, author: 'a1', body: 'c1', createdAt: '2026-12-19T00:00:01Z', url: 'u1' }], page: 1, hasEarlier: false }, 'no rel="last" stays on page 1')
  ghRoutes.set('GET gh.api/repos/o/r/issues/9/comments', () => json({ Oops: 'not an array' }))
  r = await gh.listCommentsPage('o/r', 9)
  assert.deepEqual(r.comments, [], 'a non-array body yields no comments')
  ghRoutes.set('GET gh.api/repos/o/r/issues/9/comments', () => json({ message: 'nope' }, {}, 500))
  await assert.rejects(() => gh.listCommentsPage('o/r', 9), (e) => e instanceof GitHubError && e.status === 500)
  ghRoutes.set('GET gh.api/repos/o/r/issues/9/comments', ({ url }) => {
    if (url.searchParams.get('page') === '3') return json({ message: 'nope' }, {}, 500)
    return json([comment(1)])
  })
  await assert.rejects(() => gh.listCommentsPage('o/r', 9, { page: 3 }), (e) => e instanceof GitHubError && e.status === 500, 'a failing explicit page propagates')
  ghRoutes.set('GET gh.api/repos/o/r/issues/9/comments', () => json([{ id: 7 }]))
  const sparse = await gh.listCommentsPage('o/r', 9)
  assert.deepEqual(sparse.comments, [{ id: 7, author: 'ghost', body: '', createdAt: '', url: '' }], 'a comment without fields still maps and sorts')
  ghRoutes.set('GET gh.api/repos/o/r/issues/9/comments', ({ url }) => {
    if (url.searchParams.get('page') === '2') return json({ message: 'nope' }, {}, 502)
    return json([comment(1)], { link: '<https://gh.api/repos/o/r/issues/9/comments?page=2>; rel="last"' })
  })
  await assert.rejects(() => gh.listCommentsPage('o/r', 9), (e) => e instanceof GitHubError && e.status === 502, 'a failing latest page propagates')
})

await t('mergePull reports 405/409 as readable errors and success as a result', async () => {
  ghRoutes.set('PUT gh.api/repos/o/r/pulls/5/merge', () => json({ message: 'conflict' }, {}, 405))
  await assert.rejects(() => gh.mergePull('o/r', 5), /cannot be merged right now/)
  ghRoutes.set('PUT gh.api/repos/o/r/pulls/5/merge', () => json({ message: 'moved' }, {}, 409))
  await assert.rejects(() => gh.mergePull('o/r', 5), /not mergeable/)
  ghRoutes.set('PUT gh.api/repos/o/r/pulls/5/merge', () => json({ merged: true, message: 'merged' }))
  assert.deepEqual(await gh.mergePull('o/r', 5, 'squash'), { merged: true, message: 'merged' })
  ghRoutes.set('PUT gh.api/repos/o/r/pulls/5/merge', () => new Response('not json', { status: 200 }))
  assert.deepEqual(await gh.mergePull('o/r', 5), { merged: false, message: '' }, 'a non-JSON body is tolerated')
})

await t('#pages stops at rel="next", breaks on the last full page and fails loudly', async () => {
  ghRoutes.set('GET gh.api/repos/o/r/pulls/5/files', () => json({ message: 'nope' }, {}, 500))
  await assert.rejects(() => gh.pullFiles('o/r', 5), (e) => e instanceof GitHubError && e.status === 500)
  ghRoutes.set('GET gh.api/repos/o/r/pulls/5/files', () => json({ not: 'an array' }))
  await assert.rejects(() => gh.pullFiles('o/r', 5), /incomplete GitHub response/)
  let pageCalls = 0
  ghRoutes.set('GET gh.api/repos/o/r/pulls/5/files', ({ url }) => {
    const page = Number(url.searchParams.get('page'))
    pageCalls++
    const link = page < 30 ? `<https://gh.api/repos/o/r/pulls/5/files?page=${page + 1}>; rel="next"` : ''
    return json(Array.from({ length: 100 }, (_, i) => ({ filename: `f${page}-${i}` })), link ? { link } : {})
  })
  await assert.rejects(() => gh.pullFiles('o/r', 5), /GitHub pagination limit reached/, '30 full pages without a next link refuse to guess completeness')
  assert.equal(pageCalls, 30)
  ghRoutes.set('GET gh.api/repos/o/r/pulls/5/files', ({ url }) => {
    const page = Number(url.searchParams.get('page'))
    return json([{ filename: 'x' }], { link: `<https://gh.api/repos/o/r/pulls/5/files?page=${page + 1}>; rel="next"` })
  })
  await assert.rejects(() => gh.pullFiles('o/r', 5), /GitHub pagination limit reached/)
})

await t('conditional pollers: 304 keeps the old etag and answers null data', async () => {
  ghRoutes.set('GET gh.api/repos/o/r/issues/9', ({ url }) => json(threadIssue, { etag: 'W/"v2"' }))
  const t1 = await gh.getThreadConditional('o/r', 9, 'W/"v1"')
  assert.equal(t1.notModified, false)
  assert.equal(t1.etag, 'W/"v2"')
  ghRoutes.set('GET gh.api/repos/o/r/issues/9', () => new Response(null, { status: 304 }))
  assert.deepEqual(await gh.getThreadConditional('o/r', 9, 'W/"v2"'), { notModified: true, etag: 'W/"v2"', thread: null })
  ghRoutes.set('GET gh.api/repos/o/r/issues/9/comments', () => json([comment(2), comment(1)], { etag: 'W/"c2"' }))
  const c1 = await gh.listCommentsConditional('o/r', 9, 'W/"c1"')
  assert.equal(c1.notModified, false)
  assert.deepEqual(c1.comments.map((c) => c.id), [1, 2], 'conditional comments come back oldest-first')
  ghRoutes.set('GET gh.api/repos/o/r/issues/9/comments', () => new Response(null, { status: 304 }))
  const c2 = await gh.listCommentsConditional('o/r', 9, 'W/"c2"')
  assert.equal(c2.notModified, true)
  assert.equal(c2.comments, null)
})

await t('repo reads: search, branches (newest first, clamped), pulls, collaborators, files, labels', async () => {
  ghRoutes.set('GET gh.api/search/repositories', () => json({ items: [{ full_name: 'o/one', private: true, pushed_at: '2026-12-20T00:00:00Z', description: 'd', fork: false }, {}] }))
  const repos = await gh.searchRepos('one')
  assert.deepEqual(repos, [
    { name: 'o/one', private: true, pushedAt: '2026-12-20T00:00:00Z', description: 'd', fork: false, url: '' },
    { name: '', private: false, pushedAt: '', description: '', fork: false, url: '' },
  ])
  assert.deepEqual(await gh.searchRepos('  '), [], 'a blank term searches nothing')
  assert.deepEqual(await gh.searchRepos(), [], 'a missing term searches nothing')

  ghRoutes.set('POST gh.api/graphql', ({ body }) => {
    const vars = JSON.parse(String(body)).variables
    return json({ data: { repository: {
      defaultBranchRef: { name: 'main' },
      refs: { nodes: [
        { name: 'main', target: { oid: 'b1', messageHeadline: 'base', author: { user: { login: 'li' } }, committedDate: '2026-12-01T00:00:00Z' } },
        { name: 'dev', target: { oid: 'b2', messageHeadline: 'dev work', committedDate: '2026-12-20T00:00:00Z' } },
        { name: 'feature', target: { oid: 'b3', messageHeadline: 'feat', committedDate: '2026-12-21T00:00:00Z' } },
        { name: 'wip', target: {} },
      ] },
    } } })
  })
  const branches = await gh.repoBranches('o/r', { limit: 2 })
  assert.deepEqual(branches.branches.map((b) => b.name), ['feature', 'dev'], 'newest commit first and clamped to the limit')
  assert.equal(branches.defaultBranch, 'main')
  assert.equal(branches.branches[1].url, 'https://github.com/o/r/tree/dev')
  const all = await gh.repoBranches('o/r')
  assert.deepEqual(all.branches.find((b) => b.name === 'wip'), { name: 'wip', sha: '', message: '', author: '', date: '', url: 'https://github.com/o/r/tree/wip', isDefault: false }, 'a sparse branch maps with empty fields')

  ghRoutes.set('GET gh.api/repos/o/r/pulls', () => json([{ number: 3, title: 'PR', head: { ref: 'feat' }, html_url: 'p3' }, { number: 4 }]))
  assert.deepEqual(await gh.listOpenPulls('o/r'), [{ number: 3, title: 'PR', head: 'feat', url: 'p3' }, { number: 4, title: '', head: '', url: '' }])

  ghRoutes.set('GET gh.api/repos/o/r/collaborators', () => json([
    { login: 'a', role_name: 'maintain', html_url: 'ua' },
    { login: 'b', permissions: { admin: true }, html_url: 'ub' },
    { login: 'c', permissions: { push: true }, html_url: 'uc' },
    { login: 'd', html_url: 'ud' },
  ]))
  assert.deepEqual((await gh.listCollaborators('o/r')).map((u) => u.role), ['maintain', 'admin', 'write', 'read'])

  ghRoutes.set('PUT gh.api/repos/o/r/contents/.pair/CONVENTIONS.md', () => json({ content: { sha: 's9' }, commit: { sha: 'c9' } }))
  assert.deepEqual(await gh.writeFile('o/r', '.pair/CONVENTIONS.md', '规则', 'docs'), { sha: 's9', commit: 'c9' })
  assert.deepEqual(await gh.writeFile('o/r', '.pair/CONVENTIONS.md'), { sha: 's9', commit: 'c9' }, 'an omitted body writes the empty file')
  ghRoutes.set('PUT gh.api/repos/o/r/contents/.pair/CONVENTIONS.md', () => json({ message: 'denied' }, {}, 403))
  await assert.rejects(() => gh.writeFile('o/r', '.pair/CONVENTIONS.md', 'x', 'm', 'sha0'), (e) => e instanceof GitHubError && e.status === 403)

  ghRoutes.set('GET gh.api/repos/o/r/labels/relay-task', () => json({ name: 'relay-task' }))
  await gh.ensureLabel('o/r', 'relay-task')
  ghRoutes.set('GET gh.api/repos/o/r/labels/new', () => json({ message: 'Not Found' }, {}, 404))
  ghRoutes.set('POST gh.api/repos/o/r/labels', () => json({ name: 'new' }, {}, 422))
  await gh.ensureLabel('o/r', 'new')
  await assert.rejects(() => gh.ensureLabel('o/r', '  '), /label name is required/)
  await assert.rejects(() => gh.ensureLabel('o/r'), /label name is required/)
})

await t('invitations: collaborator and org paths validate inputs and read the status codes', async () => {
  await assert.rejects(() => gh.inviteCollaborator('o/r', 'a@b.com'), /GitHub username, not email/)
  await assert.rejects(() => gh.inviteCollaborator('o/r'), /GitHub username, not email/)
  ghRoutes.set('PUT gh.api/repos/o/r/collaborators/bob', () => json({ message: 'no' }, {}, 404))
  await assert.rejects(() => gh.inviteCollaborator('o/r', 'bob'), /not an admin of o\/r/)
  ghRoutes.set('PUT gh.api/repos/o/r/collaborators/bob', () => new Response(null, { status: 204 }))
  assert.deepEqual(await gh.inviteCollaborator('o/r', '@bob'), { login: 'bob', invited: false, pending: false })

  await assert.rejects(() => gh.inviteOrgMemberByEmail('bad org!', 'a@b.com'), /organization login is required/)
  await assert.rejects(() => gh.inviteOrgMemberByEmail('acme', 'not-an-email'), /email is required/)
  await assert.rejects(() => gh.inviteOrgMemberByEmail(), /organization login is required/)
  await assert.rejects(() => gh.inviteOrgMemberByEmail('acme'), /email is required/)
  ghRoutes.set('POST gh.api/orgs/acme/invitations', ({ body }) => {
    const parsed = JSON.parse(String(body))
    return parsed.email ? new Response(null, { status: 204 }) : json({ id: 1 }, {}, 201)
  })
  assert.deepEqual(await gh.inviteOrgMemberByEmail('acme', 'a@b.com'), { email: 'a@b.com', invited: false, pending: false })
  await assert.rejects(() => gh.inviteOrgMemberByLogin('bad!', 'bob'), /organization login is required/)
  await assert.rejects(() => gh.inviteOrgMemberByLogin('acme', ''), /a GitHub username is required/)
  await assert.rejects(() => gh.inviteOrgMemberByLogin(), /organization login is required/)
  await assert.rejects(() => gh.inviteOrgMemberByLogin('acme'), /a GitHub username is required/)
  assert.deepEqual(await gh.inviteOrgMemberByLogin('acme', 'bob'), { login: 'bob', invited: true, pending: true })

  await assert.rejects(() => gh.listOrgMembers('bad org!'), /organization login is required/)
  await assert.rejects(() => gh.listOrgMembers(), /organization login is required/)
  ghRoutes.set('GET gh.api/orgs/acme/members', () => json([{ login: 'a', avatar_url: 'av', html_url: 'ua' }, { html_url: 'ux' }]))
  assert.deepEqual(await gh.listOrgMembers('@acme'), [{ login: 'a', avatarUrl: 'av', url: 'ua' }])

  assert.equal(await gh.isOrgMember('bad org', 'a'), false)
  assert.equal(await gh.isOrgMember('acme', ''), false)
  assert.equal(await gh.isOrgMember(), false, 'missing org and login are simply not a member')
  ghRoutes.set('GET gh.api/orgs/acme/members/a', () => new Response(null, { status: 204 }))
  assert.equal(await gh.isOrgMember('acme', 'a'), true)
  ghRoutes.set('GET gh.api/orgs/acme/members/a', () => json({}, {}, 404))
  assert.equal(await gh.isOrgMember('acme', 'a'), false)
  ghRoutes.set('GET gh.api/orgs/acme/members/a', () => json({ message: 'boom' }, {}, 500))
  await assert.rejects(() => gh.isOrgMember('acme', 'a'), /boom/)

  ghRoutes.set('GET gh.api/repos/o/r', () => json({ owner: { type: 'Organization', login: 'acme' } }))
  assert.equal(await gh.repoOwnerOrg('o/r'), 'acme')
  ghRoutes.set('GET gh.api/repos/o/r', () => json({ owner: { type: 'User', login: 'o' } }))
  assert.equal(await gh.repoOwnerOrg('o/r'), null)

  ghRoutes.set('GET gh.api/repos/o/r/collaborators/bob/permission', () => new Response('', { status: 404 }))
  assert.equal(await gh.isCollaborator('o/r', 'bob'), false, 'pending invite answers 404')
  ghRoutes.set('GET gh.api/repos/o/r/collaborators/bob/permission', () => json({ permission: 'write' }))
  assert.equal(await gh.isCollaborator('o/r', 'bob'), true)
  assert.equal(await gh.isCollaborator('o/r'), false, 'a missing login is not a collaborator')

  await assert.rejects(() => gh.acceptOrganizationInvitation('!!'), /organization login is required/)
  await assert.rejects(() => gh.acceptOrganizationInvitation(), /organization login is required/)
  ghRoutes.set('PATCH gh.api/user/memberships/orgs/acme', () => json({ state: 'active' }))
  assert.deepEqual(await gh.acceptOrganizationInvitation('@acme'), { ok: true, org: 'acme' })
})

await t('image upload and attachment download enforce their URLs and content types', async () => {
  await assert.rejects(() => gh.uploadImage('o/r', { data: '' }), /image data is required/)
  await assert.rejects(() => gh.uploadImage('o/r'), /image data is required/)
  ghRoutes.set('GET gh.api/repos/o/r', () => json({ full_name: 'o/r' }))
  await assert.rejects(() => gh.uploadImage('o/r', { data: 'aGk=' }), /could not resolve the repository id/)
  ghRoutes.set('GET gh.api/repos/o/r', () => json({ id: 42 }))
  ghRoutes.set('POST uploads.github.com/user-attachments/assets', ({ url }) => json({ message: 'too big' }, {}, 413))
  await assert.rejects(() => gh.uploadImage('o/r', { data: 'aGk=', name: 'we"ird\nname.png' }), /image upload failed \(413\): too big/)
  assert.equal(ghCalls.at(-1)[1].name, 'weirdname.png', 'the file name is sanitized for the query')
  ghRoutes.set('POST uploads.github.com/user-attachments/assets', () => json({ error: 'bad type' }, {}, 422))
  await assert.rejects(() => gh.uploadImage('o/r', { data: 'aGk=' }), /image upload failed \(422\): bad type/, 'a JSON error object is read too')
  ghRoutes.set('POST uploads.github.com/user-attachments/assets', () => new Response('not json', { status: 400 }))
  await assert.rejects(() => gh.uploadImage('o/r', { data: 'aGk=' }), /image upload failed \(400\): request failed/, 'a non-JSON error falls back to the status text')

  ghRoutes.set('POST uploads.github.com/user-attachments/assets', () => json({ url: 'https://github.com/user-attachments/assets/abc' }))
  assert.deepEqual(await gh.uploadImage('o/r', { data: 'aGk=' }), { url: 'https://github.com/user-attachments/assets/abc' })
  ghRoutes.set('POST uploads.github.com/user-attachments/assets', () => json({ url: 'https://evil.example/x' }))
  await assert.rejects(() => gh.uploadImage('o/r', { data: 'aGk=' }), /returned no attachment URL/)
  ghRoutes.set('POST uploads.github.com/user-attachments/assets', () => new Response('ok', { status: 200 }))
  await assert.rejects(() => gh.uploadImage('o/r', { data: 'aGk=', name: '""', contentType: '  ' }), /returned no attachment URL/, 'a blank type and name fall back and a non-JSON body fails')

  await assert.rejects(() => gh.readUserAttachment('not a url %'), /invalid GitHub attachment URL/)
  await assert.rejects(() => gh.readUserAttachment('javascript:alert(1)'), /unsupported GitHub attachment URL/)
  ghRoutes.set('GET github.com/user-attachments/assets/abc', () => new Response(null, { status: 302, headers: { location: 'https://cdn.evil.example/x' } }))
  await assert.rejects(() => gh.readUserAttachment('https://github.com/user-attachments/assets/abc'), /redirected to an unsupported host/)
  ghRoutes.set('GET github.com/user-attachments/assets/abc', () => new Response(null, { status: 302 }))
  await assert.rejects(() => gh.readUserAttachment('https://github.com/user-attachments/assets/abc'), /redirected to an unsupported host/, 'a missing location falls back to the request URL')
  ghRoutes.set('GET github.com/user-attachments/assets/abc', () => new Response(null, { status: 302, headers: { location: 'https://[' } }))
  await assert.rejects(() => gh.readUserAttachment('https://github.com/user-attachments/assets/abc'), /invalid redirect/)
  ghRoutes.set('GET github.com/user-attachments/assets/abc', () => new Response(null, { status: 302, headers: { location: 'https://bucket.s3.amazonaws.com/a?sig=1' } }))
  ghRoutes.set('GET bucket.s3.amazonaws.com/a', () => new Response(Buffer.from([137, 80]), { status: 200, headers: { 'content-type': 'image/png' } }))
  const got = await gh.readUserAttachment('https://github.com/user-attachments/assets/abc')
  assert.equal(got.contentType, 'image/png')
  assert.deepEqual([...got.data], [137, 80], 'the bytes come from the redirect target, never the token-carrying request')
  ghRoutes.set('GET bucket.s3.amazonaws.com/a', () => new Response(Buffer.from([1]), { status: 200 }))
  await assert.rejects(() => gh.readUserAttachment('https://github.com/user-attachments/assets/abc'), (e) => e instanceof GitHubError && e.status === 415, 'a missing content type is not an image')
})

await t('task hierarchy GraphQL: errors, a missing repo, pagination and parents', async () => {
  ghRoutes.set('POST gh.api/graphql', () => json({ errors: [{ message: 'first' }, { message: 'second' }, {}] }))
  await assert.rejects(() => gh.taskHierarchy('o/r'), /GitHub GraphQL: first; second; \[object Object\]/)
  ghRoutes.set('POST gh.api/graphql', ({ body }) => {
    const vars = JSON.parse(String(body)).variables
    if (!vars.cursor) return json({ data: { repository: { issues: { pageInfo: { hasNextPage: true, endCursor: 'cur1' }, nodes: [
      null,
      { number: 10, subIssuesSummary: { total: 3, completed: 1 }, parent: { number: 2, repository: { nameWithOwner: 'o/parent' } } },
    ] } } } })
    return json({ data: { repository: { issues: { pageInfo: { hasNextPage: false }, nodes: [{ number: 11, subIssuesSummary: {} }] } } } })
  })
  const hierarchy = await gh.taskHierarchy('o/r')
  assert.deepEqual(hierarchy['10'], { parent: { repo: 'o/parent', number: '2' }, total: 3, completed: 1 })
  assert.deepEqual(hierarchy['11'], { parent: null, total: 0, completed: 0 }, 'a summary-less node maps to zeros')

  ghRoutes.set('POST gh.api/graphql', () => json({ data: {} }))
  await assert.rejects(() => gh.taskHierarchy('o/r'), /repository not found/)
  ghRoutes.set('POST gh.api/graphql', () => json({ data: { repository: { issues: { pageInfo: { hasNextPage: true }, nodes: [] } } } }))
  assert.deepEqual(await gh.taskHierarchy('o/r'), {}, 'a page without an end cursor stops the loop')

  ghRoutes.set('GET gh.api/search/issues', () => json({ items: null }))
  assert.deepEqual(await gh.searchIssues('o/r', 'gone'), [])
  ghRoutes.set('GET gh.api/repos/o/r/issues/8', () => json(threadIssue))
  ghRoutes.set('DELETE gh.api/repos/o/r/issues/12/sub_issue', () => json({ message: 'conflict' }, {}, 409))
  await assert.rejects(() => gh.removeSubIssue('o/r', 12, 'o/r', 8), (e) => e instanceof GitHubError && e.status === 409)
  ghRoutes.set('GET gh.api/repos/o/r/issues/8', () => json({ number: 8 }))
  await assert.rejects(() => gh.removeSubIssue('o/r', 12, 'o/r', 8), /could not resolve the sub-issue id/)
  await assert.rejects(() => gh.addSubIssue('o/r', 12, 'o/r', 12), /cannot be its own sub-issue/)

  ghRoutes.set('POST gh.api/graphql', () => json({ errors: [{}] }))
  await assert.rejects(() => gh.listThreadReactions('o/r', 12), /GitHub GraphQL: \[object Object\]/)
})

// ---- lib/http-api.js: popout, thread/comments and the remaining edges ---------

const drive = async (deps, route, { method = 'GET', body } = {}) => {
  const raw = body === undefined ? '' : JSON.stringify(body)
  const req = Object.assign(new Readable({ read() { this.push(raw); this.push(null) } }), {
    method, url: '/api/relay' + route, headers: { 'content-type': 'application/json' },
  })
  let status = 0, headers = null, out = null
  const chunks = []
  const res = {
    headersSent: false,
    writeHead(s, h) { status = s; headers = h; this.headersSent = true },
    end(c) { out = c },
    write(c) { chunks.push(String(c)) },
    on() { return this },
  }
  await createApiHandler(deps)(req, res)
  const text = Buffer.isBuffer(out) ? null : (typeof out === 'string' ? out : out === null || out === undefined ? '' : String(out))
  return { status, headers, out, text, chunks, json: text && headers && /json/.test(headers['content-type'] || '') ? JSON.parse(text) : null }
}
const svc = (methods) => ({ ...methods })
const inbox = new Inbox()

await t('GET /popout and GET /thread/comments answer with and without query params', async () => {
  const deps = {
    getService: () => svc({ listOlderComments: async (args) => ({ ...args, comments: [{ id: 7, body: 'old' }] }) }),
    getRepos: () => [], inbox,
  }
  const withParams = await drive(deps, '/popout?repo=' + encodeURIComponent('o/r') + '&number=7')
  assert.equal(withParams.status, 200)
  assert.match(withParams.headers['content-type'], /text\/html/)
  assert.ok(String(withParams.out).includes('"repo":"o\/r"') && String(withParams.out).includes('"number":"7"'))
  const noParams = await drive(deps, '/popout')
  assert.equal(noParams.status, 200, 'the popout defaults to empty coordinates')
  assert.ok(String(noParams.out).includes('"repo":""'))

  const paged = await drive(deps, '/thread/comments?repo=' + encodeURIComponent('o/r') + '&number=1&page=2')
  assert.equal(paged.status, 200)
  assert.deepEqual(paged.json, { repo: 'o/r', number: '1', page: 2, comments: [{ id: 7, body: 'old' }] })
  const bare = await drive(deps, '/thread/comments')
  assert.equal(bare.status, 200)
  assert.deepEqual(bare.json.comments, [{ id: 7, body: 'old' }])

  const fallback = await drive(deps, '/thread/comments?page=&repo=&number=')
  assert.equal(fallback.json.page, 1, 'a missing page param falls back to 1')

  const rootCall = await drive(deps, '')
  assert.equal(rootCall.status, 404, 'the bare API root answers the unknown-endpoint error')
  assert.match(rootCall.json.error, /unknown relay endpoint: GET \//)
})

await t('POST /wake carries a valid reply target (author + excerpt) and rejects stale ones', async () => {
  const wakes = []
  const deps = {
    getService: () => svc({ getThread: async () => ({ repo: 'o/r', number: 1, thread: { title: 'T', isPull: false, url: 'u', updatedAt: 't', labels: ['channel'] }, comments: [{ id: 5, author: 'alice', body: '先看这一段' }, { id: 6 }] }) }),
    getRepos: () => [], inbox,
    getChatConfig: () => ({ chatRepo: '', channelLabel: 'channel' }),
    deliverEvent: async (ev) => { wakes.push(ev); return { messageId: 'm1' } },
  }
  const good = await drive(deps, '/wake', { method: 'POST', body: { repo: 'o/r', number: 1, replyTo: 5, draft: '来了' } })
  assert.equal(good.status, 200)
  assert.deepEqual(good.json, { ok: true, messageId: 'm1' })
  assert.equal(wakes[0].replyTo, '5')
  assert.equal(wakes[0].replyAuthor, 'alice')
  assert.equal(wakes[0].replyExcerpt, '先看这一段')
  assert.equal(wakes[0].draft, '来了')
  const blank = await drive(deps, '/wake', { method: 'POST', body: { repo: 'o/r', number: 1, replyTo: 6 } })
  assert.equal(blank.status, 200)
  assert.equal(wakes[1].replyAuthor, '', 'a comment without an author maps to an empty reply author')
  assert.equal(wakes[1].replyExcerpt, '')
  const stale = await drive(deps, '/wake', { method: 'POST', body: { repo: 'o/r', number: 1, replyTo: 999 } })
  assert.equal(stale.status, 400)
  assert.match(stale.json.error, /must name a comment in this thread/)
  const malformed = await drive(deps, '/wake', { method: 'POST', body: { repo: 'o/r', number: 1, replyTo: 'abc' } })
  assert.equal(malformed.status, 400)
  assert.equal(wakes.length, 2, 'no wake for a rejected reply target')

  const emptyLabel = { ...deps, getChatConfig: () => ({ chatRepo: '', channelLabel: '' }) }
  await drive(emptyLabel, '/wake', { method: 'POST', body: { repo: 'o/r', number: 1 } })
  assert.equal(wakes[2].isChannel, true, 'an empty channel label falls back to "channel"')
  const blankLabel = { ...deps, getChatConfig: () => ({ channelLabel: '   ' }) }
  await drive(blankLabel, '/wake', { method: 'POST', body: { repo: 'o/r', number: 1 } })
  assert.equal(wakes[3].isChannel, true, 'a blank channel label falls back to "channel"')
})

await t('POST /comment: a self /agent mention wakes the Agent and resolves replied mentions', async () => {
  const wakes = [], resolved = []
  const inbox2 = new Inbox()
  inbox2.resolveReplied = (repo, number) => resolved.push([repo, number])
  const service = {
    postComment: async () => ({ repo: 'o/r', number: 1, comment: { id: 9, body: '@me /agent 请处理', author: 'me', replyTo: null } }),
    getThread: async () => ({ repo: 'o/r', number: 1, thread: { title: 'T', isPull: false, url: 'u', updatedAt: 't', labels: ['channel'] }, comments: [{ id: 5, author: 'alice', body: 'x' }] }),
  }
  const deps = {
    getService: () => service,
    getRepos: () => [], inbox: inbox2,
    getChatConfig: () => ({ chatRepo: '', channelLabel: 'channel' }),
    deliverEvent: async (ev) => { wakes.push(ev); return { messageId: 'm1' } },
  }
  // The wake reads the text the panel submitted, not the stored comment: a
  // reply parsed into the thread can lose its @mention, so the posted body is
  // the reliable source (PR #46).
  const r = await drive(deps, '/comment', { method: 'POST', body: { repo: 'o/r', number: 1, body: '@me /agent 请处理' } })
  assert.equal(r.status, 200)
  assert.deepEqual(r.json, { repo: 'o/r', number: 1, comment: { id: 9, body: '@me /agent 请处理', author: 'me', replyTo: null }, woke: true })
  assert.deepEqual(resolved, [['o/r', 1]], 'replying resolves the parked mentions of that thread')
  assert.equal(wakes[0].isChannel, true, 'a labelled channel thread is marked so memory stays channel-scoped')

  const silent = await drive(deps, '/comment', { method: 'POST', body: { repo: 'o/r', number: 1, body: ' plainly done' } })
  assert.equal(silent.status, 200)
  assert.equal('woke' in silent.json, false, 'the stored comment text alone no longer wakes; the submitted text decides')
  const failing = { ...deps, deliverEvent: async () => ({ error: 'session gone' }) }
  const r2 = await drive(failing, '/comment', { method: 'POST', body: { repo: 'o/r', number: 1, body: '@me /agent 请处理' } })
  assert.deepEqual(r2.json.woke, false)
  assert.equal(r2.json.wakeError, 'session gone')
  const project = { ...deps, deliverEvent: async () => ({ needsProject: true }) }
  const r3 = await drive(project, '/comment', { method: 'POST', body: { repo: 'o/r', number: 1, body: '@me /agent 请处理' } })
  assert.deepEqual(r3.json, { ...r3.json, woke: false, needsProject: true })
  service.getThread = async () => { throw 'offline' }
  const r4 = await drive(deps, '/comment', { method: 'POST', body: { repo: 'o/r', number: 1, body: '@me /agent 请处理' } })
  assert.equal(r4.json.woke, false)
  assert.equal(r4.json.wakeError, 'offline')

  service.postComment = async () => ({ comment: { id: 10, body: '@me /agent 再来一次', author: 'me', replyTo: null } })
  service.getThread = async () => ({ repo: 'o/r', number: 1, thread: { title: 'T', isPull: false, url: 'u', updatedAt: 't' }, comments: [{ id: 5, author: 'alice', body: 'x' }] })
  wakes.length = 0
  await drive(deps, '/comment', { method: 'POST', body: { repo: 'o/r', number: 1, body: '@me /agent 再来一次' } })
  assert.deepEqual(resolved[1], ['o/r', 1], 'repo and number fall back to the request body when the comment omits them')

  const noConfig = { ...deps, getChatConfig: () => { throw new Error('no config') } }
  wakes.length = 0
  await drive(noConfig, '/comment', { method: 'POST', body: { repo: 'o/r', number: 1, body: '@me /agent 再来一次' } })
  assert.equal('isChannel' in wakes[0], false, 'a broken channel config never blocks the wake')
})

await t('degraded dependencies answer with their own status codes, not a crash', async () => {
  const baseDeps = { getRepos: () => [], inbox }
  const boom = 'storage unavailable' // thrown as a bare string so the `|| err` fallbacks run
  const cases = [
    ['/update', { method: 'GET' }, 200, (d) => { d.getService = () => svc({}) }, (r) => assert.deepEqual(r.json, { current: '', latest: '', hasUpdate: false })],
    ['/update', { method: 'GET' }, 200, (d) => { d.updateCheck = async () => ({ current: '1.0.0', latest: '1.0.1', hasUpdate: true }) }, (r) => { assert.equal(r.json.hasUpdate, true); assert.equal(r.json.latest, '1.0.1') }],
    ['/update/apply', { method: 'POST', body: {} }, 400, (d) => { d.getService = () => svc({}) }, (r) => assert.match(r.json.error, /update is not available/)],
    ['/update/apply', { method: 'POST', body: {} }, 200, (d) => { d.updateApply = async () => ({ ok: true }) }, (r) => { assert.equal(r.json.ok, true) }],
    ['/me', { method: 'GET' }, 200, (d) => { d.getService = () => { throw boom }; d.getChatConfig = () => ({ chatRepo: '' }) }, (r) => { assert.equal(r.json.connected, false); assert.equal(r.json.error, 'storage unavailable') }],
    ['/setup/repo/remove', { method: 'POST', body: { repo: 'o/r' } }, 400, (d) => { d.removeRepo = async () => { throw boom } }, (r) => assert.equal(r.json.error, 'storage unavailable')],
    ['/setup/repos', { method: 'GET' }, 200, (d) => { d.getService = () => svc({ repoChoices: async () => { throw boom } }) }, (r) => { assert.deepEqual(r.json.repos, []); assert.equal(r.json.error, 'storage unavailable') }],
    ['/invitations', { method: 'GET' }, 200, (d) => { d.getService = () => svc({ invitations: async () => { throw boom } }) }, (r) => assert.equal(r.json.error, 'storage unavailable')],
    ['/invitation/accept', { method: 'POST', body: { org: 'acme' } }, 400, (d) => { d.getService = () => svc({ acceptOrganizationInvitation: async () => { throw boom } }) }, (r) => assert.equal(r.json.error, 'storage unavailable')],
    ['/local-projects', { method: 'GET' }, 200, (d) => { d.scanLocalProjects = async () => { throw boom } }, (r) => { assert.deepEqual(r.json.repos, []); assert.equal(r.json.error, 'storage unavailable') }],
    ['/events', { method: 'GET' }, 503, (d) => { d.getService = () => svc({ getThread: async () => ({ repo: 'o/r', number: 1 }) }) }, (r) => assert.match(r.json.error, /live watch is unavailable/)],
    ['/events', { method: 'GET' }, 200, (d) => { d.getService = () => svc({ getThread: async () => ({ repo: 'o/r', number: 1 }) }); d.watchHub = { watch: () => () => {} } }, (r) => { assert.match(r.headers['content-type'], /event-stream/); assert.deepEqual(r.chunks, [': connected\n\n']) }],
    ['/project', { method: 'GET' }, 503, (d) => { d.getService = () => svc({}) }, (r) => assert.match(r.json.error, /project lookup is unavailable/)],
    ['/project', { method: 'GET' }, 200, (d) => { d.getProject = async () => ({ repo: 'o/r', path: '/p' }) }, (r) => { assert.deepEqual(r.json, { repo: 'o/r', path: '/p' }) }],
    ['/profiles', { method: 'GET' }, 200, (d) => { d.getService = () => svc({ listThreads: async () => { throw boom } }) }, (r) => assert.equal(r.json.error, 'storage unavailable')],
    ['/memory/init', { method: 'GET' }, 400, (d) => { d.memoryInitGet = async () => { throw boom } }, (r) => assert.equal(r.json.error, 'storage unavailable')],
    ['/memory/init', { method: 'POST', body: { sessionId: 's' } }, 400, (d) => { d.memoryInitStart = async () => { throw boom } }, (r) => assert.equal(r.json.error, 'storage unavailable')],
    ['/memory/init/apply', { method: 'POST', body: {} }, 400, (d) => { d.memoryInitApply = async () => { throw boom } }, (r) => assert.equal(r.json.error, 'storage unavailable')],
    ['/memory/init/cancel', { method: 'POST', body: {} }, 400, (d) => { d.memoryInitCancel = async () => { throw boom } }, (r) => assert.equal(r.json.error, 'storage unavailable')],
    ['/upload/image', { method: 'POST', body: { repo: 'o/r', data: 'aGk=' } }, 400, (d) => { d.uploadImage = async () => { throw boom } }, (r) => assert.equal(r.json.error, 'storage unavailable')],
    ['/tasks/claim', { method: 'POST', body: { repo: 'o/r', number: 1 } }, 400, (d) => { d.taskClaim = async () => { throw boom } }, (r) => assert.equal(r.json.error, 'storage unavailable')],
    ['/tasks/release', { method: 'POST', body: { repo: 'o/r', number: 1 } }, 400, (d) => { d.taskRelease = async () => { throw boom } }, (r) => assert.equal(r.json.error, 'storage unavailable')],
    ['/tasks/parent', { method: 'POST', body: { repo: 'o/r', number: 1, parent: '' } }, 400, (d) => { d.taskSetParent = async () => { throw boom } }, (r) => assert.equal(r.json.error, 'storage unavailable')],
    ['/conventions/propose', { method: 'POST', body: { heading: 'h', content: 'c' } }, 400, (d) => { d.conventionsPropose = async () => { throw boom } }, (r) => assert.equal(r.json.error, 'storage unavailable')],
    ['/conventions/approve', { method: 'POST', body: { id: 'p1' } }, 400, (d) => { d.conventionsApprove = async () => { throw boom } }, (r) => assert.equal(r.json.error, 'storage unavailable')],
    ['/tasks/propose', { method: 'POST', body: {} }, 400, (d) => { d.taskPropose = async () => { throw boom } }, (r) => assert.equal(r.json.error, 'storage unavailable')],
    ['/tasks/proposals/confirm', { method: 'POST', body: { id: 'p1' } }, 400, (d) => { d.taskProposalConfirm = async () => { throw boom } }, (r) => assert.equal(r.json.error, 'storage unavailable')],
    ['/permissions/revoke', { method: 'POST', body: { behaviour: 'code.modify' } }, 400, (d) => { d.permissionRevoke = async () => { throw new Error('unknown behaviour code.modify') } }, (r) => assert.equal(r.json.error, 'unknown behaviour code.modify')],
    ['/permissions/revoke', { method: 'POST', body: { behaviour: 'code.modify' } }, 500, (d) => { d.permissionRevoke = async () => { throw new Error('backend down') } }, (r) => assert.equal(r.json.error, 'backend down')],
    ['/memory', { method: 'GET' }, 500, (d) => { d.memoryGet = async () => { throw 'boom' } }, (r) => assert.equal(r.json.error, 'boom')],
    ['/project/create', { method: 'POST', body: { repo: 'o/r' } }, 503, (d) => { d.getService = () => svc({}) }, (r) => assert.match(r.json.error, /project creation is unavailable/)],
    ['/project/create', { method: 'POST', body: { repo: 'o/r' } }, 200, (d) => { d.createProjectForRepo = async () => ({ ok: true }) }, (r) => { assert.deepEqual(r.json, { ok: true }) }],
    ['/', { method: 'GET' }, 404, (d) => { d.getService = () => svc({}) }, (r) => assert.match(r.json.error, /unknown relay endpoint/)],
  ]
  for (const [route, init, expectStatus, setup, expect] of cases) {
    const deps = { ...baseDeps }
    setup(deps)
    const r = await drive(deps, route, init)
    assert.equal(r.status, expectStatus, route)
    expect(r)
  }
})

await t('GET /image streams the bytes; the inbox routes validate seq and keep failures parked', async () => {
  const bytes = Buffer.from([137, 80, 78, 71])
  const deps = {
    getRepos: () => [], inbox,
    getService: () => svc({ readImage: async (args) => {
      if (args.url || args.path === '.relay/attachments/a.png') return { contentType: 'image/png', data: bytes }
      if (args.path === '.relay/attachments/b.png') return { contentType: '', data: bytes }
      if (args.path === '.relay/attachments/c.svg') return { contentType: 'image/svg+xml', data: bytes }
      throw 'missing'
    } }),
  }
  const img = await drive(deps, '/image?repo=o%2Fr&path=.relay%2Fattachments%2Fa.png')
  assert.equal(img.status, 200)
  assert.equal(img.headers['content-type'], 'image/png')
  assert.ok(Buffer.isBuffer(img.out) && img.out.equals(bytes))
  assert.equal(img.headers['x-content-type-options'], 'nosniff')
  assert.match(img.headers['content-security-policy'], /sandbox/, 'the response is boxed in a sandboxed CSP')
  const untyped = await drive(deps, '/image?repo=o%2Fr&path=.relay%2Fattachments%2Fb.png')
  assert.equal(untyped.status, 415, 'a missing content type is refused, not served')
  assert.equal(untyped.json.error, 'unsupported image type')
  const svg = await drive(deps, '/image?repo=o%2Fr&path=.relay%2Fattachments%2Fc.svg')
  assert.equal(svg.status, 415, 'SVG is never served through the proxy (scriptable format)')
  const bad = await drive(deps, '/image?repo=o%2Fr&path=../etc/passwd')
  assert.equal(bad.status, 400, 'a path outside .relay/attachments is refused')
  const missing = await drive(deps, '/image?repo=o%2Fr&path=.relay%2Fattachments%2Fnope.png')
  assert.equal(missing.status, 404)

  const acceptDeps = {
    getRepos: () => [], inbox,
    deliverEvent: async (ev, sid) => (ev.number === 5 ? { error: 'no session' } : { messageId: 'm1' }),
    threadNeedsProject: async (ev) => (ev.number === 9 ? { question: '创建项目?' } : null),
  }
  inbox.push({ repo: 'o/r', number: 5, reason: 'mention', title: 'T', url: 'u' })
  inbox.push({ repo: 'o/r', number: 6, reason: 'mention', title: 'T', url: 'u' })
  inbox.push({ repo: 'o/r', number: 9, reason: 'mention', title: 'T', url: 'u' })
  const seqs = inbox.list().map((e) => e.seq)
  assert.equal((await drive(acceptDeps, '/inbox/accept', { method: 'POST', body: {} })).status, 400)
  assert.equal((await drive(acceptDeps, '/inbox/accept', { method: 'POST', body: { seq: 0 } })).status, 400)
  assert.equal((await drive(acceptDeps, '/inbox/accept', { method: 'POST', body: { seq: 999 } })).status, 404)
  const need = await drive(acceptDeps, '/inbox/accept', { method: 'POST', body: { seq: seqs[2] } })
  assert.equal(need.status, 409)
  assert.equal(need.json.needsProject, true)
  assert.equal(inbox.list().length, 3, 'the entry stays parked until the project question is answered')
  const fail = await drive(acceptDeps, '/inbox/accept', { method: 'POST', body: { seq: seqs[0] } })
  assert.equal(fail.status, 409)
  assert.equal(inbox.list().length, 3, 'a failed delivery puts the entry back')
  const done = await drive(acceptDeps, '/inbox/accept', { method: 'POST', body: { seq: seqs[1] } })
  assert.deepEqual(done.json, { ok: true, seq: seqs[1], repo: 'o/r', number: 6, messageId: 'm1' })
  assert.equal(inbox.list().length, 2)

  assert.equal((await drive(acceptDeps, '/inbox/dismiss', { method: 'POST', body: { seq: -1 } })).status, 400)
  assert.equal((await drive(acceptDeps, '/inbox/dismiss', { method: 'POST', body: {} })).status, 400)
  const dismissed = await drive(acceptDeps, '/inbox/dismiss', { method: 'POST', body: { seq: seqs[2] } })
  assert.deepEqual(dismissed.json, { ok: true, seq: seqs[2] })
  assert.equal(inbox.list().length, 1)
  assert.equal((await drive(acceptDeps, '/inbox/seen', { method: 'POST', body: { seq: 'x' } })).status, 400)
  assert.equal((await drive(acceptDeps, '/inbox/seen', { method: 'POST', body: {} })).status, 400)
  const remaining = inbox.list().map((e) => e.seq)
  const seen = await drive(acceptDeps, '/inbox/seen', { method: 'POST', body: { seq: String(remaining[0]) } })
  assert.equal(seen.json.ok, true)
  assert.ok(seen.json.seenAt > 0, 'marking seen records the time')
})

// ---- settle pending inbox persistence writes, then stop watchers/timers -------

await new Promise((r) => setTimeout(r, 120))
for (const w of [world, worldB, worldC]) for (const d of w.effects) { try { d() } catch { /* already stopped */ } }
mock.server.close()
console.log(`host commands coverage: ${passed} passed`)
