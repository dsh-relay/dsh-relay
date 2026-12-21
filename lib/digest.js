/**
 * Work digest — the answer to "今天还有什么没弄完？" built from the three
 * local views the Host already keeps: shared tasks, Agent Requests, and the
 * personal follow-ups. Pure: every input is passed in, every output is plain.
 */
export function buildWorkDigest({ tasks = [], requests = [], followups = [], now = Date.now() } = {}) {
  // Task ids keep their configured provider prefix, while users often write
  // dependencies bare (or vice versa). Match on a provider-neutral key too.
  const refKey = (ref) => String(ref ?? '').trim().toLowerCase().replace(/^(?:github|gitee):/, '')
  const openTasks = tasks.filter((t) => t.status !== 'done')
  const doneTasks = tasks.filter((t) => t.status === 'done')

  // A task is blocked while one of its dependencies is not done. The task
  // list is the source for "done"; an unknown dependency counts as not done.
  const doneIds = new Map()
  for (const t of tasks) {
    if (t.status === 'done') {
      doneIds.set(t.id.toLowerCase(), true)
      doneIds.set(refKey(t.id), true)
      if (t.deliverable) {
        doneIds.set(String(t.deliverable).toLowerCase(), true)
        doneIds.set(refKey(t.deliverable), true)
      }
    }
  }
  const isDone = (dep) => doneIds.has(String(dep).toLowerCase()) || doneIds.has(refKey(dep))
  const blocked = openTasks
    .map((t) => ({ task: t, waitingOn: (t.deps || []).filter((d) => !isDone(d)) }))
    .filter((x) => x.waitingOn.length)

  const waitingRequests = requests.filter((r) => r.status === 'sent')
  const answeredRequests = requests.filter((r) => r.status === 'answered')
  const dueFollowups = followups.filter((f) => f.status !== 'approval' && (f.attention || (f.status === 'ready' && !(f.snooze > now))))
  const approvals = followups.filter((f) => f.status === 'approval')
  const waiting = followups.filter((f) => !f.attention && (f.status === 'waiting' || f.status === 'sent'))

  const lines = []
  if (openTasks.length) {
    lines.push(`任务 ${tasks.length} 个，未完成 ${openTasks.length} 个，已完成 ${doneTasks.length} 个：`)
    for (const t of openTasks) {
      const waiting = blocked.find((b) => b.task.id === t.id)?.waitingOn
      lines.push(`- ${t.id} ${t.title} · 负责人 ${t.owner || '未定'} · 状态 ${t.status}${waiting ? ' · 等待 ' + waiting.join('、') : ''}`)
    }
  } else {
    lines.push('没有未完成的任务。')
  }
  if (waitingRequests.length) {
    lines.push(`已发出、等回复的 Agent 请求 ${waitingRequests.length} 条：`)
    for (const r of waitingRequests) lines.push(`- ${r.id} ${r.kind} ${r.repo}#${r.number} → @${r.to}`)
  }
  if (answeredRequests.length) {
    lines.push(`已收到答复的 Agent 请求 ${answeredRequests.length} 条：`)
    for (const r of answeredRequests) lines.push(`- ${r.id} ← @${r.to}：${String(r.answer || '').slice(0, 120)}`)
  }
  const describe = (f, next) => {
    const thread = f.repo ? ` · ${f.repo}${f.number ? '#' + f.number : ''}` : ''
    return `- ${f.title || '跟进'}${thread}${f.peer ? ' · @' + f.peer : ''} · ${next}`
  }
  if (approvals.length) {
    lines.push(`待你批准的发布 ${approvals.length} 条：`)
    for (const f of approvals) lines.push(describe(f, '在收件箱核对并决定是否发布'))
  }
  if (dueFollowups.length) {
    lines.push(`需要你处理的个人跟进 ${dueFollowups.length} 条：`)
    for (const f of dueFollowups) {
      const next = { merged: 'PR 已合并，检查影响', closed: 'PR 已关闭，确认下一步', answered: '已收到答复，查看回复', due: '提醒已到期' }
      lines.push(describe(f, next[f.reason] || '在收件箱查看进展'))
    }
  }
  if (waiting.length) {
    lines.push(`等待中的个人跟进 ${waiting.length} 条：`)
    for (const f of waiting) {
      const next = f.status === 'sent' ? '等待答复' : f.kind === 'merge' ? '等待 PR 合并'
        : f.kind === 'remind' ? `提醒时间 ${new Date(f.at).toISOString()}` : '等待发布'
      lines.push(describe(f, next))
    }
  }

  return {
    generatedAt: now,
    tasks: { total: tasks.length, open: openTasks.length, done: doneTasks.length, blocked },
    requests: { waiting: waitingRequests, answered: answeredRequests },
    followups: { due: dueFollowups, approvals, waiting },
    lines,
  }
}
