/**
 * Permission by behaviour, not by channel.
 *
 * A public comment never grants this machine's Agent more than its policy
 * allows. The table is the product's default (design §6); a user can allow a
 * behaviour for a bounded time, but a deny is never widened by a request.
 *
 *   allow — the Agent may do it when it is asked, without the human
 *   ask   — only after the human says yes on this machine
 *   deny  — never, whatever the comment says
 */

export const DEFAULT_POLICIES = Object.freeze({
  'read.public': 'allow',   // published docs, project conventions, pushed code
  'read.task': 'allow',     // shared task progress
  'read.local': 'ask',      // uncommitted local code
  'read.private': 'deny',   // private sessions, local memory, local files
  'task.accept': 'ask',     // accepting a new task
  'code.modify': 'ask',     // editing files, running commands
  'code.publish': 'ask',    // committing, merging, posting a public comment
})

export const BEHAVIOUR_LABELS = Object.freeze({
  'read.public': '读取已公开的接口文档、项目约定和已推送代码',
  'read.task': '查询共享任务进度',
  'read.local': '查看未提交的本地代码',
  'read.private': '查看私人会话、本机记忆和本地文件',
  'task.accept': '接受新任务',
  'code.modify': '修改文件、执行命令',
  'code.publish': '提交代码、合并 PR、发布公开评论',
})

const LEVELS = new Set(['allow', 'ask', 'deny'])

/** Which behaviour an Agent Request kind needs before an Agent may act on it. */
export function behaviourForRequest(kind) {
  switch (kind) {
    case 'ask':
    case 'review':
    case 'assist':
      return 'read.public'
    case 'handoff':
    case 'delegate':
      return 'task.accept'
    case 'notify':
      return 'read.task'
    default:
      return 'read.private'
  }
}

export class Permissions {
  #policies
  #grants = new Map() // behaviour -> expiresAt (ms) or Infinity

  constructor({ policies = {}, now = Date.now } = {}) {
    this.now = now
    this.#policies = { ...DEFAULT_POLICIES }
    for (const [k, v] of Object.entries(policies)) {
      if (k in DEFAULT_POLICIES && LEVELS.has(v)) this.#policies[k] = v
    }
  }

  /** The effective level for one behaviour right now. */
  decide(behaviour) {
    const base = this.#policies[behaviour]
    if (!base) return 'deny'
    const grant = this.#grants.get(behaviour)
    if (grant !== undefined && grant > this.now()) return base === 'deny' ? 'deny' : 'allow'
    if (grant !== undefined) this.#grants.delete(behaviour)
    return base
  }

  /** Human grants one behaviour; `ttlMs` omitted = until restart. Denies are not writable. */
  grant(behaviour, { ttlMs } = {}) {
    if (!(behaviour in DEFAULT_POLICIES)) throw new Error('unknown behaviour: ' + behaviour)
    if (this.#policies[behaviour] === 'deny') throw new Error('denied behaviour cannot be granted')
    const expires = Number.isFinite(ttlMs) && ttlMs > 0 ? this.now() + ttlMs : Infinity
    this.#grants.set(behaviour, expires)
    return { behaviour, level: 'allow', expiresAt: Number.isFinite(expires) ? expires : null }
  }

  revoke(behaviour) {
    return this.#grants.delete(behaviour)
  }

  /** Everything the UI/Agent needs to explain a decision. */
  snapshot() {
    const out = []
    for (const k of Object.keys(DEFAULT_POLICIES)) {
      const level = this.decide(k)
      const expiry = this.#grants.get(k)
      out.push({ behaviour: k, label: BEHAVIOUR_LABELS[k], level, grantedUntil: Number.isFinite(expiry) ? expiry : null })
    }
    return out
  }
}

/** Can an incoming request of this kind be answered without asking the human? */
export function canAutoAnswer(permissions, kind) {
  return permissions.decide(behaviourForRequest(kind)) === 'allow'
}


// ---- tool classification for the hard gate -----------------------------------

const PUBLIC_READ_TOOLS = new Set([
  'web_search', 'web_fetch', 'relay_list', 'ask_user_question', 'list_subagent_models',
  'peer_list', 'peer_whoami', 'skill', 'present',
])
const LOCAL_READ_TOOLS = new Set([
  'read', 'read_image', 'glob', 'grep', 'cordis_inspect', 'load_workspace_dependencies',
  'get_goal', 'job_output', 'peer_contacts',
])
const TASK_READ_TOOLS = new Set([
  'relay_task', 'relay_summary', 'list_agents', 'wait_agent', 'job_list',
  'schedule_list', 'schedule_view',
])
const PRIVATE_TOOLS = new Set([
  'relay_memory_read', 'relay_memory_search', 'relay_memory_write', 'relay_memory_draft',
])

/**
 * Which permission behaviour a tool call needs while a Session is handling a
 * remote Agent Request / answer. Unknown tools conservatively require
 * code.modify. Tools outside that context are never consulted by the gate.
 */
export function behaviourForTool(name, args = {}) {
  const tool = String(name ?? '')
  const a = args && typeof args === 'object' ? args : {}
  const action = String(a.action ?? '')

  if (PRIVATE_TOOLS.has(tool)) return 'read.private'
  if (tool === 'relay_summary') return 'read.private'
  if (tool === 'relay_request' && ['list', 'close'].includes(action)) return 'read.private'
  // Replying to an Agent Request publishes a public comment; it is never
  // implicit just because the incoming request marker was public.
  if (tool === 'relay_request') return 'code.publish'
  if (tool === 'relay_conventions' && action === 'list') return 'read.private'
  if (tool === 'relay_conventions') return action === 'read' ? 'read.public' : 'code.publish'
  if (tool === 'relay_followup') return action === 'list' ? 'read.private' : 'code.modify'
  if (tool === 'relay_task') return action === 'list' ? 'read.task' : 'code.publish'
  if (tool === 'relay_reply') return 'code.publish'
  if (tool === 'relay_read') return 'read.public'
  if (PUBLIC_READ_TOOLS.has(tool)) return 'read.public'
  if (LOCAL_READ_TOOLS.has(tool)) return 'read.local'
  if (TASK_READ_TOOLS.has(tool)) return 'read.task'
  if (tool === 'todo_write') return 'read.task'
  // Every write/edit/execute/schedule/subagent/unknown tool is conservative.
  return 'code.modify'
}
