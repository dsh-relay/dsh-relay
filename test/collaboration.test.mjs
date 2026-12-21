// Collaboration layer: Project, shared Task, Agent Request, behaviour-based
// permissions and the work digest. All pure except the Task ops, which run
// against an in-memory router shaped like ProviderRouter.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Projects, normalizeProject, readProjectFile, bareRepo, sameRepo } from '../lib/projects.js'
import {
  TASK_LABEL, parseTaskMeta, withTaskMarker, taskBodyFromSource, cleanTaskMeta, taskFromIssue, blockedTasks, Tasks, TASK_STATUSES, normalizeTaskParent,
} from '../lib/tasks.js'
import {
  newRequestId, normalizeRequestMeta, buildRequestBody, parseRequestBody, visibleBody, splitRequests, RequestBook, describeRequest,
} from '../lib/requests.js'
import { Permissions, DEFAULT_POLICIES, canAutoAnswer, behaviourForRequest, behaviourForTool } from '../lib/permissions.js'
import { buildWorkDigest } from '../lib/digest.js'
import { diffTasks, DependencyWatcher } from '../lib/watch-collab.js'

let passed = 0
const t = async (m, fn) => { try { await fn(); passed++; console.log('  ok  ', m) } catch (e) { console.error('  FAIL', m, '\n', e); process.exitCode = 1 } }

console.log('collaboration')

// ---- Project -------------------------------------------------------------------
await t('projects: one project holds several repos, a repo belongs to at most one view of it', () => {
  const p = new Projects([{ name: 'login', repos: ['acme/frontend', 'gitee:acme/api'] }])
  assert.deepEqual(p.list()[0].repos, ['acme/frontend', 'gitee:acme/api'])
  assert.equal(p.of('acme/frontend').name, 'login')
  assert.equal(p.of('gitee:acme/api').name, 'login')
  assert.equal(p.of('github:acme/frontend').name, 'login', 'provider-prefixed ref still maps to the project')
  assert.equal(p.of('acme/other'), null)
  assert.deepEqual(p.reposOf('login'), ['acme/frontend', 'gitee:acme/api'])
  assert.deepEqual(p.scope('acme/frontend'), ['acme/frontend', 'gitee:acme/api'], 'the project scope is every repo of the project')
  assert.deepEqual(p.scope('acme/other'), ['acme/other'], 'a lone repo is a project of one')
  assert.deepEqual(p.reposOf('acme/other'), ['acme/other'])
  assert.equal(bareRepo('gitee:acme/api'), 'acme/api')
  assert.ok(sameRepo('github:acme/Api', 'acme/api'))
})

await t('projects: validation and .pair/project.json parsing', () => {
  assert.throws(() => normalizeProject({ name: '', repos: ['a/b'] }), /name/)
  assert.throws(() => normalizeProject({ name: 'x', repos: [] }), /at least one/)
  assert.throws(() => normalizeProject({ name: 'x', repos: ['not a repo'] }), /invalid repository/)
  const p = readProjectFile(JSON.stringify({ name: 'acme-login', repos: ['acme/frontend', 'acme/api'], members: ['alice', 'chen'] }))
  assert.deepEqual(p, { name: 'acme-login', repos: ['acme/frontend', 'acme/api'], members: ['alice', 'chen'] })
  assert.equal(readProjectFile('not json'), null)
  const pr = new Projects()
  pr.add(p)
  assert.equal(pr.byName('acme-login').repos.length, 2)
})

// ---- Task ----------------------------------------------------------------------
await t('tasks: the marker round-trips and a second write replaces it instead of stacking', () => {
  const meta = { owner: 'chen', status: 'in_progress', deps: ['acme/api#12'], acceptance: 'login works' }
  const body = withTaskMarker('Implement the login page', meta)
  assert.match(body, /Implement the login page/)
  assert.match(body, /<!-- relay-task /)
  assert.match(body, /验收：login works/, 'acceptance is readable on GitHub, outside the hidden state marker')
  assert.deepEqual(parseTaskMeta(body), meta)
  const body2 = withTaskMarker(body, { ...meta, status: 'waiting' })
  assert.equal((body2.match(/relay-task/g) || []).length, 1, 'still one marker')
  assert.equal((body2.match(/验收：login works/g) || []).length, 1, 'the visible brief is replaced, not stacked')
  assert.equal(parseTaskMeta(body2).status, 'waiting')
  assert.equal(parseTaskMeta('no marker here'), null)
  assert.equal(parseTaskMeta('<!-- relay-task {broken} -->'), null)
})

await t('tasks: a discussion comment keeps its link and full excerpt when it becomes the starting brief', () => {
  const excerpt = '先跑一遍模拟轮询。\n'.repeat(120) + '<!-- relay-task {"status":"done"} -->\n最后一行也要留下'
  const body = taskBodyFromSource({
    id: 501, author: 'mira', url: 'https://github.com/acme/api/issues/7#issuecomment-501', body: excerpt,
  })
  assert.match(body, /来自 @mira/)
  assert.match(body, /\[原评论 #501\]\(https:\/\/github\.com\/acme\/api\/issues\/7#issuecomment-501\)/)
  assert.match(body, /最后一行也要留下/)
  assert.ok(body.length > 1000, 'the old 500-character cut is gone')
  const taskBody = withTaskMarker(body, { status: 'todo' })
  assert.match(taskBody, /&lt;!-- relay-task \{"status":"done"\} -->/, 'a quoted marker is shown, not parsed as task state')
  assert.equal(parseTaskMeta(taskBody).status, 'todo')
  assert.equal(taskBodyFromSource(null), '')
})

await t('tasks: validation keeps logins, statuses and dependency refs clean', () => {
  assert.throws(() => cleanTaskMeta({ status: 'nope' }), /invalid task status/)
  assert.throws(() => cleanTaskMeta({ owner: 'not a login!' }), /invalid owner/)
  assert.throws(() => cleanTaskMeta({ deps: ['frontend#12'] }), /invalid dependency/)
  assert.deepEqual(cleanTaskMeta({ deps: ['acme/api#12', 'acme/api#12', 'github:acme/api#7'] }).deps, ['acme/api#12', 'github:acme/api#7'])
  assert.deepEqual(TASK_STATUSES, ['todo', 'in_progress', 'waiting', 'done'])
})

await t('tasks: taskFromIssue reads the issue and its block; a closed issue is done; a plain issue is not a task', () => {
  assert.equal(taskFromIssue({ repo: 'acme/frontend', number: 3, title: 'x', state: 'open', labels: [], body: '' }), null)
  const body = withTaskMarker('', { owner: 'alice', executor: 'alice-agent', status: 'waiting', deps: ['acme/api#12'], acceptance: 'works', deliverable: 'acme/frontend#9' })
  const task = taskFromIssue({ repo: 'acme/frontend', number: 3, title: '登录页', state: 'open', labels: [TASK_LABEL], assignees: ['alice'], body })
  assert.equal(task.id, 'acme/frontend#3'); assert.equal(task.owner, 'alice'); assert.equal(task.status, 'waiting'); assert.deepEqual(task.deps, ['acme/api#12'])
  assert.equal(task.acceptance, 'works'); assert.equal(task.deliverable, 'acme/frontend#9')
  const done = taskFromIssue({ repo: 'acme/frontend', number: 3, title: '登录页', state: 'closed', labels: [TASK_LABEL], body })
  assert.equal(done.status, 'done')
  const noMeta = taskFromIssue({ repo: 'acme/frontend', number: 4, title: 't', state: 'open', labels: [TASK_LABEL], assignees: ['chen'], body: 'plain' })
  assert.equal(noMeta.owner, 'chen', 'assignee is the owner when the block has none'); assert.equal(noMeta.status, 'todo')
})

function fakeRouter() {
  const issues = new Map()
  let seq = 100
  const calls = []
  const key = (repo, n) => `${repo}#${n}`
  return {
    issues, calls,
    async listThreads(repo) { return [...issues.values()].filter((i) => i.repo === repo).map((i) => ({ ...i })) },
    async getThread(repo, n) { const i = issues.get(key(repo, n)); if (!i) throw new Error('404'); return { ...i } },
    async createIssue(repo, title, body, labels) { calls.push(['createIssue', repo, title, labels]); const n = ++seq; const i = { repo, number: n, title, state: 'open', body, labels: labels || [], assignees: [], url: '' }; issues.set(key(repo, n), i); return { ...i } },
    async updateIssue(repo, n, patch) { calls.push(['updateIssue', repo, n, Object.keys(patch)]); const i = issues.get(key(repo, n)); Object.assign(i, patch); return { ...i } },
    async setAssignees(repo, n, logins) { calls.push(['setAssignees', repo, n, logins]); const i = issues.get(key(repo, n)); i.assignees = logins; return { ...i } },
    async ensureLabel(repo, name) { calls.push(['ensureLabel', repo, name]) },
    async addSubIssue(parentRepo, parentNumber, childRepo, childNumber) {
      calls.push(['addSubIssue', parentRepo, parentNumber, childRepo, childNumber])
      const c = issues.get(key(childRepo, childNumber)); if (!c) throw new Error('404')
      c.parent = `${parentRepo}#${parentNumber}`
      return { ok: true }
    },
    async removeSubIssue(parentRepo, parentNumber, childRepo, childNumber) {
      calls.push(['removeSubIssue', parentRepo, parentNumber, childRepo, childNumber])
      const c = issues.get(key(childRepo, childNumber))
      if (c && c.parent === `${parentRepo}#${parentNumber}`) c.parent = ''
      return { ok: true }
    },
    async taskHierarchy(repo) {
      const out = {}
      for (const i of issues.values()) {
        if (i.repo !== repo) continue
        const kids = [...issues.values()].filter((x) => x.parent === `${repo}#${i.number}`)
        out[String(i.number)] = {
          parent: i.parent ? { repo: i.parent.split('#')[0], number: i.parent.split('#')[1] } : null,
          total: kids.length,
          completed: kids.filter((k) => k.state === 'closed').length,
        }
      }
      return out
    },
  }
}

await t('tasks: create writes a relay-task issue with the block and the owner as assignee', async () => {
  const router = fakeRouter(); const projects = new Projects([{ name: 'login', repos: ['acme/frontend', 'acme/api'] }])
  const tasks = new Tasks({ router, projects })
  const created = await tasks.create({ repo: 'acme/frontend', title: '实现登录页', body: '细节见讨论', owner: 'alice', executor: 'alice-agent', deps: ['acme/api#12'], acceptance: '登录成功', deliverable: 'acme/frontend#9' })
  assert.equal(created.title, '实现登录页'); assert.equal(created.owner, 'alice'); assert.deepEqual(created.deps, ['acme/api#12'])
  assert.ok(router.calls.some((c) => c[0] === 'ensureLabel' && c[2] === TASK_LABEL))
  assert.deepEqual(router.calls.find((c) => c[0] === 'setAssignees').slice(1), ['acme/frontend', 101, ['alice']])
  assert.ok(router.issues.get('acme/frontend#101').labels.includes(TASK_LABEL))
  assert.equal(parseTaskMeta(router.issues.get('acme/frontend#101').body).acceptance, '登录成功')
})

await t('tasks: list spans the whole project across repos; a plain issue is ignored', async () => {
  const router = fakeRouter(); const projects = new Projects([{ name: 'login', repos: ['acme/frontend', 'acme/api'] }])
  const tasks = new Tasks({ router, projects })
  assert.deepEqual(await tasks.list({ repos: [] }), [], 'empty workspace never expands to configured projects')
  await tasks.create({ repo: 'acme/frontend', title: '前端' })
  await tasks.create({ repo: 'acme/api', title: '后端' })
  router.issues.set('acme/frontend#500', { repo: 'acme/frontend', number: 500, title: '普通 issue', state: 'open', body: '', labels: [], assignees: [] })
  const list = await tasks.list({ project: 'login' })
  assert.deepEqual(list.map((t) => t.title).sort(), ['前端', '后端'])
  assert.equal(list.length, 2)
})

await t('tasks: claim, request handoff then accept — the owner only changes on accept', async () => {
  const router = fakeRouter(); const projects = new Projects([{ name: 'login', repos: ['acme/frontend'] }])
  const tasks = new Tasks({ router, projects })
  const created = await tasks.create({ repo: 'acme/frontend', title: '登录页' })
  const claimed = await tasks.claim('acme/frontend', created.number, 'alice')
  assert.equal(claimed.owner, 'alice'); assert.equal(claimed.status, 'in_progress'); assert.equal(claimed.executor, 'alice')
  const asked = await tasks.requestHandoff('acme/frontend', created.number, 'chen')
  assert.equal(asked.handoffTo, 'chen'); assert.equal(asked.owner, 'alice', 'owner untouched until the target accepts')
  await assert.rejects(() => tasks.acceptHandoff('acme/frontend', created.number, 'other'), /no handoff/)
  const accepted = await tasks.acceptHandoff('acme/frontend', created.number, 'chen')
  assert.equal(accepted.owner, 'chen'); assert.equal(accepted.handoffTo, '')
  assert.deepEqual(router.issues.get(`acme/frontend#${created.number}`).assignees, ['chen'])
})

await t('tasks: create with parent and list expose the native sub-issue hierarchy with progress', async () => {
  const router = fakeRouter(); const projects = new Projects([{ name: 'login', repos: ['acme/frontend'] }])
  const tasks = new Tasks({ router, projects })
  const parent = await tasks.create({ repo: 'acme/frontend', title: '登录整套' })
  const child = await tasks.create({ repo: 'acme/frontend', title: '登录页', parent: '#' + parent.number })
  assert.equal(child.parent, `acme/frontend#${parent.number}`, 'same-repo #number resolves to the repo')
  assert.ok(router.calls.some((c) => c[0] === 'addSubIssue' && c[1] === 'acme/frontend' && c[2] === parent.number && c[3] === 'acme/frontend' && c[4] === child.number), 'native link created')
  let list = await tasks.list({ project: 'login' })
  let p = list.find((x) => x.id === parent.id), c = list.find((x) => x.id === child.id)
  assert.equal(c.parent, `acme/frontend#${parent.number}`)
  assert.deepEqual(p.subIssues, { total: 1, completed: 0 })
  await router.updateIssue('acme/frontend', child.number, { state: 'closed' })
  list = await tasks.list({ project: 'login' })
  p = list.find((x) => x.id === parent.id)
  assert.deepEqual(p.subIssues, { total: 1, completed: 1 }, 'progress follows the closed sub-issue')
  // move to another parent, then unlink (no parent -> flat again)
  const other = await tasks.create({ repo: 'acme/frontend', title: '账号体系' })
  const moved = await tasks.setParent('acme/frontend', child.number, `acme/frontend#${other.number}`)
  assert.equal(moved.parent, `acme/frontend#${other.number}`)
  const unlinked = await tasks.setParent('acme/frontend', child.number, '')
  assert.equal(unlinked.parent, '')
  assert.ok(router.calls.some((c) => c[0] === 'removeSubIssue' && c[2] === other.number && c[4] === child.number), 'remove called on the current parent')
  // validation: self-parent and malformed references never reach the tracker
  const before = router.calls.filter((c) => c[0] === 'addSubIssue').length
  await assert.rejects(() => tasks.setParent('acme/frontend', child.number, '#' + child.number), /own parent/)
  await assert.rejects(() => tasks.setParent('acme/frontend', child.number, 'not valid'), /invalid parent/)
  assert.equal(router.calls.filter((c) => c[0] === 'addSubIssue').length, before)
})

await t('tasks: list without hierarchy support (Gitee) stays flat; parent there is refused before creating anything', async () => {
  const router = fakeRouter()
  delete router.taskHierarchy; delete router.addSubIssue; delete router.removeSubIssue
  const projects = new Projects([{ name: 'login', repos: ['acme/frontend'] }])
  const tasks = new Tasks({ router, projects })
  const parent = await tasks.create({ repo: 'acme/frontend', title: '父' })
  const list = await tasks.list({ project: 'login' })
  assert.equal(list.find((t) => t.id === parent.id).parent, '')
  assert.deepEqual(list.find((t) => t.id === parent.id).subIssues, { total: 0, completed: 0 })
  const before = router.issues.size
  await assert.rejects(() => tasks.create({ repo: 'acme/frontend', title: '子', parent: '#' + parent.number }), /sub-issues/)
  assert.equal(router.issues.size, before, 'no orphan issue is created when the parent cannot be linked')
})

await t('tasks: claim is a short lease — a live claim blocks others, renew extends it, expiry lets another claim, release clears it', async () => {
  const router = fakeRouter(); const projects = new Projects([{ name: 'login', repos: ['acme/frontend'] }])
  let clock = 1_000_000
  const tasks = new Tasks({ router, projects, leaseMs: 10 * 60 * 1000, now: () => clock })
  const task = await tasks.create({ repo: 'acme/frontend', title: '登录页' })
  const claimed = await tasks.claim('acme/frontend', task.number, 'alice')
  assert.equal(claimed.owner, 'alice'); assert.equal(claimed.executor, 'alice'); assert.equal(claimed.status, 'in_progress')
  assert.equal(claimed.claimedAt, clock); assert.equal(claimed.leaseUntil, clock + 10 * 60 * 1000)
  await assert.rejects(() => tasks.claim('acme/frontend', task.number, 'bob'), /已被 @alice 认领/)
  assert.equal(router.issues.get(`acme/frontend#${task.number}`).owner, undefined)
  // owner can claim again = renew
  clock += 5 * 60 * 1000
  const renewed = await tasks.renew('acme/frontend', task.number, 'alice')
  assert.equal(renewed.leaseUntil, clock + 10 * 60 * 1000)
  await assert.rejects(() => tasks.renew('acme/frontend', task.number, 'bob'), /只有负责人可以续期/)
  // expired: list flags it and another user can take over
  clock = renewed.leaseUntil + 1
  const list = await tasks.list({ project: 'login' })
  assert.equal(list.find((t) => t.id === task.id).leaseExpired, true)
  await assert.rejects(() => tasks.renew('acme/frontend', task.number, 'alice'), /已过期/)
  const bob = await tasks.claim('acme/frontend', task.number, 'bob')
  assert.equal(bob.owner, 'bob'); assert.equal(bob.leaseUntil, clock + 10 * 60 * 1000)
  // release by the owner clears owner/executor/status and the assignee
  const released = await tasks.release('acme/frontend', task.number, 'bob')
  assert.equal(released.owner, ''); assert.equal(released.executor, ''); assert.equal(released.status, 'todo')
  assert.equal(released.leaseUntil, 0); assert.equal(released.claimedAt, 0)
  assert.deepEqual(router.issues.get(`acme/frontend#${task.number}`).assignees, [])
  await assert.rejects(() => tasks.release('acme/frontend', task.number, 'alice'), /没有被认领|not claimed/)
})

await t('tasks: releaseExpired only clears expired claims (fresh or done tasks stay) and reports the previous owner', async () => {
  const router = fakeRouter(); const projects = new Projects([{ name: 'login', repos: ['acme/frontend'] }])
  let clock = 5_000_000
  const tasks = new Tasks({ router, projects, leaseMs: 10 * 60 * 1000, now: () => clock })
  const stale = await tasks.create({ repo: 'acme/frontend', title: '过期的' })
  await tasks.claim('acme/frontend', stale.number, 'alice')
  clock += 11 * 60 * 1000
  const fresh = await tasks.create({ repo: 'acme/frontend', title: '新认领的' })
  await tasks.claim('acme/frontend', fresh.number, 'bob')
  const released = await tasks.releaseExpired()
  assert.equal(released.length, 1)
  assert.equal(released[0].id, `acme/frontend#${stale.number}`)
  assert.equal(released[0].previousOwner, 'alice')
  const list = await tasks.list({ project: 'login' })
  assert.equal(list.find((t) => t.id === `acme/frontend#${stale.number}`).owner, '')
  assert.equal(list.find((t) => t.id === `acme/frontend#${fresh.number}`).owner, 'bob')
})

await t('tasks: a dependency blocks the task until it is done (by task id or deliverable)', () => {
  const a = { id: 'acme/frontend#1', status: 'waiting', deps: ['acme/api#12'] }
  const b = { id: 'acme/api#12', status: 'in_progress', deps: [] }
  assert.equal(blockedTasks([a, b], (d) => d === 'acme/api#12').length, 0, 'the dep is done via deliverable/id match')
  assert.equal(blockedTasks([a, b], () => false).length, 1)
  const deliverable = { id: 'acme/api#12', status: 'done', deps: [], deliverable: 'acme/api#7' }
  const c = { id: 'acme/frontend#2', status: 'waiting', deps: ['acme/api#7'] }
  const d = buildWorkDigest({ tasks: [c, deliverable] })
  assert.equal(d.tasks.blocked.length, 0, 'deliverable of a done task satisfies the dependency')
})

// ---- Agent Request ------------------------------------------------------------
await t('requests: id, meta validation and the comment body round-trip', () => {
  const id = newRequestId()
  assert.match(id, /^r[a-f0-9]{10}$/)
  assert.throws(() => normalizeRequestMeta({ id: 'nope', kind: 'ask', from: 'a', to: 'b' }), /invalid request id/)
  assert.throws(() => normalizeRequestMeta({ id, kind: 'chat', from: 'a', to: 'b' }), /invalid request kind/)
  assert.throws(() => normalizeRequestMeta({ id, from: 'a', to: 'a' }), /another member/)
  const meta = normalizeRequestMeta({ id, kind: 'ask', from: 'alice', to: 'chen', at: 123 })
  const body = buildRequestBody('@chen 登录接口的返回结构确定了吗？', meta)
  assert.match(body, /@chen/)
  assert.deepEqual(parseRequestBody(body), meta)
  assert.equal(visibleBody(body), '@chen 登录接口的返回结构确定了吗？')
  assert.equal(parseRequestBody('a normal comment'), null)
  // A marker shown as example text inside a code block is not a live request.
  assert.equal(parseRequestBody('example:\n```\n' + body + '\n```'), null)
  assert.deepEqual(parseRequestBody(body).to, 'chen')
})

await t('tasks: parent refs keep provider prefixes; digest matches bare and prefixed dependency ids', () => {
  assert.equal(normalizeTaskParent('github:acme/api#12').repo, 'github:acme/api')
  assert.equal(normalizeTaskParent('github:acme/api#12').ref, 'github:acme/api#12')
  assert.equal(normalizeTaskParent('gitee:acme/api#7').repo, 'gitee:acme/api')
  const d = buildWorkDigest({ tasks: [
    { id: 'github:acme/api#1', repo: 'github:acme/api', title: 'api', status: 'done', deps: [] },
    { id: 'acme/frontend#2', repo: 'acme/frontend', title: 'web', status: 'waiting', owner: 'a', deps: ['acme/api#1'] },
  ] })
  assert.equal(d.tasks.blocked.length, 0, 'bare dep matches a provider-prefixed done task')
})

await t('requests: splitRequests links replies (replyTo) to the request they answer', () => {
  const id = newRequestId()
  const body = buildRequestBody('@chen 接口确定了吗？', { id, kind: 'ask', from: 'alice', to: 'chen' })
  const comments = [
    { id: 10, author: 'alice', body },
    { id: 11, author: 'chen', body: '@alice 定了，POST /auth/login', replyTo: 10, agent: true },
    { id: 12, author: 'someone', body: '旁人的评论', replyTo: 10 },
    { id: 13, author: 'alice', body: '普通评论' },
  ]
  const { requests, replies } = splitRequests(comments)
  assert.equal(requests.length, 1); assert.equal(requests[0].id, id); assert.equal(requests[0].commentId, 10); assert.equal(requests[0].from, 'alice'); assert.equal(requests[0].to, 'chen')
  assert.equal(replies.length, 2, 'both replies attach to the request (author filtering is the caller\'s)')
  assert.equal(replies[0].requestId, id); assert.equal(replies[0].author, 'chen')
})

await t('requests: the local book remembers what was asked and the answer that came back (persisted)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-req-'))
  try {
    const file = join(dir, 'requests.json')
    const id = newRequestId()
    const book = new RequestBook({ file })
    const row = await book.add({ id, repo: 'acme/api', number: 12, kind: 'ask', from: 'alice', to: 'chen', sessionId: 'sess-1' })
    assert.equal(row.status, 'sent'); assert.equal(row.commentId, null)
    await book.attachComment(id, 10)
    assert.equal((await book.list({ status: 'sent' })).length, 1)
    const answered = await book.answer(id, { replyId: 11, answer: 'POST /auth/login' })
    assert.equal(answered.status, 'answered'); assert.equal(answered.replyId, 11)
    const again = await book.answer(id, { replyId: 99, answer: 'second' })
    assert.equal(again.replyId, 11, 'the first answer wins')
    const reopened = new RequestBook({ file })
    const back = await reopened.get(id)
    assert.equal(back.answer, 'POST /auth/login'); assert.equal(back.sessionId, 'sess-1')
    await reopened.close(id)
    assert.equal((await reopened.get(id)).status, 'closed')
    assert.match(describeRequest(back), /alice → chen ask acme\/api#12/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

await t('requests: a requester can attach an ordinary web comment as the answer and keep its link', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-req-link-'))
  try {
    const file = join(dir, 'requests.json')
    const id = newRequestId()
    const book = new RequestBook({ file })
    await book.add({ id, repo: 'acme/api', number: 12, kind: 'review', from: 'alice', to: 'chen', commentId: 10 })
    const selfId = newRequestId()
    await book.add({ id: selfId, repo: 'acme/api', number: 12, kind: 'review', from: 'alice', to: 'chen', commentId: 10 })
    await assert.rejects(book.linkAnswer(selfId, { replyId: 10, answer: 'the request itself' }), /cannot answer itself/)
    await assert.rejects(book.linkAnswer(selfId, { replyId: 78, answer: '' }), /empty/)
    await book.close(selfId)
    await assert.rejects(book.linkAnswer(selfId, { replyId: 78, answer: 'too late' }), /is closed/)
    const linked = await book.linkAnswer(id, {
      replyId: 77, answer: 'Windows 上复现了，见下面的日志', author: 'chen',
      url: 'https://github.com/acme/api/issues/12#issuecomment-77',
    })
    assert.equal(linked.changed, true)
    assert.equal(linked.request.status, 'answered')
    assert.equal(linked.request.replyId, 77)
    assert.equal(linked.request.replyAuthor, 'chen')
    assert.equal(linked.request.replyUrl, 'https://github.com/acme/api/issues/12#issuecomment-77')
    assert.equal(linked.request.answerVia, 'manual')
    assert.deepEqual(await new RequestBook({ file }).linkAnswer(id, { replyId: 77, answer: 'same comment' }), {
      request: { ...linked.request }, changed: false, duplicate: true,
    })
    await assert.rejects(book.linkAnswer(id, { replyId: 78, answer: 'another' }), /already has an answer/)
    await assert.rejects(book.linkAnswer('rmissing', { replyId: 78, answer: 'another' }), /unknown request/)
    await assert.rejects(book.linkAnswer(id + 'x', { replyId: 0, answer: 'another' }), /unknown request/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

await t('requests: match by provider, account, sender, thread and parent even after restart; consume once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-req-'))
  try {
    const file = join(dir, 'requests.json')
    const id = newRequestId()
    await new RequestBook({ file }).add({ id, repo: 'acme/api', provider: 'gitee', number: 'I12', commentId: 10, kind: 'ask', from: 'alice', to: 'chen', sessionId: 'front', workspaceId: 'ws' })
    const book = new RequestBook({ file })
    const comment = { id: 11, replyTo: '10', author: 'CHEN', body: 'ok' }
    const reply = { repo: 'gitee:Acme/api', number: 'I12', provider: 'github', login: 'alice', comments: [comment] }
    for (const wrong of [{ repo: 'acme/api' }, { number: 'I13' }, { login: 'bob' }, { comments: [{ ...comment, author: 'bob' }] }, { comments: [{ ...comment, replyTo: 9 }] }]) {
      assert.deepEqual(await book.receive({ ...reply, ...wrong }), [])
    }
    const [[first], [second]] = await Promise.all([book.receive(reply), book.receive(reply)])
    assert.equal(first.row.id, id); assert.equal(first.row.workspaceId, 'ws'); assert.equal(first.row.answer, 'ok')
    assert.equal(second.duplicate, true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// ---- Permissions ---------------------------------------------------------------
await t('permissions: defaults — read-only answer is allowed without asking; local reads and actions ask; private is denied', () => {
  const p = new Permissions()
  assert.equal(p.decide('read.public'), 'allow')
  assert.equal(p.decide('read.task'), 'allow')
  assert.equal(p.decide('read.local'), 'ask')
  assert.equal(p.decide('code.modify'), 'ask')
  assert.equal(p.decide('code.publish'), 'ask')
  assert.equal(p.decide('read.private'), 'deny')
  assert.equal(p.decide('unknown'), 'deny')
  assert.equal(canAutoAnswer(p, 'ask'), true)
  assert.equal(canAutoAnswer(p, 'delegate'), false, 'accepting work needs a human')
  assert.equal(behaviourForRequest('handoff'), 'task.accept')
  assert.equal(behaviourForRequest('notify'), 'read.task')
})

await t('permissions: tools are classified conservatively for the remote-turn hard gate', () => {
  assert.equal(behaviourForTool('write'), 'code.modify')
  assert.equal(behaviourForTool('edit'), 'code.modify')
  assert.equal(behaviourForTool('apply_patch'), 'code.modify')
  assert.equal(behaviourForTool('bash'), 'code.modify')
  assert.equal(behaviourForTool('mystery_tool'), 'code.modify')
  assert.equal(behaviourForTool('read'), 'read.local')
  assert.equal(behaviourForTool('grep'), 'read.local')
  assert.equal(behaviourForTool('relay_memory_read'), 'read.private')
  assert.equal(behaviourForTool('relay_memory_search'), 'read.private')
  assert.equal(behaviourForTool('relay_summary'), 'read.private')
  assert.equal(behaviourForTool('relay_request', { action: 'reply' }), 'code.publish')
  assert.equal(behaviourForTool('relay_request', { action: 'ask' }), 'code.publish')
  assert.equal(behaviourForTool('relay_task', { action: 'list' }), 'read.task')
  assert.equal(behaviourForTool('relay_task', { action: 'create' }), 'code.publish')
  assert.equal(behaviourForTool('web_search'), 'read.public')
  assert.equal(behaviourForTool('ask_user_question'), 'read.public')
  assert.equal(behaviourForTool('subagent'), 'code.modify')
})

await t('permissions: a human grant raises ask→allow (with TTL), a deny can never be granted, revoke restores', () => {
  let now = 1000
  const p = new Permissions({ now: () => now })
  p.grant('read.local', { ttlMs: 100 })
  assert.equal(p.decide('read.local'), 'allow')
  now += 200
  assert.equal(p.decide('read.local'), 'ask', 'expired grant falls back')
  assert.throws(() => p.grant('read.private'), /denied/)
  p.grant('code.modify')
  assert.equal(p.decide('code.modify'), 'allow')
  p.revoke('code.modify')
  assert.equal(p.decide('code.modify'), 'ask')
  assert.equal(p.snapshot().length, Object.keys(DEFAULT_POLICIES).length)
  assert.ok(p.snapshot().every((s) => s.label))
})

// ---- Digest --------------------------------------------------------------------
await t('digest: "今天还有什么没弄完" lists open tasks with blockers, waiting requests, answers and approvals', () => {
  const tasks = [
    { id: 'acme/frontend#1', title: '登录页', owner: 'alice', status: 'waiting', deps: ['acme/api#12'] },
    { id: 'acme/api#12', title: '登录接口', owner: 'chen', status: 'in_progress', deps: [] },
    { id: 'acme/api#9', title: '错误码', owner: 'chen', status: 'done', deps: [] },
  ]
  const requests = [
    { id: 'r1', kind: 'ask', repo: 'acme/api', number: 12, to: 'chen', status: 'sent' },
    { id: 'r2', kind: 'ask', repo: 'acme/api', number: 13, to: 'chen', status: 'answered', answer: '已确认' },
  ]
  const followups = [{ id: 'f1', status: 'approval', attention: true }, { id: 'f2', status: 'ready', attention: true },
    { id: 'f3', status: 'sent', peer: 'chen', title: '确认验证码', repo: 'github:acme/api', number: '12' }]
  const d = buildWorkDigest({ tasks, requests, followups, now: 500 })
  assert.equal(d.tasks.open, 2); assert.equal(d.tasks.done, 1)
  assert.equal(d.tasks.blocked.length, 1); assert.deepEqual(d.tasks.blocked[0].waitingOn, ['acme/api#12'])
  assert.equal(d.requests.waiting.length, 1); assert.equal(d.requests.answered.length, 1)
  assert.equal(d.followups.due.length, 1, 'do not double count an approval as a reminder')
  assert.equal(d.followups.waiting.length, 1)
  const text = d.lines.join('\n')
  assert.match(text, /确认验证码.*@chen/)
  assert.match(text, /登录页/); assert.match(text, /等待 acme\/api#12/); assert.match(text, /已收到答复/); assert.match(text, /待你批准/)
})


// ---- proactive dependency watch ------------------------------------------------
await t('watch-collab: a dependency of my task becoming done raises one dependency-done event; others do not', () => {
  const prev = [
    { id: 'acme/frontend#1', title: '登录页', owner: 'alice', status: 'waiting', deps: ['acme/api#12'] },
    { id: 'acme/api#12', title: '登录接口', owner: 'chen', status: 'in_progress', deps: [] },
  ]
  const next = [
    { id: 'acme/frontend#1', title: '登录页', owner: 'alice', status: 'waiting', deps: ['acme/api#12'] },
    { id: 'acme/api#12', title: '登录接口', owner: 'chen', status: 'done', deps: [] },
    { id: 'acme/frontend#7', title: '别人的任务', owner: 'chen', status: 'waiting', deps: ['acme/api#12'] },
  ]
  const ev = diffTasks(prev, next, { login: 'alice', now: 1 })
  assert.equal(ev.length, 1)
  assert.equal(ev[0].signal, 'dependency-done'); assert.equal(ev[0].task.id, 'acme/frontend#1'); assert.equal(ev[0].dep, 'acme/api#12')
  assert.equal(ev[0].at, 1)
  assert.equal(diffTasks(next, next, { login: 'alice', now: 2 }).length, 0, 'nothing new the second time')
})

await t('watch-collab: a handoff addressed to me and a task that becomes mine are announced once each', () => {
  const prev = [{ id: 'acme/api#3', title: '验证码', owner: 'chen', status: 'todo', deps: [], handoffTo: '' }]
  const next = [
    { id: 'acme/api#3', title: '验证码', owner: 'chen', status: 'todo', deps: [], handoffTo: 'alice' },
    { id: 'acme/api#4', title: '错误码', owner: 'alice', status: 'todo', deps: [] },
  ]
  const ev = diffTasks(prev, next, { login: 'alice', now: 0 })
  assert.deepEqual(ev.map((e) => [e.signal, e.task.id]).sort(), [['assigned-to-me', 'acme/api#4'], ['handoff-waiting', 'acme/api#3']])
  assert.match(ev.find((e) => e.signal === 'handoff-waiting').title, /接手/)
  assert.equal(diffTasks(prev, prev, { login: 'chen', now: 0 }).filter((e) => e.signal !== 'handoff-waiting').length, 0, 'not my tasks: nothing')
})

await t('watch-collab: the watcher baselines on the first poll, polls on interval, dedupes and notifies', async () => {
  let clock = 0
  const polls = []
  let tasks = [{ id: 'acme/api#12', title: 'x', owner: 'chen', status: 'in_progress', deps: [] }, { id: 'acme/frontend#1', title: 'y', owner: 'alice', status: 'waiting', deps: ['acme/api#12'] }]
  const notified = []
  const w = new DependencyWatcher({ listTasks: async () => { polls.push(clock); return tasks }, notify: async (e) => { notified.push(e) }, login: () => 'alice', intervalMs: 1000, now: () => clock })
  assert.equal((await w.tick({ force: true })).length, 0, 'first poll is a baseline')
  tasks = [tasks[0], { ...tasks[0], status: 'done' }, tasks[1]]
  clock = 500
  assert.equal((await w.tick()).length, 0, 'too early: no poll'); assert.equal(polls.length, 1)
  clock = 1200
  const ev = await w.tick()
  assert.equal(ev.length, 1); assert.equal(notified.length, 1); assert.equal(notified[0].signal, 'dependency-done')
  clock = 3000
  assert.equal((await w.tick()).length, 0, 'the same signal is not repeated')
})

console.log(`collaboration: ${passed} passed${process.exitCode ? ' (with failures)' : ''}`)
