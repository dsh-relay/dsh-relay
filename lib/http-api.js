/**
 * JSON API under /api/relay, registered on DSH's own web server by the
 * Host plugin. The client panel calls these same-origin paths with `fetch`
 * and the browser's normal session cookie; the route uses the server's
 * default authentication (see ctx.webServer.register in the Host entry).
 *
 * The token never reaches the browser: all GitHub calls happen here through
 * the ChatService that agent tools also use.
 */

import { mentionRoute } from './mentions.js'
import { listProfiles } from './profiles.js'
import { popoutHtml } from './popout.js'

/** Read a JSON request body with a size cap. */
export async function readJsonBody(req, limit = 1_000_000) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('request body too large')
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text) return {}
  try {
    const value = JSON.parse(text)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object')
    return value
  } catch {
    throw new Error('invalid JSON body')
  }
}

/**
 * The comment a human picked "回复" on: its id, author and a short excerpt.
 * Returns null when no target was given, or { error } when the target is not a
 * comment of this thread (stale panel, deleted comment).
 */
function replyContext(replyTo, comments) {
  if (replyTo == null || String(replyTo).trim() === '') return null
  const id = String(replyTo).trim()
  if (!/^\d+$/.test(id)) return { error: 'replyTo must be a comment id' }
  const target = (Array.isArray(comments) ? comments : []).find((c) => String(c?.id) === id)
  if (!target) return { error: 'replyTo must name a comment in this thread' }
  return {
    replyTo: id,
    replyAuthor: String(target.author || ''),
    replyExcerpt: String(target.body || '').trim().slice(0, 240),
  }
}

/**
 * @param {object} deps
/** How long /me waits for the plugin startup before answering with what it has. */
export const READY_WAIT_MS = 10_000

// Resolves with `promise`; with undefined once `ms` has passed; with null if `promise` rejects.
function within(promise, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms)
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve(value) },
      () => { clearTimeout(timer); resolve(null) },
    )
  })
}

/**
 * @param {() => import('./chat-service.js').ChatService} deps.getService  throws when not connected
 * @param {() => string[]} [deps.getRepos]
 * @param {import('./inbox.js').Inbox} deps.inbox
 * @param {import('./agent-activity.js').AgentActivity} [deps.activity]
 * @param {(ev: object) => ({ error?: string } | object)} deps.deliverEvent  deliver into the default Session
 * @param {(sessionId: string) => Promise<object>} [deps.getProject]  resolve a Session's cwd and git remote repo
 * @param {import('./watch-hub.js').WatchHub} [deps.watchHub]  shared per-thread poller for the SSE stream
 * @param {() => { chatRepo: string, channelLabel: string }} [deps.getChatConfig]  channel workspace config
 * @param {() => Promise<string | null>} [deps.whenReady]  settles when the plugin's startup has finished; resolves to its error or null
 * @param {number} [deps.readyWaitMs]  how long /me waits for that (default READY_WAIT_MS)
 */
export function createApiHandler({ getService, getRepos = () => [], inbox, followups, usage, activity, memoryGet, memoryWrite, memoryRestore, memoryInitStart, memoryInitGet, memoryInitApply, memoryInitCancel, deliverEvent, threadNeedsProject, createProjectForRepo, getProject, scanLocalProjects, watchHub, noteRepo, updateCheck, updateApply, saveToken, addRepo, removeRepo, uploadImage, tasksList, taskClaim, taskAccept, taskRenew, taskRelease, taskSetParent, requestsList, workDigest, conventionsRead, conventionsList, conventionsPropose, conventionsApprove, conventionsReject, taskPropose, taskProposalsList, taskProposalConfirm, taskProposalReject, permissionsSnapshot, permissionGrant, permissionRevoke, getChatConfig = () => ({ chatRepo: '', channelLabel: 'channel' }), whenReady, readyWaitMs = READY_WAIT_MS }) {
  return async function handler(req, res) {
    const send = (status, value) => {
      if (res.headersSent) return
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify(value))
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname.replace(/^\/api\/relay/, '') || '/'
    // CSRF hardening for every state-changing route: same-origin JSON only.
    // Browsers cannot send application/json cross-site without a CORS
    // preflight, and Sec-Fetch-Site/Origin catch older clients and form tricks.
    const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(String(req.method || '').toUpperCase())
    if (isWrite) {
      const site = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase()
      const origin = String(req.headers.origin || '').trim()
      const host = String(req.headers.host || '').trim()
      const ctype = String(req.headers['content-type'] || '')
      if (site === 'cross-site') return send(403, { error: 'cross-site request blocked' })
      if (origin && host) {
        try {
          if (new URL(origin).host !== host) return send(403, { error: 'cross-origin request blocked' })
        } catch {
          return send(403, { error: 'invalid origin' })
        }
      }
      if (!/^application\/json\b/i.test(ctype)) {
        return send(403, { error: 'write requests require content-type: application/json' })
      }
    }
    // A channel issue is a persistent topic, not a task: wake events must say
    // so, otherwise the memory digest would inject/ask for a task context.
    const isChannelThread = (thread) => {
      try {
        const label = String((getChatConfig() && getChatConfig().channelLabel) || 'channel').trim() || 'channel'
        return Array.isArray(thread?.labels) && thread.labels.includes(label)
      } catch { return false }
    }

    try {
      // Is there a newer npm release of the plugin? Cached by the Host; never throws.
      if (req.method === 'GET' && path === '/update') {
        if (typeof updateCheck !== 'function') return send(200, { current: '', latest: '', hasUpdate: false })
        // Informational only: the update banner (settings / inbox page header)
        // shows it. It is not a thread notification and must NOT enter the
        // "需要你处理" inbox queue (it has no repo/number and nothing to reply to).
        const out = await updateCheck()
        return send(200, out)
      }
      // One-click update: install the latest npm release into the DSH profile.
      if (req.method === 'POST' && path === '/update/apply') {
        await readJsonBody(req).catch(() => ({}))
        if (typeof updateApply !== 'function') return send(400, { ok: false, error: 'update is not available' })
        const out = await updateApply()
        return send(out && out.ok ? 200 : 400, out)
      }
      if (req.method === 'GET' && path === '/me') {
        // Startup looks the viewer up before `viewers` exists. A panel that asks
        // in that window would read "not connected" and never ask again, so
        // wait for startup, bounded. `undefined` here means it is still running.
        const startupError = typeof whenReady === 'function' ? await within(Promise.resolve().then(whenReady), readyWaitMs) : null
        const chatConfig = getChatConfig()
        const viewers = chatConfig.viewers && typeof chatConfig.viewers === 'object' ? chatConfig.viewers : null
        if (viewers) {
          const viewer = viewers[chatConfig.provider] || viewers.github || viewers.gitee || null
          if (viewer) return send(200, { connected: true, viewer, repos: getRepos(), ...chatConfig })
          return send(200, { connected: false, viewer: null, repos: getRepos(), error: startupError || 'no connected provider (check the token/login)', ...(startupError === undefined ? { starting: true } : {}), ...chatConfig })
        }
        try {
          const service = getService()
          const viewer = await service.viewer()
          return send(200, { connected: true, viewer, repos: service.repos(), ...chatConfig })
        } catch (err) {
          return send(200, { connected: false, viewer: null, repos: getRepos(), error: String(err?.message ?? err), ...chatConfig })
        }
      }

      // Slack-like channels: issues in the dedicated chat repo carrying the label.
      if (req.method === 'GET' && path === '/search') {
        const repo = url.searchParams.get('repo') ?? ''
        const q = url.searchParams.get('q') ?? ''
        const out = await getService().searchThreads({ repo: repo || undefined, q })
        return send(200, out)
      }

      if (req.method === 'GET' && path === '/members') {
        const repo = url.searchParams.get('repo') ?? ''
        const number = url.searchParams.get('number') ?? ''
        const out = await getService().listMembers({ repo: repo || undefined, number: number || undefined })
        return send(200, out)
      }

      // Repository facts so the panel can explain its own "open on GitHub"
      // link: a private repo 404s in a logged-out browser. Cached by the router.
      // Setup wizard. Token goes to the credential store and is never echoed.
      if (req.method === 'POST' && path === '/setup/token') {
        if (typeof saveToken !== 'function') return send(503, { error: 'setup is unavailable' })
        const body = await readJsonBody(req)
        return send(200, await saveToken(body.provider, body.token))
      }
      if (req.method === 'POST' && path === '/setup/repo') {
        if (typeof addRepo !== 'function') return send(503, { error: 'setup is unavailable' })
        const body = await readJsonBody(req)
        return send(200, await addRepo(body.repo))
      }
      if (req.method === 'POST' && path === '/setup/repo/remove') {
        if (typeof removeRepo !== 'function') return send(503, { error: 'setup is unavailable' })
        const body = await readJsonBody(req)
        try { return send(200, await removeRepo(body.repo)) }
        catch (err) { return send(400, { error: String((err && err.message) || err) }) }
      }
      // Which providers are connected and whether the plugin is configured;
      // the wizard shows until this is complete.
      // Repositories the signed-in accounts can act on, for the first-run picker.
      if (req.method === 'GET' && path === '/setup/repos') {
        try { return send(200, { repos: await getService().repoChoices({ limit: Number(url.searchParams.get('limit')) || 30, q: url.searchParams.get('q') || '' }) }) }
        catch (err) { return send(200, { repos: [], error: String(err?.message ?? err) }) }
      }
      if (req.method === 'GET' && path === '/invitations') {
        try { return send(200, await getService().invitations()) }
        catch (err) { return send(200, { repository: [], organization: { supported: false, url: 'https://github.com/settings/organizations' }, error: String((err && err.message) || err) }) }
      }
      if (req.method === 'POST' && (path === '/invitation/accept' || path === '/invitation/decline')) {
        const body = await readJsonBody(req)
        try {
          let out
          if (path === '/invitation/accept' && body.org) out = await getService().acceptOrganizationInvitation(body.org)
          else if (path === '/invitation/accept') out = await getService().acceptRepositoryInvitation(body.id)
          else out = await getService().declineRepositoryInvitation(body.id)
          return send(200, out)
        } catch (err) { return send(400, { error: String((err && err.message) || err) }) }
      }
      if (req.method === 'GET' && path === '/local-projects') {
        if (typeof scanLocalProjects !== 'function') return send(200, { repos: [] })
        const sessionId = url.searchParams.get('sessionId') || ''
        try { return send(200, await scanLocalProjects(sessionId)) }
        catch (err) { return send(200, { repos: [], error: String((err && err.message) || err) }) }
      }
      if (req.method === 'GET' && path === '/setup/status') {
        let viewers = {}
        let connected = false
        try { const cfg = getChatConfig(); viewers = cfg.viewers || {}; connected = Object.keys(viewers).length > 0 } catch { /* not started yet */ }
        return send(200, { viewers, connected, repos: getRepos(), github: Boolean(viewers.github), gitee: Boolean(viewers.gitee) })
      }

      if (req.method === 'GET' && path === '/repo') {
        const repo = url.searchParams.get('repo') ?? ''
        return send(200, await getService().repoInfo({ repo: repo || undefined }))
      }

      if (req.method === 'GET' && path === '/contributors') {
        const repo = url.searchParams.get('repo') ?? ''
        return send(200, await getService().listContributors({ repo: repo || undefined }))
      }

      if (req.method === 'POST' && path === '/channel/update') {
        const body = await readJsonBody(req)
        const out = await getService().updateChannel({ repo: body.repo, number: body.number, title: body.title, topic: body.topic, state: body.state })
        return send(200, out)
      }

      // Subscribe / unsubscribe the viewer to one channel (assignee marker).
      if (req.method === 'POST' && path === '/subscribe') {
        const body = await readJsonBody(req)
        const out = await getService().setSubscription({ repo: body.repo, number: body.number, on: body.on !== false })
        return send(200, out)
      }

      // Invite someone into a channel: repo invitation (if needed) + channel
      // membership in one action. 502 for GitHub failures (not admin / no
      // such user) so the panel can show GitHub's reason verbatim.
      if (req.method === 'POST' && path === '/channel/invite') {
        const body = await readJsonBody(req)
        const out = await getService().inviteToChannel({ repo: body.repo, number: body.number, login: body.login })
        return send(200, out)
      }

      // Invite someone into an organization of a Space: a GitHub organization
      // invitation. Never touches a channel (channel invite is separate).
      if (req.method === 'POST' && path === '/space/invite') {
        const body = await readJsonBody(req)
        const out = await getService().inviteToSpace({ org: body.org, login: body.login, email: body.email })
        return send(200, out)
      }

      // Members of an organization: the candidate list for a channel invite.
      // The PR intent card: what the pull request says it does + whether it can land.
      if (req.method === 'GET' && path === '/pr') {
        const repo = url.searchParams.get('repo') ?? ''
        const number = url.searchParams.get('number') ?? ''
        return send(200, await getService().pullRequest({ repo: repo || undefined, number }))
      }
      if (req.method === 'POST' && path === '/pr/merge') {
        const body = await readJsonBody(req)
        const out = await getService().mergePull({ repo: body.repo, number: body.number, method: body.method })
        return send(200, out)
      }

      if (req.method === 'GET' && path === '/org-members') {
        const org = url.searchParams.get('org') ?? ''
        return send(200, await getService().listOrgMembers({ org }))
      }

      if (req.method === 'POST' && path === '/issue/state') {
        const body = await readJsonBody(req)
        const out = await getService().setIssueState({ repo: body.repo, number: body.number, state: body.state })
        return send(200, out)
      }

      if (req.method === 'GET' && path === '/channels') {
        const channelsRepo = url.searchParams.get('repo') || undefined
        const out = await getService().listChannels({ repo: channelsRepo })
        return send(200, out)
      }

      if (req.method === 'POST' && path === '/channel') {
        const body = await readJsonBody(req)
        const out = await getService().createChannel({ repo: body.repo, title: body.title, topic: body.topic })
        return send(200, out)
      }

      // Server-Sent Events: while the panel has a thread open it keeps this
      // stream connected; the Host's WatchHub polls that thread (default 4s)
      // and emits `thread` the moment its snapshot signature changes.
      if (req.method === 'GET' && path === '/events') {
        if (!watchHub) return send(503, { error: 'live watch is unavailable' })
        const repoParam = url.searchParams.get('repo') ?? ''
        const numberParam = url.searchParams.get('number') ?? ''
        // Validate + canonicalize first (bad params become a JSON error).
        const snap = await getService().getThread({ repo: repoParam || undefined, number: numberParam })
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        })
        res.write(': connected\n\n')
        let closed = false
        let off = () => {}
        const cleanup = () => {
          if (closed) return
          closed = true
          clearInterval(heartbeat)
          off()
        }
        off = watchHub.watch(`${snap.repo}#${snap.number}`, (ev) => {
          if (closed) return
          try { res.write('event: thread\ndata: ' + JSON.stringify(ev) + '\n\n') } catch { /* client gone */ }
        })
        const heartbeat = setInterval(() => {
          if (closed) return
          try { res.write(': ping\n\n') } catch { /* client gone */ }
        }, 15000)
        heartbeat.unref?.()
        req.on('close', cleanup)
        res.on('close', cleanup)
        return
      }

      // Associate the chat with the current Session's project: the Host reads
      // the Session's working directory and resolves its GitHub remote.
      if (req.method === 'GET' && path === '/project') {
        if (typeof getProject !== 'function') return send(503, { error: 'project lookup is unavailable' })
        const sessionId = url.searchParams.get('sessionId') ?? ''
        const out = await getProject(sessionId)
        return send(200, out)
      }

      if (req.method === 'GET' && path === '/branches') {
        const repo = url.searchParams.get('repo') ?? ''
        const out = await getService().listBranches({ repo: repo || undefined })
        return send(200, out)
      }

      if (req.method === 'GET' && path === '/threads') {
        const repo = url.searchParams.get('repo') ?? ''
        const state = url.searchParams.get('state') ?? 'all'
        const out = await getService().listThreads({ repo: repo || undefined, state })
        return send(200, out)
      }

      // Public 「我的标签」 profiles: shared with the read-only Agent tool.
      if (req.method === 'GET' && path === '/profiles') {
        const wanted = url.searchParams.get('repo') ?? ''
        const role = url.searchParams.get('role') ?? ''
        const q = url.searchParams.get('q') ?? ''
        try {
          const label = String((getChatConfig() || {}).channelLabel || 'channel').trim() || 'channel'
          return send(200, await listProfiles(getService(), { repo: wanted, role, q, channelLabel: label }))
        }
        catch (err) { return send(200, { repo: wanted, profiles: [], error: String(err?.message ?? err) }) }
      }

      // One thread in its own browser window: a self-contained page (no DSH shell).
      if (req.method === 'GET' && path === '/popout') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
        return res.end(popoutHtml(url.searchParams.get('repo') || '', url.searchParams.get('number') || ''))
      }
      if (req.method === 'GET' && path === '/thread') {
        const repo = url.searchParams.get('repo') ?? ''
        const number = url.searchParams.get('number') ?? ''
        if (repo && typeof noteRepo === 'function') { try { noteRepo(repo) } catch { /* best effort */ } }
        const out = await getService().getThread({ repo: repo || undefined, number })
        return send(200, out)
      }

      if (req.method === 'GET' && path === '/thread/comments') {
        const repo = url.searchParams.get('repo') ?? ''
        const number = url.searchParams.get('number') ?? ''
        const page = Number(url.searchParams.get('page') || '1')
        const out = await getService().listOlderComments({ repo: repo || undefined, number, page })
        return send(200, out)
      }

      if (req.method === 'POST' && path === '/issue') {
        const body = await readJsonBody(req)
        const out = await getService().createIssue({ repo: body.repo, title: body.title, body: body.body })
        return send(200, out)
      }

      if (req.method === 'POST' && path === '/comment') {
        const body = await readJsonBody(req)
        const out = await getService().postComment({ repo: body.repo, number: body.number, body: body.body, replyTo: body.replyTo })
        // Replying in a thread answers its pending mentions / new-comment
        // notifications. They must not stay in the queue after being handled.
        if (out?.comment && inbox && typeof inbox.resolveReplied === 'function') {
          try { inbox.resolveReplied(out.repo || body.repo, out.number ?? body.number) } catch { /* best-effort */ }
        }
        // Self-mention: GitHub does not notify you about your own comment, so
        // a panel comment "@me /agent" wakes the Agent directly.
        let wakeInfo = null
        if (out?.comment && mentionRoute(String(body.body ?? ''), out.comment.author) === 'agent') {
          try {
            const { thread, comments } = await getService().getThread({ repo: out.repo, number: out.number })
            const ev = {
              repo: out.repo, number: out.number, title: thread.title,
              reason: 'mention', type: thread.isPull ? 'PullRequest' : 'Issue',
              url: thread.url, updatedAt: thread.updatedAt,
              ...(isChannelThread(thread) ? { isChannel: true } : {}),
            }
            const reply = replyContext(out.comment.replyTo, comments)
            if (reply && !reply.error) Object.assign(ev, reply)
            const res = await deliverEvent(ev, body.sessionId)
            if (res && res.error) wakeInfo = { woke: false, wakeError: String(res.error) }
            else if (res && res.needsProject) wakeInfo = { woke: false, needsProject: true, wakeError: '这个仓库还没有本地项目；到线程里点「让 Agent 处理」确认创建项目' }
            else wakeInfo = { woke: true }
          } catch (e) {
            wakeInfo = { woke: false, wakeError: String((e && e.message) || e) }
          }
        }
        return send(200, { ...out, ...(wakeInfo || {}) })
      }

      if (req.method === 'POST' && path === '/comment/update') {
        const body = await readJsonBody(req)
        const out = await getService().updateComment({ repo: body.repo, commentId: body.id, body: body.body, replyTo: body.replyTo })
        return send(200, out)
      }

      if (req.method === 'POST' && path === '/comment/delete') {
        const body = await readJsonBody(req)
        const out = await getService().deleteComment({ repo: body.repo, commentId: body.id })
        return send(200, out)
      }

      if (req.method === 'GET' && path === '/reactions') {
        const repo = url.searchParams.get('repo') ?? ''
        const number = url.searchParams.get('number') ?? ''
        const out = await getService().listReactions({ repo: repo || undefined, number })
        return send(200, out)
      }

      if (req.method === 'POST' && path === '/reaction') {
        const body = await readJsonBody(req)
        const out = await getService().toggleReaction({ repo: body.repo, commentId: body.commentId, content: body.content })
        return send(200, out)
      }

      if (req.method === 'GET' && path === '/memory') {
        const q = url.searchParams
        const out = await memoryGet({
          repo: q.get('repo') || '', number: q.get('number') || '', rootCommentId: q.get('rootCommentId') || '', scope: q.get('scope') || '',
        })
        return send(200, out)
      }

      if (req.method === 'POST' && path === '/memory/write') {
        const body = await readJsonBody(req)
        const out = await memoryWrite({ repo: body.repo, number: body.number, rootCommentId: body.rootCommentId, scope: body.scope, slot: body.slot, content: body.content, baseUpdatedAt: body.baseUpdatedAt })
        return send(200, out)
      }

      if (req.method === 'GET' && path === '/memory/init') {
        if (typeof memoryInitGet !== 'function') return send(503, { error: 'memory initialization is unavailable' })
        try { return send(200, await memoryInitGet({ sessionId: url.searchParams.get('sessionId') || '', repo: url.searchParams.get('repo') || '' })) }
        catch (err) { return send(400, { error: String((err && err.message) || err) }) }
      }
      if (req.method === 'POST' && path === '/memory/init') {
        if (typeof memoryInitStart !== 'function') return send(503, { error: 'memory initialization is unavailable' })
        const body = await readJsonBody(req)
        try { return send(200, await memoryInitStart({ sessionId: body.sessionId, repo: body.repo })) }
        catch (err) { return send(400, { error: String((err && err.message) || err) }) }
      }
      if (req.method === 'POST' && path === '/memory/init/apply') {
        if (typeof memoryInitApply !== 'function') return send(503, { error: 'memory initialization is unavailable' })
        const body = await readJsonBody(req)
        try { return send(200, await memoryInitApply({ sessionId: body.sessionId, repo: body.repo, slots: body.slots })) }
        catch (err) { return send(400, { error: String((err && err.message) || err) }) }
      }
      if (req.method === 'POST' && path === '/memory/init/cancel') {
        if (typeof memoryInitCancel !== 'function') return send(503, { error: 'memory initialization is unavailable' })
        const body = await readJsonBody(req)
        try { return send(200, await memoryInitCancel({ sessionId: body.sessionId, repo: body.repo })) }
        catch (err) { return send(400, { error: String((err && err.message) || err) }) }
      }
      if (req.method === 'POST' && path === '/memory/restore') {
        const body = await readJsonBody(req)
        const out = await memoryRestore({ repo: body.repo, number: body.number, rootCommentId: body.rootCommentId, scope: body.scope, slot: body.slot, index: body.index })
        return send(200, out)
      }

      if (req.method === 'GET' && path === '/agent-activity') {
        return send(200, { entries: activity ? activity.list() : [] })
      }

      if (req.method === 'POST' && path === '/agent-activity/forget') {
        const body = await readJsonBody(req)
        if (!activity || !activity.forget(body.id)) return send(404, { error: 'activity entry not found' })
        return send(200, { ok: true })
      }

      if (req.method === 'POST' && (path === '/followups' || path === '/followups/action') && followups) {
        const body = await readJsonBody(req, 8192)
        try {
          if (path === '/followups') return send(200, await followups.add(body))
          return send(200, await followups.act(body.id, body.action))
        } catch (err) { return send(400, { error: err.message }) }
      }

      // Local feature-usage counters (action names + timestamps only).
      // Collaboration layer: shared tasks, Agent Requests, the work digest and
      // the behaviour policy. Read-only projections of what the tools see.
      // Same-origin proxy for images Relay uploaded to a Gitee repo (private /
      // enterprise repositories reject anonymous raw URLs). Only our own
      // .relay/attachments files are served, through the provider's token.
      if (req.method === 'GET' && path === '/image') {
        const repo = url.searchParams.get('repo') || ''
        const rel = url.searchParams.get('path') || ''
        const remote = url.searchParams.get('url') || ''
        if (!remote && (!repo || !/^\.relay\/attachments\/[A-Za-z0-9._-]+$/.test(rel))) return send(400, { error: 'invalid image path' })
        try {
          const out = remote ? await getService().readImage({ url: remote }) : await getService().readImage({ repo, path: rel })
          const contentType = String(out.contentType || '').toLowerCase()
          if (!/^image\/(png|jpe?g|gif|webp|bmp)$/.test(contentType)) return send(415, { error: 'unsupported image type' })
          res.writeHead(200, {
            'content-type': contentType,
            'content-length': String(out.data.length),
            'cache-control': 'private, max-age=3600',
            'x-content-type-options': 'nosniff',
            'content-security-policy': "sandbox; default-src 'none'",
            'content-disposition': 'inline',
          })
          return res.end(out.data)
        } catch (err) { return send(404, { error: String(err?.message ?? err) }) }
      }
      // Upload one image for a comment. The panel sends base64 JSON; the Host
      // hands raw bytes to the provider (GitHub user-attachments / Gitee repo file).
      if (req.method === 'POST' && path === '/upload/image') {
        if (typeof uploadImage !== 'function') return send(503, { error: 'image upload is unavailable' })
        let body
        try { body = await readJsonBody(req, 16_000_000) } catch (err) { return send(400, { error: String(err?.message ?? err) }) }
        const b64 = typeof body.data === 'string' ? body.data.replace(/^data:[^;,]+;base64,/, '') : ''
        const bytes = Buffer.from(b64, 'base64')
        if (!bytes.length) return send(400, { error: 'image data is required' })
        if (bytes.length > 8 * 1024 * 1024) return send(400, { error: 'image is too large (max 8 MB)' })
        try {
          const out = await uploadImage(body.repo, {
            name: typeof body.name === 'string' ? body.name : 'image',
            contentType: typeof body.contentType === 'string' ? body.contentType : '',
            data: bytes,
          })
          return send(200, out)
        } catch (err) { return send(400, { error: String(err?.message ?? err) }) }
      }
      if (req.method === 'GET' && path === '/tasks') {
        if (typeof tasksList !== 'function') return send(503, { error: 'tasks are unavailable' })
        const project = url.searchParams.get('project') || undefined
        const repo = url.searchParams.get('repo') || undefined
        return send(200, { tasks: await tasksList({ repo, project }), proposals: await (taskProposalsList ? taskProposalsList(repo) : []) })
      }
      // Human actions on a task from the panel (same code path as the tool).
      if (req.method === 'POST' && (path === '/tasks/claim' || path === '/tasks/accept')) {
        const body = await readJsonBody(req)
        if (!body.repo || !body.number) return send(400, { error: 'repo and number are required' })
        const fn = path.endsWith('/claim') ? taskClaim : taskAccept
        if (typeof fn !== 'function') return send(503, { error: 'tasks are unavailable' })
        try { return send(200, { task: await fn(body.repo, String(body.number)) }) } catch (err) { return send(400, { error: String(err?.message ?? err) }) }
      }
      // Extend or give back a claim's short lease (owner only; server enforces).
      if (req.method === 'POST' && (path === '/tasks/renew' || path === '/tasks/release')) {
        const body = await readJsonBody(req)
        if (!body.repo || !body.number) return send(400, { error: 'repo and number are required' })
        const fn = path.endsWith('/renew') ? taskRenew : taskRelease
        if (typeof fn !== 'function') return send(503, { error: 'tasks are unavailable' })
        try { return send(200, { task: await fn(body.repo, String(body.number)) }) } catch (err) { return send(400, { error: String(err?.message ?? err) }) }
      }
      // Move an existing task under a parent issue (GitHub sub-issue), unlink
      // it (parent: ''), or create a new parent task first (newParentTitle).
      if (req.method === 'POST' && path === '/tasks/parent') {
        const body = await readJsonBody(req)
        if (!body.repo || !body.number) return send(400, { error: 'repo and number are required' })
        if (typeof taskSetParent !== 'function') return send(503, { error: 'tasks are unavailable' })
        try {
          const task = await taskSetParent(
            body.repo, String(body.number),
            typeof body.parent === 'string' ? body.parent : '',
            typeof body.newParentTitle === 'string' ? body.newParentTitle : '',
          )
          return send(200, { task })
        } catch (err) { return send(400, { error: String(err?.message ?? err) }) }
      }
      // Shared conventions (repo file + local pending proposals).
      if (req.method === 'GET' && path === '/conventions') {
        if (typeof conventionsRead !== 'function') return send(503, { error: 'conventions are unavailable' })
        return send(200, { shared: await conventionsRead(url.searchParams.get('repo') || undefined), proposals: await conventionsList(url.searchParams.get('repo') || undefined) })
      }
      if (req.method === 'POST' && path === '/conventions/propose') {
        const body = await readJsonBody(req)
        if (typeof body.heading !== 'string' || typeof body.content !== 'string') return send(400, { error: 'heading and content are required' })
        try { return send(200, { proposal: await conventionsPropose({ heading: body.heading, body: body.content, source: body.source || '', by: body.by || '', repo: body.repo }) }) } catch (err) { return send(400, { error: String(err?.message ?? err) }) }
      }
      if (req.method === 'POST' && (path === '/conventions/approve' || path === '/conventions/reject')) {
        const body = await readJsonBody(req)
        if (typeof body.id !== 'string') return send(400, { error: 'id is required' })
        try { return send(200, { proposal: await (path.endsWith('/approve') ? conventionsApprove : conventionsReject)(body.id) }) } catch (err) { return send(400, { error: String(err?.message ?? err) }) }
      }
      // Task proposals (转为任务 / Agent suggestion → human confirms).
      if (req.method === 'POST' && path === '/tasks/propose') {
        const body = await readJsonBody(req)
        try { return send(200, { proposal: await taskPropose(body) }) } catch (err) { return send(400, { error: String(err?.message ?? err) }) }
      }
      if (req.method === 'POST' && (path === '/tasks/proposals/confirm' || path === '/tasks/proposals/reject')) {
        const body = await readJsonBody(req)
        if (typeof body.id !== 'string') return send(400, { error: 'id is required' })
        try { return send(200, { proposal: await (path.endsWith('/confirm') ? taskProposalConfirm : taskProposalReject)(body.id) }) } catch (err) { return send(400, { error: String(err?.message ?? err) }) }
      }
      if (req.method === 'GET' && path === '/requests') {
        if (typeof requestsList !== 'function') return send(503, { error: 'requests are unavailable' })
        return send(200, { requests: await requestsList({ repo: url.searchParams.get('repo') || undefined }) })
      }
      if (req.method === 'GET' && path === '/summary') {
        if (typeof workDigest !== 'function') return send(503, { error: 'summary is unavailable' })
        const sessionId = url.searchParams.get('sessionId')
        return send(200, await workDigest({ repo: url.searchParams.get('repo') || undefined, project: url.searchParams.get('project') || undefined,
          ...(sessionId ? { sessionId } : {}) }))
      }
      if (req.method === 'GET' && path === '/permissions') {
        if (typeof permissionsSnapshot !== 'function') return send(503, { error: 'permissions are unavailable' })
        return send(200, { behaviours: permissionsSnapshot() })
      }
      // Human grant / revoke of one behaviour (ask → allow, bounded by TTL).
      if (req.method === 'POST' && (path === '/permissions/grant' || path === '/permissions/revoke')) {
        const body = await readJsonBody(req)
        if (typeof body.behaviour !== 'string' || !/^[a-z.]+$/.test(body.behaviour)) return send(400, { error: 'behaviour is required' })
        const ttlMs = body.ttlSeconds == null ? undefined : Number(body.ttlSeconds) * 1000
        if (ttlMs !== undefined && !(Number.isFinite(ttlMs) && ttlMs > 0)) return send(400, { error: 'ttlSeconds must be a positive number' })
        try {
          const fn = path.endsWith('/grant') ? permissionGrant : permissionRevoke
          if (typeof fn !== 'function') return send(503, { error: 'permissions are unavailable' })
          // Awaited so an async grant/revoke is reported here instead of escaping as a rejected promise.
          const out = await fn(body.behaviour, { ttlMs })
          return send(200, { ok: true, result: out, behaviours: await permissionsSnapshot() })
        } catch (err) {
          return send(/denied|unknown/.test(String(err?.message ?? '')) ? 400 : 500, { error: String(err?.message ?? err) })
        }
      }

      if (req.method === 'GET' && path === '/usage') {
        if (!usage || typeof usage.summary !== 'function') return send(200, { actions: [], total: 0, days: {} })
        return send(200, await usage.summary())
      }
      if (req.method === 'POST' && path === '/usage') {
        const body = await readJsonBody(req)
        const action = typeof body.action === 'string' ? body.action : ''
        if (!/^[a-z][a-z0-9_.-]{0,63}$/.test(action)) return send(400, { error: 'invalid usage action' })
        if (usage && typeof usage.record === 'function') await usage.record(action)
        return send(200, { ok: true })
      }

      if (req.method === 'GET' && path === '/inbox') {
        let items = [], followupError = ''
        try { if (followups) items = await followups.list() } catch { followupError = '无法读取本机跟进记录，原文件已保留。' }
        return send(200, {
          followups: items, followupError,
          entries: inbox.list().map((e) => ({
            seq: e.seq, repo: e.repo, number: e.number, title: e.title,
            ...(e.reason === 'answered' ? { requestId: e.requestId, workspaceTitle: e.workspaceTitle || '' } : {}),
            reason: e.reason, url: e.url, receivedAt: e.receivedAt,
            seenAt: e.seenAt || null, triggerId: e.triggerId || null,
            preview: e.preview || (e.snippet ? { author: e.actor || '', body: e.snippet } : null),
          })),
        })
      }

      // Ask the thread's Agent to look at it (human-initiated). When the human
      // picked "回复" in the composer first, carry that comment (and their
      // unsent draft) so the Agent answers the right person in the right place.
      if (req.method === 'POST' && path === '/wake') {
        const body = await readJsonBody(req)
        const { repo, number, thread, comments } = await getService().getThread({ repo: body.repo, number: body.number })
        const reply = replyContext(body.replyTo, comments)
        if (reply?.error) return send(400, { error: reply.error })
        const draft = typeof body.draft === 'string' ? body.draft.trim().slice(0, 4000) : ''
        // An explicit human instruction for this wake (e.g. "resolve this PR's
        // merge conflict") — separate from the unsent draft text.
        const note = typeof body.note === 'string' ? body.note.trim().slice(0, 2000) : ''
        const ev = {
          repo, number, title: thread.title,
          reason: 'manual', type: thread.isPull ? 'PullRequest' : 'Issue',
          url: thread.url, updatedAt: thread.updatedAt,
          ...(reply || {}),
          ...(draft ? { draft } : {}),
          ...(note ? { note } : {}),
          ...(isChannelThread(thread) ? { isChannel: true } : {}),
        }
        const result = await deliverEvent(ev, body.sessionId, body.ungrouped === true ? { ungrouped: true } : {})
        if (result?.error) return send(409, result)
        return send(200, { ok: true, ...result })
      }

      // Admit a parked inbox entry from the panel: take it, deliver it into a
      // Session, and on failure put it back so the human can retry. This is
      // the panel's equivalent of /relay-accept — the entry is consumed only
      // once delivery succeeded.
      if (req.method === 'POST' && path === '/inbox/accept') {
        const body = await readJsonBody(req)
        const seq = Number.parseInt(String(body.seq ?? '').trim(), 10)
        if (!Number.isInteger(seq) || seq <= 0) return send(400, { error: 'seq must be a positive integer' })
        // Ask about a missing project before taking the entry: "no" keeps it
        // parked under the same seq, "create" retries the same accept.
        if (body.ungrouped !== true && typeof threadNeedsProject === 'function') {
          const parked = inbox.list().find((e) => e.seq === seq)
          if (!parked) return send(404, { error: `no parked notification #${seq}` })
          const need = await threadNeedsProject(parked)
          if (need) return send(409, { error: 'this repository has no local project yet', needsProject: true, seq, ...need })
        }
        const entry = inbox.take(seq)
        if (!entry) return send(404, { error: `no parked notification #${seq}` })
        const result = await deliverEvent(entry, body.sessionId, body.ungrouped === true ? { ungrouped: true } : {})
        if (result?.error) {
          inbox.push(entry)
          return send(409, result)
        }
        return send(200, { ok: true, seq, repo: entry.repo, number: entry.number, ...result })
      }

      // The 忽略 button on a parked notification: drop it without waking the
      // Agent (the panel equivalent of /relay-dismiss).
      if (req.method === 'POST' && path === '/inbox/dismiss') {
        const body = await readJsonBody(req)
        const seq = Number.parseInt(String(body.seq ?? '').trim(), 10)
        if (!Number.isInteger(seq) || seq <= 0) return send(400, { error: 'seq must be a positive integer' })
        const entry = inbox.take(seq)
        if (!entry) return send(404, { error: `no parked notification #${seq}` })
        return send(200, { ok: true, seq })
      }

      // The human opened the thread from a pending notification: it is seen
      // now, but still needs a decision (reply or ignore), so it stays queued.
      if (req.method === 'POST' && path === '/inbox/seen') {
        const body = await readJsonBody(req)
        const seq = Number.parseInt(String(body.seq ?? '').trim(), 10)
        if (!Number.isInteger(seq) || seq <= 0) return send(400, { error: 'seq must be a positive integer' })
        if (!inbox || typeof inbox.markSeen !== 'function') return send(503, { error: 'inbox is unavailable' })
        const entry = inbox.markSeen(seq)
        if (!entry) return send(404, { error: `no parked notification #${seq}` })
        return send(200, { ok: true, seq, seenAt: entry.seenAt })
      }

      // Turn the repo into a new local project after the human agreed to the
      // prompt: clone it, then register the directory as a DSH workspace.
      if (req.method === 'POST' && path === '/project/create') {
        if (typeof createProjectForRepo !== 'function') return send(503, { error: 'project creation is unavailable' })
        const body = await readJsonBody(req)
        return send(200, await createProjectForRepo(body.repo))
      }

      return send(404, { error: `unknown relay endpoint: ${req.method} ${path}` })
    } catch (err) {
      const message = String(err?.message ?? err)
      const upstreamStatus = Number(err?.status)
      const status = err?.name === 'GitHubError' ? 502
        : err?.name === 'GiteeError'
          ? (upstreamStatus === 404 ? 404
            : upstreamStatus === 401 || upstreamStatus === 403 ? 403
              : upstreamStatus === 409 ? 409
                : upstreamStatus === 422 ? 400 : 502)
        : /too large/i.test(message) ? 413
          : /not configured|invalid|required|must |repo is|unknown|no addressable|too long|not both|cannot be null/i.test(message) ? 400
          : 500
      return send(status, { error: message })
    }
  }
}
