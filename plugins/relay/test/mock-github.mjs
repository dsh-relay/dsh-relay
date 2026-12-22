import http from 'node:http'

export async function startMockGitHub() {
  const state = {
    nextCommentId: 100,
    nextIssueId: 10,
    comments: new Map(),
    issues: new Map(),
    files: new Map(),
    labels: new Set(),
    requests: [],
    notifications: [],
    repoPermissions: { push: true, admin: false },
  }
  const now = '2026-12-21T10:00:00Z'
  state.issues.set(1, {
    id: 1,
    number: 1,
    title: '#后端',
    body: '后端频道',
    state: 'open',
    labels: [{ name: 'channel' }],
    assignees: [{ login: 'alice' }],
    user: { login: 'alice' },
    comments: 1,
    created_at: now,
    updated_at: now,
    html_url: 'https://github.com/acme/demo/issues/1',
  })
  state.comments.set(1, [{
    id: 90,
    body: '今晚谁看日志？',
    user: { login: 'bob' },
    created_at: now,
    updated_at: now,
    html_url: 'https://github.com/acme/demo/issues/1#issuecomment-90',
  }])

  const send = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(body === undefined ? '' : JSON.stringify(body))
  }
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('utf8')
    const body = raw ? JSON.parse(raw) : null
    const url = new URL(req.url, 'http://localhost')
    state.requests.push({ method: req.method, path: url.pathname, query: url.search, body })

    if (req.method === 'GET' && url.pathname === '/user') {
      return send(res, 200, { id: 7, login: 'alice', name: 'Alice' })
    }
    if (req.method === 'GET' && url.pathname === '/notifications') {
      return send(res, 200, state.notifications)
    }
    if (req.method === 'POST' && url.pathname === '/graphql') {
      return send(res, 200, {
        data: {
          repository: {
            issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      })
    }
    if (req.method === 'GET' && url.pathname === '/repos/acme/demo') {
      return send(res, 200, {
        private: false,
        html_url: 'https://github.com/acme/demo',
        owner: { type: 'Organization', login: 'acme' },
        permissions: state.repoPermissions,
      })
    }
    if (url.pathname === '/repos/acme/demo/issues' && req.method === 'GET') {
      return send(res, 200, [...state.issues.values()].sort((a, b) => b.updated_at.localeCompare(a.updated_at)))
    }
    if (url.pathname === '/repos/acme/demo/issues' && req.method === 'POST') {
      const number = state.nextIssueId++
      const issue = {
        id: number,
        number,
        title: body.title,
        body: body.body || '',
        state: 'open',
        labels: (body.labels || []).map((name) => ({ name })),
        assignees: [],
        user: { login: 'alice' },
        comments: 0,
        created_at: now,
        updated_at: now,
        html_url: `https://github.com/acme/demo/issues/${number}`,
      }
      state.issues.set(number, issue)
      state.comments.set(number, [])
      return send(res, 201, issue)
    }
    const issueMatch = /^\/repos\/acme\/demo\/issues\/(\d+)$/.exec(url.pathname)
    if (issueMatch) {
      const issue = state.issues.get(Number(issueMatch[1]))
      if (!issue) return send(res, 404, { message: 'Not Found' })
      if (req.method === 'GET') return send(res, 200, issue)
      if (req.method === 'PATCH') {
        if (body.title !== undefined) issue.title = body.title
        if (body.body !== undefined) issue.body = body.body
        if (body.state !== undefined) issue.state = body.state
        if (body.assignees !== undefined) issue.assignees = body.assignees.map((login) => ({ login }))
        issue.updated_at = now
        return send(res, 200, issue)
      }
    }
    const commentsMatch = /^\/repos\/acme\/demo\/issues\/(\d+)\/comments$/.exec(url.pathname)
    if (commentsMatch) {
      const number = Number(commentsMatch[1])
      if (!state.comments.has(number)) return send(res, 404, { message: 'Not Found' })
      if (req.method === 'GET') return send(res, 200, state.comments.get(number))
      if (req.method === 'POST') {
        const comment = {
          id: state.nextCommentId++,
          body: body.body,
          user: { login: 'alice' },
          created_at: now,
          updated_at: now,
          html_url: `https://github.com/acme/demo/issues/${number}#issuecomment-${state.nextCommentId}`,
        }
        state.comments.get(number).push(comment)
        const issue = state.issues.get(number)
        if (issue) {
          issue.comments += 1
          issue.updated_at = now
        }
        return send(res, 201, comment)
      }
    }
    const commentMatch = /^\/repos\/acme\/demo\/issues\/comments\/(\d+)$/.exec(url.pathname)
    if (commentMatch && (req.method === 'PATCH' || req.method === 'DELETE')) {
      const commentId = Number(commentMatch[1])
      for (const list of state.comments.values()) {
        const index = list.findIndex((item) => Number(item.id) === commentId)
        if (index < 0) continue
        if (req.method === 'DELETE') {
          list.splice(index, 1)
          return send(res, 204)
        }
        list[index] = { ...list[index], body: body.body, updated_at: now }
        return send(res, 200, list[index])
      }
      return send(res, 404, { message: 'Not Found' })
    }
    const labelMatch = /^\/repos\/acme\/demo\/labels\/(.+)$/.exec(url.pathname)
    if (labelMatch && req.method === 'GET') {
      const name = decodeURIComponent(labelMatch[1])
      return state.labels.has(name) ? send(res, 200, { name }) : send(res, 404, { message: 'Not Found' })
    }
    if (url.pathname === '/repos/acme/demo/labels' && req.method === 'POST') {
      state.labels.add(body.name)
      return send(res, 201, { name: body.name })
    }
    const filePath = decodeURIComponent(url.pathname.match(/^\/repos\/acme\/demo\/contents\/(.+)$/)?.[1] || '')
    if (filePath) {
      if (req.method === 'GET') {
        const value = state.files.get(filePath)
        return value
          ? send(res, 200, { sha: value.sha, content: Buffer.from(value.text).toString('base64'), encoding: 'base64' })
          : send(res, 404, { message: 'Not Found' })
      }
      if (req.method === 'PUT') {
        const text = Buffer.from(body.content, 'base64').toString('utf8')
        const sha = `sha-${state.files.size + 1}`
        state.files.set(filePath, { text, sha })
        return send(res, 201, { content: { sha }, commit: { sha: `${sha}-commit` } })
      }
    }
    if (/^\/repos\/acme\/demo\/pulls\/\d+\/files$/.test(url.pathname) && req.method === 'GET') {
      return send(res, 200, [])
    }
    if (/^\/repos\/acme\/demo\/pulls\/\d+\/merge$/.test(url.pathname) && req.method === 'PUT') {
      return send(res, 200, { merged: true, message: 'merged' })
    }
    if (/^\/repos\/acme\/demo\/pulls\/\d+$/.test(url.pathname) && req.method === 'GET') {
      const number = Number(url.pathname.split('/').pop())
      return send(res, 200, {
        number, title: '登录页', body: '加登录页', state: 'open', draft: false, merged: false,
        additions: 10, deletions: 2, changed_files: 2, mergeable: true, mergeable_state: 'clean',
        user: { login: 'bob' }, created_at: now, updated_at: now,
        head: { ref: 'login' }, base: { ref: 'main' },
        html_url: `https://github.com/acme/demo/pull/${number}`,
      })
    }
    return send(res, 404, { message: `No mock route for ${req.method} ${url.pathname}` })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}
