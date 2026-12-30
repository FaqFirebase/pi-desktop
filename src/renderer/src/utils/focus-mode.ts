export const WORKSPACE_LAYOUT_STORAGE_KEY = 'pi-desktop.workspace-layout'

/** Focus mode masks the usual layout; exiting it restores the user's choices. */
export interface WorkspaceLayout {
  sidebarOpen: boolean
  projectTabsVisible: boolean
  sessionTabsVisible: boolean
  focusMode: boolean
}

export function readWorkspaceLayout(): WorkspaceLayout {
  let saved: Partial<WorkspaceLayout> | null = null
  try {
    const value = localStorage.getItem(WORKSPACE_LAYOUT_STORAGE_KEY)
    if (value) saved = JSON.parse(value)
  } catch {
    // Use the normal layout when storage is unavailable or damaged.
  }
  return {
    sidebarOpen: saved?.sidebarOpen !== false,
    projectTabsVisible: saved?.projectTabsVisible !== false,
    sessionTabsVisible: saved?.sessionTabsVisible !== false,
    focusMode: saved?.focusMode === true,
  }
}

export function toggleWorkspaceLayout(state: WorkspaceLayout, item: keyof WorkspaceLayout): WorkspaceLayout {
  const { sidebarOpen, projectTabsVisible, sessionTabsVisible, focusMode } = state
  const next = { sidebarOpen, projectTabsVisible, sessionTabsVisible, focusMode }
  if (focusMode && item !== 'focusMode') {
    // A request to show a masked panel (e.g. Ctrl+B) must open it on the first press.
    next.focusMode = false
    next[item] = true
  } else {
    next[item] = !state[item]
  }
  try {
    localStorage.setItem(WORKSPACE_LAYOUT_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // The change still applies to this window when storage is unavailable.
  }
  return next
}
