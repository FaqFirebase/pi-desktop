export interface DirectionNode {
  type: string
  tagName?: string
  value?: string
  children?: readonly DirectionNode[]
}

// Strong RTL script character ranges (Hebrew, Arabic/Persian, Syriac, Thaana,
// Arabic Presentation Forms).
const RTL_CHAR_RE = /[\u0590-\u05FF\u0600-\u06FF\u0700-\u074F\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/g
const LTR_CHAR_RE = /[A-Za-z]/g

function countDirectionChars(nodes: readonly DirectionNode[], counts: { rtl: number; ltr: number }): void {
  for (const child of nodes) {
    if (child.type === 'text' && typeof child.value === 'string') {
      const rtl = child.value.match(RTL_CHAR_RE)
      const ltr = child.value.match(LTR_CHAR_RE)
      if (rtl) counts.rtl += rtl.length
      if (ltr) counts.ltr += ltr.length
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
 * strong RTL vs Latin characters outside `<code>` and `<pre>`.
 *
 * Unlike HTML `dir="auto"` (which checks only the very first strong
 * character), counting characters handles mixed Persian/Arabic prose and lists
 * that begin with a short Latin label such as "Python: ۱۶ تست سبز".
 */
export function detectNodeDirection(node: DirectionNode | undefined): 'rtl' | 'ltr' | 'auto' {
  if (!node?.children) return 'auto'
  const counts = { rtl: 0, ltr: 0 }
  countDirectionChars(node.children, counts)
  if (counts.rtl === 0 && counts.ltr === 0) return 'auto'
  return counts.rtl >= counts.ltr ? 'rtl' : 'ltr'
}
