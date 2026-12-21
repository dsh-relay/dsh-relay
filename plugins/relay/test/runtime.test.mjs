import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { RelayRuntime } from '../src/runtime.js'
import { startMockGitHub } from './mock-github.mjs'

async function fixture(t, withGitHub = false) {
  const directory = await mkdtemp(join(tmpdir(), 'codex-relay-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const runtime = new RelayRuntime({ configPath: join(directory, 'config.json'), env: { CODEX_RELAY_NO_GH: '1' } })
  t.after(() => runtime.close())
  if (withGitHub) {
    const mock = await startMockGitHub()
    t.after(() => mock.close())
    await runtime.setup({
      action: 'configure',
      config: {
        repos: ['acme/demo'],
        token: 'test-token',
        apiBase: mock.url,
        cacheSeconds: 0,
      },
    })
    return { runtime, mock }
  }
  return { runtime }
}

test('connects with Relay config, lists channels and reads a thread', async (t) => {
  const { runtime } = await fixture(t, true)
  const status = await runtime.setup({ action: 'status' })
  assert.equal(status.connections.github.login, 'alice')
  assert.equal(status.config.token, undefined)
  assert.equal(status.credentialSources.github, 'config')

  const list = await runtime.listThreads({})
  assert.equal(list.repo, 'acme/demo')
  assert.equal(list.threads[0].number, '1')
  const channels = await runtime.channel({ action: 'list' })
  assert.equal(channels.channels[0].title, '#后端')
  assert.equal(channels.channels[0].topic, '后端频道')

  await runtime.memoryWrite({ scope: 'workspace', slot: 'requirements', content: '登录页先不接短信。', repo: 'acme/demo' })
  const read = await runtime.readThread({ number: '1' })
  assert.equal(read.title, '#后端')
  assert.equal(read.viewerCanWrite, true)
  assert.match(read.memory, /登录页先不接短信/)
  assert.equal(read.comments[0].author, 'bob')
})

test('channel reads report a read-only viewer without changing thread content', async (t) => {
  const { runtime, mock } = await fixture(t, true)
  mock.state.repoPermissions = { push: false, admin: false }
  const read = await runtime.readThread({ number: '1' })
  assert.equal(read.viewerCanWrite, false)
  assert.equal(read.channelDocument.revision, 1)
  assert.equal(read.channelDocument.body, '后端频道')
  const issue = await runtime.channel({ action: 'issue', title: '普通线程', body: '正文' })
  const plain = await runtime.readThread({ number: String(issue.issue.number) })
  assert.equal('viewerCanWrite' in plain, false)
})

test('reply publishes through the API and records the dsh-agent marker', async (t) => {
  const { runtime, mock } = await fixture(t, true)
  const result = await runtime.reply({ number: '1', body: '日志我先看。' })
  assert.equal(result.comment.author, 'alice')
  const posted = mock.state.comments.get(1).at(-1)
  assert.match(posted.body, /^<!-- dsh-agent -->/)
  assert.match(posted.body, /日志我先看/)
})

test('memory slots, search and drafts stay local and revisioned', async (t) => {
  const { runtime } = await fixture(t)
  await runtime.memoryWrite({ scope: 'personal', slot: 'reply_style', content: '先说结论，再给依据。' })
  const found = runtime.memorySearch({ query: '结论' })
  assert.equal(found.hits[0].slot, 'reply_style')
  const read = runtime.memoryRead({ scope: 'personal', slot: 'reply_style' })
  const updatedAt = read.context[0].slots[0].updatedAt
  await assert.rejects(
    () => runtime.memoryWrite({ scope: 'personal', slot: 'reply_style', content: '覆盖', baseUpdatedAt: updatedAt + 1 }),
    /changed since/,
  )
  const draft = await runtime.memoryDraft({
    repo: 'acme/demo',
    design_style: '小步提交',
    requirements: '不新增依赖',
  })
  assert.equal(draft.draft.status, 'proposed')
  assert.equal(runtime.memoryRead({ scope: 'workspace', repo: 'acme/demo' }).context.length, 0)
  await runtime.memoryDraft({ action: 'approve', id: draft.draft.id })
  const workspace = runtime.memoryRead({ scope: 'workspace', repo: 'acme/demo' }).context[0].slots
  assert.match(workspace.find((slot) => slot.slot === 'requirements').content, /不新增依赖/)
})

test('follow-up previews require a second explicit approval step', async (t) => {
  const { runtime } = await fixture(t, true)
  const future = new Date(Date.now() + 3600_000).toISOString()
  const reminder = await runtime.followup({
    action: 'add', kind: 'remind', title: '把登录页预览发出去', at: future,
  })
  assert.equal(reminder.items[0].status, 'waiting')

  const share = await runtime.followup({
    action: 'add', repo: 'acme/demo', kind: 'share', number: '1',
    title: '发预览', at: future, peer: 'bob', answer: '登录页预览已发。',
  })
  assert.equal(share.items[0].status, 'approval')
  assert.equal(share.items[0].preview, '@bob 登录页预览已发。')
  await assert.rejects(
    () => runtime.followup({ action: 'act', id: share.items[0].id, act: 'approve' }),
    /confirmed=true/,
  )
  const approved = await runtime.followup({
    action: 'act', id: share.items[0].id, act: 'approve', confirmed: true,
  })
  assert.equal(approved.ok, true)
})

test('tasks, Agent Requests and shared conventions use repository objects as truth', async (t) => {
  const { runtime, mock } = await fixture(t, true)
  const created = await runtime.task({
    action: 'create', repo: 'acme/demo', title: '接通登录接口', owner: 'alice',
  })
  assert.ok(created.task.number)
  assert.equal(created.task.status, 'todo')
  assert.ok(mock.state.labels.has('relay-task'))

  const request = await runtime.request({
    action: 'ask', repo: 'acme/demo', number: '1', to: 'bob', text: '能看一下接口吗？',
  })
  assert.equal(request.request.status, 'sent')
  const requestComment = mock.state.comments.get(1).at(-1)
  assert.match(requestComment.body, /^<!-- dsh-agent -->\n@bob 能看一下接口吗/)
  assert.match(requestComment.body, /relay-request/)
  mock.state.comments.get(1).push({
    id: 700,
    body: `可以，接口已经通了。\n\n<!-- dsh-reply-to:${requestComment.id} -->`,
    user: { login: 'bob' },
    created_at: '2026-12-21T11:00:00Z',
    updated_at: '2026-12-21T11:00:00Z',
    html_url: 'https://github.com/acme/demo/issues/1#issuecomment-700',
  })
  const read = await runtime.readThread({ number: '1' })
  assert.equal(read.requestAnswers[0].row.status, 'answered')

  const proposed = await runtime.conventionsAction({
    action: 'propose', repo: 'acme/demo', heading: '先跑测试', content: '公开评论前先跑相关测试。', source: '#1',
  })
  assert.equal(proposed.proposal.status, 'proposed')
  assert.equal(mock.state.files.size, 0)
  await assert.rejects(
    () => runtime.conventionsAction({ action: 'approve', repo: 'acme/demo', id: proposed.proposal.id }),
    /confirmed=true/,
  )
  const approved = await runtime.conventionsAction({
    action: 'approve', repo: 'acme/demo', id: proposed.proposal.id, confirmed: true,
  })
  assert.equal(approved.proposal.status, 'approved')
  assert.match(mock.state.files.get('.pair/CONVENTIONS.md').text, /公开评论前先跑相关测试/)
})

test('merge requires explicit confirmation before any write request', async (t) => {
  const { runtime, mock } = await fixture(t, true)
  const viewed = await runtime.pull({ action: 'view', repo: 'acme/demo', number: '4' })
  assert.equal(viewed.pr.title, '登录页')
  const before = mock.state.requests.length
  await assert.rejects(
    () => runtime.pull({ action: 'merge', repo: 'acme/demo', number: '4' }),
    /confirmed=true/,
  )
  assert.equal(mock.state.requests.length, before)
  const merged = await runtime.pull({ action: 'merge', repo: 'acme/demo', number: '4', confirmed: true })
  assert.equal(merged.merged, true)
})

test('inbox parks polled notifications and accepts one without auto-reading everything', async (t) => {
  const { runtime, mock } = await fixture(t, true)
  mock.state.notifications.push({
    id: 'n1',
    reason: 'mention',
    updated_at: '2026-12-21T12:00:00Z',
    repository: { full_name: 'acme/demo' },
    subject: { title: '#后端', url: 'https://api.github.com/repos/acme/demo/issues/1', type: 'Issue' },
  })
  const polled = await runtime.inboxAction({ action: 'poll' })
  assert.equal(polled.count, 1)
  assert.equal(polled.items[0].reason, 'mention')
  const accepted = await runtime.inboxAction({ action: 'accept', seq: polled.items[0].seq })
  assert.equal(accepted.thread.number, '1')
  assert.equal(runtime.inbox.size, 0)
})

test('inbox panel data polls notifications and returns follow-ups and tasks', async (t) => {
  const { runtime, mock } = await fixture(t, true)
  mock.state.notifications.push({
    id: 'n1',
    reason: 'mention',
    updated_at: '2026-12-21T12:00:00Z',
    repository: { full_name: 'acme/demo' },
    subject: { title: '#后端', url: 'https://api.github.com/repos/acme/demo/issues/1', type: 'Issue' },
  })
  const future = new Date(Date.now() + 3600_000).toISOString()
  await runtime.followup({ action: 'add', kind: 'remind', title: '看收件箱', at: future })
  await runtime.task({ action: 'create', repo: 'acme/demo', title: '接通登录接口', owner: 'alice' })

  const first = await runtime.inboxPanelData({})
  assert.equal(first.repo, 'acme/demo')
  assert.equal(first.login, 'alice')
  assert.equal(first.connectionError, '')
  assert.ok(Date.parse(first.polledAt))
  assert.equal(first.inbox.length, 1)
  assert.equal(first.inbox[0].reason, 'mention')
  assert.equal(first.followups.length, 1)
  assert.equal(first.followups[0].title, '看收件箱')
  assert.equal(first.tasks.length, 1)
  assert.equal(first.tasks[0].title, '接通登录接口')

  mock.state.notifications.push({
    id: 'n2',
    reason: 'review_requested',
    updated_at: '2026-12-21T12:05:00Z',
    repository: { full_name: 'acme/demo' },
    subject: { title: '登录页', url: 'https://api.github.com/repos/acme/demo/pulls/4', type: 'PullRequest' },
  })
  const second = await runtime.inboxPanelData({ repo: 'acme/demo' })
  assert.equal(second.inbox.length, 2)
  assert.equal(second.tasks.length, 1)
})

test('inbox panel opens offline with an empty inbox and a connection error', async (t) => {
  const { runtime } = await fixture(t)
  const panel = await runtime.inboxPanelData()
  assert.equal(panel.repo, '')
  assert.deepEqual(panel.inbox, [])
  assert.deepEqual(panel.followups, [])
  assert.deepEqual(panel.tasks, [])
  assert.match(panel.connectionError, /credentials/i)
})

test('channel documents read legacy channels, propose comments and merge only after confirmation', async (t) => {
  const { runtime, mock } = await fixture(t, true)
  const legacy = await runtime.readThread({ number: '1' })
  assert.equal(legacy.channelDocument.revision, 1)
  assert.equal(legacy.channelDocument.body, '后端频道')
  assert.equal(legacy.channelDocument.topic, '后端频道')
  assert.equal('encoded' in legacy.channelDocument, false)
  const listed = await runtime.channel({ action: 'list', repo: 'acme/demo' })
  assert.equal(listed.channels[0].topic, '后端频道')

  const bodyBefore = mock.state.issues.get(1).body
  const proposal = await runtime.channel({
    action: 'document_propose', repo: 'acme/demo', number: '1',
    op: 'append', replacement: '发版前先跑全量测试。',
    baseRevision: legacy.channelDocument.revision, baseHash: legacy.channelDocument.hash,
  })
  assert.equal(proposal.conflict, undefined)
  assert.equal(proposal.comment.docProposal.status, 'ready')
  assert.equal(proposal.comment.docProposal.op, 'append')
  assert.equal(mock.state.issues.get(1).body, bodyBefore)
  assert.match(mock.state.comments.get(1).at(-1).body, /relay-doc-proposal:v1:/)

  const annotated = await runtime.readThread({ number: '1' })
  const proposalComment = annotated.comments.find((comment) => String(comment.id) === String(proposal.comment.id))
  assert.equal(proposalComment.docProposal.status, 'ready')
  assert.equal(proposalComment.body.includes('relay-doc-proposal'), false)

  const writesBefore = mock.state.requests.filter((request) => request.method !== 'GET').length
  await assert.rejects(
    () => runtime.channel({
      action: 'document_merge', repo: 'acme/demo', number: '1',
      proposalCommentId: String(proposal.comment.id),
    }),
    /confirmed=true/,
  )
  assert.equal(mock.state.requests.filter((request) => request.method !== 'GET').length, writesBefore)

  const merged = await runtime.channel({
    action: 'document_merge', repo: 'acme/demo', number: '1',
    proposalCommentId: String(proposal.comment.id), confirmed: true,
  })
  assert.equal(merged.merged, true)
  assert.equal(merged.alreadyMerged, false)
  assert.equal(merged.document.revision, 2)
  assert.equal(merged.document.body, '后端频道\n\n发版前先跑全量测试。')
  assert.equal(merged.proposal.docProposal.status, 'merged')
  assert.match(mock.state.issues.get(1).body, /relay-channel-doc:v1:/)

  const reread = await runtime.readThread({ number: '1' })
  assert.equal(reread.channelDocument.revision, 2)
  assert.equal(reread.body, '后端频道\n\n发版前先跑全量测试。')
  const mergedAgain = await runtime.channel({
    action: 'document_merge', repo: 'acme/demo', number: '1',
    proposalCommentId: String(proposal.comment.id), confirmed: true,
  })
  assert.equal(mergedAgain.alreadyMerged, true)
  assert.equal(mergedAgain.document.revision, 2)

  const stale = await runtime.channel({
    action: 'document_propose', repo: 'acme/demo', number: '1',
    op: 'append', replacement: '旧版本补充',
    baseRevision: legacy.channelDocument.revision, baseHash: legacy.channelDocument.hash,
  })
  assert.equal(stale.conflict, true)
  assert.equal(stale.reason, 'stale')
  assert.equal(stale.document.revision, 2)

  const changed = await runtime.channel({
    action: 'document_propose', repo: 'acme/demo', number: '1',
    op: 'append', replacement: '哈希不符',
    baseRevision: reread.channelDocument.revision, baseHash: 'b'.repeat(64),
  })
  assert.equal(changed.conflict, true)
  assert.equal(changed.reason, 'changed')

  const missing = await runtime.channel({
    action: 'document_propose', repo: 'acme/demo', number: '1',
    op: 'replace', target: '不存在', replacement: 'x',
    baseRevision: reread.channelDocument.revision, baseHash: reread.channelDocument.hash,
  })
  assert.equal(missing.conflict, true)
  assert.equal(missing.reason, 'target-missing')

  const replaceProposal = await runtime.channel({
    action: 'document_propose', repo: 'acme/demo', number: '1',
    op: 'replace', target: '发版前先跑全量测试。', replacement: '发版前跑单元测试和冒烟。',
    baseRevision: reread.channelDocument.revision, baseHash: reread.channelDocument.hash,
  })
  assert.equal(replaceProposal.comment.docProposal.status, 'ready')

  const issue = mock.state.issues.get(1)
  issue.body = issue.body.replace('后端频道', '后端频道（外部修改）')
  const conflicted = await runtime.channel({
    action: 'document_merge', repo: 'acme/demo', number: '1',
    proposalCommentId: String(replaceProposal.comment.id), confirmed: true,
  })
  assert.equal(conflicted.merged, false)
  assert.equal(conflicted.conflict, true)
  assert.equal(conflicted.reason, 'changed')
  assert.match(mock.state.issues.get(1).body, /外部修改/)
  assert.doesNotMatch(mock.state.issues.get(1).body, /单元测试和冒烟/)
})

test('creating and updating channels keeps the dsh-relay document version rules', async (t) => {
  const { runtime, mock } = await fixture(t, true)
  const created = await runtime.channel({
    action: 'create', repo: 'acme/demo', title: '#发布', document: '# 发布\n\n每周五发版。',
  })
  assert.equal(created.issue.title, '#发布')
  assert.equal(created.channelDocument.revision, 1)
  assert.equal(created.channelDocument.body, '# 发布\n\n每周五发版。')
  assert.equal(created.channelDocument.updatedBy, 'alice')
  const number = String(created.issue.number)
  const body = mock.state.issues.get(Number(number)).body
  assert.match(body, /^# 发布\n\n每周五发版。\n\n<!-- relay-channel-doc:v1:/)

  const renamed = await runtime.channel({ action: 'update', repo: 'acme/demo', number, title: '#发布节奏' })
  assert.equal(renamed.issue.title, '#发布节奏')
  assert.equal(renamed.channelDocument, undefined)
  assert.equal(mock.state.issues.get(Number(number)).body, body)

  const updated = await runtime.channel({ action: 'update', repo: 'acme/demo', number, topic: '新正文' })
  assert.equal(updated.channelDocument.revision, 2)
  assert.equal(updated.channelDocument.body, '新正文')
  const same = await runtime.channel({ action: 'update', repo: 'acme/demo', number, topic: '新正文' })
  assert.equal(same.channelDocument.revision, 2)

  const legacy = await runtime.channel({ action: 'create', repo: 'acme/demo', title: '#旧接口', topic: '旧话题' })
  assert.equal(legacy.channelDocument.revision, 1)
  assert.equal(legacy.channelDocument.body, '旧话题')

  const listed = await runtime.channel({ action: 'list', repo: 'acme/demo' })
  const createdRow = listed.channels.find((row) => String(row.number) === number)
  assert.equal(createdRow.topic, '新正文')
})
