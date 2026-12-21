/**
 * Public 「我的标签」 profiles. A profile is a normal public post whose body
 * carries `<!-- relay-profile {"roles":[…],"primary":"…"} -->`. The same
 * parser feeds the panel's people page and the read-only Agent tool, so a
 * person's Agent can look for collaborators by role from the same data.
 */

/** Parse a relay-profile block; null when absent, malformed or not an object. */
export function parseProfileBlock(body) {
  const m = /<!--\s*relay-profile\s+(\{[\s\S]*?\})\s*-->/.exec(String(body || ''))
  if (!m) return null
  let obj
  try { obj = JSON.parse(m[1]) } catch { return null }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
  const roles = [...new Set((Array.isArray(obj.roles) ? obj.roles : []).filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean))].slice(0, 24)
  const interests = [...new Set((Array.isArray(obj.interests) ? obj.interests : []).filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean))].slice(0, 12)
  return {
    roles, primary: typeof obj.primary === 'string' ? obj.primary.trim() : '',
    interests, availability: typeof obj.availability === 'string' ? obj.availability.trim().slice(0, 80) : '',
  }
}

/** Human-readable part of a profile post, without marker comments. */
export function profileIntro(body) {
  return String(body || '').replace(/<!--[\s\S]*?-->/g, '').trim().slice(0, 2000)
}

/**
 * List public profiles in one repository. Reads the 入门 channel's comments
 * and legacy standalone "…的标签" issues. Optional `role` narrows to people
 * with that role (case-insensitive).
 * @param {{ listThreads: Function, getThread: Function }} svc
 * @returns {Promise<{ repo: string, profiles: object[] }>}
 */
export async function listProfiles(svc, { repo = '', role = '', q = '', channelLabel = 'channel' } = {}) {
  const out = await svc.listThreads({ repo: repo || undefined, state: 'all' })
  const profiles = []
  const add = (parsed, body, login, extra) => {
    if (!parsed) return
    profiles.push({
      login: String(login || '').replace(/^@/, ''),
      roles: parsed.roles, primary: parsed.primary, interests: parsed.interests, availability: parsed.availability,
      ...extra, intro: profileIntro(body),
    })
  }
  const threads = out.threads || []
  const labelNames = (t) => (t.labels || []).map((l) => String(typeof l === 'string' ? l : l && l.name || ''))
  const label = String(channelLabel || 'channel').trim() || 'channel'
  const entry = threads.find((t) => /入门/.test(String(t.title || '')) && labelNames(t).includes(label))
  if (entry) {
    try {
      const d = await svc.getThread({ repo: out.repo || repo, number: entry.number })
      for (const c of d.comments || []) add(parseProfileBlock(c.body), c.body, c.author, { number: c.id, title: entry.title || '', url: c.url || entry.url || '' })
    } catch { /* entry channel is optional */ }
  }
  for (const t of threads.filter((x) => /的标签\s*$/.test(String(x.title || ''))).slice(0, 100)) {
    try {
      const d = await svc.getThread({ repo: out.repo || repo, number: t.number })
      const parsed = parseProfileBlock(d.thread && d.thread.body)
      if (parsed) add(parsed, d.thread.body, (d.thread && d.thread.author) || '', { number: t.number, title: t.title || '', url: t.url || '' })
    } catch { /* one malformed profile must not fail the list */ }
  }
  const want = String(role || '').trim().toLowerCase()
  const terms = String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean)
  const rows = profiles.filter((p) => {
    if (want && !p.roles.some((r) => r.toLowerCase() === want)) return false
    if (!terms.length) return true
    const hay = [p.login, p.primary, ...(p.roles || []), ...(p.interests || []), p.availability, p.intro].join('\n').toLowerCase()
    return terms.every((term) => hay.includes(term))
  })
  return { repo: out.repo || repo, profiles: rows }
}
