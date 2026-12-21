import { useEffect, useState, useCallback, useRef } from 'react'
import { clsx } from 'clsx'
import {
  Copy,
  Scissors,
  ClipboardPaste,
  TextSelect,
  ExternalLink,
  Search,
  Archive,
  ArchiveRestore,
  Trash2,
  MessageSquare,
  Send,
  StickyNote,
  Pencil,
  Pin,
  PinOff,
  SquarePen,
  FolderOpen,
  Workflow as WorkflowIcon,
  Columns2,
} from 'lucide-react'
import type { Terminal as XTerm } from '@xterm/xterm'
import { SPLIT_PANE_SLOTS } from '../../../shared/split-pane'
import { pathsEqual } from '../../../shared/path-compare'
import type { SessionListItem } from '../../../shared/ipc-contracts'
import { useAppStore } from '../store'
import { getSessionTitle } from '../utils/session-title'
import { t } from '../../../shared/i18n'
import type { OpenPathAction } from '../../../shared/editors'
import { runOpenPath } from '../utils/open-path-action'
import { copyText } from '../utils/copy-text'
import { claimEscape, useEscapeSurface } from '../utils/escape-key'
import { isolateText } from '../utils/text-direction'
import { extractTerminalContext } from '../utils/terminal-context'

/**
 * Events that close the menu because the user scrolls. A plain `scroll` event
 * also fires when the app scrolls a box by itself (a live answer following its
 * newest text), which closed the menu the moment it opened.
 */
export const CONTEXT_MENU_USER_SCROLL_EVENTS = ['wheel', 'touchmove'] as const

interface ContextMenuItem {
  id: string
  label: string
  icon?: React.ReactNode
  shortcut?: string
  disabled?: boolean
  divider?: boolean
  action: () => void
}

interface ContextMenuState {
  visible: boolean
  x: number
  y: number
  items: ContextMenuItem[]
}

const MENU_WIDTH = 220
const MENU_ITEM_HEIGHT = 32
const PADDING = 8

export function useContextMenu(): {
  show: (e: React.MouseEvent, items: ContextMenuItem[], more?: Promise<ContextMenuItem[]>) => void
  hide: () => void
  ContextMenuComponent: React.JSX.Element | null
} {
  const [state, setState] = useState<ContextMenuState>({
    visible: false,
    x: 0,
    y: 0,
    items: [],
  })

  const menuRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLElement | null>(null)

  const show = useCallback((e: React.MouseEvent, items: ContextMenuItem[], more?: Promise<ContextMenuItem[]>) => {
    e.preventDefault()
    e.stopPropagation()

    // Remember the element to restore focus to when the menu closes.
    triggerRef.current = findEditableField(e.target) ?? document.activeElement as HTMLElement | null

    // Calculate position, keeping menu within viewport
    let x = e.clientX
    let y = e.clientY
    const viewportWidth = window.innerWidth
    const viewportHeight = window.innerHeight

    if (x + MENU_WIDTH > viewportWidth - PADDING) {
      x = viewportWidth - MENU_WIDTH - PADDING
    }

    const estimatedHeight = items.filter((i) => !i.divider).length * MENU_ITEM_HEIGHT + 20
    if (y + estimatedHeight > viewportHeight - PADDING) {
      y = viewportHeight - estimatedHeight - PADDING
    }

    setState({ visible: true, x, y, items })
    // A slow file lookup must not reopen a dismissed menu or replace a newer one.
    if (more) void more.then((extra) => {
      if (!extra.length) return
      setState((current) => {
        if (!current.visible || current.items !== items) return current
        const combined = [...items, ...extra]
        const height = combined.filter((item) => !item.divider).length * MENU_ITEM_HEIGHT + 20
        return { ...current, items: combined, y: Math.max(PADDING, Math.min(y, viewportHeight - height - PADDING)) }
      })
    })
  }, [])

  const hide = useCallback(() => {
    setState((prev) => ({ ...prev, visible: false }))
  }, [])

  const escapeSurface = useEscapeSurface(state.visible)

  // Close on click outside
  useEffect(() => {
    if (!state.visible) return

    const handleClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        hide()
      }
    }

    const handleEscape = (e: KeyboardEvent) => {
      // Escape closes; Tab dismisses so focus isn't trapped behind the menu.
      // Document listeners run before the chat's window-level Escape handler,
      // which skips the claimed press instead of stopping the running turn.
      if (e.key === 'Tab' || claimEscape(e, escapeSurface)) hide()
    }

    // Delay to avoid immediate close from the same right-click
    const timer = setTimeout(() => {
      document.addEventListener('click', handleClick)
      document.addEventListener('keydown', handleEscape)
    }, 10)

    return () => {
      clearTimeout(timer)
      document.removeEventListener('click', handleClick)
      document.removeEventListener('keydown', handleEscape)
    }
  }, [state.visible, hide, escapeSurface])

  // Close when the user scrolls
  useEffect(() => {
    if (!state.visible) return
    const handleScroll = () => hide()
    for (const type of CONTEXT_MENU_USER_SCROLL_EVENTS) {
      window.addEventListener(type, handleScroll, { capture: true, passive: true })
    }
    return () => {
      for (const type of CONTEXT_MENU_USER_SCROLL_EVENTS) {
        window.removeEventListener(type, handleScroll, { capture: true })
      }
    }
  }, [state.visible, hide])

  // Move focus into the menu when it opens; restore it to the trigger on close.
  useEffect(() => {
    if (state.visible) {
      menuRef.current?.querySelector<HTMLButtonElement>('button:enabled')?.focus()
    } else if (triggerRef.current) {
      triggerRef.current.focus()
      triggerRef.current = null
    }
  }, [state.visible])

  const component = state.visible ? (
    <div
      ref={menuRef}
      role="menu"
      aria-orientation="vertical"
      className="fixed z-[9999] min-w-[180px] rounded-lg border border-border-strong bg-surface py-1 shadow-xl shadow-black/40 animate-fade-in"
      style={{ left: state.x, top: state.y }}
    >
      {state.items.map((item) => {
        if (item.divider) {
          return <div key={item.id} className="my-1 border-t border-border" />
        }

        return (
          <button
            key={item.id}
            role="menuitem"
            onClick={(e) => {
              e.stopPropagation()
              if (!item.disabled) {
                item.action()
                hide()
              }
            }}
            disabled={item.disabled}
            className={clsx(
              'flex w-full items-center gap-2.5 px-3 py-1.5 text-sm transition-colors',
              item.disabled
                ? 'text-faint cursor-not-allowed'
                : 'text-secondary hover:bg-surface-hover hover:text-primary'
            )}
          >
            {item.icon && (
              <span className="w-4 h-4 flex items-center justify-center text-dim">
                {item.icon}
              </span>
            )}
            <span className="flex-1 text-left">{item.label}</span>
            {item.shortcut && (
              <span className="text-xs text-faint ml-4">{item.shortcut}</span>
            )}
          </button>
        )
      })}
    </div>
  ) : null

  return { show, hide, ContextMenuComponent: component }
}

// ─── Built-in Context Menu Items ─────────────────────────────────────────────

function getSelectedText(): string {
  const selection = window.getSelection()
  return selection?.toString() ?? ''
}

/** Input types that hold no editable text, so they get no edit menu. */
const NON_TEXT_INPUT_TYPES = new Set(['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'])
const PASSWORD_INPUT_TYPE = 'password'

type TextControl = HTMLInputElement | HTMLTextAreaElement

function isTextControl(element: HTMLElement): element is TextControl {
  return element.tagName === 'TEXTAREA'
    || (element.tagName === 'INPUT' && !NON_TEXT_INPUT_TYPES.has((element as HTMLInputElement).type))
}

/**
 * True when a field loses focus to an open context menu. A field that saves
 * or closes on blur ignores this blur: the menu gives focus back when it closes.
 */
export function isFocusMovingIntoMenu(event: React.FocusEvent): boolean {
  const next = event.relatedTarget
  return next instanceof Element && next.closest('[role="menu"]') !== null
}

/** The text field a right-click landed in (an input, a textarea or an editable region), if any. */
export function findEditableField(target: EventTarget | null | undefined): HTMLElement | null {
  const element = target as HTMLElement | null | undefined
  if (!element?.tagName) return null
  if (isTextControl(element)) return element
  return element.isContentEditable ? element.closest<HTMLElement>('[contenteditable]') : null
}

export function buildDefaultContextMenu(target?: HTMLElement): ContextMenuItem[] {
  const field = findEditableField(target)
  const control = field && isTextControl(field) ? field : null
  // The chat composer is shared by sessions: its scope tells a switched session apart.
  const scope = field?.dataset.chatComposer
  const draft = control?.value
  const start = control?.selectionStart ?? null
  const end = control?.selectionEnd ?? null
  const selectedText = control && start !== null && end !== null
    ? control.value.slice(start, end)
    : getSelectedText()
  const locked = Boolean(control?.readOnly || control?.disabled)

  // The menu takes focus; give it back with the selection the right-click saw,
  // unless the field changed in the meantime.
  const refocusField = () => {
    if (!field || locked) return false
    if (field.dataset.chatComposer !== scope || control?.value !== draft) return false
    field.focus()
    if (control && start !== null && end !== null) control.setSelectionRange(start, end)
    return document.activeElement === field
  }

  const hasSelection = selectedText.length > 0 && control?.type !== PASSWORD_INPUT_TYPE

  return [
    {
      id: 'copy',
      label: t('common.copy'),
      icon: <Copy size={14} />,
      shortcut: t('contextMenu.shortcuts.copy'),
      disabled: !hasSelection,
      action: () => { if (hasSelection) void copyText(selectedText) },
    },
    {
      id: 'cut',
      label: t('common.cut'),
      icon: <Scissors size={14} />,
      shortcut: t('contextMenu.shortcuts.cut'),
      disabled: !hasSelection || locked,
      action: async () => {
        if (!hasSelection || !await copyText(selectedText)) return
        if (field ? !refocusField() : getSelectedText() !== selectedText) return
        document.execCommand('delete')
      },
    },
    {
      id: 'paste',
      label: t('common.paste'),
      icon: <ClipboardPaste size={14} />,
      shortcut: t('contextMenu.shortcuts.paste'),
      disabled: locked,
      action: async () => {
        try {
          const text = await navigator.clipboard.readText()
          if (!text || (field && !refocusField())) return
          // insertText keeps the undo history and fires the input events React listens to.
          document.execCommand('insertText', false, text)
        } catch {
          // Clipboard API may be blocked
        }
      },
    },
    {
      id: 'divider-1',
      label: '',
      divider: true,
      action: () => {},
    },
    {
      id: 'select-all',
      label: t('common.selectAll'),
      icon: <TextSelect size={14} />,
      shortcut: t('contextMenu.shortcuts.selectAll'),
      action: () => {
        field?.focus()
        if (control) control.select()
        else document.execCommand('selectAll')
      },
    },
    {
      id: 'copy-all',
      label: t('contextMenu.copyAllVisibleText'),
      icon: <Copy size={14} />,
      disabled: !hasSelection,
      action: () => { if (hasSelection) void copyText(selectedText) },
    },
  ]
}

export function buildCodeBlockContextMenu(code: string): ContextMenuItem[] {
  return [
    {
      id: 'copy-code',
      label: t('contextMenu.copyCodeBlock'),
      icon: <Copy size={14} />,
      shortcut: t('contextMenu.shortcuts.copyCodeBlock'),
      action: () => void copyText(code),
    },
    {
      id: 'search-code',
      label: t('contextMenu.searchSelection'),
      icon: <Search size={14} />,
      disabled: !getSelectedText(),
      action: () => {
        const text = getSelectedText()
        if (text) {
          window.piDesktop.system.openExternal(
            `https://www.google.com/search?q=${encodeURIComponent(text)}`
          )
        }
      },
    },
    ...buildDefaultContextMenu(),
  ]
}

export function buildMessageContextMenu(
  messageContent: string,
  onAddToNotes: (text: string) => void
): ContextMenuItem[] {
  const selectedText = getSelectedText()
  const hasSelection = selectedText.length > 0

  return [
    {
      id: 'copy-message',
      label: t('contextMenu.copyMessage'),
      icon: <Copy size={14} />,
      action: () => void copyText(messageContent),
    },
    {
      id: 'copy-selection',
      label: t('contextMenu.copySelection'),
      icon: <Copy size={14} />,
      disabled: !hasSelection,
      action: () => {
        if (hasSelection) void copyText(selectedText)
      },
    },
    {
      id: 'add-to-notes',
      label: hasSelection ? t('contextMenu.addSelectionToNotes') : t('contextMenu.addMessageToNotes'),
      icon: <StickyNote size={14} />,
      action: () => onAddToNotes(hasSelection ? selectedText : messageContent),
    },
    {
      id: 'divider-1',
      label: '',
      divider: true,
      action: () => {},
    },
    ...buildDefaultContextMenu(),
  ]
}

/**
 * Right-click menu for session entries (sidebar Recent Sessions list,
 * Sessions panel rows). Centralizes the Open / Archive / Delete actions
 * so both surfaces show the same behavior.
 */
export interface SessionContextMenuActions {
  onOpen: (session: SessionListItem) => void
  onArchive: (sessionId: string) => void
  onUnarchive: (sessionId: string) => void
  onDelete: (session: SessionListItem) => void
  // Optional: when provided, a "Rename…" item is shown (above Delete). Callers
  // pass this only for the active session, since Pi's rename targets it.
  onRename?: (session: SessionListItem) => void
  // Optional: when provided, a "Workflow Runs" item is shown (below Open). It
  // must open scoped to Pi's header UUID — the identifier runs carry — never
  // the session filename stem.
  onRuns?: (session: SessionListItem) => void
  // Optional: when provided, a Pin or Unpin item is shown (above Archive) for a
  // session that is not archived.
  pin?: {
    isPinned: boolean
    onPin: (sessionId: string) => void
    onUnpin: (sessionId: string) => void
  }
  // Optional: when provided, an "Open beside" item is shown (below Open).
  openBeside?: {
    disabled: boolean
    onOpen: () => void
  }
}

/** Open a session row in a split pane; only a session of an open project can bind. */
export function useSessionOpenBeside(): (session: SessionListItem) => NonNullable<SessionContextMenuActions['openBeside']> {
  const workspaces = useAppStore((state) => state.workspaces)
  const full = useAppStore((state) => state.splitPanes.length >= SPLIT_PANE_SLOTS.length)
  const openSplitPane = useAppStore((state) => state.openSplitPane)
  return (session) => {
    const workspace = workspaces.find((item) => pathsEqual(item.path, session.projectPath))
    return {
      disabled: full || !workspace,
      onOpen: () => { if (workspace) openSplitPane({ workspaceId: workspace.id, sessionPath: session.path }) },
    }
  }
}

/** The pin actions of a session row's menu, bound to the store. */
export function useSessionPinActions(): (sessionId: string) => NonNullable<SessionContextMenuActions['pin']> {
  const pinnedSessions = useAppStore((state) => state.pinnedSessions)
  const pinSession = useAppStore((state) => state.pinSession)
  const unpinSession = useAppStore((state) => state.unpinSession)
  return (sessionId) => ({
    isPinned: sessionId in pinnedSessions,
    onPin: (id) => { void pinSession(id) },
    onUnpin: (id) => { void unpinSession(id) },
  })
}

function sessionPinItem(session: SessionListItem, pin: NonNullable<SessionContextMenuActions['pin']>): ContextMenuItem {
  return pin.isPinned
    ? {
        id: 'session-unpin',
        label: t('contextMenu.unpin'),
        icon: <PinOff size={14} />,
        action: () => pin.onUnpin(session.sessionId),
      }
    : {
        id: 'session-pin',
        label: t('contextMenu.pin'),
        icon: <Pin size={14} />,
        action: () => pin.onPin(session.sessionId),
      }
}

export function buildSessionContextMenu(
  session: SessionListItem,
  isArchived: boolean,
  actions: SessionContextMenuActions
): ContextMenuItem[] {
  const displayName = getSessionTitle(session.name, session.sessionId, session.preview)
  const items: ContextMenuItem[] = [
    {
      id: 'session-open',
      label: t('contextMenu.openSession'),
      icon: <MessageSquare size={14} />,
      action: () => actions.onOpen(session),
    },
    ...(actions.openBeside
      ? [{
          id: 'session-open-beside',
          label: t('splitPane.openBeside'),
          icon: <Columns2 size={14} />,
          disabled: actions.openBeside.disabled,
          action: actions.openBeside.onOpen,
        }]
      : []),
    ...(actions.onRuns
      ? [{
          id: 'session-runs',
          label: t('contextMenu.workflowRuns'),
          icon: <WorkflowIcon size={14} />,
          action: () => actions.onRuns!(session),
        }]
      : []),
    {
      id: 'divider-session-1',
      label: '',
      divider: true,
      action: () => {},
    },
    ...(actions.pin && !isArchived ? [sessionPinItem(session, actions.pin)] : []),
    isArchived
      ? {
          id: 'session-unarchive',
          label: t('contextMenu.unarchive'),
          icon: <ArchiveRestore size={14} />,
          action: () => actions.onUnarchive(session.sessionId),
        }
      : {
          id: 'session-archive',
          label: t('contextMenu.archive'),
          icon: <Archive size={14} />,
          action: () => actions.onArchive(session.sessionId),
        },
  ]

  if (actions.onRename) {
    items.push({
      id: 'session-rename',
      label: t('contextMenu.rename'),
      icon: <Pencil size={14} />,
      action: () => actions.onRename!(session),
    })
  }

  items.push({
    id: 'session-delete',
    label: t('contextMenu.deleteSessionLabel'),
    icon: <Trash2 size={14} />,
    action: async () => {
      // Confirm before destructive action via an in-app themed dialog (not the
      // native window.confirm, which mismatches the theme and leaves the
      // Electron window without keyboard focus). Trash is recoverable when
      // installed; without it, delete is permanent — the wording is honest.
      const ok = await useAppStore.getState().requestConfirm({
        title: t('contextMenu.deleteSessionConfirmTitle'),
        message: t('contextMenu.deleteSessionConfirmMessage', { name: isolateText(displayName) }),
        confirmLabel: t('common.delete'),
        danger: true,
      })
      if (ok) actions.onDelete(session)
    },
  })

  return items
}

/**
 * Right-click menu for the terminal panel. xterm keeps its own selection and
 * reads input from a hidden textarea, so the default menu (DOM selection,
 * textarea value edits) cannot copy from or paste into it.
 */
export function buildTerminalContextMenu(
  terminal: XTerm,
  showShortcuts: boolean,
  onSendToChat?: (text: string) => void,
): ContextMenuItem[] {
  const selectedText = terminal.getSelection()
  const hasSelection = selectedText.length > 0
  const items: ContextMenuItem[] = [
    {
      id: 'terminal-copy',
      label: t('common.copy'),
      icon: <Copy size={14} />,
      shortcut: showShortcuts ? t('contextMenu.shortcuts.copy') : undefined,
      disabled: !hasSelection,
      action: () => { if (hasSelection) void copyText(selectedText) },
    },
    {
      id: 'terminal-paste',
      label: t('common.paste'),
      icon: <ClipboardPaste size={14} />,
      shortcut: showShortcuts ? t('contextMenu.shortcuts.paste') : undefined,
      action: async () => {
        try {
          terminal.paste(await navigator.clipboard.readText())
        } catch {
          // Clipboard API may be blocked
        }
      },
    },
  ]

  if (onSendToChat) {
    const contextText = extractTerminalContext(terminal)
    items.push(
      {
        id: 'divider-terminal-chat',
        label: '',
        divider: true,
        action: () => {},
      },
      {
        id: 'terminal-send-to-chat',
        label: hasSelection ? t('terminal.sendSelectionToChat') : t('terminal.sendOutputToChat'),
        icon: <Send size={14} />,
        disabled: contextText.length === 0,
        action: () => {
          if (contextText.length > 0) onSendToChat(contextText)
        },
      },
    )
  }

  items.push(
    {
      id: 'divider-terminal-1',
      label: '',
      divider: true,
      action: () => {},
    },
    {
      id: 'terminal-select-all',
      label: t('common.selectAll'),
      icon: <TextSelect size={14} />,
      action: () => terminal.selectAll(),
    },
    {
      id: 'terminal-clear',
      label: t('terminal.clearAriaLabel'),
      icon: <Trash2 size={14} />,
      action: () => terminal.clear(),
    },
  )

  return items
}

export function buildLinkContextMenu(url: string): ContextMenuItem[] {
  return [
    {
      id: 'open-link',
      label: t('contextMenu.openLink'),
      icon: <ExternalLink size={14} />,
      action: () => window.piDesktop.system.openExternal(url),
    },
    {
      id: 'copy-link',
      label: t('contextMenu.copyLink'),
      icon: <Copy size={14} />,
      action: () => void copyText(url),
    },
    {
      id: 'divider-1',
      label: '',
      divider: true,
      action: () => {},
    },
    ...buildDefaultContextMenu(),
  ]
}

/**
 * "Open in editor", "Open with system app" and "Show in folder" for a path,
 * read when an item is picked. A null path does nothing.
 */
export function buildOpenPathMenuItems(resolvePath: () => Promise<string | null>, line?: number): ContextMenuItem[] {
  const run = (action: OpenPathAction) => async (): Promise<void> => {
    const path = await resolvePath()
    if (path) await runOpenPath({ action, path, ...(line === undefined ? {} : { line }) })
  }
  return [
    { id: 'open-in-editor', label: t('openPath.openInEditor'), icon: <SquarePen size={14} />, action: run('editor') },
    { id: 'open-with-system', label: t('openPath.openWithSystem'), icon: <ExternalLink size={14} />, action: run('system') },
    {
      id: 'show-in-folder',
      label: window.piDesktop.system.platform === 'win32' ? t('openPath.showInExplorer') : t('openPath.showInFolder'),
      icon: <FolderOpen size={14} />,
      action: run('reveal'),
    },
  ]
}

/**
 * "Copy Path" (relative to the project root) and "Copy Absolute Path" for a
 * file, read when an item is picked; a null path copies nothing. Without
 * `resolveRelativePath` (a file outside the project) only the absolute item shows.
 */
export function buildCopyPathMenuItems(
  resolveAbsolutePath: () => Promise<string | null>,
  resolveRelativePath?: () => Promise<string | null>
): ContextMenuItem[] {
  const copy = (resolve: () => Promise<string | null>) => async (): Promise<void> => {
    const path = await resolve()
    if (path) await copyText(path)
  }
  return [
    ...(resolveRelativePath
      ? [{ id: 'copy-path', label: t('contextMenu.copyPath'), icon: <Copy size={14} />, action: copy(resolveRelativePath) }]
      : []),
    { id: 'copy-absolute-path', label: t('contextMenu.copyAbsolutePath'), icon: <Copy size={14} />, action: copy(resolveAbsolutePath) },
  ]
}
