import { useEffect, useLayoutEffect, useMemo, useRef, useCallback, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { RELOAD_COMMAND_NAME, useAppStore, type ChatSidePanel } from './store'
import { getAppliedThemeId, subscribeAppliedTheme } from './utils/theme'
import { DEFAULT_SETTINGS } from '../../shared/default-settings'
import { withGuiCommands, type GuiCommand, type PiCommand } from '../../shared/pi-command'
import { DEFAULT_AGENT_ENGINE_LABEL, agentEngineLabel } from '../../shared/agent-engine-label'
import type { WorkspaceActivationIntent } from '../../shared/ipc-contracts'
import type { ChatWidth } from '../../shared/chat-width'
import { t } from '../../shared/i18n'
import { isImeComposing } from './utils/ime-composing'
import { claimEscape, useEscapeSurface } from './utils/escape-key'
import { currentNavigationType, launchView } from './utils/launch-view'

/**
 * Subscribes to Pi events from the main process and routes them to the store.
 * Must be called once in the top-level component tree.
 */
export function usePiEvents(): void {
  const receivePiEvent = useAppStore((state) => state.receivePiEvent)
  const handlePendingPromptCounts = useAppStore((state) => state.handlePendingPromptCounts)
  const handleWorkspaceActivity = useAppStore((state) => state.handleWorkspaceActivity)
  const handleSessionRuntime = useAppStore((state) => state.handleSessionRuntime)
  const handleUnreadSessions = useAppStore((state) => state.handleUnreadSessions)
  const recoverPendingPrompts = useAppStore((state) => state.recoverPendingPrompts)

  useEffect(() => {
    // Subscribe to Pi events (status changes arrive here too, as 'status_change').
    const unsubscribeEvent = window.piDesktop.onEvent(receivePiEvent)
    const unsubscribeCounts = window.piDesktop.onPendingPrompts(handlePendingPromptCounts)
    const unsubscribeActivity = window.piDesktop.onWorkspaceActivity(handleWorkspaceActivity)
    const unsubscribeUnread = window.piDesktop.onUnreadSessions(handleUnreadSessions)
    const unsubscribeSessionRuntime = window.piDesktop.onSessionRuntime(handleSessionRuntime)
    const unsubscribeRuntimeState = window.piDesktop.onRuntimeState(({ runtimeId }) => {
      // A model/thinking switch made in another window (e.g. secondary view) changed
      // engine state for that runtime. Re-read get_state so the model button
      // and thinking level of the session this window is viewing stay true.
      if (useAppStore.getState().activeSessionRuntimeId === runtimeId) {
        void useAppStore.getState().refreshSessionState()
      }
    })

    // A desktop-notification click hands the renderer the switch intent so the
    // usual streaming/dirty-editor confirms still run; landing on chat shows
    // the finished (or waiting) turn the notification was about.
    const activateWorkspaceIntent = (intent: WorkspaceActivationIntent): void => {
      const state = useAppStore.getState()
      const { workspaceId, sessionPath, runtimeId } = intent

      void (async () => {
        // A stale intent for a removed workspace must not run confirm dialogs
        // for a doomed switch. An empty list means it just hasn't loaded yet
        // (boot); an unknown id means a workspace the popup (or anything
        // else) created in the background that this window hasn't seen —
        // re-read the list before deciding, instead of silently dropping the
        // navigation.
        let known = state.workspaces.some((ws) => ws.id === workspaceId)
        if (!known && state.workspaces.length > 0) {
          try {
            await useAppStore.getState().loadWorkspaces()
            known = useAppStore.getState().workspaces.some((ws) => ws.id === workspaceId)
          } catch {
            // Fall through: a refresh failure keeps the previous knowledge.
          }
        }
        if (!known && useAppStore.getState().workspaces.length > 0) return

        if (runtimeId && !sessionPath) {
          if (await useAppStore.getState().activateRuntime(workspaceId, runtimeId)) {
            useAppStore.getState().setCurrentView('chat')
          }
          return
        }
        if (sessionPath) {
          if (useAppStore.getState().activeWorkspace?.id !== workspaceId) {
            if (!(await useAppStore.getState().activateWorkspace(workspaceId, { awaitingSession: true }))) return
          }
          const workspace = useAppStore.getState().activeWorkspace
          if (!workspace) return
          await useAppStore.getState().switchSession(sessionPath, workspace.path)
          useAppStore.getState().setCurrentView('chat')
          return
        }
        const current = useAppStore.getState()
        if (current.activeWorkspace?.id === workspaceId) {
          if (current.currentView !== 'chat') current.setCurrentView('chat')
          return
        }
        const switched = await current.activateWorkspace(workspaceId)
        if (switched) useAppStore.getState().setCurrentView('chat')
      })()
    }
    const unsubscribeActivate = window.piDesktop.onActivateWorkspace((intent) => {
      // Main stashes every click's intent in case this broadcast never lands
      // (boot/reload race). It did land — consume the stash so a later boot
      // cannot replay a long-stale activation.
      void window.piDesktop.workspace.takePendingActivation().catch(() => undefined)
      activateWorkspaceIntent(intent)
    })

    // A reload leaves the dialog slot empty while main still holds the prompt.
    void recoverPendingPrompts()

    // A notification clicked while no window existed stashed its intent in
    // main; deliver it now that the subscriptions above are live.
    void window.piDesktop.workspace
      .takePendingActivation()
      .then((intent) => {
        if (intent) activateWorkspaceIntent(intent)
      })
      .catch(() => {
        // Non-fatal: the user can switch manually.
      })

    return () => {
      unsubscribeEvent()
      unsubscribeCounts()
      unsubscribeActivity()
      unsubscribeUnread()
      unsubscribeSessionRuntime()
      unsubscribeRuntimeState()
      unsubscribeActivate()
    }
  }, [receivePiEvent, handlePendingPromptCounts, handleWorkspaceActivity, handleUnreadSessions, handleSessionRuntime, recoverPendingPrompts])
}

/** Open alongside the current project, keeping its agent and terminal alive. */
export async function openProject(): Promise<void> {
  const path = await window.piDesktop.system.openDialog({ title: t('dialogs.openProject.title') })
  if (path && await useAppStore.getState().openFolderAsWorkspace(path)) {
    useAppStore.getState().setWorkflowPanelOpen(false)
  }
}

/**
 * Subscribes to menu actions from the application menu.
 */
export function useMenuActions(): void {
  const createNewSession = useAppStore((state) => state.createNewSession)
  const setCurrentView = useAppStore((state) => state.setCurrentView)

  useEffect(() => {
    const unsubscribe = window.piDesktop.onMenuAction((action) => {
      switch (action) {
        case 'menu:new-session':
          createNewSession()
          break
        case 'menu:close-session': {
          const state = useAppStore.getState()
          const runtimeId = sessionTabToClose(state)
          if (runtimeId) void state.closeSessionTab(runtimeId)
          break
        }
        case 'menu:settings':
          setCurrentView('settings')
          break
        case 'menu:new-workspace':
        case 'menu:open-project':
          void openProject()
          break
      }
    })

    return unsubscribe
  }, [createNewSession, setCurrentView])
}

/**
 * The workflow navigator's scope, as the store holds it. Structural so the
 * predicate below can be exercised without building a whole store state.
 */
interface WorkflowPanelScope {
  workflowPanelOpen: boolean
  workflowPanelFilter: string | null
  workflowPanelWorkspaceId: string | null
}

/**
 * Whether the global "All Workflows" surface owns the main pane — the navigator
 * opened with neither a session nor a project scope. Session-scoped and
 * project-scoped runs render in the docked panel instead and leave the current
 * view on screen. Shared so every consumer (main pane, workspace tabs, sidebar,
 * chat scroll) agrees on what "global" means.
 */
export function isGlobalWorkflowOpen(scope: WorkflowPanelScope): boolean {
  return (
    scope.workflowPanelOpen && !scope.workflowPanelFilter && scope.workflowPanelWorkspaceId === null
  )
}

/** Component-side subscription to {@link isGlobalWorkflowOpen}. */
export function useGlobalWorkflowOpen(): boolean {
  return useAppStore(isGlobalWorkflowOpen)
}

/** The view state that decides whether the chat pane is on screen. */
interface ChatVisibilityScope extends WorkflowPanelScope {
  currentView: string
}

/**
 * Whether the chat pane is actually on screen. ChatPanel stays mounted behind
 * `display: none` when another view or the global workflow panel takes over,
 * so both checks are needed. Shared by everything that must react to the
 * hidden -> shown edge (scroll re-anchoring, the disk-watch demand, and the
 * file tree's catch-up reload), which must all agree on one definition.
 */
export function isChatVisible(scope: ChatVisibilityScope): boolean {
  return scope.currentView === 'chat' && !isGlobalWorkflowOpen(scope)
}

/** Component-side subscription to {@link isChatVisible}. */
export function useChatVisible(): boolean {
  return useAppStore(isChatVisible)
}

/**
 * The session file the main view shows, or null when the chat is not on
 * screen. Main reads it to decide which finished turns the user has seen.
 * It is the file path, not `sessionState.sessionId` (the engine's header id).
 */
export function visibleSessionPath(
  state: ChatVisibilityScope & { sessionState: { sessionFile: string | null } | null }
): string | null {
  return isChatVisible(state) ? state.sessionState?.sessionFile ?? null : null
}

/**
 * Whether a panel on screen consumes disk-change events: the chat's files or
 * diff pane while the chat is visible, or the Diff view. The main process
 * watches the workspace only while this holds.
 */
export function isFileWatchDemanded(scope: ChatVisibilityScope & { chatSidePanel: ChatSidePanel | null }): boolean {
  if (isGlobalWorkflowOpen(scope)) return false
  if (scope.currentView === 'diff') return true
  // The Tasks panel reads no workspace files, so it does not demand the watcher.
  return scope.currentView === 'chat' && (scope.chatSidePanel === 'files' || scope.chatSidePanel === 'diff')
}

/**
 * The session tab the macOS Close shortcut acts on: the active one, and only
 * while the chat is on screen, so a tab hidden behind another view is never
 * closed without the user seeing it.
 */
export function sessionTabToClose(
  state: ChatVisibilityScope & { activeSessionRuntimeId: string | null }
): string | null {
  return isChatVisible(state) ? state.activeSessionRuntimeId : null
}

/** The chat column width, with an unsaved Settings edit shown live. */
export function useChatWidth(): ChatWidth {
  return useAppStore(
    (state) => state.settingsDraft.chatWidth ?? state.settings?.chatWidth ?? DEFAULT_SETTINGS.chatWidth
  )
}

// Distance (px) from the bottom within which we consider the user "at bottom"
// and keep following new content.
const AT_BOTTOM_THRESHOLD = 48

// A content-relative scroll position. We store this instead of a raw scrollTop
// so the reading spot survives content-height changes that happen while the chat
// is hidden — chiefly toggling Show Thinking in Settings, which shows/hides every
// thinking block. A raw scrollTop would then point at different content.
type ScrollAnchor =
  | { kind: 'bottom' }
  // Preserve distance from the bottom. Used when no prose is on screen to anchor
  // against (e.g. the viewport shows only tool boxes).
  | { kind: 'fromBottom'; distanceFromBottom: number }
  // `id` identifies a message's *text body* (the `data-scroll-anchor` marker on
  // assistant text / user messages — never on tool boxes or thinking blocks).
  // `viewportOffset` is its top edge relative to the container's top (often
  // negative — it starts above the fold). Anchoring to the prose the reader is
  // actually looking at — below any thinking block, even one in the same message
  // — means collapsing thinking above it doesn't shift it. `distanceFromBottom`
  // is a last-resort fallback if the element is somehow gone on restore.
  | { kind: 'body'; id: string; viewportOffset: number; distanceFromBottom: number }

// Snapshot the current reading position of the scroll container.
function captureAnchor(el: HTMLElement): ScrollAnchor {
  const distanceFromBottom = el.scrollHeight - el.clientHeight - el.scrollTop
  if (distanceFromBottom <= AT_BOTTOM_THRESHOLD) return { kind: 'bottom' }
  const containerTop = el.getBoundingClientRect().top
  const nodes = el.querySelectorAll<HTMLElement>('[data-scroll-anchor]')
  for (const node of nodes) {
    const rect = node.getBoundingClientRect()
    // First text body whose bottom edge is below the container's top — i.e. the
    // topmost at least partially visible piece of prose.
    if (rect.bottom > containerTop) {
      return {
        kind: 'body',
        id: node.dataset.scrollAnchor as string,
        viewportOffset: rect.top - containerTop,
        distanceFromBottom,
      }
    }
  }
  return { kind: 'fromBottom', distanceFromBottom }
}

// Restore a previously captured anchor, absorbing any height change above it.
function restoreAnchor(el: HTMLElement, anchor: ScrollAnchor): void {
  if (anchor.kind === 'bottom') {
    el.scrollTop = el.scrollHeight
    return
  }
  if (anchor.kind === 'fromBottom') {
    el.scrollTop = el.scrollHeight - el.clientHeight - anchor.distanceFromBottom
    return
  }
  const node = el.querySelector<HTMLElement>(`[data-scroll-anchor="${CSS.escape(anchor.id)}"]`)
  if (!node) {
    el.scrollTop = el.scrollHeight - el.clientHeight - anchor.distanceFromBottom
    return
  }
  const containerTop = el.getBoundingClientRect().top
  const currentOffset = node.getBoundingClientRect().top - containerTop
  el.scrollTop += currentOffset - anchor.viewportOffset
}

/**
 * Manages the chat scroll container:
 *  - remembers each session's scroll offset and restores it when you switch back
 *  - follows new/streamed content (a new prompt or live tokens) while Auto Scroll
 *    is enabled; leaves the position alone when it's off
 *  - jumps to the bottom when `chatScrollBottomNonce` changes (Home resume)
 *
 * `active` is whether the chat view is currently visible; while hidden the panel
 * stays mounted (so scrollTop persists) but we defer any scrolling until it's
 * shown again, so measurements are valid.
 */
export function useChatScroll(active: boolean, bottomPadPx: number): {
  scrollRef: React.RefObject<HTMLDivElement | null>
  onScroll: () => void
  atBottom: boolean
  scrollToBottom: () => void
} {
  const ref = useRef<HTMLDivElement>(null)
  const autoScroll = useAppStore(
    (state) => state.settingsDraft.autoScroll ?? state.settings?.autoScroll ?? DEFAULT_SETTINGS.autoScroll
  )
  const sessionId = useAppStore((state) => state.sessionState?.sessionId ?? null)
  const messages = useAppStore((state) => state.messages)
  // Everything the streaming bubble renders counts as new content: a turn that
  // is only thinking or running tools must be followed as much as one writing text.
  const streamSize = useAppStore(
    (state) => state.streamingContent.length + state.streamingThinking.length + state.streamingToolCalls.size
  )
  const scrollBottomNonce = useAppStore((state) => state.chatScrollBottomNonce)

  const positions = useRef<Map<string, ScrollAnchor>>(new Map())
  const activeSession = useRef<string | null>(null)
  const seenNonce = useRef(scrollBottomNonce)
  const forceBottom = useRef(false)
  // Whether the chat was visible on the previous run, so we can re-anchor when it
  // becomes visible again (e.g. returning from Settings after toggling thinking).
  const prevActive = useRef(false)
  // While a just-switched session's messages are still loading (async), keep
  // re-applying the target scroll until content is actually present.
  const pendingRestore = useRef(false)
  // Track content size to distinguish genuinely new content from unrelated
  // re-renders (e.g. re-showing the panel), so returning to chat doesn't scroll.
  const prevMsgCount = useRef(0)
  const prevStreamSize = useRef(0)
  const prevBottomPad = useRef(bottomPadPx)

  // Whether the viewport is at (or within a hair of) the bottom. `atBottom` (state)
  // drives the jump-to-bottom button; `atBottomRef` is read synchronously in the
  // layout effect to decide whether streamed content should keep following.
  const [atBottom, setAtBottom] = useState(true)
  const atBottomRef = useRef(true)

  // Recompute at-bottom from the live DOM and publish it to both the ref and the
  // button state (setState no-ops when unchanged, so this is cheap to call often).
  const syncAtBottom = useCallback(() => {
    const el = ref.current
    if (!el) return
    const next = el.scrollHeight - el.clientHeight - el.scrollTop <= AT_BOTTOM_THRESHOLD
    atBottomRef.current = next
    setAtBottom(next)
  }, [])

  const scrollToBottom = useCallback(() => {
    const el = ref.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    atBottomRef.current = true
    setAtBottom(true)
  }, [])

  const onScroll = useCallback(() => {
    const el = ref.current
    if (!el) return
    const scrollable = el.scrollHeight - el.clientHeight
    // Only remember a position while there's a real scroll range — avoids
    // clobbering the saved offset with 0 when messages are momentarily cleared
    // during a session switch.
    if (activeSession.current !== null && scrollable > AT_BOTTOM_THRESHOLD) {
      positions.current.set(activeSession.current, captureAnchor(el))
    }
    const next = scrollable - el.scrollTop <= AT_BOTTOM_THRESHOLD
    atBottomRef.current = next
    setAtBottom(next)
  }, [])

  useLayoutEffect(() => {
    const el = ref.current

    // Did content actually grow (new message or streamed text)? Tracked even
    // while hidden so re-showing the panel isn't mistaken for new content.
    const messagesGrew = messages.length > prevMsgCount.current
    // A taller composer (a banner or a multi-line draft) raises the bottom
    // padding; without following it the newest lines slide under the composer.
    const grew =
      messagesGrew || streamSize > prevStreamSize.current || bottomPadPx > prevBottomPad.current
    prevMsgCount.current = messages.length
    prevStreamSize.current = streamSize
    prevBottomPad.current = bottomPadPx

    // Defer scrolling while hidden: a display:none element has no layout, so
    // scrollHeight is 0 and any positioning would be wrong.
    if (!el || !active) {
      prevActive.current = active
      return
    }

    const becameActive = !prevActive.current
    prevActive.current = active

    if (scrollBottomNonce !== seenNonce.current) {
      seenNonce.current = scrollBottomNonce
      forceBottom.current = true
    }

    const sessionKey = sessionId ?? '__none__'
    if (activeSession.current !== sessionKey) {
      activeSession.current = sessionKey
      pendingRestore.current = true
    }

    if (pendingRestore.current) {
      const saved = positions.current.get(sessionKey)
      if (forceBottom.current || saved === undefined) {
        el.scrollTop = el.scrollHeight
      } else {
        restoreAnchor(el, saved)
      }
      // Consider the switch settled once the session's messages have loaded.
      if (messages.length > 0) {
        pendingRestore.current = false
        forceBottom.current = false
      }
      syncAtBottom()
      return
    }

    // Returned to the chat view (e.g. from Settings) in the same session. The
    // content height may have changed while hidden — Show Thinking toggles every
    // thinking block — so re-anchor to the saved reading position rather than
    // leaving the now-stale scrollTop, which would show different content.
    if (becameActive) {
      const saved = positions.current.get(sessionKey)
      if (forceBottom.current || saved === undefined) {
        el.scrollTop = el.scrollHeight
      } else {
        restoreAnchor(el, saved)
      }
      forceBottom.current = false
      // Refresh the jump-to-bottom button against the restored position: content
      // height may have changed while hidden (e.g. Show Thinking toggled), so the
      // stale at-bottom state would otherwise hide the chevron until the next scroll.
      syncAtBottom()
      return
    }

    if (forceBottom.current) {
      el.scrollTop = el.scrollHeight
      forceBottom.current = false
      syncAtBottom()
      return
    }

    // A new user message means the user just sent a prompt — always reveal it.
    const lastIsUser = messagesGrew && messages[messages.length - 1]?.role === 'user'

    // Follow new/streamed content only when Auto Scroll is on AND the user was
    // already at the bottom. If they scrolled up, leave their position put and
    // let the jump-to-bottom button take them down on demand.
    if (autoScroll && (lastIsUser || (grew && atBottomRef.current))) {
      el.scrollTop = el.scrollHeight
    }

    syncAtBottom()
  }, [active, sessionId, messages, streamSize, bottomPadPx, scrollBottomNonce, autoScroll, syncAtBottom])

  return { scrollRef: ref, onScroll, atBottom, scrollToBottom }
}

/**
 * Escape aborts the running turn unless another surface (an extension prompt
 * hiding itself, for example) already consumed the key press.
 */
export function isAbortShortcut(event: { key: string; defaultPrevented: boolean }, isStreaming: boolean): boolean {
  return event.key === 'Escape' && isStreaming && !event.defaultPrevented
}

/** Capture phase: runs before the chat's bubble-phase Escape handler below. */
const ESCAPE_TO_CLOSE_LISTENER_OPTIONS: AddEventListenerOptions = { capture: true }

/**
 * Calls `onEscape` for an Escape press while `enabled`, for a surface that
 * closes on Escape wherever the focus is (a modal, a popover). The window
 * listener runs in the capture phase and claims the press, so the chat's
 * Escape handler does not also stop the running turn, whatever order the two
 * listeners were added in. Only the surface opened last claims a press (see
 * `EscapeSurface`), so one Escape closes one surface.
 */
export function useEscapeToClose(enabled: boolean, onEscape: () => void): void {
  const surface = useEscapeSurface(enabled)
  useEffect(() => {
    if (!enabled) return
    const onKey = (event: KeyboardEvent): void => {
      if (claimEscape(event, surface)) onEscape()
    }
    window.addEventListener('keydown', onKey, ESCAPE_TO_CLOSE_LISTENER_OPTIONS)
    return () => window.removeEventListener('keydown', onKey, ESCAPE_TO_CLOSE_LISTENER_OPTIONS)
  }, [enabled, onEscape, surface])
}

/**
 * Keyboard shortcut handler for the chat input. Enter sends (the composer
 * queues it while the agent works); Ctrl/Cmd+Enter sends now, into a running
 * turn too.
 */
export function useChatKeyboard(
  onSend: (message: string) => void,
  onSendNow: (message: string) => void,
  inputRef: React.RefObject<HTMLTextAreaElement | null>,
  { active, streaming, escape, onEscape, scope }: {
    active: boolean
    streaming: boolean
    escape: 'abort' | 'hide'
    onEscape: () => void
    /** The chat's root. With split panes on screen, Escape stops only the chat that holds focus. */
    scope: React.RefObject<HTMLElement | null>
  }
): void {
  useEffect(() => {
    if (!active) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isImeComposing(e)) return
      if (e.key === 'Escape' && (escape === 'hide' || isAbortShortcut(e, streaming))) {
        // Focus outside every pane belongs to the main chat.
        const focusedPane = document.activeElement?.closest('[data-chat-scope]') ?? null
        if (focusedPane !== (scope.current?.closest('[data-chat-scope]') ?? null)) return
        e.preventDefault()
        onEscape()
        return
      }

      // Enter: send message (without Shift)
      if (e.key === 'Enter' && !e.shiftKey && document.activeElement === inputRef.current) {
        e.preventDefault()
        const value = inputRef.current?.value ?? ''
        if (e.ctrlKey || e.metaKey) onSendNow(value)
        else onSend(value)
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [active, streaming, escape, onSend, onSendNow, onEscape, inputRef, scope])
}

/** A Pi built-in that maps to a GUI action rather than being inserted as text. */
export interface BuiltinCommand extends GuiCommand {
  run: () => void
}

/**
 * The command set offered by both command UIs (Ctrl+K palette and the
 * composer's inline slash popup): everything the agent reports plus the GUI's
 * built-in actions, ready for filtering. Built-ins cover Pi commands with a
 * direct GUI equivalent; ones that need an argument or aren't supported in the
 * GUI (e.g. /name, /tree) are excluded.
 */
export function useCommandCatalog(): { builtins: BuiltinCommand[]; allCommands: PiCommand[] } {
  const { t } = useTranslation()
  const commands = useAppStore((s) => s.commands)
  const compactContext = useAppStore((s) => s.compactContext)
  const reloadPi = useAppStore((s) => s.reloadPi)
  const cloneBranch = useAppStore((s) => s.cloneBranch)
  const createNewSession = useAppStore((s) => s.createNewSession)
  const setTaskLauncherOpen = useAppStore((s) => s.setTaskLauncherOpen)
  const setLinkedTaskDialog = useAppStore((s) => s.setLinkedTaskDialog)
  const addRepoToLinkedTask = useAppStore((s) => s.addRepoToLinkedTask)
  const inLinkedTask = useAppStore((s) => !!s.activeWorkspace?.linkedTask)
  const setCurrentView = useAppStore((s) => s.setCurrentView)
  const requestModelSelectorOpen = useAppStore((s) => s.requestModelSelectorOpen)
  const piEngine = useAppStore((s) => s.piEngine)

  const builtins = useMemo<BuiltinCommand[]>(
    () => [
      { name: 'compact', description: t('commands.compact.description'), run: () => { void compactContext() } },
      { name: RELOAD_COMMAND_NAME, description: t('commands.reload.description'), run: () => { void reloadPi() } },
      { name: 'model', description: t('commands.model.description'), run: requestModelSelectorOpen },
      // OMP has no clone RPC command, so the action is not offered there.
      ...(piEngine === 'omp'
        ? []
        : [{ name: 'clone', description: t('commands.clone.description'), run: () => { void cloneBranch() } }]),
      { name: 'new', description: t('commands.new.description'), run: () => { void createNewSession() } },
      {
        name: 'task',
        description: t('commands.task.description', { agent: agentEngineLabel(piEngine) ?? DEFAULT_AGENT_ENGINE_LABEL }),
        run: () => setTaskLauncherOpen(true),
      },
      { name: 'linked-task', description: t('commands.linkedTask.description'), run: () => setLinkedTaskDialog({ view: 'start' }) },
      { name: 'new-repo-set', description: t('commands.newRepoSet.description'), run: () => setLinkedTaskDialog({ view: 'edit', setId: null }) },
      // Only a linked task tab has repositories to add to.
      ...(inLinkedTask
        ? [{ name: 'add-repo', description: t('commands.addRepo.description'), run: () => { void addRepoToLinkedTask() } }]
        : []),
      { name: 'resume', description: t('commands.resume.description'), run: () => setCurrentView('sessions') },
      { name: 'fork', description: t('commands.fork.description'), run: () => setCurrentView('timeline') },
      { name: 'settings', description: t('commands.settings.description'), run: () => setCurrentView('settings') },
      { name: 'quick-chat', description: t('quickChat.title'), run: () => { void window.piDesktop.settings.openQuickChat() } },
    ],
    [
      compactContext, reloadPi, cloneBranch, createNewSession, setTaskLauncherOpen, setLinkedTaskDialog, addRepoToLinkedTask,
      inLinkedTask, setCurrentView, requestModelSelectorOpen, piEngine, t,
    ]
  )

  const allCommands = useMemo<PiCommand[]>(() => withGuiCommands(commands, builtins), [commands, builtins])

  return { builtins, allCommands }
}

/**
 * Loads initial data on mount — workspaces, settings, then Pi.
 */
export function useInitialize(): void {
  const startPi = useAppStore((state) => state.startPi)
  const openLastSession = useAppStore((state) => state.openLastSession)
  const loadSettings = useAppStore((state) => state.loadSettings)
  const loadWorkspaces = useAppStore((state) => state.loadWorkspaces)
  const refreshSessionStats = useAppStore((state) => state.refreshSessionStats)
  const refreshSessionList = useAppStore((state) => state.refreshSessionList)

  const initialized = useRef(false)

  useEffect(() => {
    if (initialized.current) return
    initialized.current = true

    const initialize = async (): Promise<void> => {
      // Registered before the first theme apply so the native window
      // background matches from the start.
      subscribeAppliedTheme(syncWindowBackground)
      await loadSettings()
      const openToHome = !window.piDesktop.ssh?.host && launchView({
        openToHomeOnLaunch: useAppStore.getState().settings?.openToHomeOnLaunch ?? DEFAULT_SETTINGS.openToHomeOnLaunch,
        navigationType: currentNavigationType(),
      }) === 'home'

      // Workspaces are needed for the shell chrome; land the UI immediately after.
      await loadWorkspaces()
      void window.piDesktop.session.listRuntimes()
        .then((runtimes) => runtimes.forEach((runtime) => useAppStore.getState().handleSessionRuntime(runtime)))
        .catch(() => undefined)

      if (openToHome) {
        // Interactive ASAP — do NOT wait on the session-store walk (can be tens
        // of seconds on a large ~/.pi/agent/sessions tree and freezes main IPC).
        useAppStore.getState().setCurrentView('home')
      } else {
        useAppStore.getState().setCurrentView('chat')
      }

      // The status bar is on screen before any agent starts, and the engine is
      // only carried on status payloads. Ask once at boot, or the bar reads
      // "Pi stopped" for a user whose configured engine is OMP. Only the
      // engine is adopted: the status itself is owned by the lifecycle
      // actions, which may already be starting a session by now.
      void window.piDesktop.pi.getStatus()
        .then((status) => {
          if (status.engine) useAppStore.setState({ piEngine: status.engine })
        })
        .catch(() => undefined)

      // Background: session list, tags, notes, models, updates.
      void refreshSessionList()
      // Load the workflow journal once at boot so the status-bar badge and the
      // sidebar workflow entries show live runs before the navigator is first
      // opened (its poll loop keeps it fresh afterwards).
      void useAppStore.getState().refreshWorkflowRuns()
      void useAppStore.getState().loadTags()
      void useAppStore.getState().loadArchivedSessions()
      void useAppStore.getState().loadPinnedSessions()
      void useAppStore.getState().loadUnreadSessions()
      void useAppStore.getState().loadNotes()
      void useAppStore.getState().loadCustomModels()
      void useAppStore.getState().checkForUpdates()
      void useAppStore.getState().loadGitAvailability()

      // "Resume Last Session" opens the project's last conversation in the
      // background, Home included, so the chat shows what the next start
      // continues. The session-runtime running event hydrates it when ready.
      const resumed = await openLastSession().catch(() => false)

      if (openToHome) {
        // Without a resumed session, Pi starts lazily on first action from Home.
        return
      }

      // Boot Pi in the background. The shell is already interactive; the
      // session-runtime running event hydrates Chat when the process is ready.
      if (!resumed) void startPi().then(() => refreshSessionStats()).catch(() => undefined)
      void window.piDesktop.workspace.getActivity()
        .then((activity) => useAppStore.getState().handleWorkspaceActivity(activity))
        .catch(() => undefined)
    }

    initialize()
  }, [startPi, openLastSession, loadSettings, loadWorkspaces, refreshSessionStats, refreshSessionList])
}

/**
 * Copies the page background to the native window, which paints areas the
 * page has not drawn yet (live-resize edges on Windows and macOS). The body
 * uses the theme's app color, and its computed value is always rgb()/rgba().
 */
function syncWindowBackground(): void {
  void window.piDesktop.themes.setWindowBackground(getComputedStyle(document.body).backgroundColor)
}

/**
 * The concrete id of the theme on screen ('system' already resolved). Changes
 * on every applied theme switch, including an OS light/dark change under the
 * System theme, which the saved `theme` setting does not reflect.
 */
export function useAppliedThemeId(): string | null {
  return useSyncExternalStore(subscribeAppliedTheme, getAppliedThemeId)
}
