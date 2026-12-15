// Inline diff review comments formatted as a structured prompt for the chat
// composer. The formatted output is sent to the model, so its framing strings
// are English constants rather than i18n keys.

import { markdownFence } from './browser-pick-attachments'

export type DiffReviewSide = 'old' | 'new'
export type DiffReviewMode = 'working' | 'staged'

export interface DiffReviewTarget {
  readonly mode: DiffReviewMode
  readonly filePath: string
  readonly side: DiffReviewSide
  readonly lineNumber: number
  readonly lineContent: string
}

export interface DiffReviewComment extends DiffReviewTarget {
  readonly id: string
  readonly body: string
}

export interface DiffLineLike {
  readonly type: 'add' | 'remove' | 'context' | 'header' | 'hunk'
  readonly content: string
  readonly oldLine?: number
  readonly newLine?: number
}

/** Stable map key identifying one commentable line in a diff file and mode. */
export function diffReviewAnchorKey(
  mode: DiffReviewMode,
  filePath: string,
  side: DiffReviewSide,
  lineNumber: number,
): string {
  return `${mode}\0${filePath}\0${side}\0${lineNumber}`
}

/**
 * Resolve the comment target for a diff row, or null for non-commentable rows
 * (hunk headers, file headers, or lines without line numbers).
 */
export function diffLineReviewTarget(
  mode: DiffReviewMode,
  filePath: string,
  line: DiffLineLike,
): DiffReviewTarget | null {
  if (line.type === 'remove') {
    if (line.oldLine === undefined) return null
    return { mode, filePath, side: 'old', lineNumber: line.oldLine, lineContent: line.content }
  }
  if (line.type === 'add' || line.type === 'context') {
    if (line.newLine === undefined) return null
    return { mode, filePath, side: 'new', lineNumber: line.newLine, lineContent: line.content }
  }
  return null
}

export interface DiffFileLinesLike {
  readonly label: string
  readonly hunks: readonly (readonly DiffLineLike[])[]
}

export interface PartitionedReviewComments {
  /** Comments matching a line (including its exact text) in the current diff view. */
  readonly anchoredByKey: Map<string, DiffReviewComment[]>
  /** Comments belonging to `currentMode` whose target line changed or vanished on reload. */
  readonly staleInMode: DiffReviewComment[]
}

/**
 * Match saved comments against the currently loaded diff so a disk refresh
 * never silently attaches a comment to a different line of code.
 */
export function partitionReviewComments(
  comments: readonly DiffReviewComment[],
  files: readonly DiffFileLinesLike[],
  currentMode: DiffReviewMode,
): PartitionedReviewComments {
  const currentLineContent = new Map<string, string>()
  for (const file of files) {
    for (const hunk of file.hunks) {
      for (const line of hunk) {
        const target = diffLineReviewTarget(currentMode, file.label, line)
        if (!target) continue
        currentLineContent.set(
          diffReviewAnchorKey(currentMode, target.filePath, target.side, target.lineNumber),
          target.lineContent,
        )
      }
    }
  }

  const anchoredByKey = new Map<string, DiffReviewComment[]>()
  const staleInMode: DiffReviewComment[] = []
  for (const comment of comments) {
    if (comment.mode !== currentMode) continue
    const key = diffReviewAnchorKey(comment.mode, comment.filePath, comment.side, comment.lineNumber)
    if (currentLineContent.get(key) === comment.lineContent) {
      const list = anchoredByKey.get(key) ?? []
      list.push(comment)
      anchoredByKey.set(key, list)
    } else {
      staleInMode.push(comment)
    }
  }
  return { anchoredByKey, staleInMode }
}

function formatCodeSnippet(lineContent: string): string {
  const trimmed = lineContent.trim()
  if (!trimmed) return ''
  if (!trimmed.includes('`')) return `\`${trimmed}\``
  const fence = markdownFence(trimmed)
  return `${fence} ${trimmed} ${fence}`
}

/**
 * Format collected inline diff comments into a single prompt block grouped by
 * file order of appearance and sorted by line number within each file.
 */
export function formatDiffReviewPrompt(comments: readonly DiffReviewComment[]): string {
  const valid = comments
    .map((comment) => ({ ...comment, body: comment.body.trim() }))
    .filter((comment) => comment.body.length > 0)
  if (valid.length === 0) return ''

  const byFile = new Map<string, DiffReviewComment[]>()
  for (const comment of valid) {
    const list = byFile.get(comment.filePath) ?? []
    list.push(comment)
    byFile.set(comment.filePath, list)
  }

  const lines: string[] = ['Please address these diff review comments:']
  for (const [filePath, fileComments] of byFile) {
    const sorted = [...fileComments].sort((a, b) => a.lineNumber - b.lineNumber || (a.side === 'old' ? -1 : 1))
    lines.push('')
    lines.push(`File: \`${filePath}\``)
    for (const comment of sorted) {
      const location = comment.side === 'old' ? `removed line ${comment.lineNumber}` : `line ${comment.lineNumber}`
      const snippet = formatCodeSnippet(comment.lineContent)
      const header = snippet ? `- ${location} (${snippet}):` : `- ${location}:`
      lines.push(header)
      for (const bodyLine of comment.body.split('\n')) {
        lines.push(`  ${bodyLine}`)
      }
    }
  }

  return lines.join('\n')
}
