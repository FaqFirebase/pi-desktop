import { useEffect, useMemo } from 'react'
import { clsx } from 'clsx'
import { SPLIT_PANE_SLOTS } from '../../../shared/split-pane'
import { QuickChatApp } from '../quick-chat/quick-chat-app'
import { useAppStore } from '../store'
import { ErrorBoundary } from './error-boundary'

/**
 * Chat columns beside the main chat. Each pane runs the Quick Chat view on its
 * own slot, so its session streams, answers approvals and takes prompts while
 * the main chat shows another session. Kept mounted while hidden, so drafts
 * and scroll positions survive other views.
 */
export function SplitPanes({ hidden }: { hidden: boolean }): React.JSX.Element | null {
  const panes = useAppStore((state) => state.splitPanes)
  const closeSplitPane = useAppStore((state) => state.closeSplitPane)
  const setSplitPaneRuntime = useAppStore((state) => state.setSplitPaneRuntime)
  // Stable per slot, so a pane reports its runtime only when it changes.
  const reportRuntime = useMemo(() => Object.fromEntries(SPLIT_PANE_SLOTS.map((slot) => [slot, (runtimeId: string | null) => setSplitPaneRuntime(slot, runtimeId)])), [setSplitPaneRuntime])

  // A reloaded window starts with no panes: release whatever main still binds for them.
  useEffect(() => {
    for (const slot of SPLIT_PANE_SLOTS) {
      window.piDesktop.splitPanes[slot].newDraft().catch((error: unknown) => console.error('[split-pane] Failed to release a pane:', error))
    }
  }, [])

  if (panes.length === 0) return null
  return (
    // Each pane is as wide as the main chat.
    <div className={clsx('flex min-w-0', hidden && 'hidden')} style={{ flex: `${panes.length} 1 0%` }}>
      {panes.map((pane) => (
        <section key={pane.slot} data-split-slot={pane.slot} className="flex min-w-[320px] flex-1 flex-col overflow-hidden border-l border-border bg-app">
          <ErrorBoundary>
            <QuickChatApp
              api={window.piDesktop.splitPanes[pane.slot]}
              pane={{ target: pane.target, focus: pane.focus, onClose: () => closeSplitPane(pane.slot), onRuntime: reportRuntime[pane.slot] }}
            />
          </ErrorBoundary>
        </section>
      ))}
    </div>
  )
}
