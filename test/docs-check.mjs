// Documentation, packaging and helper-script consistency checks.
// Runs without network or a real token; keeps public docs aligned with the
// registered tools/commands, the Config schema and the files published to npm.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
let passed = 0
const ok = (name) => { passed++; console.log('  ok  ', name) }
const read = (path) => readFileSync(join(root, path), 'utf8')

// 1. The npm package name is @dsh-relay/relay everywhere in public docs.
const publicFiles = [
  'README.md', 'AGENTS.md', 'CONTRIBUTING.md', 'CONTRIBUTORS.md', 'CHANGELOG.md',
  'llms.txt', 'package.json', 'cordis.patch.yml',
  'docs/DETAIL.md', 'docs/DEV.md', 'docs/ONBOARDING.md', 'docs/OBJECT-MODEL.md',
  'skills/relay/SKILL.md', 'skills/gitee-issue/SKILL.md', 'skills/github-issue/SKILL.md',
]
for (const file of publicFiles) {
  assert.ok(existsSync(join(root, file)), `missing public file ${file}`)
  assert.ok(!read(file).includes('@local/dsh-relay'), `${file} still uses the old package name @local/dsh-relay`)
}
ok('public docs use @dsh-relay/relay, not @local/dsh-relay')

// 2. Relative Markdown links in the newcomer/developer docs resolve.
const linkCheckFiles = [
  'README.md', 'CONTRIBUTING.md', 'docs/ONBOARDING.md', 'docs/DEV.md', 'docs/DETAIL.md',
  'docs/OBJECT-MODEL.md', 'docs/COMMUNITY.md', 'skills/relay/SKILL.md',
  'skills/gitee-issue/SKILL.md', 'skills/github-issue/SKILL.md',
]
for (const file of linkCheckFiles) {
  const text = read(file)
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`]*`/g, '')
  for (const match of text.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const target = match[1]
    if (/^(?:https?:|mailto:|#)/i.test(target)) continue
    const clean = target.split('#')[0]
    if (!clean) continue
    const resolved = resolve(dirname(join(root, file)), clean)
    assert.ok(existsSync(resolved), `${file}: broken relative link ${target}`)
  }
}
ok('relative links in public docs resolve')

// 3. Tool and command tables match the registered names in index.js.
const indexSource = read('index.js')
const toolNames = [...new Set([...indexSource.matchAll(/name:\s*'(relay_[a-z_]+)'/g)].map((m) => m[1]))].sort()
const commandNames = [...new Set([...indexSource.matchAll(/scope\.commands\.register\(\{\s*name:\s*'([^']+)'/g)].map((m) => m[1]))].sort()
assert.equal(toolNames.length, 13, `expected 13 relay tools, found ${toolNames.length}: ${toolNames.join(', ')}`)
assert.equal(commandNames.length, 7, `expected 7 relay commands, found ${commandNames.length}: ${commandNames.join(', ')}`)
for (const doc of ['README.md', 'docs/DETAIL.md', 'skills/relay/SKILL.md']) {
  const text = read(doc)
  for (const tool of toolNames) assert.ok(text.includes(tool), `${doc} is missing tool ${tool}`)
  for (const command of commandNames) assert.ok(text.includes('/' + command), `${doc} is missing command /${command}`)
}
for (const endpoint of ['/api/relay/update', '/api/relay/update/apply']) {
  assert.ok(read('docs/DETAIL.md').includes(endpoint), `docs/DETAIL.md is missing ${endpoint}`)
}
assert.ok(read('README.md').includes('/agent'), 'README.md should document /agent as the current Agent directive')
ok('tool table (13), command table (7) and update endpoints are documented')

// 4. Every Config schema key (plus the runtime-read fields) appears in both
//    the README and DETAIL configuration examples.
const configStart = indexSource.indexOf('export const Config = Schema.object({')
const configEnd = indexSource.indexOf('\n})\n\nconst jsonOut', configStart)
assert.ok(configStart >= 0 && configEnd > configStart, 'could not locate Config schema in index.js')
const schemaKeys = [...indexSource.slice(configStart, configEnd).matchAll(/^ {2}([A-Za-z][A-Za-z0-9]*):/gm)].map((m) => m[1])
const runtimeKeys = ['readOnlyMaxSteps', 'workspaceScanDepth', 'dependencyWatchMinutes']
const configKeys = [...new Set([...schemaKeys, ...runtimeKeys])]
assert.equal(schemaKeys.length, 23, `expected 23 schema keys, found ${schemaKeys.length}`)
const yamlBlock = (path, heading) => {
  const start = read(path).indexOf(heading)
  assert.ok(start >= 0, `${path} is missing ${heading}`)
  const fence = read(path).slice(start)
  const m = /```yaml\n([\s\S]*?)```/.exec(fence)
  assert.ok(m, `${path} has no yaml block after ${heading}`)
  return m[1]
}
const readmeConfig = yamlBlock('README.md', '## 配置')
const detailConfig = yamlBlock('docs/DETAIL.md', '## 配置')
for (const key of configKeys) {
  assert.ok(new RegExp(`^\\s*${key}:`, 'm').test(readmeConfig), `README config example is missing ${key}`)
  assert.ok(new RegExp(`^\\s*${key}:`, 'm').test(detailConfig), `DETAIL config example is missing ${key}`)
}
ok(`config documentation covers all ${configKeys.length} fields`)

// 5. Comment pagination and platform/install docs are not stale.
const detail = read('docs/DETAIL.md')
assert.ok(!detail.includes('旧的看不到'), 'DETAIL.md still says older comments cannot be seen')
assert.ok(detail.includes('加载更早'), 'DETAIL.md should describe loading earlier comment pages')
const readme = read('README.md')
for (const osName of ['macOS', 'Windows', 'Linux']) assert.ok(readme.includes(osName), `README platform FAQ is missing ${osName}`)
assert.ok(readme.includes('`@你的账号 /agent`'), 'README should document @账号 /agent as the current wake syntax')
const onboarding = read('docs/ONBOARDING.md')
assert.ok(onboarding.includes('Plugins → Add plugin') || onboarding.includes('Add plugin'), 'ONBOARDING should explain installing the plugin')
assert.ok(onboarding.includes('dsh-relay/community'), 'ONBOARDING should explain adding the community repo')
ok('pagination, platforms, Agent directive and onboarding prerequisites are documented')

// 6. npm package files include public docs and exclude internal docs.
const pkg = JSON.parse(read('package.json'))
const files = new Set(pkg.files ?? [])
for (const required of ['llms.txt', 'AGENTS.md', 'CONTRIBUTING.md', 'CONTRIBUTORS.md', 'CHANGELOG.md', 'docs/*.md', 'docs/logo']) {
  assert.ok(files.has(required), `package.json files is missing ${required}`)
}
for (const internal of ['docs', 'docs/superpowers', 'docs/preview', 'docs/issues']) {
  assert.ok(!files.has(internal), `package.json files should not publish internal dir ${internal}`)
}
ok('package.json files publishes public docs and excludes internal docs')

// 7. scripts/gitee-issue.mjs sends the token in the GET query (not only POST forms)
//    and reads GITEE_TOKEN from the DSH credential store under DSH_HOME.
const script = await import('../scripts/gitee-issue.mjs')
const savedEnv = { GITEE_TOKEN: process.env.GITEE_TOKEN, DSH_HOME: process.env.DSH_HOME }
const savedFetch = globalThis.fetch
try {
  process.env.GITEE_TOKEN = 'test-token-123'
  delete process.env.DSH_HOME
  let captured
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), init }
    return { ok: true, status: 200, text: async () => JSON.stringify({ number: 'I1' }) }
  }
  const data = await script.call('GET', '/repos/acme/proj/issues/I1')
  assert.equal(data.number, 'I1')
  assert.equal(captured.init.method, 'GET')
  assert.equal(captured.init.body, undefined)
  const getUrl = new URL(captured.url)
  assert.equal(getUrl.searchParams.get('access_token'), 'test-token-123')
  await script.call('POST', '/repos/acme/proj/issues', { repo: 'proj', title: 't' })
  const postUrl = new URL(captured.url)
  assert.equal(postUrl.searchParams.get('access_token'), null)
  assert.equal(captured.init.method, 'POST')
  assert.ok(String(captured.init.body).includes('access_token=test-token-123'))

  const home = mkdtempSync(join(tmpdir(), 'relay-docs-check-'))
  try {
    writeFileSync(join(home, '.credentials.yaml'), "version: 1\nrefs:\n  GITEE_TOKEN: 'from-credentials'\n")
    delete process.env.GITEE_TOKEN
    process.env.DSH_HOME = home
    assert.equal(script.token(), 'from-credentials')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
} finally {
  globalThis.fetch = savedFetch
  if (savedEnv.GITEE_TOKEN === undefined) delete process.env.GITEE_TOKEN
  else process.env.GITEE_TOKEN = savedEnv.GITEE_TOKEN
  if (savedEnv.DSH_HOME === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = savedEnv.DSH_HOME
}
ok('scripts/gitee-issue.mjs sends GET tokens in the query and honours DSH_HOME credentials')

// 8. Discovery metadata names one repository, one package and the same Codex
//    manifest everywhere. The last rename left package.json on the old slug
//    until a release went out.
const canonical = 'https://github.com/dsh-relay/relay'
assert.equal(pkg.homepage, `${canonical}#readme`, 'package.json homepage')
assert.equal(pkg.repository?.url, 'git+https://github.com/dsh-relay/relay.git', 'package.json repository.url')
const discoveryFiles = [
  'README.md', 'llms.txt', 'package.json', 'AGENTS.md',
  'plugins/relay/README.md', 'plugins/relay/plugin.json', 'plugins/relay/.codex-plugin/plugin.json',
  '.agents/plugins/marketplace.json', 'codex/README.md', 'codex/SUBMISSION.md', 'codex/PRIVACY.md', 'codex/TERMS.md',
]
for (const file of discoveryFiles) {
  assert.ok(!read(file).includes('dsh-relay/dsh-relay'), `${file} still names the old repository dsh-relay/dsh-relay`)
}
for (const file of ['README.md', 'llms.txt', 'package.json', 'plugins/relay/README.md']) {
  assert.ok(read(file).includes(pkg.name), `${file} does not name the npm package ${pkg.name}`)
}
assert.ok(read('llms.txt').includes(`Canonical URL: ${canonical}`), 'llms.txt canonical URL')
const portable = JSON.parse(read('plugins/relay/plugin.json'))
const legacy = JSON.parse(read('plugins/relay/.codex-plugin/plugin.json'))
assert.deepEqual(legacy.keywords, portable.keywords, 'the legacy Codex manifest has different keywords')
assert.equal(legacy.description, portable.description, 'the legacy Codex manifest has a different description')
ok('public metadata names one repository, one package and the same Codex manifest')

console.log(`docs check: ${passed} passed`)
