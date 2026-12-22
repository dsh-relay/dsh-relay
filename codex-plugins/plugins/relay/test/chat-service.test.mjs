import assert from 'node:assert/strict'
import test from 'node:test'

import { ChatService, parseReplyMarker, stripHiddenCommentMarkers } from '../lib/chat-service.js'

const thread = {
  number: 12,
  title: 'T',
  state: 'open',
  isPull: false,
  author: 'xiaoli',
  updatedAt: 'u',
  createdAt: 'c',
  comments: 1,
  url: 'url',
  body: 'BODY',
  labels: ['channel'],
}

function makeStub() {
  const github = {
    async listThreads() { return [thread] },
    async getThread() { return thread },
    async listComments() { return [] },
  }
  return { github }
}

test('legacy project-document footers and proposal markers never show as channel text', async () => {
  const footer = '<!-- relay-channel-doc:v1:eyJ2ZXJzaW9uIjoxfQ -->'
  const { github } = makeStub()
  github.getThread = async () => ({ ...thread, title: '旧文档频道', labels: ['channel', 'relay-document'], body: '产品说明\n\n' + footer })
  github.listComments = async () => [{ id: 1, author: 'a', createdAt: 'c', url: 'u', body: '旧建议\n\n<!-- relay-doc-proposal:v1:abc -->' }]
  const service = new ChatService({ github, config: { repos: ['acme/pair-mesh'], chatRepo: 'acme/pair-mesh' } })

  const read = await service.getThread({ number: 12 })
  assert.equal(read.thread.body, '产品说明')
  assert.equal(read.comments[0].body, '旧建议')

  github.listThreads = async () => [{ ...thread, body: '产品说明\n\n' + footer }]
  const channels = await service.listChannels()
  assert.equal(channels.channels[0].topic, '产品说明')

  github.getThread = async () => ({ ...thread, body: '普通话题' })
  github.listComments = async () => [{ id: 1, author: 'a', createdAt: 'c', url: 'u', body: '普通评论' }]
  const plain = await service.getThread({ number: 12 })
  assert.equal(plain.thread.body, '普通话题')
  assert.equal(plain.comments[0].body, '普通评论')
})

test('parseReplyMarker strips legacy markers from replies and keeps ordinary comments untouched', () => {
  const reply = parseReplyMarker({
    id: 2,
    author: 'alice',
    createdAt: 'c',
    url: 'u',
    body: '旧答复\n\n<!-- relay-doc-proposal:v2:xyz -->\n\n<!-- dsh-reply-to:90 -->',
  })
  assert.equal(reply.body, '旧答复')
  assert.equal(reply.replyTo, 90)

  const withMention = parseReplyMarker({
    id: 3,
    author: 'alice',
    createdAt: 'c',
    url: 'u',
    body: '@bob 普通答复\n\n<!-- dsh-reply-to:90 -->',
  })
  assert.equal(withMention.body, '普通答复')
  assert.equal(withMention.replyTo, 90)

  const plain = { id: 4, author: 'bob', createdAt: 'c', url: 'u', body: '@alice 普通评论' }
  assert.equal(parseReplyMarker(plain), plain)
})

test('stripHiddenCommentMarkers hides protocol comments outside code only', () => {
  const request = '帮我看下换行。\n\n<!-- relay-request {"id":"r1234567890","kind":"review","from":"alice","to":"mira","at":1} -->'
  assert.equal(stripHiddenCommentMarkers(request), '帮我看下换行。')
  const profile = '做后端。\n<!-- relay-profile {"roles":["后端"],"primary":"后端"} -->'
  assert.equal(stripHiddenCommentMarkers(profile), '做后端。')
  const code = [
    '示例：',
    '',
    '```html',
    '<!-- keep fence -->',
    '```',
    '',
    '行内 `<!-- keep inline -->` 和 `relay-request`。',
    '',
    '<!-- relay-request {"id":"r1234567890","kind":"ask","from":"alice","to":"bob","at":1} -->',
  ].join('\n')
  const visible = stripHiddenCommentMarkers(code)
  assert.match(visible, /<!-- keep fence -->/)
  assert.match(visible, /`<!-- keep inline -->`/)
  assert.equal(/relay-request/.test(visible.replace(/`relay-request`/g, '')), false)
})
