// Multi-provider: github:owner/name + gitee:owner/name can coexist in one install.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { ProviderRouter, parseRepoRef, qualifyRepo } from '../lib/provider.js'
import { ChatService } from '../lib/chat-service.js'
import { detectRepoRef } from '../lib/project.js'

let passed = 0
const ok = (m) => { passed++; console.log('  ok  ', m) }
const t = async (m, fn) => { try { await fn(); ok(m) } catch (e) { console.error('  FAIL', m, '\n', e); process.exitCode = 1 } }

function fakeClient(name, calls) {
  const thread = (number) => ({ number, title: name + ' thread', state: 'open', isPull: false, author: 'a', updatedAt: '2026-01-01T00:00:00Z', comments: 1, url: `${name}://thread/${number}`, body: 'body' })
  const record = (method, repo, ...rest) => calls.push(`${name}:${method}:${repo}${rest.length ? ':' + rest.join(':') : ''}`)
  return {
    async viewer() { calls.push(`${name}:viewer`); return { login: name + '-viewer' } },
    async listThreads(repo, opts) { record('listThreads', repo, opts?.state ?? 'all'); return [thread(name === 'gitee' ? 'I1' : 1)] },
    async getThread(repo, number) { record('getThread', repo, number); return thread(number) },
    async listComments(repo, number) { record('listComments', repo, number); return [{ id: 1, author: 'a', body: 'hi', createdAt: '2026-01-01T00:00:00Z', url: '' }] },
    async postComment(repo, number, body) { record('postComment', repo, number); return { id: 2, author: 'a', body, createdAt: '', url: '' } },
    async createIssue(repo, title, body, labels) { record('createIssue', repo, title); return thread(name === 'gitee' ? 'I2' : 2) },
    async updateIssue(repo, number) { record('updateIssue', repo, number); return thread(number) },
    async setAssignees(repo, number, logins) { record('setAssignees', repo, number, logins.join(',')); return { ...thread(number), assignees: logins } },
    async listCollaborators(repo) { record('listCollaborators', repo); return [{ login: name + '-member', role: 'admin', avatarUrl: '', url: '' }] },
    async listOpenPulls(repo) { record('listOpenPulls', repo); return [] },
    async searchIssues(repo, q) { record('searchIssues', repo, q); return [thread(name === 'gitee' ? 'I1' : 1)] },
    async repoBranches(repo) { record('repoBranches', repo); return { defaultBranch: 'main', branches: [] } },
    async inviteOrgMemberByLogin(org, login) { calls.push(`${name}:inviteOrgMemberByLogin:${org}:${login}`); return { pending: true } },
    async inviteOrgMemberByEmail(org, email) { calls.push(`${name}:inviteOrgMemberByEmail:${org}:${email}`); return { pending: true } },
    async listOrgMembers(org) { calls.push(`${name}:listOrgMembers:${org}`); return [{ login: name + '-org-member' }] },
    async isOrgMember() { return true },
  }
}

console.log('multi provider')

await t('parseRepoRef / qualifyRepo: bare uses default, explicit prefix wins', () => {
  assert.deepEqual(parseRepoRef('o/r'), { provider: 'github', bare: 'o/r', ref: 'o/r' })
  assert.deepEqual(parseRepoRef('o/r', 'gitee'), { provider: 'gitee', bare: 'o/r', ref: 'o/r' })
  assert.deepEqual(parseRepoRef('GITEE:o/r'), { provider: 'gitee', bare: 'o/r', ref: 'gitee:o/r' })
  assert.deepEqual(parseRepoRef('github:o/r', 'gitee'), { provider: 'github', bare: 'o/r', ref: 'github:o/r' })
  assert.throws(() => parseRepoRef('not a repo'), /invalid repository/)
  assert.equal(qualifyRepo('gitee', 'o/r', 'github'), 'gitee:o/r')
  assert.equal(qualifyRepo('github', 'o/r', 'github'), 'o/r')
  assert.equal(qualifyRepo('github', 'o/r', 'gitee'), 'github:o/r')
})

await t('ProviderRouter dispatches by prefix and by default provider', async () => {
  const calls = []
  const clients = { github: fakeClient('github', calls), gitee: fakeClient('gitee', calls) }
  const router = new ProviderRouter({ clients, defaultProvider: 'github' })

  const gt = await router.listThreads('gitee:o/r', { state: 'all' })
  assert.equal(gt[0].number, 'I1')
  await router.listThreads('o/r', { state: 'open' })
  await router.getThread('gitee:o/r', 'I1')
  await router.listComments('github:o/r', 5)
  await router.listCollaborators('gitee:o/r')
  await router.searchIssues('gitee:o/r', 'q', { perPage: 5 })
  await router.viewer('gitee')
  await router.createIssue('github:o/r', 't', 'b', ['channel'])
  assert.deepEqual(calls, [
    'gitee:listThreads:o/r:all',
    'github:listThreads:o/r:open',
    'gitee:getThread:o/r:I1',
    'github:listComments:o/r:5',
    'gitee:listCollaborators:o/r',
    'gitee:searchIssues:o/r:q',
    'gitee:viewer',
    'github:createIssue:o/r:t',
  ])

  const giteeDefault = new ProviderRouter({ clients, defaultProvider: 'gitee' })
  await giteeDefault.listCollaborators('o/r')
  await giteeDefault.listThreads('github:o/r', { state: 'all' })
  assert.deepEqual(calls.slice(-2), ['gitee:listCollaborators:o/r', 'github:listThreads:o/r:all'])
  assert.throws(() => new ProviderRouter({ clients: { github: clients.github } }).listThreads('gitee:o/r'), /gitee is not connected/)
})

await t('ChatService routes prefixed repos across providers (threads, channels, members, search, create)', async () => {
  const calls = []
  const clients = { github: fakeClient('github', calls), gitee: fakeClient('gitee', calls) }
  const svc = new ChatService({
    github: new ProviderRouter({ clients, defaultProvider: 'github' }),
    config: { repos: ['acme/gh', 'gitee:acme/ge'], chatRepo: 'gitee:acme/room', channelLabel: 'channel' },
  })
  assert.deepEqual(svc.repos(), ['acme/gh', 'gitee:acme/ge'])
  assert.equal(svc.chatRepo(), 'gitee:acme/room')

  const gh = await svc.listThreads({ repo: 'acme/gh' })
  assert.equal(gh.repo, 'acme/gh')
  assert.equal(gh.threads[0].number, 1)
  const ge = await svc.listThreads({ repo: 'gitee:acme/ge' })
  assert.equal(ge.repo, 'gitee:acme/ge')
  assert.equal(ge.threads[0].number, 'I1')

  const ch = await svc.listChannels()
  assert.equal(ch.repo, 'gitee:acme/room')
  assert.equal(ch.channels[0].number, 'I1')

  const mem = await svc.listMembers({})
  assert.equal(mem.repo, 'gitee:acme/room')
  assert.equal(mem.members[0].login, 'gitee-member')

  const sr = await svc.searchThreads({ repo: 'gitee:acme/ge', q: 'x' })
  assert.equal(sr.repo, 'gitee:acme/ge')

  const created = await svc.createIssue({ repo: 'gitee:acme/ge', title: 'new' })
  assert.equal(created.repo, 'gitee:acme/ge')
  assert.equal(created.issue.number, 'I2')

  assert.ok(calls.includes('github:listThreads:acme/gh:all'))
  assert.ok(calls.includes('gitee:listThreads:acme/ge:all'))
  assert.ok(calls.includes('gitee:listThreads:acme/room:all'))
  assert.ok(calls.includes('gitee:listCollaborators:acme/room'))
  assert.ok(calls.includes('gitee:searchIssues:acme/ge:x'))
  assert.ok(calls.includes('gitee:createIssue:acme/ge:new'))
})

await t('detectRepoRef qualifies the remote provider when it differs from the default', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rl-multi-'))
  try {
    const git = (...a) => execFileSync('git', ['-C', dir, ...a], { stdio: 'ignore' })
    git('init', '-q')
    git('remote', 'add', 'origin', 'git@gitee.com:example-org/project.git')
    assert.equal(await detectRepoRef(dir, 'github'), 'gitee:example-org/project')
    assert.equal(await detectRepoRef(dir, 'gitee'), 'example-org/project')
    git('remote', 'set-url', 'origin', 'https://github.com/octocat/team-chat.git')
    assert.equal(await detectRepoRef(dir, 'github'), 'octocat/team-chat')
    assert.equal(await detectRepoRef(dir, 'gitee'), 'github:octocat/team-chat')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await t('channels are repo-scoped: explicit repo overrides chatRepo for list/create/update', async () => {
  const calls = []
  const clients = { github: fakeClient('github', calls), gitee: fakeClient('gitee', calls) }
  const svc = new ChatService({
    github: new ProviderRouter({ clients, defaultProvider: 'github' }),
    config: { repos: [], chatRepo: 'gitee:acme/room', channelLabel: 'channel' },
  })
  const listed = await svc.listChannels({ repo: 'gitee:acme/other' })
  assert.equal(listed.repo, 'gitee:acme/other')
  const created = await svc.createChannel({ repo: 'acme/gh', title: '#新频道', topic: 'topic' })
  assert.equal(created.repo, 'acme/gh')
  assert.ok(calls.includes('gitee:listThreads:acme/other:all'))
  assert.ok(calls.includes('github:createIssue:acme/gh:#新频道'))
  const updated = await svc.updateChannel({ repo: 'gitee:acme/ge', number: 'I1', title: 'renamed' })
  assert.equal(updated.repo, 'gitee:acme/ge')
  assert.ok(calls.includes('gitee:updateIssue:acme/ge:I1'))
})

await t('creating/subscribing/inviting routes viewer and org operations by the repo provider', async () => {
  const calls = []
  const clients = { github: fakeClient('github', calls), gitee: fakeClient('gitee', calls) }
  const svc = new ChatService({ github: new ProviderRouter({ clients, defaultProvider: 'github' }), config: { repos: [], chatRepo: 'gitee:acme/room' } })
  calls.length = 0
  await svc.createChannel({ repo: 'gitee:acme/room', title: '#g', topic: 't' })
  assert.ok(calls.includes('gitee:viewer'), 'creator subscription uses the Gitee viewer')
  assert.ok(calls.includes('gitee:setAssignees:acme/room:I2:gitee-viewer'))
  assert.ok(!calls.some((c) => c.startsWith('github:viewer')), 'never reads the GitHub viewer for a Gitee channel')
  calls.length = 0
  await svc.inviteToChannel({ repo: 'gitee:acme/room', number: 'I2', login: 'bob' })
  assert.ok(calls.includes('gitee:setAssignees:acme/room:I2:bob'), 'channel invite writes assignees through Gitee')
  assert.ok(!calls.some((c) => c.startsWith('github:')), 'no GitHub call for a Gitee channel invite')
  const giteeDefault = new ChatService({ github: new ProviderRouter({ clients, defaultProvider: 'gitee' }), config: { repos: ['gitee:acme/room'] } })
  calls.length = 0
  const inv = await giteeDefault.inviteToSpace({ org: 'acme', login: 'bob' })
  assert.equal(inv.pending, true)
  assert.ok(calls.includes('github:inviteOrgMemberByLogin:acme:bob'), 'org invite always routes to GitHub')
  const members = await giteeDefault.listOrgMembers({ org: 'acme' })
  assert.equal(members.members[0].login, 'github-org-member')
  assert.ok(calls.includes('github:listOrgMembers:acme'))
})

console.log(`multi provider: ${passed} passed${process.exitCode ? ' (with failures)' : ''}`)
