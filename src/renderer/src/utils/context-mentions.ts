// Built-in `@` context mentions (`@diff`, `@staged`, `@terminal`) that attach
// live workspace context to the composer as text attachments. Because they are
// normal text attachments, `composePrompt` wraps them as untrusted data at send
// time and shows them as removable chips in the composer.

import { MAX_ATTACHMENT_BYTES } from '../../../shared/attachment-rules'
import type { ComposerAttachment } from '../store'

export type ContextMentionKind = 'diff' | 'staged' | 'terminal'

export interface ContextMentionOption {
  readonly kind: ContextMentionKind
  readonly token: `@${ContextMentionKind}`
  readonly attachmentName: string
  readonly keepOnTruncate: 'head' | 'tail'
}

export const CONTEXT_MENTIONS: readonly ContextMentionOption[] = [
  { kind: 'diff', token: '@diff', attachmentName: 'git-diff.diff', keepOnTruncate: 'head' },
  { kind: 'staged', token: '@staged', attachmentName: 'git-staged.diff', keepOnTruncate: 'head' },
  { kind: 'terminal', token: '@terminal', attachmentName: 'terminal-output.txt', keepOnTruncate: 'tail' },
]

export const CONTEXT_MENTION_PATH_PREFIX = 'context-mention://'

const TRUNCATED_HEAD_NOTE = '\n\n... [truncated to fit attachment limit]'
const TRUNCATED_TAIL_NOTE = '... [earlier output truncated to fit attachment limit]\n\n'
const encoder = new TextEncoder()

/** Match built-in context mentions against the text after `@`. Empty query returns all. */
export function filterContextMentions(query: string): ContextMentionOption[] {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return [...CONTEXT_MENTIONS]
  return CONTEXT_MENTIONS.filter((option) => option.kind.includes(normalized))
}

function utf8Bytes(text: string): number {
  return encoder.encode(text).length
}

/**
 * Trim `content` so its UTF-8 byte length does not exceed `maxBytes`.
 * `head` keeps the start (useful for diffs); `tail` keeps the end (useful for
 * terminal output where the latest error sits at the bottom).
 */
export function truncateContextText(
  content: string,
  maxBytes: number,
  keep: 'head' | 'tail',
): string {
  if (utf8Bytes(content) <= maxBytes) return content
  const note = keep === 'head' ? TRUNCATED_HEAD_NOTE : TRUNCATED_TAIL_NOTE
  const noteBytes = utf8Bytes(note)
  const budget = Math.max(0, maxBytes - noteBytes)
  if (budget === 0) return note.slice(0, maxBytes)

  // Binary search on UTF-16 code-unit length so multi-byte characters stay intact.
  let lo = 0
  let hi = content.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    const slice = keep === 'head' ? content.slice(0, mid) : content.slice(content.length - mid)
    if (utf8Bytes(slice) <= budget) lo = mid
    else hi = mid - 1
  }

  let kept = keep === 'head' ? content.slice(0, lo) : content.slice(content.length - lo)
  // Avoid splitting a surrogate pair at the cut boundary.
  if (keep === 'head' && kept.length > 0) {
    const last = kept.charCodeAt(kept.length - 1)
    if (last >= 0xd800 && last <= 0xdbff) kept = kept.slice(0, -1)
  } else if (keep === 'tail' && kept.length > 0) {
    const first = kept.charCodeAt(0)
    if (first >= 0xdc00 && first <= 0xdfff) kept = kept.slice(1)
  }

  return keep === 'head' ? kept + note : note + kept
}

/**
 * Build a synthetic text attachment for a context mention, or `null` when
 * there is no non-whitespace content to attach.
 */
export function buildContextMentionAttachment(
  kind: ContextMentionKind,
  rawContent: string,
  nonce: number,
  maxBytes: number = MAX_ATTACHMENT_BYTES,
): ComposerAttachment | null {
  if (!rawContent.trim()) return null
  const option = CONTEXT_MENTIONS.find((entry) => entry.kind === kind)
  if (!option) return null
  const content = truncateContextText(rawContent.trimEnd(), maxBytes, option.keepOnTruncate)
  return {
    kind: 'text',
    name: option.attachmentName,
    path: `${CONTEXT_MENTION_PATH_PREFIX}${kind}/${nonce}`,
    content,
  }
}
