import type { ShellTerminalSlot, TerminalSlot } from '../../shared/terminal-slot'
import { SHELL_TERMINAL_SLOT, nextShellSlot } from '../../shared/terminal-slot'

/**
 * The terminal panel's tabs per workspace: one or more shells plus, while a
 * terminal editor runs, the editor tab. Only the ids live here; the PTYs behind
 * them are owned by main and are not persisted across a restart.
 */
export interface TerminalTabsState {
  terminalTabs: Record<string, TerminalSlot[]>
  shownTerminalSlot: Record<string, TerminalSlot>
  // User-given tab titles, keyed per workspace and slot. A tab with no entry
  // shows its position label ("Terminal 2").
  terminalTabNames: Record<string, Partial<Record<TerminalSlot, string>>>
}

/**
 * The tabs of a workspace that never opened one. One shared array, never
 * mutated: a store selector returning it must stay reference-stable or the
 * component re-renders on every store change.
 */
const DEFAULT_TABS: TerminalSlot[] = [SHELL_TERMINAL_SLOT]

/**
 * The name the user gave a tab, or undefined for the default position label.
 * Names are not persisted: the tabs themselves are not either.
 */
export function tabNameFor(state: TerminalTabsState, workspaceId: string, slot: TerminalSlot): string | undefined {
  return state.terminalTabNames[workspaceId]?.[slot]
}

/**
 * Name a tab. An empty or unchanged name drops the custom title, so the tab
 * shows its position label again.
 */
export function withTabName(state: TerminalTabsState, workspaceId: string, slot: TerminalSlot, name: string): TerminalTabsState {
  const perWorkspace = { ...state.terminalTabNames[workspaceId] }
  const trimmed = name.trim()
  if (trimmed) perWorkspace[slot] = trimmed
  else delete perWorkspace[slot]
  return { ...state, terminalTabNames: { ...state.terminalTabNames, [workspaceId]: perWorkspace } }
}

/** The tabs a workspace shows; a workspace with none shows its first shell. */
export function tabsFor(state: TerminalTabsState, workspaceId: string): TerminalSlot[] {
  return state.terminalTabs[workspaceId] ?? DEFAULT_TABS
}

/** The tab the panel shows, falling back to the first existing tab. */
export function shownSlotFor(state: TerminalTabsState, workspaceId: string): TerminalSlot {
  const tabs = tabsFor(state, workspaceId)
  const shown = state.shownTerminalSlot[workspaceId]
  if (shown && tabs.includes(shown)) return shown
  return tabs[0] ?? SHELL_TERMINAL_SLOT
}

/** Open one more shell tab next to the existing ones and show it. */
export function withNewShellTab(state: TerminalTabsState, workspaceId: string): TerminalTabsState & { opened: ShellTerminalSlot } {
  const tabs = tabsFor(state, workspaceId)
  const slot = nextShellSlot(tabs)
  return {
    ...state,
    terminalTabs: { ...state.terminalTabs, [workspaceId]: [...tabs, slot] },
    shownTerminalSlot: { ...state.shownTerminalSlot, [workspaceId]: slot },
    opened: slot,
  }
}

/**
 * Does closing `slot` remove a tab? False for the last shell tab (a workspace
 * always has a shell) and for a slot the workspace does not have. The caller
 * reads this after withoutTerminalTab to know whether a PTY is left behind.
 */
export function removesTab(state: TerminalTabsState, workspaceId: string, slot: TerminalSlot): boolean {
  const tabs = tabsFor(state, workspaceId)
  if (!tabs.includes(slot)) return false
  return tabs.some((tab) => tab !== slot && tab !== 'editor')
}

/**
 * Close one tab. Closing the shown tab shows its right neighbour, else its
 * left one. The last shell tab is never closed: a workspace always has a shell.
 */
export function withoutTerminalTab(state: TerminalTabsState, workspaceId: string, slot: TerminalSlot): TerminalTabsState {
  const tabs = tabsFor(state, workspaceId)
  const index = tabs.indexOf(slot)
  if (index === -1) return state
  const remaining = tabs.filter((tab) => tab !== slot)
  if (!remaining.some((tab) => tab !== 'editor')) return state
  const shown = shownSlotFor(state, workspaceId)
  const nextShown = shown !== slot ? shown : (remaining[index] ?? remaining[index - 1] ?? remaining[0])
  return {
    ...state,
    terminalTabs: { ...state.terminalTabs, [workspaceId]: remaining },
    shownTerminalSlot: { ...state.shownTerminalSlot, [workspaceId]: nextShown },
    terminalTabNames: { ...state.terminalTabNames, [workspaceId]: namesWithout(state, workspaceId, slot) },
  }
}

/** A terminal editor started in `workspaceId`: list it once and show it. */
export function withEditorTerminal(state: TerminalTabsState, workspaceId: string): TerminalTabsState {
  const tabs = tabsFor(state, workspaceId)
  return {
    ...state,
    terminalTabs: {
      ...state.terminalTabs,
      [workspaceId]: tabs.includes('editor') ? tabs : [...tabs, 'editor'],
    },
    shownTerminalSlot: { ...state.shownTerminalSlot, [workspaceId]: 'editor' },
  }
}

/** The editor exited: drop its tab, falling back to the last shell. */
export function withoutEditorTerminal(state: TerminalTabsState, workspaceId: string): TerminalTabsState {
  const tabs = tabsFor(state, workspaceId)
  if (!tabs.includes('editor')) return state
  const remaining = tabs.filter((tab) => tab !== 'editor')
  const shown = shownSlotFor(state, workspaceId)
  return {
    ...state,
    terminalTabs: { ...state.terminalTabs, [workspaceId]: remaining },
    terminalTabNames: { ...state.terminalTabNames, [workspaceId]: namesWithout(state, workspaceId, 'editor') },
    shownTerminalSlot: {
      ...state.shownTerminalSlot,
      [workspaceId]: shown === 'editor' ? (remaining[remaining.length - 1] ?? SHELL_TERMINAL_SLOT) : shown,
    },
  }
}

/** Forget every tab of a workspace whose project was closed. */
export function withoutWorkspaceTabs(state: TerminalTabsState, workspaceId: string): TerminalTabsState {
  const { [workspaceId]: _tabs, ...terminalTabs } = state.terminalTabs
  const { [workspaceId]: _shown, ...shownTerminalSlot } = state.shownTerminalSlot
  const { [workspaceId]: _names, ...terminalTabNames } = state.terminalTabNames
  return { terminalTabs, shownTerminalSlot, terminalTabNames }
}

/** One workspace's tab names without the entry of a closed slot. */
function namesWithout(state: TerminalTabsState, workspaceId: string, slot: TerminalSlot): Partial<Record<TerminalSlot, string>> {
  const names = { ...state.terminalTabNames[workspaceId] }
  delete names[slot]
  return names
}