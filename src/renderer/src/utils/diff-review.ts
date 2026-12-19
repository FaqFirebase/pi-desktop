// Inline diff review comments formatted as a structured prompt for the chat
// composer. The formatted output is sent to the model, so its framing strings
// are English constants rather than i18n keys.

import { markdownFence } from './browser-pick-attachments'

export type DiffReviewSide = 'old' | 'new'
export type DiffReviewMode = 'working' | 'staged'

export interface DiffReviewTarget {
  readonly mode: DiffReviewMode
  /** The file as the diff lists it (its new path); anchors the comment. */
  readonly filePath: string
  /** The path the line number counts in: the old path for a removed line of a renamed file. */
  readonly linePath: string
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
  oldFilePath: string = filePath,
): DiffReviewTarget | null {
  if (line.type === 'remove') {
    if (line.oldLine === undefined) return null
    return { mode, filePath, linePath: oldFilePath, side: 'old', lineNumber: line.oldLine, lineContent: line.content }
  }
  if (line.type === 'add' || line.type === 'context') {
    if (line.newLine === undefined) return null
    return { mode, filePath, linePath: filePath, side: 'new', lineNumber: line.newLine, lineContent: line.content }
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

// The prompt names the diff each comment was made on: the view shows one mode
// at a time, but one send carries the comments of both.
const MODE_PROMPT_LABEL: Record<DiffReviewMode, string> = {
  working: 'unstaged changes',
  staged: 'staged changes',
}

const SIDE_ORDER: Record<DiffReviewSide, number> = { old: 0, new: 1 }

function compareReviewLines(a: DiffReviewComment, b: DiffReviewComment): number {
  return a.lineNumber - b.lineNumber || SIDE_ORDER[a.side] - SIDE_ORDER[b.side]
}

function reviewLineLocation(comment: DiffReviewComment): string {
  if (comment.side === 'new') return `line ${comment.lineNumber}`
  const removed = `removed line ${comment.lineNumber}`
  return comment.linePath === comment.filePath ? removed : `${removed} of \`${comment.linePath}\``
}

/**
 * Format collected inline diff comments into a single prompt block grouped by
 * file and diff mode in order of appearance, sorted by line within each group.
 */
export function formatDiffReviewPrompt(comments: readonly DiffReviewComment[]): string {
  const valid = comments
    .map((comment) => ({ ...comment, body: comment.body.trim() }))
    .filter((comment) => comment.body.length > 0)
  if (valid.length === 0) return ''

  const groups = new Map<string, DiffReviewComment[]>()
  for (const comment of valid) {
    const key = `${comment.mode}\0${comment.filePath}`
    const list = groups.get(key) ?? []
    list.push(comment)
    groups.set(key, list)
  }

  const lines: string[] = ['Please address these diff review comments:']
  for (const group of groups.values()) {
    const { filePath, mode } = group[0]
    lines.push('')
    lines.push(`File: \`${filePath}\` (${MODE_PROMPT_LABEL[mode]})`)
    for (const comment of [...group].sort(compareReviewLines)) {
      const location = reviewLineLocation(comment)
      const snippet = formatCodeSnippet(comment.lineContent)
      lines.push(snippet ? `- ${location} (${snippet}):` : `- ${location}:`)
      for (const bodyLine of comment.body.split('\n')) {
        lines.push(`  ${bodyLine}`)
      }
    }
  }

  return lines.join('\n')
}

// Review comments live here, keyed by workspace id, so they outlive the Diff
// view: switching views or closing the chat's diff pane keeps them until they
// are sent or cleared. Shaped for useSyncExternalStore.
const NO_REVIEW_COMMENTS: readonly DiffReviewComment[] = []
const reviewCommentsByWorkspace = new Map<string, readonly DiffReviewComment[]>()
const reviewCommentListeners = new Set<() => void>()
let nextReviewCommentId = 1

export function diffReviewComments(workspaceId: string | undefined): readonly DiffReviewComment[] {
  return (workspaceId && reviewCommentsByWorkspace.get(workspaceId)) || NO_REVIEW_COMMENTS
}

export function subscribeDiffReviewComments(listener: () => void): () => void {
  reviewCommentListeners.add(listener)
  return () => {
    reviewCommentListeners.delete(listener)
  }
}

function setDiffReviewComments(workspaceId: string, comments: readonly DiffReviewComment[]): void {
  if (comments.length > 0) reviewCommentsByWorkspace.set(workspaceId, comments)
  else reviewCommentsByWorkspace.delete(workspaceId)
  for (const listener of reviewCommentListeners) listener()
}

/** Save a comment on `target`; a blank body saves nothing. */
export function addDiffReviewComment(workspaceId: string, target: DiffReviewTarget, body: string): void {
  const trimmed = body.trim()
  if (!trimmed) return
  const comment = { ...target, id: String(nextReviewCommentId++), body: trimmed }
  setDiffReviewComments(workspaceId, [...diffReviewComments(workspaceId), comment])
}

export function removeDiffReviewComment(workspaceId: string, id: string): void {
  setDiffReviewComments(workspaceId, diffReviewComments(workspaceId).filter((comment) => comment.id !== id))
}

export function clearDiffReviewComments(workspaceId: string): void {
  setDiffReviewComments(workspaceId, NO_REVIEW_COMMENTS)
}
