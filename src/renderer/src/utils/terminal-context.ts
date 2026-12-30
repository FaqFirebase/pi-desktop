// Read selection or recent output from a workspace's live xterm instance so
// `@terminal` and the terminal panel's "Send to chat" action can attach it to
// the composer without adding an IPC round-trip.

export const DEFAULT_TERMINAL_CONTEXT_LINES = 150

export interface TerminalBufferLineLike {
  readonly isWrapped: boolean
  translateToString(trimRight?: boolean): string
}

export interface TerminalBufferLike {
  readonly length: number
  getLine(y: number): TerminalBufferLineLike | undefined
}

export interface TerminalReadable {
  getSelection(): string
  readonly buffer: { readonly active: TerminalBufferLike }
}

/**
 * Return the active selection when non-empty; otherwise return up to
 * `maxLines` trailing logical lines from the active scrollback buffer,
 * joining soft-wrapped rows and trimming trailing blank lines.
 */
export function extractTerminalContext(
  terminal: TerminalReadable,
  maxLines: number = DEFAULT_TERMINAL_CONTEXT_LINES,
): string {
  const selected = terminal.getSelection()
  if (selected.trim().length > 0) return selected.trimEnd()

  const active = terminal.buffer.active
  if (active.length === 0 || maxLines <= 0) return ''

  // Find the last non-empty row so empty viewport padding below the prompt is skipped.
  let lastNonEmpty = active.length - 1
  while (lastNonEmpty >= 0) {
    const line = active.getLine(lastNonEmpty)
    if (line && line.translateToString(true).length > 0) break
    lastNonEmpty -= 1
  }
  if (lastNonEmpty < 0) return ''

  // Walk backwards assembling logical (wrapped) lines until we have `maxLines`.
  const logicalLines: string[] = []
  let row = lastNonEmpty
  while (row >= 0 && logicalLines.length < maxLines) {
    let start = row
    while (start > 0 && active.getLine(start)?.isWrapped) {
      start -= 1
    }
    let text = ''
    for (let i = start; i <= row; i++) {
      const part = active.getLine(i)
      if (!part) continue
      // Only trim right on the final segment of a wrapped logical line.
      text += part.translateToString(i === row)
    }
    logicalLines.push(text)
    row = start - 1
  }

  logicalLines.reverse()
  return logicalLines.join('\n').trimEnd()
}

type TerminalContextReader = () => string

const workspaceTerminalReaders = new Map<string, TerminalContextReader>()

export function registerWorkspaceTerminalReader(workspaceId: string, reader: TerminalContextReader): void {
  workspaceTerminalReaders.set(workspaceId, reader)
}

export function unregisterWorkspaceTerminalReader(workspaceId: string, reader: TerminalContextReader): void {
  if (workspaceTerminalReaders.get(workspaceId) === reader) {
    workspaceTerminalReaders.delete(workspaceId)
  }
}

export function readWorkspaceTerminalContext(workspaceId: string): string {
  return workspaceTerminalReaders.get(workspaceId)?.() ?? ''
}
