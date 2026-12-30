import { useEffect, useMemo } from 'react'
import { SPLIT_PANE_SLOTS, type SplitPaneSlot } from '../../../shared/split-pane'
import { ResizeHandle } from './resize-handle'
import { QuickChatApp } from '../quick-chat/quick-chat-app'
import { useAppStore, type SplitColumn, type SplitPaneEntry } from '../store'
import { splitDropTargets } from './split-drag'
import { ErrorBoundary } from './error-boundary'
import { SplitColumnHeader } from './split-column-header'
import { useTranslation } from 'react-i18next'
import { pathsEqual } from '../../../shared/path-compare'
import { getSessionTitle } from '../utils/session-title'

/** The narrowest a chat column gets while panes are open, main and panes alike. */
export const MIN_COLUMN_WIDTH = 320

/** The main chat's column header while panes are open: the active session's name. */
export function MainColumnHeader(): React.JSX.Element | null {
  const { t } = useTranslation()
  const open = useAppStore((state) => state.splitPanes.length > 0)
  const sessionState = useAppStore((state) => state.sessionState)
  const session = useAppStore((state) => state.sessionState?.sessionFile
    ? state.sessionList.find((item) => pathsEqual(item.path, state.sessionState!.sessionFile!))
    : undefined)
  const runtimeName = useAppStore((state) => state.activeSessionRuntimeId ? state.sessionRuntimes[state.activeSessionRuntimeId]?.sessionName : null)
  if (!open) return null
  // Same rule as the session tabs.
  const name = sessionState?.sessionName?.trim() || session?.name?.trim() || runtimeName || null
  const title = session ? getSessionTitle(name, session.sessionId, session.preview) : name || t('workspaceTabs.newSessionFallback')
  return <SplitColumnHeader title={title} />
}

/**
 * Chat columns beside the main chat. Each pane runs the Quick Chat view on its
 * own slot, so its session streams, answers approvals and takes prompts while
 * the main chat shows another session. Kept mounted while hidden, so drafts
 * and scroll positions survive other views.
 */
export function SplitPanes({ hidden }: { hidden: boolean }): React.JSX.Element | null {
  const panes = useAppStore((state) => state.splitPanes)
  const order = useAppStore((state) => state.splitOrder)
  const closeSplitPane = useAppStore((state) => state.closeSplitPane)
  const setSplitPaneRuntime = useAppStore((state) => state.setSplitPaneRuntime)
  const resizeSplitColumns = useAppStore((state) => state.resizeSplitColumns)
  // Stable per slot, so a pane reports its runtime only when it changes.
  const reportRuntime = useMemo(() => Object.fromEntries(SPLIT_PANE_SLOTS.map((slot) => [slot, (runtimeId: string | null) => setSplitPaneRuntime(slot, runtimeId)])), [setSplitPaneRuntime])

  // A reloaded window starts with no panes: release whatever main still binds for them.
  useEffect(() => {
    for (const slot of SPLIT_PANE_SLOTS) {
      window.piDesktop.splitPanes[slot].newDraft().catch((error: unknown) => console.error('[split-pane] Failed to release a pane:', error))
    }
  }, [])

  // Dragging the bar between two columns moves width between those two only.
  const resize = (left: SplitColumn, right: SplitColumn, delta: number): void => {
    const width = (column: SplitColumn): number =>
      document.querySelector(`[data-split-column="${column}"]`)?.getBoundingClientRect().width ?? 0
    const pair = width(left) + width(right)
    if (pair <= 2 * MIN_COLUMN_WIDTH) return
    const leftWidth = Math.min(Math.max(width(left) + delta, MIN_COLUMN_WIDTH), pair - MIN_COLUMN_WIDTH)
    resizeSplitColumns(left, right, leftWidth / pair)
  }

  if (panes.length === 0) return null
  return (
    // Panes sit in the row beside the main chat, each sized by its share (flex grow).
    <div className={hidden ? 'hidden' : 'contents'}>
      {panes.map((pane) => {
        const index = order.indexOf(pane.slot)
        const offset = index - order.indexOf('main')
        // Each pane owns the divider towards main, even when main is on its right.
        return (
          <div key={pane.slot} className="flex" style={{ order: offset, flex: `${pane.weight} 1 0%`, minWidth: MIN_COLUMN_WIDTH }}>
            {offset > 0 && <ResizeHandle onResize={(delta) => resize(order[index - 1], pane.slot, delta)} />}
            <section
              data-split-slot={pane.slot}
              data-split-column={pane.slot}
              {...splitDropTargets[pane.slot]}
              className={`relative flex min-w-0 flex-1 flex-col overflow-hidden border-border bg-app ${offset > 0 ? 'border-l' : 'border-r'}`}
            >
              <ErrorBoundary>
                <QuickChatApp
                  api={window.piDesktop.splitPanes[pane.slot]}
                  pane={{
                    slot: pane.slot,
                    target: pane.target, focus: pane.focus, onClose: () => closeSplitPane(pane.slot), onRuntime: reportRuntime[pane.slot],
                    otherRuntimeIds: runtimesOutside(panes, pane.slot),
                  }}
                />
              </ErrorBoundary>
            </section>
            {offset < 0 && <ResizeHandle onResize={(delta) => resize(pane.slot, order[index + 1], delta)} />}
          </div>
        )
      })}
    </div>
  )
}

function runtimesOutside(panes: readonly SplitPaneEntry[], slot: SplitPaneSlot): string[] {
  return panes.flatMap((pane) => pane.slot !== slot && pane.runtimeId ? [pane.runtimeId] : [])
}
