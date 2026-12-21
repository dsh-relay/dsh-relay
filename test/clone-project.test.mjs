// Cloning a repo into a brand-new DSH project: the path suggestion, the
// credential handling in the clone URL, origin reset and redaction.
import assert from 'node:assert/strict'
import { authenticatedCloneUrl, cleanCloneUrl, cloneRepo, projectDirName, redactToken, suggestProjectPath } from '../lib/clone-project.js'

let passed = 0
const t = async (name, fn) => { try { await fn(); passed++; console.log('  ok  ', name) } catch (e) { console.error('  FAIL', name, '\n', e); process.exitCode = 1 } }

await t('projectDirName / suggestProjectPath: repo name under the base, -2 on collision', () => {
  assert.equal(projectDirName('dsh-relay/relay'), 'relay')
  assert.equal(projectDirName('gitee:Levinthal/labos'), 'labos')
  const base = '/tmp/rl-base'
  const existing = new Set(['/tmp/rl-base/community'])
  const exists = (p) => existing.has(p)
  assert.equal(suggestProjectPath('dsh-relay/community', { baseDir: base, exists }), '/tmp/rl-base/community-2')
  assert.equal(suggestProjectPath('dsh-relay/new', { baseDir: base, exists }), '/tmp/rl-base/new')
  existing.add('/tmp/rl-base/community-2')
  assert.equal(suggestProjectPath('dsh-relay/community', { baseDir: base, exists }), '/tmp/rl-base/community-3')
})

await t('clone URLs: clean https URLs per provider, credentials only in the clone URL', () => {
  assert.equal(cleanCloneUrl('dsh-relay/relay'), 'https://github.com/dsh-relay/relay.git')
  assert.equal(cleanCloneUrl('gitee:Levinthal/labos'), 'https://gitee.com/Levinthal/labos.git')
  assert.equal(authenticatedCloneUrl('dsh-relay/relay'), 'https://github.com/dsh-relay/relay.git', 'no token → clean URL')
  const gh = authenticatedCloneUrl('dsh-relay/relay', { tokens: { github: 'gho_abc' } })
  assert.equal(gh, 'https://x-access-token:gho_abc@github.com/dsh-relay/relay.git')
  const gt = authenticatedCloneUrl('gitee:Levinthal/labos', { tokens: { gitee: 'gt_abc' }, giteeLogin: 'levin' })
  assert.equal(gt, 'https://levin:gt_abc@gitee.com/Levinthal/labos.git')
  const gt2 = authenticatedCloneUrl('gitee:Levinthal/labos', { tokens: { gitee: 'gt_abc' } })
  assert.equal(gt2, 'https://oauth2:gt_abc@gitee.com/Levinthal/labos.git')
})

await t('redactToken hides raw and URI-encoded forms', () => {
  assert.equal(redactToken("fatal: https://x:tok/en@github.com/o/r", 'tok/en'), 'fatal: https://x:***@github.com/o/r')
  assert.equal(redactToken('nothing here', 'secret'), 'nothing here')
  assert.equal(redactToken('nothing here', ''), 'nothing here')
})

await t('cloneRepo: clones the clean URL with GIT_ASKPASS (token never in argv or .git/config), then resets origin', async () => {
  const calls = []
  let cloneOpts = null
  const runGit = async (args, options) => { calls.push(args); if (args[0] === 'clone') cloneOpts = options }
  const r = await cloneRepo({ repo: 'dsh-relay/relay', target: '/tmp/rl-test-target', tokens: { github: 'gho_abc' }, runGit })
  assert.equal(r.path, '/tmp/rl-test-target')
  assert.equal(r.url, 'https://github.com/dsh-relay/relay.git')
  assert.equal(calls[0][0], 'clone')
  assert.equal(calls[0][1], '--')
  assert.equal(calls[0][2], 'https://github.com/dsh-relay/relay.git')
  assert.equal(calls[0][3], '/tmp/rl-test-target')
  assert.ok(!calls.flat().join(' ').includes('gho_abc'), 'the token never appears in git argv')
  assert.ok(cloneOpts && cloneOpts.env.GIT_ASKPASS, 'credentials are handed to git via GIT_ASKPASS')
  assert.equal(cloneOpts.env.RELAY_GIT_TOKEN, 'gho_abc')
  assert.equal(cloneOpts.env.RELAY_GIT_USER, 'x-access-token')
  assert.deepEqual(calls[1], ['-C', '/tmp/rl-test-target', 'remote', 'set-url', 'origin', 'https://github.com/dsh-relay/relay.git'])
})

await t('cloneRepo: a failed clone says why and never leaks the token', async () => {
  const runGit = async (args) => {
    if (args[0] === 'clone') {
      const e = new Error('git failed')
      e.stderr = "fatal: unable to access 'https://x-access-token:gho_secret@github.com/dsh-relay/relay.git/': Authentication failed"
      throw e
    }
  }
  await assert.rejects(() => cloneRepo({ repo: 'dsh-relay/relay', target: '/tmp/rl-test-target', tokens: { github: 'gho_secret' }, runGit }), (err) => {
    assert.match(err.message, /git clone failed/)
    assert.doesNotMatch(err.message, /gho_secret/)
    assert.match(err.message, /\*\*\*/)
    return true
  })
})

await t('cloneRepo: a failed set-url is reported instead of silently ignored', async () => {
  let n = 0
  const runGit = async () => { n++; if (n === 2) throw new Error('denied') }
  await assert.rejects(() => cloneRepo({ repo: 'acme/x', target: '/tmp/rl-test-target2', runGit }), /resetting the origin remote failed/)
})

console.log(`\nclone-project: ${passed} passed`)
