// Fallback branches in three small lib/ files: what each one does when an
// input is missing, empty or over the limit, and what a failed git clone or
// proposals-file write leaves behind.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildWorkDigest } from '../lib/digest.js'
import { parseConventions, renderConventions, normalizeProposal, SharedConventions } from '../lib/conventions.js'
import { projectDirName, suggestProjectPath, redactToken, cloneRepo } from '../lib/clone-project.js'

let passed = 0
const t = async (m, fn) => { try { await fn(); passed++; console.log('  ok  ', m) } catch (e) { console.error('  FAIL', m, '\n', e); process.exitCode = 1 } }
const tmp = (prefix) => mkdtempSync(join(tmpdir(), prefix))
const gone = (dir) => rmSync(dir, { recursive: true, force: true })

console.log('lib branches')

await t('digest: no open tasks, an answered request, and which follow-ups count as due', () => {
  const now = Date.UTC(2026, 11, 21, 8)
  const d = buildWorkDigest({
    tasks: [{ id: 'T1', title: '写完登录接口', status: 'done' }],
    requests: [
      { id: 'r1', kind: 'ask', repo: 'acme/api', number: 3, to: 'bo', status: 'answered', answer: 'a'.repeat(200) },
      { id: 'r2', kind: 'ask', repo: 'acme/api', number: 4, to: 'bo', status: 'sent' },
      { id: 'r3', kind: 'ask', repo: 'acme/api', number: 5, to: 'bo', status: 'dismissed' },
    ],
    followups: [
      { id: 'f1', attention: true, status: 'waiting', title: '核对发布', repo: 'acme/api', number: 8, peer: 'bo' },
      { id: 'f2', status: 'ready', kind: 'merge', reason: 'merged', title: '', repo: 'acme/api', number: 9 },
      { id: 'f3', status: 'ready', snooze: now + 60_000, title: '还不到时候' },
      { id: 'f4', status: 'approval', title: '发布 v2', repo: 'acme/api' },
      { id: 'f5', status: 'waiting', kind: 'merge', title: '等合并', repo: 'acme/api', number: 10 },
    ],
    now,
  })
  assert.deepEqual(d.lines, [
    '没有未完成的任务。',
    '已发出、等回复的 Agent 请求 1 条：',
    '- r2 ask acme/api#4 → @bo',
    '已收到答复的 Agent 请求 1 条：',
    `- r1 ← @bo：${'a'.repeat(120)}`,
    '待你批准的发布 1 条：',
    '- 发布 v2 · acme/api · 在收件箱核对并决定是否发布',
    '需要你处理的个人跟进 2 条：',
    '- 核对发布 · acme/api#8 · @bo · 在收件箱查看进展',
    '- 跟进 · acme/api#9 · PR 已合并，检查影响',
    '等待中的个人跟进 1 条：',
    '- 等合并 · acme/api#10 · 等待 PR 合并',
  ])
  assert.deepEqual(d.tasks, { total: 1, open: 0, done: 1, blocked: [] })
  assert.deepEqual(d.requests.waiting.map((r) => r.id), ['r2'])
  assert.deepEqual(d.requests.answered.map((r) => r.id), ['r1'])
  assert.deepEqual(d.followups.due.map((f) => f.id), ['f1', 'f2'], 'an unsnoozed "ready" and anything flagged is due; a future snooze is not')
  assert.deepEqual(d.followups.approvals.map((f) => f.id), ['f4'])
  assert.deepEqual(d.followups.waiting.map((f) => f.id), ['f5'])
  assert.equal(d.generatedAt, now)
})

await t('projectDirName / suggestProjectPath: a name that sanitises to nothing, and no Documents folder', () => {
  assert.equal(projectDirName('dsh-relay/---'), 'project')
  assert.throws(() => projectDirName(''), /invalid repository/)
  assert.equal(suggestProjectPath('dsh-relay/lab', { exists: () => false }), join(homedir(), 'lab'))
  assert.equal(suggestProjectPath('dsh-relay/lab', { baseDir: '/tmp/rl-base', exists: () => false }), '/tmp/rl-base/lab')
})

await t('redactToken: nothing in, nothing out', () => {
  assert.equal(redactToken(undefined, 'tok'), '')
  assert.equal(redactToken(null, 'tok'), '')
  assert.equal(redactToken(42, ''), '42')
})

await t('cloneRepo without a runner: a failing git is reported with the token removed', async () => {
  const dir = tmp('relay-clone-')
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  // Stands in for git: fails like a real clone and repeats the URL it was given.
  writeFileSync(join(bin, 'git'), '#!/bin/sh\necho "fatal: unable to access $3" >&2\nexit 128\n', { mode: 0o755 })
  const oldPath = process.env.PATH
  process.env.PATH = bin
  try {
    const target = join(dir, 'projects', 'lab')
    // Since GIT_ASKPASS took over the credentials, git is handed the clean URL;
    // the failure repeats it verbatim and the token was never in argv to leak.
    await assert.rejects(
      cloneRepo({ repo: 'acme/lab', target, tokens: { github: 'ghp_SECRET' } }),
      (err) => err.message === 'git clone failed: fatal: unable to access https://github.com/acme/lab.git' &&
        !err.message.includes('ghp_SECRET') && !err.message.includes('x-access-token:'),
    )
    await assert.rejects(
      cloneRepo({ repo: 'acme/lab', target, runGit: async () => { throw new Error('plain failure') } }),
      (err) => err.message === 'git clone failed: plain failure',
    )
    assert.deepEqual(readdirSync(join(dir, 'projects')), [], 'the parent folder is created, no half-cloned folder is')
  } finally {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath
    gone(dir)
  }
})

await t('parseConventions / renderConventions: missing input, hand-written entries, a marker with no entries', () => {
  assert.deepEqual(parseConventions(undefined), { version: 1, preamble: '', entries: [] })
  const hand = parseConventions('# api conventions\n<!-- relay-conventions v1 -->\n\n<!-- relay-entry id=c1 -->\n只提议题，不提人。\n<!-- /relay-entry -->\n')
  assert.equal(hand.preamble, '')
  assert.deepEqual(hand.entries, [{ id: 'c1', by: '', at: '', heading: '', body: '只提议题，不提人。' }])
  assert.deepEqual(parseConventions('# api conventions\n<!-- relay-conventions v1 -->\n'), { version: 1, preamble: '', entries: [] })
  assert.equal(renderConventions('', []), '# project conventions\n<!-- relay-conventions v1 -->\n')
  assert.equal(renderConventions('api', [{ id: 'c1' }]), '# api conventions\n<!-- relay-conventions v1 -->\n\n<!-- relay-entry id=c1 by= at= heading="" -->\n\n<!-- /relay-entry -->\n')
})

await t('normalizeProposal: body length and limits, a null source', () => {
  assert.throws(() => normalizeProposal({ heading: 'h', body: '', repo: 'a/b' }), /body must be 1-4000 characters/)
  assert.throws(() => normalizeProposal({ heading: 'h', body: 'b'.repeat(4001), repo: 'a/b' }), /body must be 1-4000 characters/)
  assert.equal(normalizeProposal({ heading: 'h', body: 'b'.repeat(4000), repo: 'a/b' }).body.length, 4000)
  assert.deepEqual(normalizeProposal({ heading: 'h', body: 'b', repo: 'a/b', source: null, by: undefined }), { repo: 'a/b', heading: 'h', body: 'b', source: '', by: '' })
})

await t('approve: the approver falls back to the proposer; a writer that returns nothing leaves sha null', async () => {
  const dir = tmp('relay-conv-approve-')
  try {
    const store = new SharedConventions({
      file: join(dir, 'proposals.json'),
      readFile: async () => null,
      writeFile: async () => {},
      now: () => Date.UTC(2026, 11, 21, 8),
    })
    const p = await store.propose({ heading: '时间字段', body: '统一使用 UTC。', by: 'chen', repo: 'acme/api' })
    const row = await store.approve(p.id)
    assert.equal(row.status, 'approved')
    assert.equal(row.approvedBy, 'chen')
    assert.equal(row.approvedAt, Date.UTC(2026, 11, 21, 8))
    assert.equal(row.sha, null)
    await assert.rejects(store.approve('nope'), /unknown proposal/)
    await assert.rejects(store.reject('nope'), /unknown proposal/)
  } finally { gone(dir) }
})

await t('list: newest first, and the pending file keeps at most 200 proposals', async () => {
  const dir = tmp('relay-conv-list-')
  try {
    let clock = 1_000
    const store = new SharedConventions({ file: join(dir, 'proposals.json'), readFile: async () => null, writeFile: async () => {}, now: () => clock++ })
    const first = await store.propose({ heading: '第一条', body: 'b1', repo: 'acme/api' })
    const second = await store.propose({ heading: '第二条', body: 'b2', repo: 'acme/api' })
    const other = await store.propose({ heading: '另一仓库', body: 'b3', repo: 'acme/web' })
    assert.deepEqual((await store.list('acme/api')).map((p) => p.id), [second.id, first.id])
    assert.deepEqual((await store.list()).map((p) => p.id), [other.id, second.id, first.id])
    for (let i = 0; i < 199; i++) await store.propose({ heading: '补充 ' + i, body: 'b', repo: 'acme/api' })
    const ids = (await store.list()).map((p) => p.id)
    assert.equal(ids.length, 200)
    assert.equal(ids.includes(first.id), false, 'the oldest proposals are dropped first')
    assert.equal(ids.includes(other.id), true)
  } finally { gone(dir) }
})

await t('a proposals file in an unknown shape is parked aside, not overwritten; any other read error quarantines too', async () => {
  const dir = tmp('relay-conv-shape-')
  try {
    const file = join(dir, 'proposals.json')
    writeFileSync(file, JSON.stringify({ version: 2, items: [] }))
    const store = new SharedConventions({ file, readFile: async () => null, writeFile: async () => {} })
    const kept = await store.propose({ heading: 'h', body: 'b', repo: 'a/b' })
    const fresh = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(fresh.version, 1, 'the store starts empty and writes a fresh file')
    assert.equal(fresh.items[0].id, kept.id)
    const parked = readdirSync(dir).find((f) => f.startsWith('proposals.json.corrupt-'))
    assert.ok(parked, 'the unreadable file is preserved, renamed aside')
    assert.equal(JSON.parse(readFileSync(join(dir, parked), 'utf8')).version, 2, 'its bytes are kept verbatim')
    const folder = join(dir, 'proposals-dir')
    mkdirSync(folder)
    const broken = new SharedConventions({ file: folder, readFile: async () => null, writeFile: async () => {} })
    assert.deepEqual(await broken.list(), [], 'a non-file at the path quarantines instead of throwing')
    assert.equal(existsSync(folder), false, 'the directory was moved aside, not written into')
    assert.ok(readdirSync(dir).some((f) => f.startsWith('proposals-dir.corrupt-')))
  } finally { gone(dir) }
})

await t('a failed write of the pending file leaves no temp file behind, and the proposal is not recorded', async () => {
  if (process.getuid?.() === 0) return // root writes into read-only folders
  const dir = tmp('relay-conv-ro-')
  try {
    const file = join(dir, 'proposals.json')
    const store = new SharedConventions({ file, readFile: async () => null, writeFile: async () => {} })
    const kept = await store.propose({ heading: 'h', body: 'b', repo: 'a/b' })
    chmodSync(dir, 0o500)
    await assert.rejects(store.propose({ heading: 'h2', body: 'b', repo: 'a/b' }), (err) => err.code === 'EACCES')
    assert.deepEqual(readdirSync(dir), ['proposals.json'])
    assert.deepEqual((await store.list()).map((p) => p.id), [kept.id])
  } finally {
    chmodSync(dir, 0o700)
    gone(dir)
  }
})

console.log(`lib branches coverage: ${passed} passed`)
