import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Focus, PanelsTopLeft } from 'lucide-react'
import { clsx } from 'clsx'
import { useEscapeToClose } from '../hooks'
import { useAppStore } from '../store'
import { activeShortcuts } from '../utils/app-shortcuts'
import { formatShortcut } from '../../../shared/keyboard-shortcuts'

function LayoutMenu(): React.JSX.Element {
  const { t } = useTranslation()
  const sidebarOpen = useAppStore((state) => state.sidebarOpen)
  const projectTabsVisible = useAppStore((state) => state.projectTabsVisible)
  const sessionTabsVisible = useAppStore((state) => state.sessionTabsVisible)
  const toggleLayout = useAppStore((state) => state.toggleLayout)
  const [open, setOpen] = useState(false)
  const panelId = useId()
  const container = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)

  useEscapeToClose(open, () => {
    setOpen(false)
    trigger.current?.focus()
  })
  useEffect(() => {
    if (!open) return
    const dismiss = (event: MouseEvent): void => {
      if (!container.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', dismiss)
    return () => document.removeEventListener('mousedown', dismiss)
  }, [open])

  return (
    <div
      ref={container}
      className="relative"
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false)
      }}
    >
      <button
        type="button"
        ref={trigger}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        className="flex h-6 items-center gap-1.5 rounded px-1.5 text-muted transition-colors hover:bg-surface-hover hover:text-primary focus-visible:ring-2 focus-visible:ring-focus aria-expanded:bg-card aria-expanded:text-primary"
        onClick={() => setOpen((shown) => !shown)}
      >
        <PanelsTopLeft size={14} aria-hidden="true" />
        {t('workspaceLayout.layout')}
      </button>
      {open && (
        <div
          id={panelId}
          role="group"
          aria-label={t('workspaceLayout.layout')}
          className="absolute bottom-full start-0 z-50 mb-1 w-max min-w-44 max-w-[80vw] rounded-lg border border-border-strong bg-surface p-1 shadow-lg"
        >
          {([
            ['sidebarOpen', sidebarOpen, t('settings.shortcuts.sidebar')],
            ['projectTabsVisible', projectTabsVisible, t('workspaceLayout.projectTabs')],
            ['sessionTabsVisible', sessionTabsVisible, t('workspaceLayout.sessionTabs')],
          ] as const).map(([item, checked, label]) => (
            <label key={item} className="flex min-h-8 cursor-pointer items-center gap-2 rounded px-2 py-1 text-secondary hover:bg-surface-hover hover:text-primary">
              <input type="checkbox" checked={checked} onChange={() => toggleLayout(item)} className="accent-accent" />
              {label}
            </label>
          ))}
        </div>
      )}
    </div>
  )
}

export function FocusModeControls(): React.JSX.Element {
  const { t } = useTranslation()
  const focusMode = useAppStore((state) => state.focusMode)
  const toggleLayout = useAppStore((state) => state.toggleLayout)
  const shortcut = useAppStore((state) => activeShortcuts(state).focusMode)
  const action = focusMode ? t('workspaceLayout.exitFocusMode') : t('workspaceLayout.focusMode')
  return (
    <div className="me-2 flex shrink-0 items-center gap-0.5">
      {!focusMode && <LayoutMenu />}
      <button
        type="button"
        onClick={() => toggleLayout('focusMode')}
        title={shortcut ? t('settings.shortcuts.actionWithShortcut', {
          action, shortcut: formatShortcut(shortcut, window.piDesktop.system.platform),
        }) : action}
        aria-label={action}
        className={clsx(
          'flex h-6 min-w-6 items-center justify-center gap-1.5 rounded transition-colors hover:bg-surface-hover hover:text-primary focus-visible:ring-2 focus-visible:ring-focus',
          focusMode ? 'bg-accent-bg px-1.5 text-accent-fg' : 'text-muted'
        )}
      >
        <Focus size={14} aria-hidden="true" />
        {focusMode && action}
      </button>
    </div>
  )
}
