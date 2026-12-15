/**
 * The PTYs a workspace can own: one or more shells, and a terminal editor that
 * "Open in editor" starts beside them. The first shell is `shell`; every
 * additional shell is `shell-2`, `shell-3`, ... The editor keeps the fixed
 * `editor` id.
 */
export const SHELL_TERMINAL_SLOT = 'shell'
export const EDITOR_TERMINAL_SLOT = 'editor'
export const DEFAULT_TERMINAL_SLOT = SHELL_TERMINAL_SLOT

/** `shell`, or `shell-<n>` for n ≥ 2. */
export type ShellTerminalSlot = 'shell' | `shell-${number}`

export type TerminalSlot = ShellTerminalSlot | 'editor'

export const EDITOR_TERMINAL_KEY_SUFFIX = `#${EDITOR_TERMINAL_SLOT}`

// A slot id is the workspace id plus at most this many characters; anything
// longer is a malformed renderer payload, not a slot.
const MAX_SHELL_INDEX_DIGITS = 9
const SHELL_SLOT_PATTERN = new RegExp(`^shell-[1-9][0-9]{0,${MAX_SHELL_INDEX_DIGITS - 1}}$`)

export function isTerminalSlot(value: unknown): value is TerminalSlot {
  if (typeof value !== 'string') return false
  if (value === SHELL_TERMINAL_SLOT || value === EDITOR_TERMINAL_SLOT) return true
  if (!SHELL_SLOT_PATTERN.test(value)) return false
  return Number(value.slice('shell-'.length)) >= 2
}

export function isShellSlot(slot: TerminalSlot): slot is ShellTerminalSlot {
  return slot !== EDITOR_TERMINAL_SLOT
}

/** The 1-based position of a shell slot: `shell` is 1, `shell-2` is 2. */
export function shellSlotNumber(slot: ShellTerminalSlot): number {
  return slot === SHELL_TERMINAL_SLOT ? 1 : Number(slot.slice('shell-'.length))
}

/** The shell slot at a 1-based position: 1 -> `shell`, 2 -> `shell-2`. */
export function shellSlotAt(index: number): ShellTerminalSlot {
  return index <= 1 ? SHELL_TERMINAL_SLOT : `shell-${index}`
}

/** The lowest shell slot no taken slot uses. */
export function nextShellSlot(taken: readonly TerminalSlot[]): ShellTerminalSlot {
  const used = new Set(taken.filter(isShellSlot).map(shellSlotNumber))
  let index = 1
  while (used.has(index)) index++
  return shellSlotAt(index)
}

/** The PTY pool key of one slot. The first shell keeps the bare workspace id. */
export function terminalKey(workspaceId: string, slot: TerminalSlot): string {
  return slot === SHELL_TERMINAL_SLOT ? workspaceId : `${workspaceId}#${slot}`
}

/** Is `key` the pool key of any of `workspaceId`'s terminals? */
export function isWorkspaceTerminalKey(workspaceId: string, key: string): boolean {
  return key === workspaceId || key.startsWith(`${workspaceId}#`)
}