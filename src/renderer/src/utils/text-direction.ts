export interface DirectionNode {
  type: string
  tagName?: string
  value?: string
  children?: readonly DirectionNode[]
}

export type TextDirection = 'rtl' | 'ltr' | 'auto'

// Strong RTL script character ranges (Hebrew, Arabic/Persian, Syriac, Thaana,
// Arabic Presentation Forms).
const RTL_CHAR_CLASS = '[\\u0590-\\u05FF\\u0600-\\u06FF\\u0700-\\u074F\\u0750-\\u077F\\u08A0-\\u08FF\\uFB50-\\uFDFF\\uFE70-\\uFEFF]'
const RTL_CHAR_RE = new RegExp(RTL_CHAR_CLASS, 'gu')
// any other letter (accented Latin, Cyrillic, Greek, CJK) reads ltr
const LTR_CHAR_RE = new RegExp(`(?!${RTL_CHAR_CLASS})\\p{L}`, 'gu')
// fewer letters than this cannot settle a block's direction on their own
const MIN_LETTERS_TO_DECIDE = 12
const FENCED_OR_INLINE_CODE_RE = /```[\s\S]*?```|`[^`\n]*`/g
const URL_RE = /https?:\/\/\S+/gi

function countTextChars(text: string, counts: { rtl: number; ltr: number }): void {
  const rtl = text.match(RTL_CHAR_RE)
  const ltr = text.match(LTR_CHAR_RE)
  if (rtl) counts.rtl += rtl.length
  if (ltr) counts.ltr += ltr.length
}

function resolveCounts(counts: { rtl: number; ltr: number }, fallback: TextDirection): TextDirection {
  if (fallback !== 'auto' && counts.rtl + counts.ltr < MIN_LETTERS_TO_DECIDE) return fallback
  if (counts.rtl === 0 && counts.ltr === 0) return 'auto'
  return counts.rtl >= counts.ltr ? 'rtl' : 'ltr'
}

function countDirectionChars(nodes: readonly DirectionNode[], counts: { rtl: number; ltr: number }): void {
  for (const child of nodes) {
    if (child.type === 'text' && typeof child.value === 'string') {
      countTextChars(child.value.replace(URL_RE, ''), counts)
    } else if (child.type === 'element' && child.children) {
      // Skip code blocks and inline code — code is always LTR and should not
      // skew the direction of surrounding prose or lists.
      if (child.tagName === 'code' || child.tagName === 'pre') continue
      countDirectionChars(child.children, counts)
    }
  }
}

/**
 * Determine the base reading direction of a markdown block node by counting
 * strong RTL vs Latin characters outside `<code>`, `<pre>`, and raw URLs.
 *
 * Unlike HTML `dir="auto"` (which checks only the very first strong
 * character), counting characters handles mixed Persian/Arabic prose and lists
 * that begin with a short Latin label such as "Python: ۱۶ تست سبز".
 * A block with too few letters to decide takes `fallback`, unless it is 'auto'.
 */
export function detectNodeDirection(node: DirectionNode | undefined, fallback: TextDirection = 'auto'): TextDirection {
  if (!node?.children) return 'auto'
  const counts = { rtl: 0, ltr: 0 }
  countDirectionChars(node.children, counts)
  return resolveCounts(counts, fallback)
}

/**
 * Determine the base reading direction of plain user message text, ignoring
 * fenced code blocks, inline backtick code spans, and raw URLs.
 * Text with too few letters to decide takes `fallback`, unless it is 'auto'.
 */
export function detectTextDirection(text: string, fallback: TextDirection = 'auto'): TextDirection {
  if (!text) return fallback
  const stripped = text.replace(FENCED_OR_INLINE_CODE_RE, '').replace(URL_RE, '')
  const counts = { rtl: 0, ltr: 0 }
  countTextChars(stripped, counts)
  return resolveCounts(counts, fallback)
}

/** Direction of the latest user message: a reply usually starts in the language it answers. */
export function latestPromptDirection(messages: readonly { role: string; content: string }[]): TextDirection {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index].role === 'user') return detectTextDirection(messages[index].content)
  }
  return 'auto'
}

const FIRST_STRONG_ISOLATE = '⁨'
const POP_DIRECTIONAL_ISOLATE = '⁩'

/**
 * Wrap a user-written name placed inside a translated sentence, so an RTL
 * name cannot reorder the words around it.
 */
export function isolateText(text: string): string {
  return `${FIRST_STRONG_ISOLATE}${text}${POP_DIRECTIONAL_ISOLATE}`
}
