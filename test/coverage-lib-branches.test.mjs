// Fallback branches in three small lib/ files: what each one does when an
// input is missing, empty or over the limit, and what a failed git clone or
// proposals-file write leaves behind.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildWorkDigest } from '../lib/digest.js'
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

console.log(`lib branches coverage: ${passed} passed`)
