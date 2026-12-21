/**
 * A channel's persistent document lives in the channel issue body.
 *
 * The Markdown a person reads is ordinary text; one hidden, encoded footer
 * carries the revision and merge history. Older channels have no footer and
 * are treated as revision 1, so installing this version does not rewrite any
 * existing issue.
 *
 * Suggested edits are ordinary issue comments with a hidden encoded block.
 * They remain visible beside the conversation, and a merge appends the
 * proposal's comment id to the document history. Nothing is merged by reading
 * a proposal; the caller has to pass through the human merge action.
 */
import { createHash } from 'node:crypto'
import { deflateRawSync, inflateRawSync } from 'node:zlib'

export const MAX_CHANNEL_DOC_CHARS = 60_000
// GitHub's issue body cap is 65,536 characters. Leave room for a future
// footer format and keep the complete body below the provider limit.
export const MAX_CHANNEL_DOC_ISSUE_CHARS = 65_000
export const MAX_DOC_PROPOSAL_CHARS = 12_000
export const MAX_DOC_HISTORY = 50

// UTF-8 JSON grows before base64url: a proposal may contain 12k CJK
// characters. Keep this above the largest marker renderDocProposalComment can
// produce below its overall comment limit.
const MAX_MARKER_PAYLOAD_CHARS = 128_000
const DOC_MARKER_RE = /<!--\s*relay-channel-doc:v1:([A-Za-z0-9_-]+)\s*-->\s*$/
const PROPOSAL_MARKER_RE = /<!--\s*relay-doc-proposal:(v1|v2):([A-Za-z0-9_-]+)\s*-->\s*$/
const RESERVED_MARKER_RE = /<!--\s*relay-(?:channel-doc|doc-proposal):/i
const HASH_RE = /^[a-f0-9]{64}$/i

const normalizeText = (value) => String(value ?? '').replace(/\r\n?/g, '\n')

const clip = (value, max) => String(value ?? '').slice(0, max)

const cleanProposalId = (value) => {
  if (value === undefined || value === null || value === '') return null
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value
  const s = String(value).trim()
  return /^\d+$/.test(s) ? s : null
}

const encodeMarker = (value) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')

const encodeCompressedMarker = (value) =>
  deflateRawSync(Buffer.from(JSON.stringify(value), 'utf8'), { level: 9 }).toString('base64url')

const decodeMarker = (payload, compressed = false) => {
  if (typeof payload !== 'string' || !payload || payload.length > MAX_MARKER_PAYLOAD_CHARS || !/^[A-Za-z0-9_-]+$/.test(payload)) return null
  try {
    const bytes = Buffer.from(payload, 'base64url')
    const raw = compressed
      ? inflateRawSync(bytes, { maxOutputLength: MAX_MARKER_PAYLOAD_CHARS })
      : bytes
    if (raw.length > MAX_MARKER_PAYLOAD_CHARS) return null
    const value = JSON.parse(raw.toString('utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

/** Remove the blank separator that renderChannelDocument placed before a marker. */
function withoutMarker(body, index) {
  let text = normalizeText(body.slice(0, index))
  if (text.endsWith('\n\n')) text = text.slice(0, -2)
  else if (text.endsWith('\n')) text = text.slice(0, -1)
  return text
}

/** Stable content hash used to detect edits made outside Relay. */
export function hashChannelDocument(body) {
  return createHash('sha256').update(normalizeText(body), 'utf8').digest('hex')
}

/** Turn the first readable line of Markdown into a compact channel summary. */
export function summarizeChannelDocument(body) {
  const lines = normalizeText(body).split('\n')
  let fenceChar = ''
  let fenceLength = 0
  for (const raw of lines) {
    let line = raw.trim()
    const fence = /^(`{3,}|~{3,})/.exec(line)
    if (fence) {
      const char = fence[1][0]
      const length = fence[1].length
      if (!fenceChar) {
        fenceChar = char
        fenceLength = length
      } else if (char === fenceChar && length >= fenceLength) {
        fenceChar = ''
        fenceLength = 0
      }
      continue
    }
    if (fenceChar || !line) continue
    line = line
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/^\s{0,3}#{1,6}\s+/, '')
      .replace(/^\s*>\s?/, '')
      .replace(/^\s*(?:[-*+]|\d+\.)\s+/, '')
      .replace(/^\[[ xX]\]\s+/, '')
      .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[*_~`]+/g, '')
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (line) return line.slice(0, 140)
  }
  return ''
}

function normalizeHistory(history, current) {
  const rows = []
  const source = Array.isArray(history) ? history : []
  for (const item of source) {
    if (!item || typeof item !== 'object') continue
    const revision = Number(item.revision)
    if (!Number.isSafeInteger(revision) || revision < 1) continue
    rows.push({
      revision,
      by: clip(item.by, 80),
      at: clip(item.at, 40),
      proposal: cleanProposalId(item.proposal),
    })
  }
  rows.sort((a, b) => a.revision - b.revision)
  const tail = rows.slice(-MAX_DOC_HISTORY)
  if (!tail.some((row) => row.revision === current.revision)) {
    tail.push({ revision: current.revision, by: clip(current.updatedBy, 80), at: clip(current.updatedAt, 40), proposal: null })
  }
  return tail.slice(-MAX_DOC_HISTORY)
}

/**
 * Parse an issue body into the public document shape. A legacy body (no
 * marker) is revision 1. A malformed marker is ignored without throwing so a
 * manually edited channel remains readable.
 */
export function parseChannelDocument(rawBody, info = {}) {
  const source = normalizeText(rawBody)
  const marker = DOC_MARKER_RE.exec(source)
  if (!marker) {
    const by = clip(info.author, 80)
    const at = clip(info.createdAt || info.updatedAt, 40)
    const revision = 1
    return {
      schemaVersion: 1,
      encoded: false,
      revision,
      body: source,
      hash: hashChannelDocument(source),
      topic: summarizeChannelDocument(source),
      updatedBy: by,
      updatedAt: at,
      history: [{ revision, by, at, proposal: null }],
    }
  }

  const body = withoutMarker(source, marker.index)
  const meta = decodeMarker(marker[1])
  const revision = meta && Number.isSafeInteger(Number(meta.revision)) && Number(meta.revision) >= 1
    ? Number(meta.revision)
    : 1
  const fallbackBy = clip(info.author, 80)
  const fallbackAt = clip(info.createdAt || info.updatedAt, 40)
  const updatedBy = clip(meta?.updatedBy ?? fallbackBy, 80)
  const updatedAt = clip(meta?.updatedAt ?? fallbackAt, 40)
  const current = { revision, updatedBy, updatedAt }
  return {
    schemaVersion: 1,
    encoded: true,
    revision,
    body,
    hash: hashChannelDocument(body),
    topic: summarizeChannelDocument(body),
    updatedBy,
    updatedAt,
    history: normalizeHistory(meta && meta.history, current),
  }
}

/** Keep only the fields the panel and tools need. */
export function publicChannelDocument(doc) {
  return {
    revision: doc.revision,
    body: doc.body,
    hash: doc.hash,
    topic: doc.topic || '',
    updatedBy: doc.updatedBy || '',
    updatedAt: doc.updatedAt || '',
    history: Array.isArray(doc.history) ? doc.history.map((row) => ({ ...row })) : [],
  }
}

/** Validate Markdown that is about to become the document itself. */
export function validateChannelDocumentBody(value) {
  const body = normalizeText(value)
  if (body.length > MAX_CHANNEL_DOC_CHARS) {
    throw new Error(`channel document is too long (${body.length} characters; max ${MAX_CHANNEL_DOC_CHARS})`)
  }
  if (RESERVED_MARKER_RE.test(body)) throw new Error('channel document must not contain reserved Relay markers')
  return body
}

/** Render the issue body with its revision metadata in a hidden footer. */
export function renderChannelDocument(doc = {}) {
  const body = validateChannelDocumentBody(doc.body)
  const revision = Number(doc.revision)
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error('document revision must be a positive integer')
  const updatedBy = clip(doc.updatedBy, 80)
  const updatedAt = clip(doc.updatedAt, 40)
  const meta = {
    v: 1,
    revision,
    updatedBy,
    updatedAt,
    history: normalizeHistory(doc.history, { revision, updatedBy, updatedAt }),
  }
  // Preserve the document byte-for-byte; withoutMarker removes exactly this
  // two-newline separator when the body is read back.
  const render = (history) => {
    const value = { ...meta, history }
    const encoded = encodeMarker(value)
    const marker = `<!-- relay-channel-doc:v1:${encoded} -->`
    return body ? `${body}\n\n${marker}` : marker
  }
  let history = meta.history
  let rendered = render(history)
  // The hidden history shares the provider's issue-body limit with the
  // Markdown. Keep the newest revisions and drop oldest metadata first.
  while (rendered.length > MAX_CHANNEL_DOC_ISSUE_CHARS && history.length > 1) {
    history = history.slice(1)
    rendered = render(history)
  }
  if (rendered.length > MAX_CHANNEL_DOC_ISSUE_CHARS) {
    throw new Error(`channel document is too long when its version footer is included (max ${MAX_CHANNEL_DOC_ISSUE_CHARS} characters)`)
  }
  return rendered
}

/** Advance a parsed document by one revision and record who changed it and why. */
export function advanceChannelDocument(doc, { body, by = '', at = '', proposal = null } = {}) {
  const nextBody = validateChannelDocumentBody(body)
  if (!Number.isSafeInteger(doc.revision) || doc.revision < 1 || doc.revision >= Number.MAX_SAFE_INTEGER) {
    throw new Error('document revision must be a positive safe integer')
  }
  const revision = doc.revision + 1
  const updatedBy = clip(by, 80)
  const updatedAt = clip(at, 40)
  const history = normalizeHistory([
    ...(Array.isArray(doc.history) ? doc.history : []),
    { revision, by: updatedBy, at: updatedAt, proposal: cleanProposalId(proposal) },
  ], { revision, updatedBy, updatedAt })
  return {
    schemaVersion: 1,
    encoded: true,
    revision,
    body: nextBody,
    hash: hashChannelDocument(nextBody),
    topic: summarizeChannelDocument(nextBody),
    updatedBy,
    updatedAt,
    history,
  }
}

/** Validate the digest a client says its proposal was based on. */
export function normalizeChannelDocumentHash(value) {
  const baseHash = String(value ?? '').trim().toLowerCase()
  if (!HASH_RE.test(baseHash)) throw new Error('baseHash must be a SHA-256 digest')
  return baseHash
}

/** Normalize and validate one append/replace proposal. */
export function normalizeDocProposal(input = {}) {
  const op = String(input.op ?? '').trim().toLowerCase()
  if (op !== 'append' && op !== 'replace') throw new Error('document proposal op must be append or replace')
  const baseRevision = Number(input.baseRevision)
  if (!Number.isSafeInteger(baseRevision) || baseRevision < 1) throw new Error('baseRevision must be a positive integer')
  const baseHash = normalizeChannelDocumentHash(input.baseHash)

  let target = normalizeText(input.target)
  let replacement = normalizeText(input.replacement)
  if (op === 'append') {
    target = ''
    replacement = replacement.trim()
    if (!replacement) throw new Error('replacement must contain non-whitespace text for append')
  } else {
    if (!target) throw new Error('target must contain the text to replace')
    if (!target.trim()) throw new Error('target must contain non-whitespace text')
  }
  if (target.length + replacement.length > MAX_DOC_PROPOSAL_CHARS) {
    throw new Error(`document proposal is too large (max ${MAX_DOC_PROPOSAL_CHARS} characters combined)`)
  }
  if (RESERVED_MARKER_RE.test(replacement)) throw new Error('replacement must not contain reserved Relay markers')
  return { op, baseRevision, baseHash, target, replacement }
}

const markerCount = (body, target) => {
  if (!target) return 0
  let count = 0
  let at = 0
  while ((at = body.indexOf(target, at)) !== -1) {
    count++
    if (count > 1) return count
    at += 1
  }
  return count
}

/**
 * Apply a proposal without writing anything. A stale revision/hash, or a
 * target that is absent/ambiguous, is returned as a conflict.
 */
export function applyDocProposal(doc, input) {
  let proposal
  try {
    proposal = normalizeDocProposal(input)
  } catch (err) {
    return { ok: false, reason: 'invalid', error: String(err?.message ?? err) }
  }
  if (proposal.baseRevision !== doc.revision) return { ok: false, reason: 'stale', proposal }
  if (proposal.baseHash !== doc.hash) return { ok: false, reason: 'changed', proposal }

  let body
  if (proposal.op === 'append') {
    const base = doc.body.trimEnd()
    body = base ? `${base}\n\n${proposal.replacement}` : proposal.replacement
  } else {
    const first = doc.body.indexOf(proposal.target)
    const count = markerCount(doc.body, proposal.target)
    if (count === 0) return { ok: false, reason: 'target-missing', proposal }
    if (count > 1) return { ok: false, reason: 'target-ambiguous', proposal }
    body = doc.body.slice(0, first) + proposal.replacement + doc.body.slice(first + proposal.target.length)
  }
  if (body.length > MAX_CHANNEL_DOC_CHARS) {
    return { ok: false, reason: 'too-large', proposal }
  }
  return { ok: true, reason: '', proposal, body }
}

function fenced(text) {
  const source = normalizeText(text)
  const runs = source.match(/`+/g) || []
  const longest = runs.reduce((n, run) => Math.max(n, run.length), 0)
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return `${fence}markdown\n${source}\n${fence}`
}

/** Build the comment a person sees in GitHub and Relay's hidden proposal payload. */
export function renderDocProposalComment(input) {
  const proposal = normalizeDocProposal(input)
  const title = proposal.op === 'append'
    ? `建议补充频道文档（基于第 ${proposal.baseRevision} 版）`
    : `建议修改频道文档（基于第 ${proposal.baseRevision} 版）`
  const readable = proposal.op === 'append'
    ? `${title}\n\n${fenced(proposal.replacement)}`
    : `${title}\n\n**原文**\n\n${fenced(proposal.target)}\n\n**改为**\n\n${proposal.replacement ? fenced(proposal.replacement) : '（删除这段）'}`
  const value = { v: 1, ...proposal }
  let body = `${readable}\n\n<!-- relay-doc-proposal:v1:${encodeMarker(value)} -->`
  // Large Unicode suggestions can exceed the comment cap after the payload is
  // base64-encoded a second time. Compress only that rare case; small comments
  // stay in the readable v1 JSON form and both versions decode identically.
  if (body.length > MAX_CHANNEL_DOC_CHARS) {
    body = `${readable}\n\n<!-- relay-doc-proposal:v2:${encodeCompressedMarker(value)} -->`
  }
  if (body.length > MAX_CHANNEL_DOC_CHARS) {
    throw new Error(`document proposal comment is too large (max ${MAX_CHANNEL_DOC_CHARS} characters)`)
  }
  return { body, proposal }
}

/** True when a raw comment carries the hidden proposal marker. */
export function hasDocProposalMarker(body) {
  return PROPOSAL_MARKER_RE.test(normalizeText(body))
}

/**
 * Decode a proposal comment. `createdAt`/`author` stay on the comment itself;
 * the payload is untrusted input and is ignored when invalid.
 */
export function parseDocProposalComment(comment) {
  if (!comment || typeof comment !== 'object') return comment
  const source = normalizeText(comment.body)
  const marker = PROPOSAL_MARKER_RE.exec(source)
  if (!marker) return comment
  const body = withoutMarker(source, marker.index)
  const raw = decodeMarker(marker[2], marker[1] === 'v2')
  if (!raw || raw.v !== 1) return { ...comment, body }
  let proposal
  try {
    proposal = normalizeDocProposal(raw)
  } catch {
    return { ...comment, body }
  }
  return {
    ...comment,
    body,
    docProposal: {
      op: proposal.op,
      baseRevision: proposal.baseRevision,
      baseHash: proposal.baseHash,
      target: proposal.target,
      replacement: proposal.replacement,
    },
  }
}

/** Attach merge/readiness state to one parsed proposal comment. */
export function annotateDocProposal(comment, doc) {
  if (!comment || !comment.docProposal) return comment
  const merged = (doc.history || []).find((row) => row.proposal != null && String(row.proposal) === String(comment.id))
  if (merged) {
    return {
      ...comment,
      docProposal: {
        ...comment.docProposal,
        status: 'merged',
        mergedRevision: merged.revision,
        mergedBy: merged.by || '',
        mergedAt: merged.at || '',
      },
    }
  }
  const result = applyDocProposal(doc, comment.docProposal)
  return {
    ...comment,
    docProposal: {
      ...comment.docProposal,
      status: result.ok ? 'ready' : result.reason,
    },
  }
}
