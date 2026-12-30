/**
 * An answer still streaming, split where its Markdown can no longer change.
 * Rendering the whole answer again on every frame parsed all of its Markdown
 * and highlighted all of its code each time, so a long answer cost more with
 * every token. Finished blocks keep their text, so a memoized renderer skips
 * them; only the tail is parsed again.
 */
export interface StreamingMarkdownParts {
  /** Finished blocks, in order. Their text no longer changes as the answer grows. */
  blocks: string[]
  /** The block still being written, as Markdown. */
  tail: string
  /** A top-level code fence still being written; it renders as plain text until it closes. */
  openFence: { lang: string; code: string } | null
}

const FENCE_OPEN = /^(`{3,}|~{3,})(.*)$/
const LIST_ITEM = /^(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/
// A reference or footnote definition applies to the whole document, so an
// answer that has one is not split.
const DEFINITION = /^ {0,3}\[[^\]]+\]:/m

/**
 * Blocks end only where the Markdown before them can no longer change:
 * - before a fence that starts at column 0, and after it closes;
 * - before a complete line at column 0 that follows a blank line and is not
 *   a list item (a blank line then a new list item continues the list).
 * Nothing ends inside a fence or a display-math block. Fences indented inside
 * a list item stay in their block.
 */
export function splitStreamingMarkdown(text: string): StreamingMarkdownParts {
  if (DEFINITION.test(text)) return { blocks: [], tail: text, openFence: null }
  const blocks: string[] = []
  let blockStart = 0
  let fence: { marker: string; lang: string; codeStart: number } | null = null
  let mathClose: string | null = null
  let afterBlank = false
  const cut = (at: number): void => {
    if (at > blockStart) blocks.push(text.slice(blockStart, at))
    blockStart = at
  }

  for (let lineStart = 0; lineStart < text.length;) {
    const newline = text.indexOf('\n', lineStart)
    // A line still being written can still change what it is.
    if (newline === -1) break
    const line = text.slice(lineStart, newline)
    const next = newline + 1
    if (fence) {
      if (closesFence(line, fence.marker)) {
        fence = null
        cut(next)
      }
    } else if (mathClose) {
      if (line.includes(mathClose)) mathClose = null
    } else if (line.trim() === '') {
      afterBlank = true
    } else {
      const open = FENCE_OPEN.exec(line)
      if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
        cut(lineStart)
        fence = { marker: open[1], lang: open[2].trim().split(/\s+/)[0], codeStart: next }
      } else {
        if (afterBlank && !/^\s/.test(line) && !LIST_ITEM.test(line)) cut(lineStart)
        mathClose = displayMathClose(line)
      }
      afterBlank = false
    }
    lineStart = next
  }

  if (fence) return { blocks, tail: '', openFence: { lang: fence.lang, code: text.slice(fence.codeStart) } }
  return { blocks, tail: text.slice(blockStart), openFence: null }
}

function closesFence(line: string, marker: string): boolean {
  const trimmed = line.trimEnd()
  const indent = trimmed.length - trimmed.trimStart().length
  const run = trimmed.trimStart()
  return indent <= 3 && run.length >= marker.length && [...run].every((char) => char === marker[0])
}

/** The token that closes the display-math block this line opens, or null when it opens none. */
function displayMathClose(line: string): string | null {
  const trimmed = line.trim()
  if (trimmed.startsWith('$$')) return trimmed.length > 2 && trimmed.endsWith('$$') ? null : '$$'
  if (trimmed.startsWith('\\[')) return trimmed.includes('\\]') ? null : '\\]'
  return null
}
