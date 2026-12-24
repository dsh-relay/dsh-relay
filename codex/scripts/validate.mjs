#!/usr/bin/env node

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { sharedModuleProblems } from './shared-modules.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..', '..')
const errors = []
let passed = 0

function check(condition, message) {
  if (condition) passed += 1
  else errors.push(message)
}

function readJSON(file, label) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    errors.push(`${label}: ${error.message}`)
    return null
  }
}

function inside(base, target) {
  const rel = relative(base, target)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function isHttps(value, max = 1024) {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password
  } catch {
    return false
  }
}

function luminance(hex) {
  const value = hex.slice(1)
  const channels = [0, 2, 4].map((index) => Number.parseInt(value.slice(index, index + 2), 16) / 255)
  const linear = channels.map((channel) => channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
}

function contrast(first, second) {
  const [high, low] = [luminance(first), luminance(second)].sort((a, b) => b - a)
  return (high + 0.05) / (low + 0.05)
}

function imageInfo(file) {
  const extension = extname(file).toLowerCase()
  const size = statSync(file).size
  if (!['.png', '.jpg', '.jpeg', '.webp', '.svg'].includes(extension)) return { error: 'unsupported image format' }
  if (size > 5 * 1024 * 1024) return { error: 'image is larger than 5 MiB' }
  if (extension === '.svg') {
    const text = readFileSync(file, 'utf8')
    if (!/<svg[\s>]/i.test(text)) return { error: 'SVG has no <svg> root' }
    const tag = text.match(/<svg\b[^>]*>/i)?.[0] || ''
    const attr = (name) => tag.match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`, 'i'))?.[1]
    const width = Number(attr('width'))
    const height = Number(attr('height'))
    const viewBox = (attr('viewBox') || '').trim().split(/[\s,]+/).map(Number)
    const hasViewBox = viewBox.length === 4 && viewBox.every(Number.isFinite) && viewBox[2] > 0 && viewBox[3] > 0
    const box = hasViewBox ? { width: viewBox[2], height: viewBox[3] } : { width, height }
    if (!Number.isFinite(box.width) || !Number.isFinite(box.height) || box.width <= 0 || box.height <= 0) {
      return { error: 'SVG needs a numeric viewBox or numeric width/height' }
    }
    if (box.width !== box.height) return { error: 'SVG is not square' }
    if (box.width < 48) return { error: 'SVG is smaller than 48×48' }
    return { width: box.width, height: box.height }
  }
  const bytes = readFileSync(file)
  if (extension === '.png') {
    const signature = bytes.subarray(0, 8).toString('hex')
    if (signature !== '89504e470d0a1a0a') return { error: 'PNG signature is invalid' }
    const width = bytes.readUInt32BE(16)
    const height = bytes.readUInt32BE(20)
    if (width !== height) return { error: `PNG is not square (${width}×${height})` }
    if (width < 48) return { error: `PNG is smaller than 48×48 (${width}×${height})` }
    if (width > 4096) return { error: `PNG is larger than 4096×4096 (${width}×${height})` }
    return { width, height }
  }
  return { width: null, height: null }
}

function checkAsset(pluginDir, label, value, { required = true } = {}) {
  if (value === undefined) {
    check(!required, `${label} is missing`)
    return
  }
  check(typeof value === 'string' && value.startsWith('./'), `${label} must start with ./`)
  if (typeof value !== 'string' || !value.startsWith('./')) return
  const file = resolve(pluginDir, value)
  check(inside(pluginDir, file), `${label} must stay inside the plugin: ${value}`)
  if (!inside(pluginDir, file)) return
  check(existsSync(file) && statSync(file).isFile(), `${label} file is missing: ${value}`)
  if (!existsSync(file) || !statSync(file).isFile()) return
  const info = imageInfo(file)
  check(!info.error, `${label} ${value}: ${info.error || ''}`)
}

function checkInterface(iface, pluginDir, label) {
  check(iface && typeof iface === 'object' && !Array.isArray(iface), `${label}: interface must be an object`)
  if (!iface || typeof iface !== 'object') return
  const oneLine = (value, max, field) => {
    check(typeof value === 'string' && value.trim().length > 0 && !/[\r\n]/.test(value) && value.length <= max, `${label}: ${field} must be one line and ≤${max} characters`)
  }
  oneLine(iface.displayName, 30, 'displayName')
  oneLine(iface.shortDescription, 30, 'shortDescription')
  check(typeof iface.longDescription === 'string' && iface.longDescription.trim() && iface.longDescription.length <= 4000, `${label}: longDescription must be ≤4000 characters`)
  oneLine(iface.developerName, 80, 'developerName')
  oneLine(iface.category, 80, 'category')
  check(Array.isArray(iface.capabilities) && iface.capabilities.length <= 20 && iface.capabilities.every((item) => typeof item === 'string' && item.trim() && !/[\r\n]/.test(item) && item.length <= 120), `${label}: capabilities must be ≤20 single-line strings of ≤120 characters`)
  for (const field of ['websiteURL', 'supportURL', 'privacyPolicyURL', 'termsOfServiceURL']) {
    if (iface[field] !== undefined) check(isHttps(iface[field]), `${label}: ${field} must be an HTTPS URL ≤1024 characters`)
  }
  for (const field of ['privacyPolicyURL', 'termsOfServiceURL']) {
    check(iface[field] !== undefined, `${label}: ${field} is required for public submission`)
  }
  const prompts = typeof iface.defaultPrompt === 'string' ? [iface.defaultPrompt] : iface.defaultPrompt
  check(Array.isArray(prompts) && prompts.length >= 1 && prompts.length <= 3, `${label}: defaultPrompt must have 1–3 prompts`)
  if (Array.isArray(prompts)) {
    const normalized = new Set()
    for (const prompt of prompts) {
      check(typeof prompt === 'string' && prompt.trim() && !/[\r\n]/.test(prompt) && prompt.length <= 128 && !/@[A-Za-z0-9_-]/.test(prompt), `${label}: defaultPrompt must be single-line, ≤128 characters, and contain no @mention`)
      if (typeof prompt === 'string') normalized.add(prompt.replace(/\s+/g, ' ').trim())
    }
    check(normalized.size === prompts.length, `${label}: defaultPrompt contains duplicates`)
  }
  if (iface.brandColor !== undefined) {
    check(/^#[0-9a-fA-F]{6}$/.test(iface.brandColor), `${label}: brandColor must be #RRGGBB`)
    if (/^#[0-9a-fA-F]{6}$/.test(iface.brandColor)) check(contrast(iface.brandColor, '#FFFFFF') >= 2, `${label}: brandColor contrast against white must be ≥2:1`)
  }
  if (iface.brandColorDark !== undefined) {
    check(/^#[0-9a-fA-F]{6}$/.test(iface.brandColorDark), `${label}: brandColorDark must be #RRGGBB`)
    if (/^#[0-9a-fA-F]{6}$/.test(iface.brandColorDark)) check(contrast(iface.brandColorDark, '#212121') >= 2, `${label}: brandColorDark contrast against #212121 must be ≥2:1`)
  }
  checkAsset(pluginDir, `${label}: composerIcon`, iface.composerIcon)
  checkAsset(pluginDir, `${label}: logo`, iface.logo)
  if (iface.composerIconDark !== undefined) checkAsset(pluginDir, `${label}: composerIconDark`, iface.composerIconDark)
  if (iface.logoDark !== undefined) checkAsset(pluginDir, `${label}: logoDark`, iface.logoDark)
}

function parseSkill(file, label) {
  const text = readFileSync(file, 'utf8')
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)
  check(Boolean(match), `${label}: SKILL.md needs YAML frontmatter`)
  if (!match) return
  const fields = {}
  let current = ''
  for (const line of match[1].split(/\r?\n/)) {
    const field = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (field) {
      current = field[1]
      fields[current] = field[2].trim()
    } else if (current && /^\s+/.test(line)) {
      fields[current] += ' ' + line.trim()
    }
  }
  check(typeof fields.name === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(fields.name), `${label}: skill name must be lowercase kebab-case`)
  check(typeof fields.description === 'string' && fields.description.length > 0 && fields.description.length <= 1024, `${label}: skill description is required and must be ≤1024 characters`)
}

function checkSkills(pluginDir, openai) {
  const skillsDir = join(pluginDir, 'skills')
  check(existsSync(skillsDir) && statSync(skillsDir).isDirectory(), 'skills/ directory is missing')
  if (!existsSync(skillsDir)) return
  const dirs = readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(skillsDir, entry.name))
  check(dirs.length > 0, 'skills/ must contain at least one skill')
  for (const dir of dirs) {
    const skillFile = join(dir, 'SKILL.md')
    check(existsSync(skillFile), `missing SKILL.md in ${relative(pluginDir, dir)}`)
    if (existsSync(skillFile)) parseSkill(skillFile, relative(pluginDir, skillFile))
  }
  if (openai?.onboardingSkill !== undefined) {
    const value = openai.onboardingSkill
    check(typeof value === 'string' && value.startsWith('./') && value.endsWith('/SKILL.md'), 'onboardingSkill must be a ./ path to a SKILL.md')
    if (typeof value === 'string') {
      const file = resolve(pluginDir, value)
      check(inside(pluginDir, file), 'onboardingSkill must stay inside the plugin')
      check(existsSync(file), `onboardingSkill file is missing: ${value}`)
      if (existsSync(file)) parseSkill(file, value)
    }
  }
}

function checkPortableMcp(pluginDir) {
  const file = join(pluginDir, 'mcp.json')
  check(existsSync(file), 'mcp.json is missing')
  if (!existsSync(file)) return
  const config = readJSON(file, 'mcp.json')
  if (!config) return
  check(Object.keys(config).every((key) => ['$schema', 'mcpServers'].includes(key)), 'mcp.json has unknown fields')
  check(config.$schema === 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json', 'mcp.json must declare the Agent Plugins 1.0.0 MCP schema')
  const servers = config.mcpServers && typeof config.mcpServers === 'object' ? Object.entries(config.mcpServers) : []
  check(servers.length === 1, 'mcp.json should declare exactly one MCP server')
  for (const [name, server] of servers) {
    check(server && server.type === 'stdio', `mcp.json server ${name}: type must be stdio`)
    check(server && typeof server.command === 'string' && server.command.length > 0 && (/^[A-Za-z0-9._-]+$/.test(server.command) || server.command.startsWith('./')), `mcp.json server ${name}: command must be a bare executable or ./ path`)
    check(server && Array.isArray(server.args) && server.args.every((arg) => typeof arg === 'string'), `mcp.json server ${name}: args must be an array of strings`)
    check(server && typeof server.cwd === 'string' && /^(?:\.\/|\$\{PLUGIN_ROOT\}(?:\/|$)|\$\{PLUGIN_DATA\}(?:\/|$))/.test(server.cwd), `mcp.json server ${name}: cwd must be ./, \${PLUGIN_ROOT}, or \${PLUGIN_DATA}`)
    const allowed = ['type', 'command', 'args', 'env', 'cwd']
    check(server && Object.keys(server).every((key) => allowed.includes(key)), `mcp.json server ${name}: unsupported fields`)
    const script = server?.args?.find?.((arg) => arg.includes('${PLUGIN_ROOT}'))
    if (typeof script === 'string') {
      const target = resolve(script.replaceAll('${PLUGIN_ROOT}', pluginDir))
      check(inside(pluginDir, target) && existsSync(target), `mcp.json server ${name}: script not found: ${script}`)
    }
  }
}

function checkPlugin(name, pluginDir) {
  const portableFile = join(pluginDir, 'plugin.json')
  check(existsSync(portableFile), `${name}: plugin.json is missing`)
  const portable = existsSync(portableFile) ? readJSON(portableFile, `${name}/plugin.json`) : null
  if (!portable) return
  const allowed = ['$schema', 'name', 'version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords', 'extensions']
  check(Object.keys(portable).every((key) => allowed.includes(key)), `${name}: plugin.json has unknown top-level fields`)
  check(portable.$schema === 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', `${name}: plugin.json must declare the Agent Plugins 1.0.0 schema`)
  check(typeof portable.name === 'string' && /^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(portable.name), `${name}: plugin.json name is invalid`)
  check(portable.name === name, `${name}: plugin.json name must match the marketplace entry`)
  check(typeof portable.name === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(portable.name) && portable.name.length <= 64, `${name}: name does not meet the submission rule`)
  check(typeof portable.version === 'string' && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(portable.version), `${name}: version must be semantic versioning`)
  check(typeof portable.description === 'string' && portable.description.trim() && portable.description.length <= 1024, `${name}: description must be non-empty and ≤1024 characters`)
  check(portable.author && typeof portable.author.name === 'string' && portable.author.name.trim() && portable.author.name.length <= 120, `${name}: author.name is required and ≤120 characters`)
  if (portable.author?.url !== undefined) check(isHttps(portable.author.url, 2048), `${name}: author.url must be HTTPS`)
  if (portable.homepage !== undefined) check(isHttps(portable.homepage, 2048), `${name}: homepage must be HTTPS`)
  check(portable.repository === undefined || typeof portable.repository === 'string', `${name}: repository must be a string`)
  check(portable.license === undefined || typeof portable.license === 'string', `${name}: license must be a string`)
  check(portable.keywords === undefined || (Array.isArray(portable.keywords) && portable.keywords.length <= 25 && portable.keywords.every((word) => typeof word === 'string' && word.trim())), `${name}: keywords must be ≤25 non-empty strings`)
  const openai = portable.extensions?.['com.openai']
  check(openai && typeof openai === 'object' && !Array.isArray(openai), `${name}: extensions.com.openai is required`)
  if (!openai) return
  checkInterface(openai.interface, pluginDir, `${name} portable`)
  checkSkills(pluginDir, openai)
  checkPortableMcp(pluginDir)

  check(!existsSync(join(pluginDir, 'hooks')), `${name}: public submission package should not contain hooks/`)
  check(!existsSync(join(pluginDir, '.app.json')), `${name}: public submission package should not contain .app.json`)

  const compatFile = join(pluginDir, '.codex-plugin', 'plugin.json')
  check(existsSync(compatFile), `${name}: .codex-plugin/plugin.json is missing`)
  const compat = existsSync(compatFile) ? readJSON(compatFile, `${name}/.codex-plugin/plugin.json`) : null
  if (compat) {
    check(compat.name === portable.name, `${name}: compatibility manifest name differs`)
    check(compat.version === portable.version, `${name}: compatibility manifest version differs`)
    check(typeof compat.skills === 'string' && compat.skills.startsWith('./') && existsSync(resolve(pluginDir, compat.skills)), `${name}: compatibility skills path is invalid`)
    check(typeof compat.mcpServers === 'string' && compat.mcpServers.startsWith('./') && existsSync(resolve(pluginDir, compat.mcpServers)), `${name}: compatibility mcpServers path is invalid`)
    checkInterface(compat.interface, pluginDir, `${name} compatibility`)
    const keys = ['displayName', 'shortDescription', 'longDescription', 'developerName', 'category', 'capabilities', 'websiteURL', 'supportURL', 'privacyPolicyURL', 'termsOfServiceURL', 'defaultPrompt', 'brandColor', 'brandColorDark', 'composerIcon', 'logo']
    for (const key of keys) {
      if (JSON.stringify(openai.interface?.[key]) !== JSON.stringify(compat.interface?.[key])) {
        errors.push(`${name}: interface.${key} differs between plugin.json and .codex-plugin/plugin.json`)
      }
    }
    if (openai.onboardingSkill !== undefined) {
      check(compat.extensions?.['com.openai']?.onboardingSkill === openai.onboardingSkill, `${name}: onboardingSkill differs between manifests`)
    }
  }
  const legacyMcpFile = join(pluginDir, '.mcp.json')
  check(existsSync(legacyMcpFile), `${name}: .mcp.json is missing`)
  if (existsSync(legacyMcpFile)) {
    const legacy = readJSON(legacyMcpFile, `${name}/.mcp.json`)
    const relay = legacy?.mcpServers?.relay
    check(Boolean(relay && typeof relay.command === 'string' && Array.isArray(relay.args)), `${name}: .mcp.json must define mcpServers.relay`)
    if (relay?.args?.[0]) {
      const target = resolve(pluginDir, relay.args[0])
      check(inside(pluginDir, target) && existsSync(target), `${name}: .mcp.json script not found: ${relay.args[0]}`)
    }
  }
}

async function inspectMcp(pluginDir, version) {
  const temporary = await mkdtemp(join(tmpdir(), 'relay-validate-'))
  await writeFile(join(temporary, 'notifications.json'), JSON.stringify({
    version: 1,
    prefs: { enabled: false, quiet: false, start: '22:00', end: '08:00' },
    seen: [],
  }))
  const env = {
    PATH: process.env.PATH, HOME: temporary, DSH_HOME: join(temporary, '.dsh'),
    CODEX_RELAY_CONFIG: join(temporary, 'config.json'), CODEX_RELAY_NO_GH: '1',
  }
  const child = spawn(process.execPath, [join(pluginDir, 'mcp', 'server.mjs')], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const lines = readline.createInterface({ input: child.stdout })
  const pending = new Map()
  lines.on('line', (line) => {
    let message
    try { message = JSON.parse(line) } catch { return }
    const entry = pending.get(message.id)
    if (entry) {
      pending.delete(message.id)
      entry.resolve(message)
    }
  })
  let nextId = 0
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    nextId += 1
    const id = nextId
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`timeout waiting for ${method}${stderr ? `: ${stderr.trim()}` : ''}`))
    }, 8000)
    pending.set(id, {
      resolve: (message) => {
        clearTimeout(timer)
        if (message.error) reject(new Error(`${method}: ${message.error.message}`))
        else resolve(message.result)
      },
    })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  try {
    const initialized = await request('initialize', { protocolVersion: '2025-03-26' })
    check(initialized?.serverInfo?.name === 'relay', 'MCP serverInfo.name must be relay')
    check(initialized?.serverInfo?.title === '接力 Relay', 'MCP serverInfo.title must be 接力 Relay')
    check(initialized?.serverInfo?.icons?.[0]?.src?.startsWith('data:image/svg+xml'), 'MCP serverInfo must include the Relay SVG icon')
    check(initialized?.serverInfo?.version === version, 'MCP serverInfo.version must match plugin.json')

    const listed = await request('tools/list')
    const tools = listed?.tools || []
    check(tools.length === 22, `expected 22 MCP tools, found ${tools.length}`)
    check(new Set(tools.map((tool) => tool.name)).size === tools.length, 'MCP tool names must be unique')
    for (const tool of tools) {
      for (const key of ['readOnlyHint', 'destructiveHint', 'openWorldHint']) {
        const value = tool.annotations?.[key]
        if (typeof value !== 'boolean') errors.push(`MCP tool ${tool.name} is missing annotations.${key}`)
        else passed += 1
      }
    }
    const byName = new Map(tools.map((tool) => [tool.name, tool]))
    const panel = byName.get('relay_panel')
    check(panel?._meta?.ui?.resourceUri === 'ui://relay/panel.html', 'relay_panel must link ui://relay/panel.html')
    check(panel?.title === '接力 Relay', 'relay_panel title must be 接力 Relay')
    check(panel?.icons?.[0]?.src?.startsWith('data:image/svg+xml'), 'relay_panel must include the Relay SVG icon')
    const panelEntrypoints = panel?._meta?.['openai/ui']?.entrypoints
    check(Array.isArray(panelEntrypoints) && panelEntrypoints.length === 1 && panelEntrypoints[0]?.type === 'thread', 'relay_panel must register one thread side-panel entrypoint')
    check(panel?._meta?.['openai/iconStyle'] === 'color', 'relay_panel must request a color icon')
    const inboxPanel = byName.get('relay_inbox_panel')
    check(inboxPanel?._meta?.ui?.resourceUri === 'ui://relay/inbox.html', 'relay_inbox_panel must link ui://relay/inbox.html')
    check(inboxPanel?.title === '接力收件箱', 'relay_inbox_panel title must be 接力收件箱')
    check(inboxPanel?.icons?.[0]?.src?.startsWith('data:image/svg+xml'), 'relay_inbox_panel must include the Relay SVG icon')
    const inboxEntrypoints = inboxPanel?._meta?.['openai/ui']?.entrypoints
    check(Array.isArray(inboxEntrypoints) && inboxEntrypoints.length === 2 && inboxEntrypoints.some((item) => item?.type === 'thread') && inboxEntrypoints.some((item) => item?.type === 'global'), 'relay_inbox_panel must register thread and global entrypoints')
    check(inboxPanel?._meta?.['openai/iconStyle'] === 'color', 'relay_inbox_panel must request a color icon')
    check(inboxPanel?._meta?.['openai/outputTemplate'] === 'ui://relay/inbox.html', 'relay_inbox_panel must use the inbox output template')
    check(byName.get('relay_list')?.annotations?.readOnlyHint === true, 'relay_list must be readOnlyHint: true')
    check(byName.get('relay_reply')?.annotations?.readOnlyHint === false, 'relay_reply must be readOnlyHint: false')
    check(!byName.has('relay_document') && !byName.has('relay_conventions'), 'removed document and conventions tools must not return')
    check(byName.get('relay_pull')?.annotations?.destructiveHint === true, 'relay_pull must be destructiveHint: true')
    check(byName.get('relay_memory_read')?.annotations?.openWorldHint === false, 'relay_memory_read must be openWorldHint: false')

    const resources = await request('resources/list')
    check(resources?.resources?.length === 2, `expected 2 MCP App resources, found ${resources?.resources?.length ?? 0}`)
    const resource = resources?.resources?.find((item) => item.uri === 'ui://relay/panel.html')
    check(resource?.uri === 'ui://relay/panel.html', 'MCP App resource URI must be ui://relay/panel.html')
    check(resource?.mimeType === 'text/html;profile=mcp-app', 'MCP App resource MIME type is wrong')
    check(resource?._meta?.['openai/ui']?.preferredDisplayMode === 'fullscreen', 'MCP App resource must prefer fullscreen')
    const inboxListed = resources?.resources?.find((item) => item.uri === 'ui://relay/inbox.html')
    check(inboxListed?.uri === 'ui://relay/inbox.html', 'inbox MCP App resource URI must be ui://relay/inbox.html')
    check(inboxListed?.title === '接力收件箱', 'inbox MCP App resource title must be 接力收件箱')
    check(inboxListed?._meta?.['openai/ui']?.preferredDisplayMode === 'fullscreen', 'inbox MCP App resource must prefer fullscreen so the global entry can open its page')

    const read = await request('resources/read', { uri: 'ui://relay/panel.html' })
    const html = read?.contents?.[0]?.text || ''
    check(html.includes('Quiet Rail') && html.includes('rl-sidebar-brandline'), 'panel HTML is missing the Quiet Rail stylesheet or layout')
    check(html.includes('window.relayMcp') && html.includes('relay-shell'), 'panel HTML is missing the MCP Apps bridge')
    check(!html.includes('/*__RELAY_PANEL_CSS__*/') && !html.includes('/*__RELAY_PANEL_JS__*/'), 'panel HTML still has unreplaced template placeholders')
    const inboxRead = await request('resources/read', { uri: 'ui://relay/inbox.html' })
    const inboxHtml = inboxRead?.contents?.[0]?.text || ''
    check(inboxHtml.includes('window.__RELAY_PANEL_CONFIG__') && inboxHtml.includes('"defaultView":"inbox"'), 'inbox HTML must default to the inbox view')
    check(inboxHtml.includes('"initialTool":"relay_inbox_panel"') && inboxHtml.includes('"autoPollSeconds":20'), 'inbox HTML must load relay_inbox_panel and poll while open')
    check(inboxHtml.includes('window.relayMcp') && inboxHtml.includes('relay-shell'), 'inbox HTML is missing the MCP Apps bridge')
    check(!inboxHtml.includes('/*__RELAY_PANEL_CSS__*/') && !inboxHtml.includes('/*__RELAY_PANEL_JS__*/'), 'inbox HTML still has unreplaced template placeholders')

    const inboxCall = await request('tools/call', { name: 'relay_inbox_panel', arguments: {} })
    check(inboxCall?._meta?.['openai/outputTemplate'] === 'ui://relay/inbox.html', 'relay_inbox_panel call must return the inbox output template')
    const inboxData = inboxCall?.structuredContent
    check(Boolean(inboxData && Array.isArray(inboxData.inbox) && Array.isArray(inboxData.followups) && Array.isArray(inboxData.tasks)), 'relay_inbox_panel must return inbox, followups and tasks arrays')
    check(typeof inboxData?.polledAt === 'string', 'relay_inbox_panel must report polledAt')

    const status = await request('tools/call', { name: 'relay_setup', arguments: { action: 'status' } })
    const text = status?.content?.[0]?.text || ''
    let parsed = null
    try { parsed = JSON.parse(text) } catch { /* reported below */ }
    check(Boolean(parsed && parsed.configPath && parsed.credentialSources), 'relay_setup status did not return the expected status object')
    check(!/"(?:token|giteeToken)"\s*:\s*"[^"]+/.test(text), 'relay_setup status exposed a token value')
  } catch (error) {
    errors.push(`MCP server check failed: ${error.message}`)
  } finally {
    lines.close()
    child.stdin.end()
    child.kill()
    await rm(temporary, { recursive: true, force: true })
  }
}

function checkZip(file) {
  const result = spawnSync('unzip', ['-Z1', file], { encoding: 'utf8' })
  if (result.error || result.status !== 0) {
    errors.push(`zip check failed: ${(result.error?.message || result.stderr || 'unzip failed').trim()}`)
    return
  }
  const entries = result.stdout.split(/\r?\n/).filter(Boolean)
  check(entries.length > 0 && entries.length <= 5000, 'zip entry count must be 1–5000')
  for (const entry of entries) {
    check(!entry.startsWith('/') && !entry.includes('\\') && !entry.split('/').includes('..') && entry.split('/').length <= 20, `zip entry path is not allowed: ${entry}`)
  }
  const manifests = entries.filter((entry) => /^(?:[^/.][^/]*\/)?plugin\.json$/.test(entry))
  check(manifests.length === 1, `zip must contain exactly one plugin root, found ${manifests.length} manifests`)
  if (manifests.length !== 1) return
  const prefix = manifests[0].replace(/plugin\.json$/, '')
  check(entries.every((entry) => entry.startsWith(prefix)), 'zip has sibling files outside the single top-level plugin folder')
  for (const required of ['plugin.json', 'mcp.json', '.codex-plugin/plugin.json', '.mcp.json', 'skills']) {
    check(entries.some((entry) => entry === `${prefix}${required}` || entry.startsWith(`${prefix}${required}/`)), `zip is missing ${prefix}${required}`)
  }
}

async function main() {
  const marketFile = join(root, '.agents', 'plugins', 'marketplace.json')
  check(existsSync(marketFile), 'marketplace.json is missing')
  const market = existsSync(marketFile) ? readJSON(marketFile, 'marketplace.json') : null
  if (!market) return
  check(typeof market.name === 'string' && market.name.trim(), 'marketplace name is required')
  check(Array.isArray(market.plugins) && market.plugins.length > 0, 'marketplace plugins must be a non-empty array')
  const copilot = readJSON(join(root, '.github', 'plugin', 'marketplace.json'), 'Copilot marketplace')
  check(copilot?.name === market.name, 'Copilot marketplace name must match the install instructions')
  const copilotRelay = copilot?.plugins?.find((entry) => entry.name === 'relay')
  check(Boolean(copilotRelay), 'Copilot marketplace must list relay')
  for (const entry of market.plugins || []) {
    check(typeof entry.name === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(entry.name), `marketplace entry name is invalid: ${entry.name}`)
    check(entry.source?.source === 'local', `${entry.name}: marketplace entry must use a local source`)
    check(typeof entry.source?.path === 'string' && entry.source.path.startsWith('./'), `${entry.name}: source.path must start with ./`)
    check(['AVAILABLE', 'INSTALLED_BY_DEFAULT', 'NOT_AVAILABLE'].includes(entry.policy?.installation), `${entry.name}: policy.installation is invalid`)
    check(typeof entry.policy?.authentication === 'string' && entry.policy.authentication.length > 0, `${entry.name}: policy.authentication is required`)
    check(typeof entry.category === 'string' && entry.category.length > 0, `${entry.name}: category is required`)
    if (typeof entry.source?.path !== 'string') continue
    const pluginDir = resolve(root, entry.source.path)
    check(inside(root, pluginDir) && existsSync(pluginDir) && statSync(pluginDir).isDirectory(), `${entry.name}: plugin directory is missing: ${entry.source.path}`)
    if (!existsSync(pluginDir)) continue
    checkPlugin(entry.name, pluginDir)
    const manifest = existsSync(join(pluginDir, 'plugin.json')) ? readJSON(join(pluginDir, 'plugin.json'), `${entry.name}/plugin.json`) : null
    if (entry.name === 'relay' && copilotRelay && manifest) {
      check(copilotRelay.source === entry.source.path, 'Copilot and Codex must use the same plugin directory')
      for (const field of ['version', 'repository', 'license', 'description']) {
        check(copilotRelay[field] === manifest[field], `Copilot marketplace ${field} differs from plugin.json`)
      }
    }
    if (manifest) await inspectMcp(pluginDir, manifest.version)
  }
  // The plugin ships copies of the shared modules; they must match lib/.
  for (const problem of sharedModuleProblems(root)) check(false, problem)
  const zipFlag = process.argv.indexOf('--zip')
  if (zipFlag >= 0 && process.argv[zipFlag + 1]) checkZip(resolve(process.cwd(), process.argv[zipFlag + 1]))

  if (errors.length) {
    console.error(`FAILED (${errors.length} errors, ${passed} checks passed)`)
    for (const error of errors) console.error(`- ${error}`)
    process.exitCode = 1
  } else {
    console.log(`OK (${passed} checks passed)`)
  }
}

await main()
