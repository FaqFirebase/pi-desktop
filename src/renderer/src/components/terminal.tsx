import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Terminal as XTerm, type ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import '@xterm/xterm/css/xterm.css'
import { useAppStore } from '../store'
import { useAppliedThemeId } from '../hooks'
import { DEFAULT_SETTINGS } from '../../../shared/default-settings'
import { clsx } from 'clsx'
import { useContextMenu, buildTerminalContextMenu, buildTerminalTabContextMenu } from './context-menu'
import { isNativeClipboardShortcut, usesCtrlClipboardShortcuts } from './terminal-clipboard'
import { ResizeHandle } from './resize-handle'
import { SessionNameInput } from './session-name-input'
import { clampTerminalHeight, DEFAULT_TERMINAL_HEIGHT, MAX_TERMINAL_HEIGHT_RATIO } from '../../../shared/terminal-height'
import { isShellSlot, shellSlotNumber, type TerminalSlot } from '../../../shared/terminal-slot'
import type { Translate } from '../../../shared/i18n'
import { shownSlotFor, tabsFor } from '../terminal-tabs'
import {
  Terminal as TerminalIcon,
  X,
  Maximize2,
  Minimize2,
  Plus,
  Trash2,
} from 'lucide-react'

// Build the xterm color theme from the active app theme's CSS variables so the
// terminal matches whichever theme (dark/light/nord/gruvbox/breeze) is applied.
// Falls back to the dark palette if a variable is missing.
function buildTerminalTheme(): ITheme {
  const css = getComputedStyle(document.documentElement)
  const v = (name: string, fallback: string): string => {
    const value = css.getPropertyValue(name).trim()
    return value || fallback
  }

  const bg = v('--color-app', '#0a0a0a')
  const fg = v('--color-primary', '#d4d4d4')

  return {
    background: bg,
    foreground: fg,
    cursor: fg,
    selectionBackground: v('--cm-selection-bg', '#3b82f666'),
    black: bg,
    red: v('--color-error', '#ef4444'),
    green: v('--color-success', '#22c55e'),
    yellow: v('--color-warning', '#eab308'),
    blue: v('--color-accent', '#3b82f6'),
    magenta: v('--cm-keyword', '#a855f7'),
    cyan: v('--cm-link', '#06b6d4'),
    white: fg,
    brightBlack: v('--color-muted', '#525252'),
    brightRed: v('--color-error', '#f87171'),
    brightGreen: v('--color-success', '#4ade80'),
    brightYellow: v('--color-warning', '#facc15'),
    brightBlue: v('--color-accent', '#60a5fa'),
    brightMagenta: v('--cm-keyword', '#c084fc'),
    brightCyan: v('--cm-link', '#22d3ee'),
    brightWhite: v('--color-secondary', '#ffffff'),
  }
}

// The Terminal Font Size setting, or the unsaved settings draft while the
// Settings view edits it. Falls back to the default.
function selectTerminalFontSize(state: ReturnType<typeof useAppStore.getState>): number {
  return state.settingsDraft.terminalFontSize ?? state.settings?.terminalFontSize ?? DEFAULT_SETTINGS.terminalFontSize
}

// Fit xterm to its container and send the new size to the pty. Skipped while
// the container is hidden (zero size); the resize observer fits it once shown.
function fitAndResize(workspaceId: string, slot: TerminalSlot, container: HTMLElement | null, terminal: XTerm, fit: FitAddon): boolean {
  if (!container?.clientWidth || !container.clientHeight) return false
  fit.fit()
  void window.piDesktop.terminal.resize(workspaceId, terminal.cols, terminal.rows, slot).catch(() => {})
  return true
}

export function TerminalPanel(): React.JSX.Element {
  const workspaces = useAppStore((state) => state.workspaces)
  const activeId = useAppStore((state) => state.activeWorkspace?.id)
  const open = useAppStore((state) => state.terminalOpen)
  return <>{workspaces.map((workspace) => (
    <ProjectTerminal key={`${workspace.id}:${workspace.path}`} workspaceId={workspace.id}
      visible={open && workspace.id === activeId} />
  ))}</>
}

// Lazy creation, then keep xterm (including scrollback) mounted until project closure.
function ProjectTerminal({ workspaceId, visible }: { workspaceId: string; visible: boolean }): React.JSX.Element | null {
  const [opened, setOpened] = useState(visible)
  useEffect(() => {
    if (visible) setOpened(true)
  }, [visible])
  return opened || visible ? <TerminalFrame workspaceId={workspaceId} visible={visible} /> : null
}

// The tab label: the editor, the first shell, or "Terminal 2", "Terminal 3"
// for additional shells.
function slotTabLabel(slot: TerminalSlot, t: Translate): string {
  if (slot === 'editor') return t('terminal.tabs.editor')
  return t('terminal.tabs.shellNumbered', { number: shellSlotNumber(slot) })
}

// The panel around a workspace's terminals: one tab per shell, plus a tab for
// a terminal editor while one runs. A tab strip picks the one shown; every tab
// stays mounted so switching never restarts a PTY.
function TerminalFrame({ workspaceId, visible }: { workspaceId: string; visible: boolean }): React.JSX.Element {
  const { t } = useTranslation()
  const toggleTerminal = useAppStore((state) => state.toggleTerminal)
  const setShownTerminalSlot = useAppStore((state) => state.setShownTerminalSlot)
  const addTerminalTab = useAppStore((state) => state.addTerminalTab)
  const closeTerminalTab = useAppStore((state) => state.closeTerminalTab)
  const renameTerminalTab = useAppStore((state) => state.renameTerminalTab)
  const tabs = useAppStore((state) => tabsFor(state, workspaceId))
  const shownSlot = useAppStore((state) => shownSlotFor(state, workspaceId))
  const tabNames = useAppStore((state) => state.terminalTabNames[workspaceId])
  const { show: showTabMenu, ContextMenuComponent: TabContextMenu } = useContextMenu()
  // The tab whose title is being edited, if any.
  const [renaming, setRenaming] = useState<TerminalSlot | null>(null)

  const [maximized, setMaximized] = useState(false)
  const [height, setHeight] = useState(DEFAULT_TERMINAL_HEIGHT)
  const panelRef = useRef<HTMLDivElement>(null)
  const [programLabels, setProgramLabels] = useState<Partial<Record<TerminalSlot, string>>>({})
  const terminalsRef = useRef<Partial<Record<TerminalSlot, XTerm>>>({})

  const registerTerminal = useCallback((slot: TerminalSlot, terminal: XTerm | null) => {
    if (terminal) terminalsRef.current[slot] = terminal
    else delete terminalsRef.current[slot]
  }, [])
  // An empty label drops the entry, so a reused slot id does not show the
  // program of the tab that used to have it.
  const setProgramLabel = useCallback((slot: TerminalSlot, label: string) => {
    setProgramLabels((labels) => {
      if (!label) {
        const { [slot]: _stale, ...rest } = labels
        return rest
      }
      return { ...labels, [slot]: label }
    })
  }, [])

  const shellTabs = tabs.filter(isShellSlot)

  return (
    <div
      ref={panelRef}
      // Maximized takes the chat pane's full height, so the chat above it keeps
      // no height but stays mounted. Restore returns to the dragged height.
      style={{
        display: visible ? undefined : 'none',
        ...(maximized ? {} : { height, maxHeight: `${MAX_TERMINAL_HEIGHT_RATIO * 100}%` }),
      }}
      className={clsx(
        'flex min-h-0 shrink-0 flex-col border-t border-border bg-app',
        maximized && 'basis-full'
      )}
    >
      <ResizeHandle axis="y" onResize={(delta) => {
        const panel = panelRef.current
        if (!panel?.parentElement) return
        setHeight(clampTerminalHeight(panel.getBoundingClientRect().height - delta, panel.parentElement.clientHeight))
        setMaximized(false)
      }} />
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <TerminalIcon size={14} className="shrink-0 text-dim" />
          <div role="tablist" aria-label={t('terminal.title')} className="flex min-w-0 items-center gap-1 overflow-x-auto">
            {tabs.map((slot) => {
              const label = slotTabLabel(slot, t)
              const customName = tabNames?.[slot]
              const canClose = !(isShellSlot(slot) && shellTabs.length === 1)
              return (
                <div
                  key={slot}
                  className={clsx(
                    'group flex shrink-0 items-center rounded transition-colors',
                    shownSlot === slot ? 'bg-surface-hover text-primary' : 'text-muted hover:text-secondary'
                  )}
                >
                  {renaming === slot ? (
                    <SessionNameInput
                      initialName={customName ?? ''}
                      className="my-0.5 ml-0.5 w-24 px-1 py-0.5 text-xs"
                      placeholder={t('terminal.renameTabPlaceholder')}
                      // An emptied field clears the name; Escape and an unchanged
                      // name report null and must leave the name alone.
                      emptyMeansClear
                      onDone={(name) => {
                        if (name !== null) renameTerminalTab(workspaceId, slot, name)
                        setRenaming(null)
                      }}
                    />
                  ) : (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={shownSlot === slot}
                      onClick={() => setShownTerminalSlot(workspaceId, slot)}
                      onDoubleClick={() => setRenaming(slot)}
                      onContextMenu={(e) => showTabMenu(e, buildTerminalTabContextMenu({
                        canClose,
                        onNew: () => addTerminalTab(workspaceId),
                        onRename: () => setRenaming(slot),
                        onClose: () => closeTerminalTab(workspaceId, slot),
                      }))}
                      title={customName ? `${customName} — ${label}` : label}
                      className="py-0.5 pl-1.5 pr-1 text-xs"
                    >
                      {customName ?? label}
                    </button>
                  )}
                  {/* The last shell tab stays: a workspace always keeps a shell. */}
                  {canClose && renaming !== slot && (
                    <button
                      type="button"
                      onClick={() => closeTerminalTab(workspaceId, slot)}
                      className="rounded p-0.5 opacity-0 transition-opacity hover:text-error group-hover:opacity-100"
                      title={t('terminal.closeTabTitle')}
                      aria-label={t('terminal.closeTabTitle')}
                    >
                      <X size={10} />
                    </button>
                  )}
                </div>
              )
            })}
            <button
              type="button"
              onClick={() => addTerminalTab(workspaceId)}
              className="shrink-0 rounded p-1 text-faint transition-colors hover:text-muted"
              title={t('terminal.newTabTitle')}
              aria-label={t('terminal.newTabTitle')}
            >
              <Plus size={12} />
            </button>
            {TabContextMenu}
          </div>
          <span className="shrink-0 text-[10px] text-faint">
            {programLabels[shownSlot] ?? t('terminal.title')}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            onClick={() => terminalsRef.current[shownSlot]?.clear()}
            className="rounded p-1 text-faint hover:text-muted transition-colors"
            title={t('terminal.clearTitle')}
            aria-label={t('terminal.clearAriaLabel')}
          >
            <Trash2 size={12} />
          </button>
          <button
            onClick={() => setMaximized(!maximized)}
            className="rounded p-1 text-faint hover:text-muted transition-colors"
            title={maximized ? t('terminal.restoreLabel') : t('terminal.maximizeLabel')}
            aria-label={maximized ? t('terminal.restoreLabel') : t('terminal.maximizeLabel')}
          >
            {maximized ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
          </button>
          <button
            onClick={toggleTerminal}
            className="rounded p-1 text-faint hover:text-muted transition-colors"
            title={t('terminal.hideTitle')}
            aria-label={t('terminal.hideTitle')}
          >
            <X size={12} />
          </button>
        </div>
      </div>

      {tabs.map((slot) => (
        <TerminalSession
          key={slot}
          {...{ workspaceId, maximized, registerTerminal, setProgramLabel }}
          slot={slot}
          visible={visible && shownSlot === slot}
        />
      ))}
    </div>
  )
}

interface TerminalSessionProps {
  workspaceId: string
  slot: TerminalSlot
  visible: boolean
  maximized: boolean
  registerTerminal: (slot: TerminalSlot, terminal: XTerm | null) => void
  setProgramLabel: (slot: TerminalSlot, label: string) => void
}

// One PTY's xterm. A shell starts when its tab is first shown and restarts on a
// key after it exits. The editor starts once on mount; its exit closes its tab.
// The editor's PTY is not stopped on unmount: a remount (a changed folder)
// attaches to the running editor, and main stops it with the workspace.
function TerminalSession({ workspaceId, slot, visible, maximized, registerTerminal, setProgramLabel }: TerminalSessionProps): React.JSX.Element {
  const { i18n } = useTranslation()
  const appliedThemeId = useAppliedThemeId()
  const fontSize = useAppStore(selectTerminalFontSize)
  const closeEditorTerminal = useAppStore((state) => state.closeEditorTerminal)
  const isShell = isShellSlot(slot)

  const containerRef = useRef<HTMLDivElement>(null)
  const terminalRef = useRef<XTerm | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const runningRef = useRef(false)
  const { show: showContextMenu, ContextMenuComponent: TerminalContextMenu } = useContextMenu()

  // Start this slot's program unless it is already running or starting.
  const startProgram = useCallback(async (): Promise<void> => {
    const terminal = terminalRef.current
    const fit = fitRef.current
    if (!terminal || !fit || runningRef.current) return
    runningRef.current = true
    fit.fit()
    try {
      const result = await window.piDesktop.terminal.start(workspaceId, {
        cols: terminal.cols,
        rows: terminal.rows,
        slot,
      })
      if (terminalRef.current !== terminal) return
      setProgramLabel(slot, result.shell.split(/[\\/]/).pop() ?? result.shell)
    } catch (err) {
      if (terminalRef.current !== terminal) return
      runningRef.current = false
      if (!isShell) {
        closeEditorTerminal(workspaceId)
        return
      }
      terminal.writeln(`Failed to start terminal: ${err instanceof Error ? err.message : String(err)}`)
    }
  }, [workspaceId, slot, isShell, setProgramLabel, closeEditorTerminal])

  useEffect(() => {
    if (!containerRef.current) return

    const terminal = new XTerm({
      cursorBlink: true,
      convertEol: true,
      fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', 'Fira Code', 'Cascadia Code', monospace",
      // Later changes are applied live by the font size effect below.
      fontSize: selectTerminalFontSize(useAppStore.getState()),
      theme: buildTerminalTheme(),
    })
    const fit = new FitAddon()
    terminal.loadAddon(fit)
    terminal.loadAddon(new WebLinksAddon())
    terminal.open(containerRef.current)
    const platform = window.piDesktop.system.platform
    terminal.attachCustomKeyEventHandler(
      (event) => !isNativeClipboardShortcut(event, platform, terminal.hasSelection())
    )

    terminalRef.current = terminal
    fitRef.current = fit
    registerTerminal(slot, terminal)

    const dataDisposable = terminal.onData((data) => {
      if (!runningRef.current) {
        // With no shell (e.g. after `exit`), the next key starts a new one.
        // That key only restarts: it is not sent to the new shell.
        if (isShell) void startProgram()
        return
      }
      void window.piDesktop.terminal.input(workspaceId, data, slot).catch(() => {})
    })
    const outputCleanup = window.piDesktop.terminal.onData((event) => {
      if (event.workspaceId === workspaceId && event.slot === slot) terminal.write(event.data)
    })
    const exitCleanup = window.piDesktop.terminal.onExit((event) => {
      if (event.workspaceId !== workspaceId || event.slot !== slot) return
      runningRef.current = false
      if (!isShell) {
        closeEditorTerminal(workspaceId)
        return
      }
      terminal.writeln('')
      terminal.writeln(`[process exited with code ${event.exitCode}]`)
      terminal.writeln(i18n.t('terminal.restartHint'))
    })

    const container = containerRef.current
    const observer = new ResizeObserver(() => fitAndResize(workspaceId, slot, container, terminal, fit))
    observer.observe(container)

    return () => {
      observer.disconnect()
      dataDisposable.dispose()
      outputCleanup()
      exitCleanup()
      if (isShell) void window.piDesktop.terminal.stop(workspaceId, slot).catch(() => {})
      runningRef.current = false
      setProgramLabel(slot, '')
      registerTerminal(slot, null)
      terminal.dispose()
      terminalRef.current = null
      fitRef.current = null
    }
  }, [workspaceId, slot, isShell, startProgram, registerTerminal, setProgramLabel, closeEditorTerminal, i18n])

  // Start the shell when the panel is shown. A shell that exited (e.g. the
  // user typed `exit`) also starts fresh the next time the panel is shown.
  // The editor starts once, as soon as it mounts.
  const startNow = isShell ? visible : true
  useEffect(() => {
    if (!startNow || runningRef.current) return
    const timer = window.setTimeout(() => void startProgram(), 0)
    return () => window.clearTimeout(timer)
  }, [startNow, startProgram])

  useEffect(() => {
    if (!visible) return
    const timer = window.setTimeout(() => {
      const terminal = terminalRef.current
      const fit = fitRef.current
      if (terminal && fit && fitAndResize(workspaceId, slot, containerRef.current, terminal, fit)) terminal.focus()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [visible, maximized, workspaceId, slot])

  // Apply Terminal Font Size changes live, then refit so the pty size matches.
  useEffect(() => {
    const terminal = terminalRef.current
    const fit = fitRef.current
    if (!terminal || !fit || terminal.options.fontSize === fontSize) return
    terminal.options.fontSize = fontSize
    fitAndResize(workspaceId, slot, containerRef.current, terminal, fit)
  }, [fontSize, workspaceId, slot])

  // Recolor the live terminal when the app theme changes, without recreating it.
  useEffect(() => {
    if (terminalRef.current) {
      terminalRef.current.options.theme = buildTerminalTheme()
    }
  }, [appliedThemeId])

  return (
    <div
      style={{ display: visible ? undefined : 'none' }}
      className="flex min-h-0 flex-1 overflow-hidden p-2"
    >
      <div
        ref={containerRef}
        className="min-h-0 min-w-0 flex-1"
        onContextMenu={(e) => {
          const terminal = terminalRef.current
          if (terminal) {
            showContextMenu(
              e,
              buildTerminalContextMenu(terminal, usesCtrlClipboardShortcuts(window.piDesktop.system.platform))
            )
          }
        }}
      />
      {TerminalContextMenu}
    </div>
  )
}
