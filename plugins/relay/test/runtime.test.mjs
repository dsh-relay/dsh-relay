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
  assert.match(read.memory, /登录页先不接短信/)
  assert.equal(read.comments[0].author, 'bob')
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
