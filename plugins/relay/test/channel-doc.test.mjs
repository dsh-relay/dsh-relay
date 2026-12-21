// Channel documents and suggested edits: lossless Markdown storage, version
// checks, comment pagination, rereads, and one writer at a time.
import assert from 'node:assert/strict'
import { deflateRawSync } from 'node:zlib'
import {
  MAX_CHANNEL_DOC_CHARS,
  MAX_CHANNEL_DOC_ISSUE_CHARS,
  MAX_DOC_PROPOSAL_CHARS,
  MAX_DOC_HISTORY,
  advanceChannelDocument,
  annotateDocProposal,
  applyDocProposal,
  hasDocProposalMarker,
  hashChannelDocument,
  normalizeChannelDocumentHash,
  normalizeDocProposal,
  parseChannelDocument,
  parseDocProposalComment,
  publicChannelDocument,
  renderChannelDocument,
  renderDocProposalComment,
  summarizeChannelDocument,
  validateChannelDocumentBody,
} from '../lib/channel-doc.js'
import { ChatService } from '../lib/chat-service.js'

let passed = 0
const ok = (name) => { passed++; console.log('  ok  ', name) }
const t = async (name, fn) => {
  try {
    await fn()
    ok(name)
  } catch (err) {
    console.error('  FAIL', name, '\n', err)
    process.exitCode = 1
  }
}

const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const AT = '2026-12-21T09:00:00.000Z'

console.log('channel document')

await t('legacy, empty, trailing-space and CRLF documents round-trip without losing the body', () => {
  const legacy = parseChannelDocument('# 项目\n\n说明\n', { author: 'alice', createdAt: AT })
  assert.equal(legacy.revision, 1)
  assert.equal(legacy.encoded, false)
  assert.equal(legacy.body, '# 项目\n\n说明\n')
  assert.equal(legacy.topic, '项目')
  assert.equal(legacy.updatedBy, 'alice')
  assert.deepEqual(legacy.history, [{ revision: 1, by: 'alice', at: AT, proposal: null }])

  const samples = [
    '',
    'plain text',
    'line\n',
    'line\n\n',
    '  keep leading spaces\ntrailing spaces  ',
    '# Heading\n\n- item\n- item',
  ]
  samples.forEach((body, index) => {
    const revision = index + 2
    const rendered = renderChannelDocument({
      revision,
      body,
      updatedBy: 'bob',
      updatedAt: AT,
      history: [{ revision: 1, by: 'alice', at: AT, proposal: null }, { revision, by: 'bob', at: AT, proposal: 7 }],
    })
    const parsed = parseChannelDocument(rendered)
    assert.equal(parsed.body, body, `sample ${index} keeps its exact normalized Markdown`)
    assert.equal(parsed.revision, revision)
    assert.equal(parsed.encoded, true)
    assert.equal(parsed.hash, hashChannelDocument(body))
    assert.equal(parsed.history.at(-1).proposal, 7)
  })

  assert.equal(hashChannelDocument('a\r\nb\rc\n'), hashChannelDocument('a\nb\nc\n'), 'line endings hash the same')
  assert.equal(parseChannelDocument('a\r\nb').body, 'a\nb')
})

await t('a maximum document plus full history still fits inside the provider issue-body cap', () => {
  const body = 'x'.repeat(MAX_CHANNEL_DOC_CHARS)
  const history = Array.from({ length: MAX_DOC_HISTORY }, (_, index) => ({
    revision: index + 1,
    by: 'writer'.repeat(15),
    at: '2026-12-21T09:00:00.000Z',
    proposal: index ? 9_999_999_999_999_999 : null,
  }))
  const rendered = renderChannelDocument({
    revision: MAX_DOC_HISTORY,
    body,
    updatedBy: 'writer'.repeat(15),
    updatedAt: '2026-12-21T09:00:00.000Z',
    history,
  })
  assert.ok(rendered.length <= MAX_CHANNEL_DOC_ISSUE_CHARS, `rendered ${rendered.length} characters`)
  const parsed = parseChannelDocument(rendered)
  assert.equal(parsed.body, body, 'the readable document stays byte-for-byte intact')
  assert.equal(parsed.revision, MAX_DOC_HISTORY)
  assert.equal(parsed.history.at(-1).revision, MAX_DOC_HISTORY)
  assert.ok(parsed.history.length < MAX_DOC_HISTORY, 'oldest metadata is trimmed only when the footer would overflow')
})

await t('malformed footers stay readable and history is normalized and bounded', () => {
  const malformed = parseChannelDocument('body\n\n<!-- relay-channel-doc:v1:bm90LWpzb24 -->', { author: 'a', createdAt: AT })
  assert.equal(malformed.body, 'body')
  assert.equal(malformed.revision, 1)
  assert.equal(malformed.encoded, true)
  assert.equal(malformed.history[0].by, 'a')

  const incomplete = parseChannelDocument('body\n\n<!-- relay-channel-doc:v1: -->')
  assert.equal(incomplete.body, 'body\n\n<!-- relay-channel-doc:v1: -->', 'an invalid marker is ordinary text')
  assert.equal(incomplete.encoded, false)

  const history = Array.from({ length: 60 }, (_, index) => ({
    revision: index + 1,
    by: index % 2 ? 'b' : 'a',
    at: AT,
    proposal: index ? index * 10 : null,
  }))
  history.splice(3, 0, null, { revision: -1 }, { revision: 'nope' })
  const parsed = parseChannelDocument(renderChannelDocument({
    revision: 61,
    body: 'doc',
    updatedBy: 'writer',
    updatedAt: AT,
    history: history.reverse(),
  }))
  assert.equal(parsed.history.length, 50)
  assert.equal(parsed.history[0].revision, 12)
  assert.equal(parsed.history.at(-1).revision, 61)
  assert.equal(parsed.history.at(-1).by, 'writer')
})

await t('summaries skip fenced code and strip Markdown without stealing body text', () => {
  assert.equal(summarizeChannelDocument('```js\nconst hidden = 1\n```\n## **项目** [说明](https://x)\nnext'), '项目 说明')
  assert.equal(summarizeChannelDocument('~~~\nhidden\n~~~\n- [ ] **交付**内容'), '交付内容')
  assert.equal(summarizeChannelDocument('<!-- hidden -->\n> quote\n\nrest'), 'quote')
})

await t('document validation rejects oversized bodies, reserved markers and invalid revisions', () => {
  assert.equal(validateChannelDocumentBody(null), '')
  assert.equal(validateChannelDocumentBody('a\r\nb'), 'a\nb')
  assert.throws(() => validateChannelDocumentBody('x'.repeat(MAX_CHANNEL_DOC_CHARS + 1)), /too long/)
  for (const marker of [
    '<!-- relay-channel-doc:v1:abc -->',
    '<!--   relay-doc-proposal:v1:abc -->',
    '<!-- relay-doc-proposal:v2:abc -->',
    '<!-- RELAY-CHANNEL-DOC:v1:abc -->',
  ]) {
    assert.throws(() => validateChannelDocumentBody(marker), /reserved Relay markers/)
  }
  for (const revision of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, undefined]) {
    assert.throws(() => renderChannelDocument({ revision, body: 'doc' }), /positive integer|safe integer/)
  }
})

await t('advance and public shapes record a proposal-backed revision', () => {
  const base = parseChannelDocument('old', { author: 'alice', createdAt: AT })
  const next = advanceChannelDocument(base, { body: 'new', by: 'bob', at: AT, proposal: 44 })
  assert.equal(next.revision, 2)
  assert.equal(next.body, 'new')
  assert.equal(next.hash, hashChannelDocument('new'))
  assert.equal(next.topic, 'new')
  assert.deepEqual(next.history.at(-1), { revision: 2, by: 'bob', at: AT, proposal: 44 })
  const pub = publicChannelDocument(next)
  assert.equal('schemaVersion' in pub, false)
  assert.equal('encoded' in pub, false)
  assert.notEqual(pub.history, next.history, 'history is returned as a copy')
})

await t('proposal normalization accepts upper-case digests and validates every field', () => {
  assert.equal(normalizeChannelDocumentHash('A'.repeat(64)), HASH_A)
  assert.throws(() => normalizeChannelDocumentHash('nope'), /SHA-256/)
  assert.deepEqual(
    normalizeDocProposal({ op: ' append ', target: 'ignored', replacement: '  added  ', baseRevision: '2', baseHash: HASH_A }),
    { op: 'append', baseRevision: 2, baseHash: HASH_A, target: '', replacement: 'added' },
  )
  assert.deepEqual(
    normalizeDocProposal({ op: 'replace', target: ' old ', replacement: ' new\n', baseRevision: 2, baseHash: HASH_A }),
    { op: 'replace', baseRevision: 2, baseHash: HASH_A, target: ' old ', replacement: ' new\n' },
  )
  assert.doesNotThrow(() => normalizeDocProposal({ op: 'replace', target: 'old', replacement: '', baseRevision: 2, baseHash: HASH_A }))
  const invalid = [
    [{ op: 'delete', replacement: 'x', baseRevision: 1, baseHash: HASH_A }, /append or replace/],
    [{ op: 'append', replacement: 'x', baseRevision: 0, baseHash: HASH_A }, /positive integer/],
    [{ op: 'append', replacement: 'x', baseRevision: 1, baseHash: 'bad' }, /SHA-256/],
    [{ op: 'append', replacement: '   ', baseRevision: 1, baseHash: HASH_A }, /non-whitespace/],
    [{ op: 'replace', target: '', replacement: 'x', baseRevision: 1, baseHash: HASH_A }, /target must contain/],
    [{ op: 'replace', target: '   ', replacement: 'x', baseRevision: 1, baseHash: HASH_A }, /target must contain non-whitespace/],
    [{ op: 'replace', target: 'x', replacement: 'x'.repeat(MAX_DOC_PROPOSAL_CHARS), baseRevision: 1, baseHash: HASH_A }, /proposal is too large/],
    [{ op: 'replace', target: 'x', replacement: '<!-- relay-doc-proposal:v1:abc -->', baseRevision: 1, baseHash: HASH_A }, /reserved Relay markers/],
  ]
  for (const [input, expected] of invalid) assert.throws(() => normalizeDocProposal(input), expected)
})

await t('apply handles append, replacement, deletion, ambiguity and every conflict reason', () => {
  const doc = parseChannelDocument('Repeat\n\nRepeat\n\nTail', { author: 'a', createdAt: AT })
  const append = applyDocProposal(doc, { op: 'append', replacement: 'Added', baseRevision: 1, baseHash: doc.hash })
  assert.deepEqual(append, {
    ok: true,
    reason: '',
    proposal: { op: 'append', baseRevision: 1, baseHash: doc.hash, target: '', replacement: 'Added' },
    body: 'Repeat\n\nRepeat\n\nTail\n\nAdded',
  })

  const unique = parseChannelDocument('Hello\n\nWorld', { author: 'a', createdAt: AT })
  assert.equal(applyDocProposal(unique, { op: 'replace', target: 'World', replacement: 'Relay', baseRevision: 1, baseHash: unique.hash }).body, 'Hello\n\nRelay')
  assert.equal(applyDocProposal(unique, { op: 'replace', target: 'World', replacement: '', baseRevision: 1, baseHash: unique.hash }).body, 'Hello\n\n')

  assert.equal(applyDocProposal(doc, { op: 'replace', target: 'Repeat', replacement: 'X', baseRevision: 1, baseHash: doc.hash }).reason, 'target-ambiguous')
  assert.equal(applyDocProposal(unique, { op: 'replace', target: 'missing', replacement: 'X', baseRevision: 1, baseHash: unique.hash }).reason, 'target-missing')
  assert.equal(applyDocProposal(unique, { op: 'append', replacement: 'X', baseRevision: 2, baseHash: unique.hash }).reason, 'stale')
  assert.equal(applyDocProposal(unique, { op: 'append', replacement: 'X', baseRevision: 1, baseHash: HASH_B }).reason, 'changed')
  assert.equal(applyDocProposal(unique, { op: 'bad', replacement: 'X', baseRevision: 1, baseHash: unique.hash }).reason, 'invalid')
  const full = parseChannelDocument('x'.repeat(MAX_CHANNEL_DOC_CHARS), { author: 'a', createdAt: AT })
  assert.equal(applyDocProposal(full, { op: 'append', replacement: 'x', baseRevision: 1, baseHash: full.hash }).reason, 'too-large')
})

await t('proposal comments round-trip readable Markdown, long Unicode and deletion previews', () => {
  const code = 'Use:\n```js\nconst x = 1\n```'
  const rendered = renderDocProposalComment({ op: 'append', replacement: code, baseRevision: 3, baseHash: HASH_A })
  assert.match(rendered.body, /^建议补充频道文档（基于第 3 版）/)
  assert.match(rendered.body, /````markdown/, 'the outer fence grows past backticks in the suggestion')
  assert.match(rendered.body, /relay-doc-proposal:v1:/, 'ordinary-size proposals keep the readable JSON marker')
  assert.equal(hasDocProposalMarker(rendered.body), true)
  const parsed = parseDocProposalComment({ id: 8, author: 'me', body: rendered.body, createdAt: AT, url: 'u' })
  assert.equal(parsed.body.includes('relay-doc-proposal:v1:'), false)
  assert.equal(parsed.docProposal.op, 'append')
  assert.equal(parsed.docProposal.replacement, code)
  assert.equal(parsed.docProposal.baseRevision, 3)
  assert.equal(parsed.docProposal.baseHash, HASH_A)

  const deletion = renderDocProposalComment({ op: 'replace', target: 'old', replacement: '', baseRevision: 2, baseHash: HASH_B })
  assert.match(deletion.body, /（删除这段）/)
  const whitespace = renderDocProposalComment({ op: 'replace', target: 'old', replacement: ' \n ', baseRevision: 2, baseHash: HASH_B })
  assert.doesNotMatch(whitespace.body, /（删除这段）/, 'only an empty replacement is presented as deletion')
  assert.match(whitespace.body, /```markdown/)

  const longUnicode = Array.from(
    { length: MAX_DOC_PROPOSAL_CHARS },
    (_, index) => String.fromCharCode(0x4e00 + ((index * 7919) % 0x5000)),
  ).join('')
  const large = renderDocProposalComment({ op: 'append', replacement: longUnicode, baseRevision: 1, baseHash: HASH_A })
  assert.ok(large.body.length < MAX_CHANNEL_DOC_CHARS)
  assert.match(large.body, /relay-doc-proposal:v2:/, 'large Unicode switches to the compressed marker')
  assert.equal(hasDocProposalMarker(large.body), true)
  assert.equal(parseDocProposalComment({ id: 9, body: large.body }).docProposal.replacement, longUnicode)

  const broken = `visible\n\n<!-- relay-doc-proposal:v1:${Buffer.from('not-json').toString('base64url')} -->`
  assert.equal(hasDocProposalMarker(broken), true)
  const ignored = parseDocProposalComment({ id: 10, body: broken })
  assert.equal(ignored.body, 'visible')
  assert.equal('docProposal' in ignored, false)

  const brokenCompressed = `visible\n\n<!-- relay-doc-proposal:v2:${Buffer.from('not-deflate').toString('base64url')} -->`
  assert.equal(hasDocProposalMarker(brokenCompressed), true)
  assert.equal('docProposal' in parseDocProposalComment({ id: 11, body: brokenCompressed }), false)

  const oversizedJson = Buffer.from(JSON.stringify({
    v: 1,
    op: 'append',
    baseRevision: 1,
    baseHash: HASH_A,
    target: '',
    replacement: 'x'.repeat(140_000),
  })).toString('utf8')
  const bomb = `visible\n\n<!-- relay-doc-proposal:v2:${deflateRawSync(oversizedJson).toString('base64url')} -->`
  assert.equal('docProposal' in parseDocProposalComment({ id: 12, body: bomb }), false, 'an oversized compressed payload is rejected')
  assert.equal(hasDocProposalMarker('plain'), false)
})

await t('annotations expose ready, merged, stale, changed, invalid and target conflicts', () => {
  const doc = parseChannelDocument(renderChannelDocument({ revision: 2, body: 'Before\nAfter', updatedBy: 'a', updatedAt: AT }))
  const comment = parseDocProposalComment({
    id: 12,
    body: renderDocProposalComment({ op: 'replace', target: 'Before', replacement: 'Now', baseRevision: 2, baseHash: doc.hash }).body,
  })
  assert.equal(annotateDocProposal(comment, doc).docProposal.status, 'ready')
  assert.equal(annotateDocProposal(comment, { ...doc, hash: HASH_B }).docProposal.status, 'changed')
  assert.equal(annotateDocProposal(comment, { ...doc, revision: 3 }).docProposal.status, 'stale')
  const merged = annotateDocProposal(comment, { ...doc, history: [...doc.history, { revision: 3, by: 'writer', at: AT, proposal: 12 }] })
  assert.equal(merged.docProposal.status, 'merged')
  assert.equal(merged.docProposal.mergedRevision, 3)
  assert.equal(merged.docProposal.mergedBy, 'writer')
  const missing = annotateDocProposal({ id: 13, docProposal: { op: 'replace', baseRevision: 2, baseHash: doc.hash, target: 'Nope', replacement: 'X' } }, doc)
  assert.equal(missing.docProposal.status, 'target-missing')
  const invalid = annotateDocProposal({ id: 14, docProposal: { op: 'bad', baseRevision: 2, baseHash: doc.hash, target: '', replacement: '' } }, doc)
  assert.equal(invalid.docProposal.status, 'invalid')
})

function channelBody(summary, revision = 2) {
  return renderChannelDocument({
    revision,
    body: summary,
    updatedBy: 'alice',
    updatedAt: AT,
    history: [{ revision, by: 'alice', at: AT, proposal: null }],
  })
}

function makeService({ body = 'Before\nAfter', revision = 2, provider = 'github', labels = ['channel'] } = {}) {
  const calls = []
  let nextCommentId = 500
  const state = {
    thread: {
      number: 11,
      title: '#项目',
      state: 'open',
      isPull: false,
      author: 'alice',
      updatedAt: AT,
      createdAt: AT,
      comments: 0,
      url: 'https://example.test/acme/chat/issues/11',
      body: body.includes('relay-channel-doc:v1:') ? body : channelBody(body, revision),
      labels: [...labels],
      assignees: [],
    },
    comments: [],
    updates: 0,
    viewerCalls: 0,
  }
  const github = {
    providerOf: () => provider,
    invalidateThread(repo, number) { calls.push(['invalidate', repo, number]) },
    async viewer() { state.viewerCalls++; return { login: 'writer', name: 'Writer', avatarUrl: '' } },
    async getThread(repo, number) {
      calls.push(['getThread', repo, number])
      return { ...state.thread, labels: [...state.thread.labels] }
    },
    async listThreads(repo, opts) {
      calls.push(['listThreads', repo, opts])
      return [{ ...state.thread, labels: [...state.thread.labels] }]
    },
    async listComments() {
      calls.push(['listComments'])
      return state.comments.map((comment) => ({ ...comment }))
    },
    async listCommentsPage(repo, number, opts = {}) {
      calls.push(['listCommentsPage', repo, number, opts])
      return { comments: state.comments.map((comment) => ({ ...comment })), page: opts.page || 1, hasEarlier: false }
    },
    async postComment(repo, number, commentBody) {
      calls.push(['postComment', repo, number, commentBody])
      const comment = { id: nextCommentId++, author: 'writer', body: commentBody, createdAt: AT, url: 'comment-url' }
      state.comments.push(comment)
      state.thread.comments = state.comments.length
      return { ...comment }
    },
    async updateIssue(repo, number, patch) {
      calls.push(['updateIssue', repo, number, patch])
      state.updates++
      state.thread = {
        ...state.thread,
        ...('title' in patch ? { title: patch.title } : {}),
        ...('body' in patch ? { body: patch.body } : {}),
        ...('state' in patch ? { state: patch.state } : {}),
        updatedAt: '2026-12-21T09:00:01.000Z',
      }
      return { ...state.thread, labels: [...state.thread.labels] }
    },
    async ensureLabel() {},
    async createIssue(repo, title, issueBody, issueLabels) {
      calls.push(['createIssue', repo, title, issueBody, issueLabels])
      state.thread = {
        ...state.thread,
        number: 22,
        title,
        body: issueBody,
        labels: [...issueLabels],
        comments: 0,
      }
      return { ...state.thread }
    },
    async setAssignees(repo, number, assignees) {
      calls.push(['setAssignees', repo, number, assignees])
      state.thread = { ...state.thread, assignees: [...assignees] }
      return { ...state.thread }
    },
  }
  const service = new ChatService({ github, config: { repos: [], chatRepo: 'acme/chat', channelLabel: 'channel' } })
  return { service, github, calls, state }
}

await t('service reads legacy and marked channel documents while leaving ordinary issues alone', async () => {
  const { service, state } = makeService({ body: 'legacy body', revision: 1 })
  state.thread.body = 'legacy body'
  state.thread.comments = 2
  const proposal = renderDocProposalComment({
    op: 'append',
    replacement: 'Add',
    baseRevision: 1,
    baseHash: hashChannelDocument('legacy body'),
  }).body
  state.comments = [
    { id: 1, author: 'me', body: 'plain', createdAt: AT, url: 'u1' },
    { id: 2, author: 'me', body: proposal, createdAt: AT, url: 'u2' },
  ]
  const channel = await service.getThread({ repo: 'acme/chat', number: 11 })
  assert.equal(channel.thread.body, 'legacy body')
  assert.equal(channel.channelDocument.revision, 1)
  assert.equal(channel.channelDocument.body, 'legacy body')
  assert.equal(channel.comments[0].docProposal, undefined)
  assert.equal(channel.comments[1].docProposal.status, 'ready')

  state.thread.body = channelBody('clean body', 4)
  const marked = await service.getThread({ repo: 'acme/chat', number: 11 })
  assert.equal(marked.thread.body, 'clean body')
  assert.equal(marked.channelDocument.revision, 4)
  state.thread.labels = ['bug']
  const ordinary = await service.getThread({ repo: 'acme/chat', number: 11 })
  assert.equal('channelDocument' in ordinary, false)
  assert.match(ordinary.thread.body, /relay-channel-doc:v1:/)
  assert.equal(ordinary.comments[1].docProposal, undefined)
})

await t('service creates and directly updates documents; a rename leaves the version alone', async () => {
  const { service, calls, state } = makeService()
  const created = await service.createChannel({ title: ' #设计 ', document: '说明\r\n\r\n- 原则' })
  assert.equal(created.issue.title, '#设计')
  assert.equal(created.channelDocument.revision, 1)
  assert.equal(created.channelDocument.body, '说明\n\n- 原则')
  assert.equal(created.channelDocument.updatedBy, 'writer')
  const createCall = calls.find((call) => call[0] === 'createIssue')
  assert.match(createCall[3], /^说明\n\n- 原则\n\n<!-- relay-channel-doc:v1:/)
  assert.deepEqual(createCall[4], ['channel'])

  calls.length = 0
  const renamed = await service.updateChannel({ number: 22, title: ' #体验 ' })
  assert.equal(renamed.issue.title, '#体验')
  assert.equal('channelDocument' in renamed, false)
  assert.equal(calls.some((call) => call[0] === 'getThread'), false, 'renaming does not reread or rewrite the document')
  assert.equal(calls.find((call) => call[0] === 'updateIssue')[3].body, undefined)

  calls.length = 0
  const replaced = await service.updateChannel({ number: 22, topic: '新正文' })
  assert.equal(replaced.channelDocument.revision, 2)
  assert.equal(replaced.channelDocument.body, '新正文')
  assert.match(state.thread.body, /^新正文\n\n<!-- relay-channel-doc:v1:/)
  assert.equal(calls.filter((call) => call[0] === 'getThread').length, 1)

  const same = await service.updateChannel({ number: 22, topic: '新正文' })
  assert.equal(same.channelDocument.revision, 2, 'the same text does not bump the version')
  await assert.rejects(() => service.updateChannel({ number: 22, topic: 3 }), /must be a string/)
  await assert.rejects(() => service.updateChannel({ number: 22, topic: 'x'.repeat(MAX_CHANNEL_DOC_CHARS + 1) }), /too long/)
})

await t('listChannels summarizes the clean document body rather than its hidden footer', async () => {
  const { service } = makeService({ body: '# 项目\n\n**目标**：一起交付\n\n- 细节' })
  const out = await service.listChannels()
  assert.equal(out.channels[0].topic, '项目')
  assert.match(out.channels[0].title, /^#/)
})

await t('propose checks revision, hash and target before posting an ordinary comment', async () => {
  const { service, calls, state } = makeService({ body: 'Before\nAfter' })
  const doc = parseChannelDocument(state.thread.body)

  await assert.rejects(() => service.proposeChannelDoc({
    number: 11, op: 'append', replacement: 'x', baseRevision: 0, baseHash: doc.hash,
  }), /positive integer/)
  await assert.rejects(() => service.proposeChannelDoc({
    number: 11, op: 'append', replacement: 'x', baseRevision: 2, baseHash: 'bad',
  }), /SHA-256/)

  const stale = await service.proposeChannelDoc({
    number: 11, op: 'append', replacement: 'x', baseRevision: 1, baseHash: doc.hash,
  })
  assert.equal(stale.conflict, true)
  assert.equal(stale.reason, 'stale')
  assert.equal(stale.document.revision, 2)

  const changed = await service.proposeChannelDoc({
    number: 11, op: 'append', replacement: 'x', baseRevision: 2, baseHash: HASH_B,
  })
  assert.equal(changed.conflict, true)
  assert.equal(changed.reason, 'changed')

  const missing = await service.proposeChannelDoc({
    number: 11, op: 'replace', target: 'Nowhere', replacement: 'x', baseRevision: 2, baseHash: doc.hash,
  })
  assert.equal(missing.conflict, true)
  assert.equal(missing.reason, 'target-missing')

  state.thread.body = channelBody('Same\n\nSame', 2)
  const repeated = parseChannelDocument(state.thread.body)
  const ambiguous = await service.proposeChannelDoc({
    number: 11, op: 'replace', target: 'Same', replacement: 'x', baseRevision: 2, baseHash: repeated.hash,
  })
  assert.equal(ambiguous.conflict, true)
  assert.equal(ambiguous.reason, 'target-ambiguous')
  assert.equal(state.comments.length, 0)
  assert.equal(calls.some((call) => call[0] === 'postComment'), false)

  const posted = await service.proposeChannelDoc({
    number: 11, op: 'append', replacement: 'Added', baseRevision: 2, baseHash: repeated.hash,
  })
  assert.equal(posted.conflict, undefined)
  assert.equal(posted.comment.docProposal.status, 'ready')
  assert.equal(posted.comment.docProposal.op, 'append')
  assert.equal(state.comments.length, 1)
  assert.equal(state.updates, 0, 'a suggestion never changes the issue body')

  state.thread.labels = ['bug']
  const ordinary = await service.proposeChannelDoc({
    number: 11, op: 'append', replacement: 'x', baseRevision: 2, baseHash: repeated.hash,
  }).catch((err) => err)
  assert.match(ordinary.message, /not a channel/)
})

await t('merge rereads, confirms, advances history, and is idempotent', async () => {
  const { service, calls, state } = makeService({ body: 'Before\nAfter' })
  const proposal = await service.proposeChannelDoc({
    number: 11, op: 'replace', target: 'Before', replacement: 'Now', baseRevision: 2, baseHash: hashChannelDocument('Before\nAfter'),
  })
  const id = proposal.comment.id
  await assert.rejects(() => service.mergeChannelDoc({ number: 11, proposalCommentId: id }), /human confirmation/)
  await assert.rejects(() => service.mergeChannelDoc({ number: 11, confirmed: true }), /proposalCommentId/)
  await assert.rejects(() => service.mergeChannelDoc({ number: 11, proposalCommentId: 9999, confirmed: true }), /proposal comment not found/)
  state.comments.push({ id: 777, author: 'me', body: 'just a comment', createdAt: AT, url: 'u' })
  await assert.rejects(() => service.mergeChannelDoc({ number: 11, proposalCommentId: 777, confirmed: true }), /not a document proposal/)

  const merged = await service.mergeChannelDoc({ number: 11, proposalCommentId: id, confirmed: true })
  assert.equal(merged.merged, true)
  assert.equal(merged.alreadyMerged, false)
  assert.equal(merged.conflict, false)
  assert.equal(merged.document.revision, 3)
  assert.equal(merged.document.body, 'Now\nAfter')
  assert.equal(merged.document.updatedBy, 'writer')
  assert.equal(merged.document.history.at(-1).proposal, id)
  assert.equal(merged.proposal.docProposal.status, 'merged')
  assert.equal(merged.proposal.docProposal.mergedRevision, 3)
  assert.equal(state.updates, 1)
  assert.equal(calls.filter((call) => call[0] === 'invalidate').length >= 2, true, 'proposal and merge both drop stale reads')

  const again = await service.mergeChannelDoc({ number: 11, proposalCommentId: id, confirmed: true })
  assert.equal(again.merged, true)
  assert.equal(again.alreadyMerged, true)
  assert.equal(state.updates, 1, 'a repeated merge writes nothing')
  const detail = await service.getThread({ repo: 'acme/chat', number: 11 })
  assert.equal(detail.comments.find((comment) => comment.id === id).docProposal.status, 'merged')

  state.thread.labels = ['bug']
  await assert.rejects(() => service.mergeChannelDoc({ number: 11, proposalCommentId: id, confirmed: true }), /not a channel/)
})

await t('merge detects changed text and an older revision instead of overwriting either', async () => {
  const { service, state } = makeService({ body: 'Original' })
  const doc = parseChannelDocument(state.thread.body)
  const proposal = await service.proposeChannelDoc({
    number: 11, op: 'replace', target: 'Original', replacement: 'Suggested', baseRevision: 2, baseHash: doc.hash,
  })

  const footer = state.thread.body.slice(state.thread.body.lastIndexOf('\n\n<!-- relay-channel-doc:'))
  state.thread.body = 'Original edited outside Relay' + footer
  const changed = await service.mergeChannelDoc({ number: 11, proposalCommentId: proposal.comment.id, confirmed: true })
  assert.equal(changed.merged, false)
  assert.equal(changed.conflict, true)
  assert.equal(changed.reason, 'changed')
  assert.equal(changed.document.body, 'Original edited outside Relay')
  assert.equal(state.updates, 0)

  state.thread = { ...state.thread, body: channelBody('Edited elsewhere', 3) }
  const stale = await service.mergeChannelDoc({ number: 11, proposalCommentId: proposal.comment.id, confirmed: true })
  assert.equal(stale.reason, 'stale')
  assert.equal(stale.document.revision, 3)
  assert.equal(state.updates, 0)
})

await t('concurrent merges on one channel serialize: one lands, the other becomes stale', async () => {
  const { service, state } = makeService({ body: 'Base' })
  const doc = parseChannelDocument(state.thread.body)
  const a = await service.proposeChannelDoc({
    number: 11, op: 'append', replacement: 'A', baseRevision: 2, baseHash: doc.hash,
  })
  const b = await service.proposeChannelDoc({
    number: 11, op: 'append', replacement: 'B', baseRevision: 2, baseHash: doc.hash,
  })
  const [first, second] = await Promise.all([
    service.mergeChannelDoc({ number: 11, proposalCommentId: a.comment.id, confirmed: true }),
    service.mergeChannelDoc({ number: 11, proposalCommentId: b.comment.id, confirmed: true }),
  ])
  assert.equal([first, second].filter((out) => out.merged === true).length, 1)
  assert.equal([first, second].filter((out) => out.reason === 'stale').length, 1)
  assert.equal(state.updates, 1)
  assert.equal(state.thread.body.includes('Base\n\nA') || state.thread.body.includes('Base\n\nB'), true)
})

await t('merge finds old proposal comments across GitHub and Gitee pagination', async () => {
  for (const provider of ['github', 'gitee']) {
    const docBody = 'doc'
    const doc = parseChannelDocument(renderChannelDocument({ revision: 1, body: docBody, updatedBy: 'a', updatedAt: AT }))
    const proposal = {
      id: 101,
      author: 'me',
      body: renderDocProposalComment({
        op: 'append',
        replacement: 'end',
        baseRevision: 1,
        baseHash: doc.hash,
      }).body,
      createdAt: AT,
      url: 'u',
    }
    const normal = (id) => ({ id, author: 'me', body: `c${id}`, createdAt: AT, url: `u${id}` })
    const pages = provider === 'github'
      // A comment arriving between reads can make two adjacent pages overlap;
      // an empty delta must not hide the older page that still holds the proposal.
      ? { 3: [normal(300)], 2: [normal(300)], 1: [proposal, normal(100)] }
      : { 1: [normal(300)], 2: [proposal, normal(100)] }
    const requested = []
    let thread = {
      number: 11, title: '#p', state: 'open', isPull: false, author: 'a', createdAt: AT, updatedAt: AT,
      comments: 0, url: 'u', body: doc.body ? renderChannelDocument({ revision: 1, body: docBody, updatedBy: 'a', updatedAt: AT }) : '',
      labels: ['channel'],
    }
    const github = {
      providerOf: () => provider,
      invalidateThread() {},
      async viewer() { return { login: 'writer' } },
      async getThread() { return { ...thread } },
      async listCommentsPage(_repo, _number, opts = {}) {
        const page = opts.page || (provider === 'github' ? 3 : 1)
        requested.push(page)
        return {
          comments: (pages[page] || []).map((row) => ({ ...row })),
          page,
          hasEarlier: provider === 'github' ? page > 1 : page < 2,
        }
      },
      async updateIssue(_repo, _number, patch) {
        thread = { ...thread, body: patch.body }
        return { ...thread }
      },
    }
    const service = new ChatService({ github, config: { repos: [], chatRepo: 'acme/chat' } })
    const out = await service.mergeChannelDoc({ number: 11, proposalCommentId: 101, confirmed: true })
    assert.equal(out.merged, true, `${provider} proposal merged`)
    assert.deepEqual(requested, provider === 'github' ? [3, 2, 1] : [1, 2])
  }
})

await t('older comment pages annotate proposals only after loading the channel document', async () => {
  let getThreadCalls = 0
  const docBody = 'Current'
  const doc = parseChannelDocument(renderChannelDocument({ revision: 1, body: docBody, updatedBy: 'a', updatedAt: AT }))
  const proposal = {
    id: 50,
    author: 'me',
    body: renderDocProposalComment({ op: 'append', replacement: 'next', baseRevision: 1, baseHash: doc.hash }).body,
    createdAt: AT,
    url: 'u',
  }
  const github = {
    async getThread() {
      getThreadCalls++
      return { number: 1, body: renderChannelDocument({ revision: 1, body: docBody, updatedBy: 'a', updatedAt: AT }), labels: ['channel'] }
    },
    async listCommentsPage(_repo, _number, { page }) {
      return page === 1
        ? { comments: [proposal], page: 1, hasEarlier: false }
        : { comments: [{ id: 51, author: 'me', body: 'plain', createdAt: AT, url: 'u2' }], page: 2, hasEarlier: false }
    },
  }
  const service = new ChatService({ github, config: { repos: [] } })
  const withProposal = await service.listOlderComments({ repo: 'acme/chat', number: 1, page: 1 })
  assert.equal(withProposal.comments[0].docProposal.status, 'ready')
  assert.equal(getThreadCalls, 1)
  const ordinary = await service.listOlderComments({ repo: 'acme/chat', number: 1, page: 2 })
  assert.equal(ordinary.comments[0].docProposal, undefined)
  assert.equal(getThreadCalls, 1, 'a page without suggestions costs no thread read')
})

await t('a failed locked operation does not wedge later document writes', async () => {
  const { service, state } = makeService({ body: 'Lock me' })
  const doc = parseChannelDocument(state.thread.body)
  await assert.rejects(() => service.proposeChannelDoc({
    number: 11, op: 'append', replacement: 'x', baseRevision: 2, baseHash: 'bad',
  }), /SHA-256/)
  const out = await service.proposeChannelDoc({
    number: 11, op: 'append', replacement: 'ok', baseRevision: 2, baseHash: doc.hash,
  })
  assert.equal(out.comment.docProposal.status, 'ready')
})

console.log(`channel document: ${passed} passed`)
