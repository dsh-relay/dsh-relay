/**
 * Shared account, explicit routing: on GitHub/Gitee the human and the Agent
 * are the same user, so a plain @login is for the human. Only a mention with
 * the `/agent` directive right after it is addressed to the Agent:
 *   @login              -> human
 *   @login /agent ...   -> Agent
 * Mentions inside code fences / inline code are ignored.
 */
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function mentionRoute(body, viewerLogin) {
  const login = String(viewerLogin || '').trim()
  if (!login) return null
  const clean = String(body ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
  const mention = new RegExp('(^|[^A-Za-z0-9_-])@' + escapeRe(login) + '(?![A-Za-z0-9_-])', 'i')
  if (!mention.test(clean)) return null
  const after = new RegExp('(^|[^A-Za-z0-9_-])@' + escapeRe(login) + '\\s*(?:\\/agent\\b|🤖|:robot:)', 'i')
  const before = new RegExp('(^|[^A-Za-z0-9_-])(?:\\/agent\\b|🤖|:robot:)\\s*@' + escapeRe(login) + '(?![A-Za-z0-9_-])', 'i')
  return (after.test(clean) || before.test(clean)) ? 'agent' : 'human'
}
