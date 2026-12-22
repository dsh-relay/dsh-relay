/**
 * Community Spaces: `[{ name, orgs }]` groups GitHub/Gitee organizations
 * under a named heading in the sidebar. Legacy string entries and an unnamed
 * chat repository keep older configs working.
 */
export function normalizeSpaces(chatRepo, spaces) {
  const ownerOf = (ref) => String(ref ?? '').trim().replace(/^(?:github|gitee):/i, '').split('/')[0] || ''
  const out = []
  const seen = new Set()
  const add = (name, orgs) => {
    const uniq = [...new Set(orgs.map((item) => String(item ?? '').trim()).filter(Boolean))]
    if (!uniq.length) return
    const key = String(name ?? '') + '\u0000' + uniq.join(',')
    if (seen.has(key)) return
    seen.add(key)
    out.push({ name: String(name ?? ''), orgs: uniq })
  }
  const named = Array.isArray(spaces) ? spaces.filter((item) => item && typeof item === 'object') : []
  const legacy = Array.isArray(spaces) ? spaces.filter((item) => typeof item === 'string' && item.trim()) : []
  for (const space of named) add(space.name, Array.isArray(space.orgs) ? space.orgs : [])
  if (named.length) return out
  const all = [ownerOf(chatRepo), ...legacy.map(ownerOf)].filter(Boolean)
  if (all.length) add('', all)
  return out
}
