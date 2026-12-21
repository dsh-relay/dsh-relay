// Private GitHub user-attachments need the account token: the panel proxies
// them through the Host, which follows GitHub's short-lived signed redirect
// without ever forwarding the token to the S3 host.
import assert from 'node:assert/strict'
import { GitHubClient } from '../lib/github.js'

const ATT = 'https://github.com/user-attachments/assets/021d90ac-dd69-445d-895b-60b6cf2f8d81'
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
let calls = []
const client = new GitHubClient({ token: 'secret-token', fetchImpl: async (url, init = {}) => {
  calls.push({ url, init })
  if (url === ATT) return new Response(null, { status: 302, headers: { location: 'https://github-production-user-asset-6210df.s3.amazonaws.com/1/2-asset.png?X-Amz-Signature=abc' } })
  if (url.startsWith('https://github-production-user-asset-6210df.s3.amazonaws.com/')) return new Response(png, { status: 200, headers: { 'content-type': 'image/png' } })
  return new Response('no', { status: 404 })
} })
let out = await client.readUserAttachment(ATT)
assert.deepEqual(out.data, png)
assert.equal(out.contentType, 'image/png')
assert.equal(calls.length, 2)
assert.match(calls[0].init.headers.Authorization, /^Bearer secret-token$/)
assert.equal(calls[0].init.redirect, 'manual')
assert.match(calls[1].url, /\.s3\.amazonaws\.com\//)
assert.equal(calls[1].init.headers.Authorization, undefined, 'never leak the GitHub token to S3')

const before = calls.length
for (const bad of ['http://github.com/user-attachments/assets/x', 'https://evil.example/user-attachments/assets/x', 'https://github.com/other/assets/x', 'not a url']) {
  await assert.rejects(() => client.readUserAttachment(bad), /unsupported GitHub attachment URL|invalid GitHub attachment URL/)
}
assert.equal(calls.length, before, 'bad URLs never reach fetch')

const evil = new GitHubClient({ token: 't', fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/x.png' } }) })
await assert.rejects(() => evil.readUserAttachment(ATT), /unsupported host/)
const html = new GitHubClient({ token: 't', fetchImpl: async () => new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } }) })
await assert.rejects(() => html.readUserAttachment(ATT), /not an image/)
const svg = new GitHubClient({ token: 't', fetchImpl: async () => new Response('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>', { status: 200, headers: { 'content-type': 'image/svg+xml' } }) })
await assert.rejects(() => svg.readUserAttachment(ATT), /not an image/, 'SVG attachments are rejected to avoid same-origin script execution')
const missing = new GitHubClient({ token: 't', fetchImpl: async () => new Response('nope', { status: 404, headers: { 'content-type': 'text/plain' } }) })
await assert.rejects(() => missing.readUserAttachment(ATT), /download failed \(404\)/)
console.log('github attachment proxy: ok')
