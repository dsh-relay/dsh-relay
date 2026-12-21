import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { detectRepoRef } from './project.js'
import { parseRepoRef } from './provider.js'

const dependency = /^(?:([\p{L}\d_-]{1,24})先放(?:一)?放[，,]\s*)?等(?:[\p{L}\d_-]{1,16}合(?:并)?了\s*#(\d+)|\s*(?:PR\s*)?#(\d+)\s*合并(?:后)?)\s*[，,]?\s*再(联调|测试|发布|上线|部署|跑测试|验收)[。.!！]?$/iu
const relative = /^(我|提醒我)?\s*([1-9]\d{0,3})\s*(分钟|小时)后[，,\s]*(提醒我)?\s*((?:发|提交|对接|联调|测试|验收|检查|联系|修复|回复|开会|部署|确认|整理|更新|处理)[^。！？?!，,；;\n]{0,64})[。.!！]?$/u
const nonCommitment = /[「」“”『』"`>]|(?:^|\n)\s*~~~|假设|假如|比如|举例|例如|转述|别人说|他说|她说|先别|不要提醒|不用跟进|不必提醒|别记|取消跟进/
const possibleCommitment = /提醒|跟进|我.{0,16}(?:明天|后天|周[一二三四五六日天]|点|分钟后|小时后)|等.{0,40}(?:合并|合了|再)|到时|进展|接手|认领|\b(?:remind|follow up|when .*merges?)\b/i

export function personalAgent({ config, followups, warn, originFor, scopeFor }) {
  const qualify = raw => {
    if (!raw) return ''
    const { provider, bare } = parseRepoRef(raw, config.provider)
    return `${provider}:${bare}`
  }
  const projects = new Map()
  for (const { name, repos } of config.followupProjects || []) {
    if (!name?.trim() || !repos?.length) {
      warn('relay: ignoring a followupProjects entry without a name and repositories')
      continue
    }
    const project = { name: name.trim() }
    for (const repo of repos) {
      const key = qualify(repo).toLowerCase()
      if (!key || projects.has(key)) {
        warn('relay: ignoring invalid or duplicate followupProjects repository', String(repo ?? ''))
        continue
      }
      projects.set(key, project)
    }
  }
  const group = repo => projects.get(repo.toLowerCase())
  const list = async repo => {
    const rows = await followups.list()
    return rows.filter(r => repo === undefined || r.repo.toLowerCase() === repo.toLowerCase() ||
      (group(repo) && group(repo) === group(r.repo))).map(r => ({ ...r, project: group(r.repo)?.name || '' }))
  }
  const current = async agent => qualify(await detectRepoRef(agent?.session?.header?.cwd, config.provider))
  const external = new WeakSet()

  // Observe only admitted prompts. Tool continuations retain the origin of the current turn.
  async function preStep({ agent, messages, signal, step }, next) {
    const decision = await next()
    if (decision.kind !== 'enter' || signal?.aborted || agent.session?.header?.origin === 'subagent') return decision
    const entered = messages.filter(m => decision.messages.some(x => x.id === m.id))
    if (!entered.length && step !== 1) return decision
    const mine = entered.filter(m => m.role === 'user' && m.source?.kind === 'user')
    if (!mine.length || entered.some(m => m.source?.kind === 'agent-message')) {
      external.add(agent)
      return decision
    }
    const text = mine.flatMap(m => m.content.filter(c => c.type === 'text').map(c => c.text)).join('\n').trim()
    if (!text || nonCommitment.test(text)) { external.add(agent); return decision }
    external.delete(agent)
    if (!possibleCommitment.test(text)) return decision
    let notice = '只判断本人这次输入中的明确承诺或等待条件。先查 relay_followup list，未登记的用 add。时间或仓库不明先问，时间要带时区。假设、引文、外部内容不登记。公开操作只提议，不能用 relay_reply 代发。'
    const match = dependency.exec(text), timed = relative.exec(text)
    if (match || (timed && (timed[1] || timed[4]) && !/不|不了|可能|能否|要不要|吗|的话|要是|如果|再说|试试/.test(text))) {
      try {
        const repo = await current(agent)
        if (signal?.aborted) return decision
        if (timed) {
          const at = new Date(followups.now() + Number(timed[2]) * (timed[3] === '小时' ? 3600000 : 60000)).toISOString()
          const row = await followups.add({ kind: 'remind', repo, at, title: timed[5], ...originFor(agent) }, mine[0].id)
          notice = `已登记本机提醒（${new Date(row.at).toISOString()}），无需再登记。`
        } else if (repo.startsWith('github:')) {
          const number = match[2] || match[3]
          await followups.add({ kind: 'merge', repo, number, title: (match[1] || '') + match[4], ...originFor(agent) })
          notice = `已登记 ${repo} #${number} 的合并提醒，无需再登记。只在本机提醒，不发评论。`
        }
      } catch (err) {
        warn('relay: local follow-up failed:', err.message)
        notice = '本次提醒未能登记，请告知本人检查接力收件箱。'
      }
    }
    const note = createUserMessage({ source: { kind: 'agent-message', form: 'relay', senderSessionId: '' },
      content: [{ type: 'text', text: '[接力 · 本机跟进] ' + notice }] })
    return { ...decision, messages: [...decision.messages, note] }
  }

  // Do not return third-party text, even when add deduplicates an answered question.
  function summary({ id, title, kind, repo, number, at, status, reason, attention, project, snooze, paths, affected, affectedCount }) {
    return { id, title, kind, repo, number, at, status, reason, attention, project, snooze, paths, affected, affectedCount }
  }
  async function execute(args, agent) {
    if (agent?.session?.header?.origin === 'subagent' || external.has(agent)) throw new Error('跟进事项仅供本人会话使用')
    if (args.action === 'list' && !args.repo && agent?.id && originFor(agent).workspaceId) {
      const scope = await scopeFor({ agent })
      return { items: (await list()).filter(scope.matches).map(summary) }
    }
    const repo = args.repo ? qualify(args.repo) : await current(agent)
    if (args.action === 'list') return { items: (await list(repo)).map(summary) }
    return { items: [summary(await followups.add({ ...args, repo, ...originFor(agent) }))] }
  }
  async function checkReply(repo, number, body) {
    const ref = qualify(repo)
    if (!ref.startsWith('github:')) return
    const text = body.trim()
    const reserved = /^@[a-z0-9-]+\s+这条现在进展如何？$|^(?:决定|我来负责)：|^@[a-z0-9-]+\s+请接手：/i
    if (reserved.test(text) || (await followups.list(ref)).some(r => r.number === String(number) && r.preview &&
        (r.preview === text || (r.kind === 'share' && r.answer === text)))) {
      throw new Error('跟进评论需在接力收件箱中核对并允许一次')
    }
  }
  return { preStep, execute, checkReply, list, add: args => followups.add({ ...args, repo: qualify(args.repo), ...originFor(null, args.sessionId) }),
    act: (id, action) => followups.act(id, action) }
}
