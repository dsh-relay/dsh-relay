import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { RelayRuntime } from '../src/runtime.js'
import { startMockGitHub } from './mock-github.mjs'

async function disableNotifications(directory) {
  await writeFile(join(directory, 'notifications.json'), JSON.stringify({
    version: 1,
    prefs: { enabled: false, quiet: false, start: '22:00', end: '08:00' },
    seen: [],
  }))
}

async function fixture(t, withGitHub = false) {
  const directory = await mkdtemp(join(tmpdir(), 'codex-relay-'))
  await disableNotifications(directory)
  const runtime = new RelayRuntime({ configPath: join(directory, 'config.json'), home: directory, env: { CODEX_RELAY_NO_GH: '1' } })
  let mock = null
  t.after(async () => {
    await runtime.close().catch(() => {})
    await mock?.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  })
  if (withGitHub) {
    mock = await startMockGitHub()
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

async function startMockGitee(expectedToken) {
  const requests = []
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    requests.push(url)
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === '/user') {
      if (url.searchParams.get('access_token') !== expectedToken) return send(401, { message: 'bad token' })
      return send(200, { login: 'gitee-user', name: 'Gitee User' })
    }
    return send(200, [])
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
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
  assert.equal('channelDocument' in read, false, 'ordinary channels have a topic, not a standing document')
  assert.match(read.memory, /登录页先不接短信/)
  assert.equal(read.comments[0].author, 'bob')
})

test('Gitee falls back to the token saved in the DSH credential store', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-relay-gitee-'))
  await disableNotifications(directory)
  const dshHome = join(directory, '.dsh')
  await mkdir(dshHome, { recursive: true })
  await writeFile(join(dshHome, '.credentials.yaml'), [
    'version: 1',
    'records:',
    '  unrelated:',
    '    kind: placeholder',
    'refs:',
    "  GITEE_TOKEN: 'dsh-shared-token'",
    '  OTHER: ignored',
    '',
  ].join('\n'))
  const mock = await startMockGitee('dsh-shared-token')
  const runtime = new RelayRuntime({
    configPath: join(directory, 'config.json'),
    home: directory,
    env: { CODEX_RELAY_NO_GH: '1' },
  })
  t.after(async () => {
    await runtime.close().catch(() => {})
    await mock.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  })

  const status = await runtime.setup({
    action: 'configure',
    config: { provider: 'gitee', repos: ['gitee:acme/demo'], apiBase: mock.url, cacheSeconds: 0 },
  })
  assert.equal(status.connections.gitee.login, 'gitee-user')
  assert.equal(status.credentialSources.gitee, 'DSH credentials')
  assert.equal(status.config.giteeToken, undefined)
  assert.ok(mock.requests.some((url) => url.pathname === '/user' && url.searchParams.get('access_token') === 'dsh-shared-token'))
})

test('explicit Gitee config token takes precedence over the DSH credential store', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-relay-gitee-config-'))
  await disableNotifications(directory)
  const dshHome = join(directory, '.dsh')
  await mkdir(dshHome, { recursive: true })
  await writeFile(join(dshHome, '.credentials.yaml'), 'refs:\n  GITEE_TOKEN: dsh-shared-token\n')
  const mock = await startMockGitee('config-token')
  const runtime = new RelayRuntime({
    configPath: join(directory, 'config.json'),
    home: directory,
    env: { CODEX_RELAY_NO_GH: '1' },
  })
  t.after(async () => {
    await runtime.close().catch(() => {})
    await mock.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  })

  const status = await runtime.setup({
    action: 'configure',
    config: {
      provider: 'gitee', repos: ['gitee:acme/demo'], apiBase: mock.url,
      giteeToken: 'config-token', cacheSeconds: 0,
    },
  })
  assert.equal(status.connections.gitee.login, 'gitee-user')
  assert.equal(status.credentialSources.gitee, 'config')
  assert.ok(mock.requests.some((url) => url.pathname === '/user' && url.searchParams.get('access_token') === 'config-token'))
})

test('a GitHub remote in the current project maps automatically without config.repos', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-relay-project-'))
  await disableNotifications(directory)
  const mock = await startMockGitHub()
  const threadId = '11111111-2222-4333-8444-555555555555'
  const codexHome = join(directory, 'codex-home')
  const checkout = join(directory, 'workspace', 'demo')
  await mkdir(checkout, { recursive: true })
  execFileSync('git', ['init', '-q', checkout])
  execFileSync('git', ['-C', checkout, 'remote', 'add', 'origin', 'https://github.com/acme/demo.git'])
  const sessionDir = join(codexHome, 'sessions', '2026', '12', '21')
  await mkdir(sessionDir, { recursive: true })
  await writeFile(join(sessionDir, `rollout-2026-12-21T10-00-00-${threadId}.jsonl`), JSON.stringify({
    type: 'session_meta',
    payload: { id: threadId, cwd: checkout, title: '登录页修复' },
  }) + '\n')
  const runtime = new RelayRuntime({
    configPath: join(directory, 'config.json'),
    home: directory,
    codexHome,
    env: { CODEX_RELAY_NO_GH: '1' },
  })
  t.after(async () => {
    await runtime.close().catch(() => {})
    await mock.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  })
  await runtime.setup({
    action: 'configure',
    config: { repos: [], token: 'test-token', apiBase: mock.url, cacheSeconds: 0 },
  })
  const context = { threadId }

  const mapped = await runtime.setup({ action: 'project_context' }, context)
  assert.equal(mapped.source, 'thread')
  assert.equal(mapped.repo, 'acme/demo')
  assert.equal(mapped.projectRepo, 'acme/demo')
  assert.equal(mapped.activeRepo, 'acme/demo')

  const panel = await runtime.panelData({}, context)
  assert.deepEqual(panel.repos, [])
  assert.equal(panel.repo, 'acme/demo')
  assert.equal(panel.projectContext.repo, 'acme/demo')
  assert.ok(panel.channels.some((channel) => channel.title === '#后端'))
  assert.equal(panel.hasCredentials, true)
  assert.deepEqual(panel.credentialProviders, ['github'])
  assert.equal(panel.connectionError, '')

  const list = await runtime.listThreads({}, context)
  assert.equal(list.repo, 'acme/demo')
  assert.ok(list.threads.length > 0)
})

test('channel reads report a read-only viewer without changing thread content', async (t) => {
  const { runtime, mock } = await fixture(t, true)
  mock.state.repoPermissions = { push: false, admin: false }
  const read = await runtime.readThread({ number: '1' })
  assert.equal(read.viewerCanWrite, false)
  assert.equal('channelDocument' in read, false)
  const issue = await runtime.channel({ action: 'issue', title: '普通线程', body: '正文' })
  const plain = await runtime.readThread({ number: String(issue.issue.number) })
  assert.equal(plain.viewerCanWrite, false, 'readThread carries repo write permission for every thread')
})

test('reply publishes through the API and records the dsh-agent marker', async (t) => {
  const { runtime, mock } = await fixture(t, true)
  const result = await runtime.reply({ number: '1', body: '日志我先看。' })
  assert.equal(result.comment.author, 'alice')
  const posted = mock.state.comments.get(1).at(-1)
  assert.match(posted.body, /^<!-- dsh-agent -->/)
  assert.match(posted.body, /日志我先看/)
})

test('memory slots and search stay local and revisioned', async (t) => {
  const { runtime } = await fixture(t)
  await runtime.memoryWrite({ scope: 'personal', slot: 'reply_style', content: '先说结论，再给依据。' })
  const found = await runtime.memorySearch({ query: '结论' })
  assert.equal(found.hits[0].slot, 'reply_style')
  const read = await runtime.memoryRead({ scope: 'personal', slot: 'reply_style' })
  const updatedAt = read.context[0].slots[0].updatedAt
  await assert.rejects(
    () => runtime.memoryWrite({ scope: 'personal', slot: 'reply_style', content: '覆盖', baseUpdatedAt: updatedAt + 1 }),
    /changed since/,
  )
  await runtime.memoryWrite({ scope: 'workspace', repo: 'acme/demo', slot: 'requirements', content: '不新增依赖' })
  await runtime.memoryWrite({ scope: 'workspace', repo: 'acme/demo', slot: 'requirements', content: '不新增运行时依赖' })
  const workspace = (await runtime.memoryRead({ scope: 'workspace', repo: 'acme/demo' })).context[0].slots
  assert.match(workspace[0].content, /不新增运行时依赖/)
  const target = runtime.memoryTarget({ scope: 'workspace', repo: 'acme/demo' })
  assert.equal(runtime.memoryStore.getSlot(target.key, 'requirements').revisions[0].content, '不新增依赖')
  assert.equal((await runtime.memoryRead({ scope: 'workspace', repo: 'gitee:acme/demo' })).context.length, 0)
})

test('project-memory initialization survives separate MCP processes and a new conversation thread', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-relay-memory-init-'))
  const configPath = join(directory, 'config.json')
  const codexHome = join(directory, 'codex-home')
  const panelRuntime = new RelayRuntime({ configPath, codexHome, home: directory, env: { CODEX_RELAY_NO_GH: '1' } })
  const agentRuntime = new RelayRuntime({ configPath, codexHome, home: directory, env: { CODEX_RELAY_NO_GH: '1' } })
  t.after(async () => {
    await panelRuntime.close().catch(() => {})
    await agentRuntime.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  })

  const panelThread = '11111111-2222-4333-8444-555555555555'
  const agentThread = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const started = await panelRuntime.memoryInitStart({ repo: 'acme/demo' }, { threadId: panelThread })
  assert.equal(started.status, 'pending')
  assert.match(started.prompt, /relay_memory_draft/)

  const submitted = await agentRuntime.memoryInitSubmit({
    repo: 'acme/demo',
    requirements: '不新增依赖',
    conventions: '先写行为测试',
  }, { threadId: agentThread })
  assert.deepEqual(submitted.slots.sort(), ['conventions', 'requirements'])

  const visibleToPanel = await panelRuntime.memoryInitGet({ repo: 'acme/demo' }, { threadId: panelThread })
  assert.equal(visibleToPanel.status, 'ready')
  assert.equal(visibleToPanel.slots.requirements, '不新增依赖')

  const applied = await panelRuntime.memoryInitApply({
    repo: 'acme/demo',
    slots: { requirements: '不新增运行时依赖', conventions: '先写行为测试' },
  }, { threadId: panelThread })
  assert.deepEqual(applied.applied.sort(), ['conventions', 'requirements'])
  assert.equal((await panelRuntime.memoryInitGet({ repo: 'acme/demo' }, { threadId: panelThread })).status, 'idle')
  assert.match((await panelRuntime.memoryRead({ scope: 'workspace', repo: 'acme/demo' })).digest, /不新增运行时依赖/)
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

test('tasks and Agent Requests use repository objects as truth', async (t) => {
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

})

test('thread reads hide protocol markers and editing a comment keeps them on GitHub', async (t) => {
  const { runtime, mock } = await fixture(t, true)
  const asked = await runtime.request({
    action: 'ask', repo: 'acme/demo', number: '1', to: 'bob', kind: 'ask', text: '能看一下接口吗？',
  })
  const requestComment = mock.state.comments.get(1).at(-1)
  assert.match(requestComment.body, /relay-request/)
  const answered = await runtime.request({
    action: 'reply', repo: 'acme/demo', number: '1',
    requestCommentId: String(requestComment.id), text: '接口已经通了。',
  })
  mock.state.comments.get(1).push({
    id: 91,
    body: '我是做后端的。\n\n<!-- relay-profile {"roles":["后端"],"primary":"后端"} -->',
    user: { login: 'alice' },
    created_at: '2026-12-21T11:10:00Z',
    updated_at: '2026-12-21T11:10:00Z',
    html_url: 'https://github.com/acme/demo/issues/1#issuecomment-91',
  })
  mock.state.comments.get(1).push({
    id: 92,
    body: [
      '示例：',
      '',
      '```html',
      '<!-- keep fence -->',
      '```',
      '',
      '<!-- relay-request {"id":"r1234567890","kind":"ask","from":"alice","to":"bob","at":1} -->',
    ].join('\n'),
    user: { login: 'bob' },
    created_at: '2026-12-21T11:11:00Z',
    updated_at: '2026-12-21T11:11:00Z',
    html_url: 'https://github.com/acme/demo/issues/1#issuecomment-92',
  })

  const read = await runtime.readThread({ number: '1' })
  for (const comment of read.comments) {
    assert.equal(/<!--\s*(?:relay-request|relay-profile|dsh-reply-to|dsh-agent)\b/.test(comment.body), false)
  }
  const readRequest = read.comments.find((comment) => String(comment.id) === String(requestComment.id))
  assert.equal(readRequest.body, '@bob 能看一下接口吗？')
  const readAnswer = read.comments.find((comment) => String(comment.id) === String(answered.comment.id))
  assert.equal(readAnswer.body, '接口已经通了。')
  const readCode = read.comments.find((comment) => String(comment.id) === '92')
  assert.match(readCode.body, /<!-- keep fence -->/)

  await runtime.comment({
    action: 'update', repo: 'acme/demo', number: '1', commentId: String(requestComment.id),
    body: '@bob 能看一下接口和存储吗？', agent: true,
  })
  const editedRequest = mock.state.comments.get(1).find((comment) => String(comment.id) === String(requestComment.id))
  assert.match(editedRequest.body, /^<!-- dsh-agent -->/)
  assert.match(editedRequest.body, /@bob 能看一下接口和存储吗？/)
  assert.match(editedRequest.body, /<!-- relay-request /)

  await runtime.comment({
    action: 'update', repo: 'acme/demo', number: '1', commentId: String(answered.comment.id),
    body: '接口和存储都通了。', replyTo: String(requestComment.id), agent: true,
  })
  const editedAnswer = mock.state.comments.get(1).find((comment) => String(comment.id) === String(answered.comment.id))
  assert.match(editedAnswer.body, /^<!-- dsh-agent -->/)
  assert.match(editedAnswer.body, /接口和存储都通了。/)
  assert.match(editedAnswer.body, new RegExp(`<!-- dsh-reply-to:${requestComment.id} -->`))
  assert.equal(asked.request.status, 'sent')

  await runtime.comment({
    action: 'update', repo: 'acme/demo', number: '1', commentId: '91',
    body: '我是做后端的，也看存储。',
  })
  const editedProfile = mock.state.comments.get(1).find((comment) => String(comment.id) === '91')
  assert.match(editedProfile.body, /我是做后端的，也看存储。/)
  assert.match(editedProfile.body, /<!-- relay-profile /)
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

test('inbox review_all marks every unread notification seen without consuming it', async (t) => {
  const { runtime } = await fixture(t)
  await runtime.init()
  const first = runtime.inbox.push({ repo: 'acme/demo', number: '1', title: 'one', reason: 'mention' })
  runtime.inbox.push({ repo: 'acme/demo', number: '2', title: 'two', reason: 'assigned' })
  runtime.inbox.markSeen(first.seq, 123)
  const result = await runtime.inboxAction({ action: 'review_all' })
  assert.equal(result.marked, 1)
  assert.equal(result.count, 2)
  assert.equal(result.items.length, 2)
  assert.ok(result.items.every((item) => typeof item.seenAt === 'number'))
  assert.equal(runtime.inbox.size, 2, 'seen entries stay in the queue')
  const again = await runtime.inboxAction({ action: 'review_all' })
  assert.equal(again.marked, 0)
  assert.equal(again.seenAt, null)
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
  assert.equal(first.hasCredentials, true)
  assert.deepEqual(first.credentialProviders, ['github'])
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
  assert.equal(panel.hasCredentials, false)
  assert.deepEqual(panel.credentialProviders, [])
  assert.match(panel.connectionError, /还没有连接 GitHub 或 Gitee/)
})

test('opening the panel never creates remote issues and channels remain editable topics', async (t) => {
  const { runtime, mock } = await fixture(t, true)
  const before = mock.state.issues.size
  const panel = await runtime.panelData({ repo: 'acme/demo' })
  await runtime.inboxPanelData({ repo: 'acme/demo' })
  assert.equal(mock.state.issues.size, before)
  assert.equal(panel.channels.some((channel) => channel.isDocument), false)
  assert.equal(runtime.document, undefined)
  assert.equal(runtime.documentDrafts, undefined)
  const created = await runtime.channel({ action: 'create', repo: 'acme/demo', title: '#发布', topic: '每周五发版。' })
  assert.equal(created.issue.title, '#发布')
  const number = String(created.issue.number)
  assert.equal(mock.state.issues.get(Number(number)).body, '每周五发版。')

  const renamed = await runtime.channel({ action: 'update', repo: 'acme/demo', number, title: '#发布节奏', topic: '改过的话题' })
  assert.equal(renamed.issue.title, '#发布节奏')
  assert.equal(mock.state.issues.get(Number(number)).body, '改过的话题')

  const listed = await runtime.channel({ action: 'list', repo: 'acme/demo' })
  const row = listed.channels.find((channel) => String(channel.number) === number)
  assert.equal(row.topic, '改过的话题')
  const read = await runtime.readThread({ number })
  assert.equal(read.body, '改过的话题')
  assert.equal('channelDocument' in read, false)
  assert.equal('isDocument' in row, false)
})

test('inbox mention keeps the author preview and channel flag, and drops my own comment', async (t) => {
  const { runtime, mock } = await fixture(t, true)
  mock.state.notifications.push({
    id: 'n1',
    reason: 'mention',
    updated_at: '2026-12-21T12:00:00Z',
    repository: { full_name: 'acme/demo' },
    subject: { title: '#后端', url: 'https://api.github.com/repos/acme/demo/issues/1', type: 'Issue' },
  })
  const first = await runtime.inboxAction({ action: 'poll' })
  assert.equal(first.count, 1)
  const entry = first.items[0]
  assert.equal(entry.reason, 'mention')
  assert.equal(entry.isChannel, true)
  assert.equal(entry.preview.author, 'bob')
  assert.match(entry.preview.body, /今晚谁看日志/)
  assert.equal(entry.triggerId, '90')
  assert.equal(entry.rootCommentId, '90')

  mock.state.comments.get(1).push({
    id: 91,
    body: '我来看看。',
    user: { login: 'alice' },
    created_at: '2026-12-21T12:05:00Z',
    updated_at: '2026-12-21T12:05:00Z',
    html_url: 'https://github.com/acme/demo/issues/1#issuecomment-91',
  })
  mock.state.notifications.push({
    id: 'n2',
    reason: 'mention',
    updated_at: '2026-12-21T12:06:00Z',
    repository: { full_name: 'acme/demo' },
    subject: { title: '#后端', url: 'https://api.github.com/repos/acme/demo/issues/1', type: 'Issue' },
  })
  const second = await runtime.inboxAction({ action: 'poll' })
  assert.equal(second.count, 0, 'my own comment resolves the mention and is not news for me')
  assert.equal(second.polled.resolved, 1)
})

test('a pending mention clears after the viewer replies even without a new notification', async (t) => {
  const { runtime, mock } = await fixture(t, true)
  mock.state.notifications.push({
    id: 'n1',
    reason: 'mention',
    updated_at: '2026-12-21T12:00:00Z',
    repository: { full_name: 'acme/demo' },
    subject: { title: '#后端', url: 'https://api.github.com/repos/acme/demo/issues/1', type: 'Issue' },
  })
  const first = await runtime.inboxAction({ action: 'poll' })
  assert.equal(first.count, 1)
  assert.equal(first.polled.resolved, 0)
  mock.state.comments.get(1).push({
    id: 91,
    body: '我来看看。',
    user: { login: 'alice' },
    created_at: '2026-12-21T12:05:00Z',
    updated_at: '2026-12-21T12:05:00Z',
    html_url: 'https://github.com/acme/demo/issues/1#issuecomment-91',
  })
  const second = await runtime.inboxAction({ action: 'poll' })
  assert.equal(second.count, 0, 'replying in the thread handles the mention')
  assert.equal(second.polled.resolved, 1)
  assert.deepEqual(second.items, [])
})

test('a later comment from someone else keeps the pending mention', async (t) => {
  const { runtime, mock } = await fixture(t, true)
  mock.state.notifications.push({
    id: 'n1',
    reason: 'mention',
    updated_at: '2026-12-21T12:00:00Z',
    repository: { full_name: 'acme/demo' },
    subject: { title: '#后端', url: 'https://api.github.com/repos/acme/demo/issues/1', type: 'Issue' },
  })
  const first = await runtime.inboxAction({ action: 'poll' })
  assert.equal(first.count, 1)
  mock.state.comments.get(1).push({
    id: 91,
    body: '补充一句。',
    user: { login: 'carol' },
    created_at: '2026-12-21T12:05:00Z',
    updated_at: '2026-12-21T12:05:00Z',
    html_url: 'https://github.com/acme/demo/issues/1#issuecomment-91',
  })
  const second = await runtime.inboxAction({ action: 'poll' })
  assert.equal(second.count, 1)
  assert.equal(second.polled.resolved, 0)
})

test('reconcile clears a pending Gitee mention after the viewer replied', async (t) => {
  const { runtime } = await fixture(t)
  await runtime.init()
  runtime.viewers.gitee = { login: 'gitee-user' }
  runtime.service = {
    getThread: async () => ({
      comments: [
        { id: '53182109', author: 'bob', body: '@gitee-user 看一下', createdAt: '2026-12-23T16:05:35Z' },
        { id: '53182131', author: 'gitee-user', body: '看了', createdAt: '2026-12-23T16:06:47Z' },
      ],
    }),
  }
  runtime.inbox.push({
    repo: 'gitee:acme/demo',
    number: 'I1',
    reason: 'mention',
    title: 'Random',
    triggerId: '53182109',
    receivedAt: Date.now(),
  })
  const resolved = await runtime.reconcileInboxReplies()
  assert.equal(resolved.length, 1)
  assert.equal(runtime.inbox.size, 0)
})

test('a second runtime sees entries and dismissals written by another process', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-relay-shared-'))
  await disableNotifications(directory)
  const config = { configPath: join(directory, 'config.json'), home: directory, env: { CODEX_RELAY_NO_GH: '1' } }
  const first = new RelayRuntime(config)
  const second = new RelayRuntime(config)
  t.after(async () => {
    await first.close().catch(() => {})
    await second.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  })
  await first.init()
  await second.init()
  const entry = first.inbox.push({ repo: 'acme/demo', number: 1, reason: 'mention', title: 'one', triggerId: '90' })
  await first.persistInbox()
  const listed = await second.inboxAction({ action: 'list' })
  assert.equal(listed.count, 1, 'the second process sees a notification parked by the first')
  await first.inboxAction({ action: 'dismiss', seq: entry.seq })
  const after = await second.inboxAction({ action: 'list' })
  assert.equal(after.count, 0, 'the second process sees the dismissal written by the first')
})

test('a stale process cannot resurrect a dismissed entry or drop a newer one', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-relay-merge-'))
  await disableNotifications(directory)
  const config = { configPath: join(directory, 'config.json'), home: directory, env: { CODEX_RELAY_NO_GH: '1' } }
  const first = new RelayRuntime(config)
  const second = new RelayRuntime(config)
  t.after(async () => {
    await first.close().catch(() => {})
    await second.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  })
  await first.init()
  await second.init()
  const old = first.inbox.push({ repo: 'acme/demo', number: 1, reason: 'mention', title: 'old', triggerId: '90' })
  await first.persistInbox()
  assert.equal((await second.inboxAction({ action: 'list' })).count, 1, 'second loads old')
  await first.inboxAction({ action: 'dismiss', seq: old.seq })
  assert.equal((await first.inboxAction({ action: 'list' })).count, 0)
  // `second` still carries `old` in memory. A watcher event persists before
  // its next reload; that write must not bring `old` back.
  second.inbox.push({ repo: 'acme/demo', number: 2, reason: 'mention', title: 'new', triggerId: '91' })
  await second.persistInbox()
  assert.deepEqual((await first.inboxAction({ action: 'list' })).items.map((item) => item.title), ['new'])
  // Conversely, a process with an old memory snapshot must not wipe a fresh entry.
  first.inbox.push({ repo: 'acme/demo', number: 3, reason: 'mention', title: 'fresh', triggerId: '92' })
  await first.persistInbox()
  await second.persistInbox()
  assert.deepEqual((await first.inboxAction({ action: 'list' })).items.map((item) => item.title).sort(), ['fresh', 'new'])
})

test('concurrent writes keep both notifications with distinct seqs and merge watcher baselines', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-relay-concurrent-'))
  await disableNotifications(directory)
  const config = { configPath: join(directory, 'config.json'), home: directory, env: { CODEX_RELAY_NO_GH: '1' } }
  const first = new RelayRuntime(config)
  const second = new RelayRuntime(config)
  t.after(async () => {
    await first.close().catch(() => {})
    await second.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  })
  await first.init()
  await second.init()
  first.watcherSeen = ['n-1']
  second.watcherSeen = ['n-2']
  first.giteeSeen = { threads: [['o/r#IL1', { updatedAt: '2026-12-20T10:00:00Z' }]], commentIds: [['o/r#IL1', ['1']]] }
  second.giteeSeen = { threads: [['o/r#IL1', { updatedAt: '2026-12-20T11:00:00Z' }]], commentIds: [['o/r#IL1', ['2']]] }
  first.inbox.push({ repo: 'acme/demo', number: 1, reason: 'mention', title: 'P', triggerId: '1' })
  second.inbox.push({ repo: 'acme/demo', number: 2, reason: 'mention', title: 'Q', triggerId: '2' })
  await Promise.all([first.persistInbox(), second.persistInbox()])
  const disk = JSON.parse(await readFile(join(directory, 'inbox.json'), 'utf8'))
  assert.deepEqual(disk.entries.map((entry) => entry.title).sort(), ['P', 'Q'])
  assert.equal(new Set(disk.entries.map((entry) => entry.seq)).size, 2, 'both entries keep distinct sequence numbers')
  assert.deepEqual([...disk.watcherSeen].sort(), ['n-1', 'n-2'])
  assert.equal(disk.giteeSeen.threads[0][1].updatedAt, '2026-12-20T11:00:00Z')
  assert.deepEqual([...disk.giteeSeen.commentIds[0][1]].sort(), ['1', '2'])
  // Both processes pushing the same notification identity still leave one row.
  first.inbox.push({ repo: 'acme/demo', number: 9, reason: 'mention', title: 'same', triggerId: '909' })
  second.inbox.push({ repo: 'acme/demo', number: 9, reason: 'mention', title: 'same', triggerId: '909' })
  await Promise.all([first.persistInbox(), second.persistInbox()])
  const deduped = JSON.parse(await readFile(join(directory, 'inbox.json'), 'utf8'))
  assert.equal(deduped.entries.filter((entry) => entry.triggerId === '909').length, 1)
})

test('reconcile clears only the mention the viewer replied to, not a newer one in the same thread', async (t) => {
  const { runtime } = await fixture(t)
  await runtime.init()
  runtime.viewers.gitee = { login: 'gitee-user' }
  runtime.service = {
    getThread: async () => ({
      comments: [
        { id: '1', author: 'bob', body: '@gitee-user first', createdAt: '2026-12-23T16:00:00Z' },
        { id: '2', author: 'gitee-user', body: 're', createdAt: '2026-12-23T16:01:00Z' },
        { id: '3', author: 'bob', body: '@gitee-user second', createdAt: '2026-12-23T16:02:00Z' },
      ],
    }),
  }
  runtime.inbox.push({ repo: 'gitee:acme/demo', number: 'I1', reason: 'mention', triggerId: '1', receivedAt: Date.now() })
  const newer = runtime.inbox.push({ repo: 'gitee:acme/demo', number: 'I1', reason: 'mention', triggerId: '3', receivedAt: Date.now() })
  const resolved = await runtime.reconcileInboxReplies()
  assert.equal(resolved.length, 1)
  assert.equal(resolved[0].triggerId, '1')
  assert.deepEqual(runtime.inbox.list().map((entry) => entry.triggerId), ['3'])
  assert.equal(runtime.inbox.list()[0].seq, newer.seq)
})

test('an inbox mention keeps its triggering comment when the thread has newer comments', async (t) => {
  const { runtime, mock } = await fixture(t, true)
  const comments = mock.state.comments.get(1)
  comments.push({
    id: 601,
    body: '第一条提到 @alice',
    user: { login: 'bob' },
    created_at: '2026-12-21T12:07:00Z',
    updated_at: '2026-12-21T12:07:00Z',
    html_url: 'https://github.com/acme/demo/issues/1#issuecomment-601',
  })
  comments.push({
    id: 602,
    body: '后来又说了一句',
    user: { login: 'carol' },
    created_at: '2026-12-21T12:08:00Z',
    updated_at: '2026-12-21T12:08:00Z',
    html_url: 'https://github.com/acme/demo/issues/1#issuecomment-602',
  })
  const parked = await runtime.handleInboxEvent({
    reason: 'mention',
    repo: 'acme/demo',
    number: 1,
    title: '#后端',
    triggerId: '601',
    preview: { author: 'bob', body: '第一条提到 @alice' },
  })
  assert.equal(parked, true)
  const entry = runtime.inbox.list().at(-1)
  assert.equal(entry.triggerId, '601')
  assert.equal(entry.preview.author, 'bob')
  assert.equal(entry.preview.body, '第一条提到 @alice')
})

test('other inbox events keep the latest comment preview and skip self activity', async (t) => {
  const { runtime, mock } = await fixture(t, true)
  const issue = await runtime.channel({ action: 'issue', repo: 'acme/demo', title: '普通线程', body: '正文' })
  const number = Number(issue.issue.number)
  mock.state.comments.get(number).push({
    id: 501,
    body: '接口文档补好了。',
    user: { login: 'bob' },
    created_at: '2026-12-21T12:10:00Z',
    updated_at: '2026-12-21T12:10:00Z',
    html_url: `https://github.com/acme/demo/issues/${number}#issuecomment-501`,
  })
  const parked = await runtime.handleInboxEvent({ reason: 'comment', repo: 'acme/demo', number, title: '普通线程' })
  assert.equal(parked, true)
  assert.equal(runtime.inbox.size, 1)
  assert.equal(runtime.inbox.list()[0].preview.author, 'bob')
  assert.equal(runtime.inbox.list()[0].preview.body, '接口文档补好了。')
  assert.equal(runtime.inbox.list()[0].triggerId, '501')

  mock.state.comments.get(number).push({
    id: 502,
    body: '我补充一句。',
    user: { login: 'alice' },
    created_at: '2026-12-21T12:11:00Z',
    updated_at: '2026-12-21T12:11:00Z',
    html_url: `https://github.com/acme/demo/issues/${number}#issuecomment-502`,
  })
  const kept = await runtime.handleInboxEvent({ reason: 'comment', repo: 'acme/demo', number, title: '普通线程' })
  assert.equal(kept, false)
  assert.equal(runtime.inbox.size, 1)
})

test('task handoff posts a numbered Agent Request and both handoff and ask record activity', async (t) => {
  const { runtime, mock } = await fixture(t, true)
  const created = await runtime.task({ action: 'create', repo: 'acme/demo', title: '接通登录接口', owner: 'alice' })
  const number = String(created.task.number)
  const handed = await runtime.task({ action: 'handoff', repo: 'acme/demo', number, to: 'bob' })
  assert.equal(handed.request.kind, 'handoff')
  assert.equal(handed.request.status, 'sent')
  assert.match(handed.comment.body, /@bob 请接手这条任务：接通登录接口/)
  assert.match(handed.comment.body, /接受用 relay_task accept，或在「任务」里点「接手」。/)
  assert.match(handed.comment.body, /relay-request/)
  const handoffActivity = runtime.activity.list()[0]
  assert.equal(handoffActivity.kind, 'reply')
  assert.equal(String(handoffActivity.commentId), String(handed.comment.id))
  assert.match(handoffActivity.body, /请接手这条任务/)

  const asked = await runtime.request({ action: 'ask', repo: 'acme/demo', number: '1', to: 'bob', text: '能看一下接口吗？' })
  assert.match(asked.comment.body, /@bob 能看一下接口吗/)
  assert.match(mock.state.comments.get(1).at(-1).body, /relay-request/)
  const askActivity = runtime.activity.list()[0]
  assert.equal(askActivity.kind, 'reply')
  assert.match(askActivity.body, /能看一下接口吗/)
})

test('expired task claims are released with a visible note', async (t) => {
  const { runtime, mock } = await fixture(t, true)
  await runtime.setup({ action: 'configure', config: { taskLeaseMinutes: 0.001 } })
  const created = await runtime.task({ action: 'create', repo: 'acme/demo', title: '临时认领', owner: 'alice' })
  const number = String(created.task.number)
  const claimed = await runtime.task({ action: 'claim', repo: 'acme/demo', number })
  assert.equal(claimed.task.owner, 'alice')
  assert.match(mock.state.comments.get(Number(number)).at(-1).body, /^开始处理这个任务 · 认领租期至 /)
  await new Promise((resolve) => setTimeout(resolve, 80))
  const released = await runtime.releaseExpiredLeases()
  assert.equal(released.length, 1)
  assert.equal(released[0].previousOwner, 'alice')
  assert.equal(mock.state.comments.get(Number(number)).at(-1).body, '@alice 的认领已到期，任务已释放回待认领。')
  const listed = await runtime.task({ action: 'list', repo: 'acme/demo' })
  const task = listed.tasks.find((item) => String(item.number) === number)
  assert.equal(task.owner, '')
})

test('request_link_answer attaches an ordinary comment once without editing the thread', async (t) => {
  const { runtime, mock } = await fixture(t, true)
  const asked = await runtime.request({ action: 'ask', repo: 'acme/demo', number: '1', to: 'bob', text: '接口通了吗？' })
  const id = asked.request.id
  const before = mock.state.comments.get(1).length
  const comment = { id: 701, author: 'bob', body: '接口已经通了。', url: 'https://github.com/acme/demo/issues/1#issuecomment-701', threadTitle: '#后端' }
  const linked = await runtime.workbench({ action: 'request_link_answer', id, comment })
  assert.equal(linked.changed, true)
  assert.equal(linked.duplicate, false)
  assert.equal(linked.delivered, false)
  assert.equal(linked.request.status, 'answered')
  assert.equal(mock.state.comments.get(1).length, before, 'linking never posts to the public thread')
  const answered = runtime.inbox.list().filter((item) => item.reason === 'answered')
  assert.equal(answered.length, 1)
  assert.equal(answered[0].requestId, id)
  assert.equal(answered[0].preview.author, 'bob')
  assert.match(answered[0].preview.body, /接口已经通了/)
  assert.equal(answered[0].delivered, undefined)

  const again = await runtime.workbench({ action: 'request_link_answer', id, comment })
  assert.equal(again.changed, false)
  assert.equal(again.duplicate, true)
  assert.equal(runtime.inbox.list().filter((item) => item.reason === 'answered').length, 1)
  await assert.rejects(
    () => runtime.workbench({ action: 'request_link_answer', id, comment: { ...comment, id: 702, body: '另一条答复' } }),
    /already has an answer/,
  )
  await assert.rejects(
    () => runtime.workbench({ action: 'request_link_answer', id: 'missing', comment }),
    /unknown request/,
  )
})

test('dependency watcher turns task changes into inbox task signals', async (t) => {
  const { runtime } = await fixture(t, true)
  await runtime.task({ action: 'create', repo: 'acme/demo', title: '已有任务', owner: 'bob' })
  runtime.dependencyWatcher.reset()
  await runtime.dependencyWatcher.tick({ force: true })
  assert.equal(runtime.inbox.size, 0)
  await runtime.task({ action: 'create', repo: 'acme/demo', title: '分给我的任务', owner: 'alice' })
  const fresh = await runtime.dependencyWatcher.tick({ force: true })
  assert.equal(fresh.length, 1)
  assert.equal(fresh[0].signal, 'assigned-to-me')
  assert.equal(runtime.inbox.size, 1)
  const entry = runtime.inbox.list()[0]
  assert.equal(entry.reason, 'task')
  assert.equal(entry.signal, 'assigned-to-me')
  assert.match(entry.title, /任务转给了你/)
})

test('workspace memory refreshes itself from the local checkout documents and keeps human-written slots', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-relay-memsync-'))
  await disableNotifications(directory)
  const roots = join(directory, 'workspaces')
  const checkout = join(roots, 'demo')
  await mkdir(checkout, { recursive: true })
  execFileSync('git', ['init', '-q', checkout])
  execFileSync('git', ['-C', checkout, 'remote', 'add', 'origin', 'https://github.com/acme/demo.git'])
  await writeFile(join(checkout, 'DESIGN.md'), '# Demo\n\n## 设计方向\n\nPOV：一张清单走完。\n\n## 色彩 Tokens\n\n- Primary #1E22AA\n')
  await writeFile(join(checkout, 'PRODUCT.md'), '# Demo\n\n## 目的\n\n- 让下一位接着做。\n')
  const runtime = new RelayRuntime({ configPath: join(directory, 'config.json'), home: directory, env: { CODEX_RELAY_NO_GH: '1' } })
  t.after(async () => {
    await runtime.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  })
  await runtime.setup({ action: 'configure', config: { repos: ['acme/demo'], workspaceRoots: [roots] } })

  const synced = await runtime.syncMemoryProjects()
  assert.equal(synced.ok, true)
  assert.equal(synced.results.length, 1)
  assert.equal(synced.results[0].status, 'synced')
  assert.equal(synced.results[0].path, checkout)
  assert.deepEqual(synced.results[0].wrote.sort(), ['design_style', 'requirements'])
  assert.equal(synced.results[0].sources.includes('DESIGN.md'), true)

  const panel = await runtime.memoryPanel({ repo: 'acme/demo' })
  assert.equal(panel.autoSync.status, 'synced')
  assert.equal(panel.autoSync.path, checkout)
  const workspace = panel.contexts.find((ctx) => ctx.scope === 'workspace')
  const design = workspace.slots.find((slot) => slot.slot === 'design_style')
  assert.equal(design.updatedBy, 'auto')
  assert.match(design.content, /一张清单走完/)

  await runtime.memoryHumanWrite({ repo: 'acme/demo', scope: 'workspace', slot: 'design_style', content: '手写的设计方向' }, {})
  await writeFile(join(checkout, 'PRODUCT.md'), '# Demo\n\n## 目的\n\n- 让三个人接着做。\n')
  const refreshed = await runtime.workbench({ action: 'memory_sync', repo: 'acme/demo' })
  assert.equal(refreshed.ok, true)
  assert.equal(refreshed.panel.autoSync.status, 'partial')
  assert.deepEqual(refreshed.panel.autoSync.manual, ['design_style'])
  const after = refreshed.panel.contexts.find((ctx) => ctx.scope === 'workspace')
  assert.equal(after.slots.find((slot) => slot.slot === 'design_style').content, '手写的设计方向')
  assert.equal(after.slots.find((slot) => slot.slot === 'design_style').updatedBy, 'human')
  assert.match(after.slots.find((slot) => slot.slot === 'requirements').content, /三个人接着做/)

  const unchanged = await runtime.syncMemoryProjects()
  assert.equal(unchanged.results[0].status, 'unchanged')
})
