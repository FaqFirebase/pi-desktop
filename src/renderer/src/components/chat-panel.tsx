import { councilRunOnScreen, sidePanelHidesPreview, useAppStore } from '../store'
import { agentEngineLabel } from '../../../shared/agent-engine-label'
import { PI_DESKTOP_PRODUCT_NAME } from '../../../shared/product-name'
import { ChatComposerDock } from './chat-composer-dock'
import { ChatProjectPicker } from './chat-project-picker'
import { examplePrompts } from './example-prompts'
import { CouncilPanels } from './council-panels'
import { isEmptyChatView } from './chat-empty-view'
import { MessageBubble, ToolGroupBubble } from './message-bubble'
import { StreamingBubble } from './streaming-bubble'
import { ChatSearch } from './chat-search'
import { ResizeHandle } from './resize-handle'
import {
  DEFAULT_FILE_PANE_WIDTH,
  DEFAULT_SIDE_PANEL_WIDTH,
  MIN_CHAT_COLUMN_WIDTH,
  MIN_EDITOR_PANE_WIDTH,
  MIN_FILE_PANE_WIDTH,
  PANE_GRID_AREA,
  clamp,
  resolvePaneGrid,
  resolvePaneLayout,
  resolveSidePanelMetrics,
  sidePanelContentMinWidth,
} from './chat-panel-widths'
import { ReviewRail } from './review-rail'

import { groupToolMessages, prepareChatMessages } from '../message-grouping'
import { latestNextSteps } from '../next-steps'
import { NextStepsBar } from './next-steps-bar'
import { ContinueTurnButton } from './continue-turn-button'
import { latestTurnStopped } from '../../../shared/continue-turn'
import { PermissionModeRestartNotice } from './permission-mode-restart-notice'
import { NowContext } from '../utils/relative-time'
import { FileTree, FileSearch, FilePreview } from './file-tree'
import { ImageViewer } from './image-viewer'
import { DiffViewer } from './diff-viewer'
import { SubagentPanel } from './subagent-panel'
import { BrowserPane } from './browser-pane'
import { TerminalPanel } from './terminal'
import { isFileWatchDemanded, useChatScroll, useChatVisible, useChatWidth, visibleSessionPath } from '../hooks'
import { messageColumnClass } from '../utils/chat-width'
import { createMeasureRef } from '../utils/element-measure'
import { resendPrompt } from '../utils/compose-prompt'
import { useState, useCallback, useEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { clsx } from 'clsx'
import piLogo from '../assets/pi-logo.svg'
import { X, ChevronDown, Loader2 } from 'lucide-react'
import { latestPromptDirection } from '../utils/text-direction'
import { pathsEqual } from '../../../shared/path-compare'
import {
  activeChatSessionPath,
  chatSearchJumpDecision,
  type ChatSearchJumpRequest,
} from '../utils/chat-search-jump'

// Fallback padding when the composer has not measured yet (~idle pill + gradient).
const DEFAULT_COMPOSER_PAD_PX = 144

const readComposerPad = (element: HTMLElement): number => Math.max(element.offsetHeight, DEFAULT_COMPOSER_PAD_PX)
const readClientWidth = (element: HTMLElement): number => element.clientWidth

/** `read(element)` for the element given the returned ref, updated whenever it mounts or resizes. */
function useElementMeasure(read: (element: HTMLElement) => number, fallback: number): [number, (element: HTMLElement | null) => void] {
  const [value, setValue] = useState(fallback)
  const ref = useMemo(() => createMeasureRef(read, setValue), [read])
  return [value, ref]
}

export function ChatPanel(): React.JSX.Element {
  const { t } = useTranslation()
  const messages = useAppStore((state) => state.messages)
  const sessionLoading = useAppStore((state) => state.sessionLoading)
  const isStreaming = useAppStore((state) => state.isStreaming)
  const reattachedMidTurn = useAppStore((state) => state.reattachedMidTurn)
  const councilOnScreen = useAppStore((state) => councilRunOnScreen(state) !== null)
  // Drive message-list bottom padding from the real floating composer height so
  // a tall draft / attachments row never permanently covers the last message.
  // The floating frame exists only once the empty chat has messages, hence the ref.
  const [composerPadPx, composerWrapRef] = useElementMeasure(readComposerPad, DEFAULT_COMPOSER_PAD_PX)
  // The chat column and side panel share this row; the side panel gets what the column leaves.
  const [panelRowWidth, panelRowRef] = useElementMeasure(readClientWidth, Number.POSITIVE_INFINITY)
  const chatDropZoneRef = useRef<HTMLDivElement>(null)
  const streamingContent = useAppStore((state) => state.streamingContent)
  const streamingThinking = useAppStore((state) => state.streamingThinking)
  const streamingToolCalls = useAppStore((state) => state.streamingToolCalls)
  const piStatus = useAppStore((state) => state.piStatus)
  const piStartupPhase = useAppStore((state) => state.piStartupPhase)
  const engineLabel = useAppStore((state) => agentEngineLabel(state.piEngine) ?? 'Pi')
  const fileSearchOpen = useAppStore((state) => state.fileSearchOpen)
  const toggleFileSearch = useAppStore((state) => state.toggleFileSearch)
  const previewTarget = useAppStore((state) => state.previewTarget)
  const reviewOpen = useAppStore((state) => state.reviewOpen)
  const messageColumn = messageColumnClass(useChatWidth())

  // sidePanel lives in the store so it survives view switches (e.g. Settings
  // round-trip). Widths stay local — resetting them on remount is benign.
  const sidePanel = useAppStore((state) => state.chatSidePanel)
  const setSidePanel = useAppStore((state) => state.setChatSidePanel)
  const [sidePanelWidth, setSidePanelWidth] = useState(DEFAULT_SIDE_PANEL_WIDTH)
  const [filePaneWidth, setFilePaneWidth] = useState(DEFAULT_FILE_PANE_WIDTH)

  // One shared clock for all relative-time labels — refresh every 30s so
  // "5 minutes ago" stays current without each label owning a timer.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(id)
  }, [])

  // This panel stays mounted behind `display: none` when another view or the
  // global workflow panel takes over, so useChatVisible — not the view alone —
  // decides whether chat is on screen. Without it the scroll hook never sees
  // the hidden→shown edge and cannot re-anchor the reading position.
  const chatVisible = useChatVisible()
  const { scrollRef, onScroll, atBottom, scrollToBottom } = useChatScroll(chatVisible, composerPadPx)

  // In-conversation search (Ctrl/Cmd+F while in chat). The nonce bumps on every
  // press so re-triggering refocuses/selects the already-open input.
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchNonce, setSearchNonce] = useState(0)
  // Keep the initial query stable after consuming the one-shot store request.
  const [searchJump, setSearchJump] = useState<ChatSearchJumpRequest | null>(null)
  const pendingChatSearchJump = useAppStore((state) => state.pendingChatSearchJump)
  const consumeChatSearchJump = useAppStore((state) => state.consumeChatSearchJump)
  const chatSessionPath = useAppStore(activeChatSessionPath)

  useEffect(() => {
    if (!pendingChatSearchJump) {
      if (searchJump && !sessionLoading && (!chatSessionPath || !pathsEqual(searchJump.sessionPath, chatSessionPath))) {
        setSearchJump(null)
        setSearchOpen(false)
      }
      return
    }
    const decision = chatSearchJumpDecision({
      request: pendingChatSearchJump,
      currentSessionPath: chatSessionPath,
      chatVisible,
      sessionLoading,
    })
    if (decision === 'wait') return
    consumeChatSearchJump(pendingChatSearchJump.nonce)
    if (decision === 'drop') return
    setSearchJump(pendingChatSearchJump)
    setSearchOpen(true)
    setSearchNonce((n) => n + 1)
  }, [pendingChatSearchJump, chatSessionPath, chatVisible, sessionLoading, consumeChatSearchJump, searchJump])
  useEffect(() => {
    // Same visibility test as the scroll hook: a hidden panel must not capture
    // the shortcut and open its find bar off screen.
    if (!chatVisible) return
    const onKey = (e: KeyboardEvent) => {
      // The 'F' (uppercase) case also covers Caps Lock. Ctrl/Cmd+F opens the
      // in-conversation find bar; adding Shift opens the workspace file-search
      // modal. Both handled here at the window level so they fire regardless of
      // focus (the file-search shortcut used to be composer-scoped, so it only
      // worked while the textarea had focus).
      if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F')) {
        e.preventDefault()
        if (e.shiftKey) {
          useAppStore.getState().toggleFileSearch()
        } else {
          setSearchOpen(true)
          setSearchNonce((n) => n + 1)
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [chatVisible])

  // Fold consecutive tool-call/result runs into collapsed groups. Memoized so
  // the grouping only recomputes when the message list changes, and so lone
  // MessageBubbles keep their stable refs (no markdown re-parse on re-render).
  const renderItems = useMemo(
    () => groupToolMessages(prepareChatMessages(messages), t, isStreaming),
    [messages, t, isStreaming]
  )
  const nextSteps = useMemo(() => latestNextSteps(messages), [messages])
  const turnStopped = useMemo(() => latestTurnStopped(messages), [messages])
  const promptDirection = useMemo(() => latestPromptDirection(messages), [messages])

  const handleRetry = useCallback(async (messageId: string) => {
    // Read from the store so this callback stays referentially stable, keeping
    // the memoized MessageBubble list from re-rendering when messages change.
    const { messages: current, sendPrompt } = useAppStore.getState()
    const msg = current.find((m) => m.id === messageId)
    if (msg?.role !== 'user') return
    const prompt = resendPrompt(msg.content, msg.attachments)
    // An image-only message whose image a reload trimmed has nothing left to send.
    if (prompt.message.trim() || prompt.options) await sendPrompt(prompt.message, prompt.options)
  }, [])

  const showSidePanel = sidePanel !== null || previewTarget !== null
  const showFileTree = sidePanel === 'files'
  // The diff, Tasks and Browser panels take the whole side slot; previews wait behind them.
  const previewAllowed = !sidePanelHidesPreview(sidePanel)
  const showImage = previewTarget?.kind === 'image' && previewAllowed
  const showEditor = previewTarget?.kind === 'code' && previewAllowed
  const showDiff = sidePanel === 'diff'
  const showTasks = sidePanel === 'tasks'
  const showBrowser = sidePanel === 'browser'
  const sidePanes = { showFileTree, showEditor, showImage }
  const paneLayout = resolvePaneLayout(
    panelRowWidth,
    showSidePanel ? sidePanelContentMinWidth(sidePanes) : null,
    reviewOpen && chatVisible
  )
  const sidePanelStacked = paneLayout.sidePanel === 'stacked'
  const {
    fileTreeOnly: showFileTreeOnly,
    minSidePanelWidth,
    maxSidePanelWidth,
    contentWidth: sidePanelContentWidth,
    filePaneWidth: effectiveFilePaneWidth,
    maxFilePaneWidth,
  } = resolveSidePanelMetrics(
    sidePanes,
    sidePanelWidth,
    filePaneWidth,
    // Stacked under the chat column, the side panel spans that column, so its
    // ceiling is the whole column rather than what the column leaves beside it.
    sidePanelStacked ? paneLayout.sidePanelRowWidth + MIN_CHAT_COLUMN_WIDTH : paneLayout.sidePanelRowWidth
  )

  // Disk watching is demand-driven: the main process only attaches the watcher
  // while a visible files or diff panel consumes change events. Without this,
  // cold start and the Home view would pay the full workspace-watch cost for a
  // tree nobody is looking at — and ChatPanel stays mounted (just hidden)
  // when navigating away, so visibility has to be part of the demand. It
  // lives here, in the one panel that is always mounted, so the Diff view's
  // demand and the chat panes' demand never race each other. The tree and the
  // diff still load on open, and both reload once when they become visible
  // again, with the tree's safety poll + focus refresh covering the rest.
  const fileWatchDemanded = useAppStore(isFileWatchDemanded)
  useEffect(() => {
    void window.piDesktop.files.setWatchDemand(fileWatchDemanded).catch(() => {})
    return () => {
      void window.piDesktop.files.setWatchDemand(false).catch(() => {})
    }
  }, [fileWatchDemanded])

  // Main marks a session unread when a turn ends while it is not on screen,
  // so it must know which session this view shows.
  const visibleSession = useAppStore(visibleSessionPath)
  useEffect(() => {
    void window.piDesktop.session.setVisible(visibleSession).catch(() => {})
    return () => {
      void window.piDesktop.session.setVisible(null).catch(() => {})
    }
  }, [visibleSession])

  const sidePanelPane = showSidePanel ? (
    <div
      className={clsx('relative flex bg-app', sidePanelStacked ? 'border-t border-border' : 'border-l border-border')}
      style={{ gridArea: PANE_GRID_AREA.sidePanel, width: sidePanelStacked ? undefined : sidePanelContentWidth }}
    >
      {!sidePanelStacked && (
        <ResizeHandle
          onResize={(delta) => {
            if (showFileTreeOnly) {
              // Same ceiling the render uses, so the state cannot outrun it.
              setFilePaneWidth((width) =>
                clamp(width - delta, MIN_FILE_PANE_WIDTH, maxFilePaneWidth)
              )
              return
            }

            setSidePanelWidth((width) =>
              clamp(width - delta, minSidePanelWidth, maxSidePanelWidth)
            )
          }}
        />
      )}
      <div className="flex min-w-0 flex-1 flex-row-reverse overflow-hidden">
        {showFileTree && (
          <>
            {/* Stacked alone, the tree spans the column; beside the chat it keeps its dragged width. */}
            <div
              className={clsx('flex min-w-0 flex-col overflow-hidden', showFileTreeOnly && sidePanelStacked ? 'flex-1' : 'shrink-0')}
              style={showFileTreeOnly && sidePanelStacked ? undefined : { width: effectiveFilePaneWidth }}
            >
              <FileTree />
            </div>
            {(showEditor || showImage) && (
              <ResizeHandle
                onResize={(delta) =>
                  setFilePaneWidth((width) =>
                    clamp(width - delta, MIN_FILE_PANE_WIDTH, maxFilePaneWidth)
                  )
                }
              />
            )}
          </>
        )}
        {showDiff && (
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
            <DiffViewer onClose={() => setSidePanel(null)} />
          </div>
        )}
        {showTasks && (
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
            <SubagentPanel onClose={() => setSidePanel(null)} />
          </div>
        )}
        {showBrowser && (
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
            <BrowserPane onClose={() => setSidePanel(null)} />
          </div>
        )}
        {showEditor && (
          <div
            className={clsx(
              'flex flex-1 flex-col overflow-hidden',
              // Separate the preview from the file tree on its right.
              showFileTree && 'border-r border-border'
            )}
            // The same constant the file pane's ceiling reserves for.
            style={{ minWidth: MIN_EDITOR_PANE_WIDTH }}
          >
            <FilePreview />
          </div>
        )}
        {showImage && (
          <div
            className="flex flex-1 flex-col overflow-hidden"
            style={{ minWidth: MIN_EDITOR_PANE_WIDTH }}
          >
            <ImageViewer />
          </div>
        )}
      </div>
      {showFileTreeOnly && (
        <button
          onClick={() => setSidePanel(null)}
          className="absolute top-1 right-1 z-10 flex h-6 w-6 items-center justify-center rounded text-faint hover:text-muted"
          title={t('chat.closeFileTree')}
        >
          <X size={12} />
        </button>
      )}
    </div>
  ) : null

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      {/* One grid holds the chat column and both panes in every placement. A pane
          that moves beside or under the chat column keeps its parent and its slot,
          so React does not mount it again (the editor keeps its unsaved edits). */}
      <div ref={panelRowRef} className="grid min-h-0 flex-1 overflow-hidden" style={resolvePaneGrid(paneLayout)}>
        <div className="chat-center flex flex-col overflow-hidden" style={{ gridArea: PANE_GRID_AREA.chat }}>
          <div ref={chatDropZoneRef} className="relative flex min-h-0 flex-1 flex-col">
            {searchOpen && (
              <ChatSearch
                containerRef={scrollRef}
                focusNonce={searchNonce}
                key={searchJump?.nonce}
                initialQuery={searchJump?.query}
                onClose={() => {
                  setSearchOpen(false)
                  setSearchJump(null)
                }}
              />
            )}
            {(() => {
              const isEmptyChat = isEmptyChatView({
                sessionLoading,
                messageCount: messages.length,
                isStreaming,
                councilOnScreen,
              })

              // Empty session: Codex-style center prompt + project picker (sidebar chrome).
              const centeredLead = (
                <>
                  <div className="mb-8 text-center">
                    <img
                      src={piLogo}
                      alt={PI_DESKTOP_PRODUCT_NAME}
                      className="mx-auto mb-4 block h-14 w-14"
                    />
                    <h2 className="text-2xl font-semibold text-primary">
                      {t('chat.emptyState.title', { agent: engineLabel })}
                    </h2>
                    <p className="mt-1 text-sm text-dim">
                      {piStatus === 'running'
                        ? t('chat.emptyState.pickProject')
                        : piStatus === 'starting'
                          ? piStartupPhase === 'waiting-on-engine'
                            ? t('chat.emptyState.waitingOnEngine', { agent: engineLabel })
                            : t('chat.emptyState.starting', { agent: engineLabel })
                          : piStatus === 'error'
                            ? t('chat.emptyState.startFailed', { agent: engineLabel })
                            : t('chat.emptyState.chooseProject', { agent: engineLabel })}
                    </p>
                  </div>
                  {piStatus === 'running' && (
                    <div className={clsx('mb-4 flex w-full flex-wrap justify-center gap-2 px-4', messageColumn)}>
                      {examplePrompts(t).map((prompt) => (
                        <button
                          key={prompt}
                          type="button"
                          onClick={() => {
                            // Fill the composer only — never start a turn from a chip misclick.
                            useAppStore.getState().insertPrompt(prompt, true)
                          }}
                          className="rounded-lg border border-border-strong px-3 py-1.5 text-xs text-muted hover:border-border-strong-hover hover:text-secondary transition-colors"
                        >
                          {prompt}
                        </button>
                      ))}
                    </div>
                  )}
                </>
              )
              const floatingLead = (
                <>
                  <div className={clsx('pointer-events-auto mx-auto w-full px-4', messageColumn)}>
                    <CouncilPanels />
                  </div>
                  {reattachedMidTurn && (
                    <div className={clsx('pointer-events-auto mx-auto mb-2 w-full px-4', messageColumn)}>
                      <div className="flex items-center gap-2.5 rounded-md bg-accent px-4 py-2.5 text-sm text-white shadow-lg shadow-black/30">
                        <Loader2 size={16} className="shrink-0 animate-spin" />
                        <span className="shrink-0 font-medium">
                          {t('chat.reattached.stillWorking', { agent: engineLabel })}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-white/80">
                          {t('chat.reattached.responseWillAppear')}
                        </span>
                      </div>
                    </div>
                  )}
                  <div className={clsx('pointer-events-auto mx-auto w-full px-4 empty:hidden', messageColumn)}>
                    <PermissionModeRestartNotice />
                  </div>
                </>
              )

              // The message list and the scroll button come and go, but the
              // dock keeps its place, so the first send keeps its composer.
              return (
                <>
                  {!isEmptyChat && (
                    <div ref={scrollRef} onScroll={onScroll} className="flex-1 overflow-y-auto">
                      {sessionLoading && messages.length === 0 && !isStreaming ? (
                        <div className="flex h-full flex-col items-center justify-center gap-2 text-sm text-dim">
                          <div className="h-5 w-5 animate-spin rounded-full border-2 border-border-strong border-t-accent" />
                          {piStatus === 'running' ? t('chat.loadingSession') : t('chat.startingAgent')}
                        </div>
                      ) : (
                        <NowContext.Provider value={now}>
                          <div
                            className={clsx('mx-auto px-4 pt-6', messageColumn)}
                            style={{ paddingBottom: composerPadPx }}
                          >
                            {renderItems.map((item) =>
                              item.kind === 'toolGroup' ? (
                                <ToolGroupBubble
                                  key={item.id}
                                  title={item.title}
                                  messages={item.messages}
                                  onRetry={handleRetry}
                                />
                              ) : (
                                <MessageBubble
                                  key={item.message.id}
                                  message={item.message}
                                  onRetry={handleRetry}
                                />
                              )
                            )}
                            {!isStreaming && turnStopped && <ContinueTurnButton />}
                            {!isStreaming && <NextStepsBar steps={nextSteps} />}
                            {isStreaming && (
                              <StreamingBubble
                                content={streamingContent}
                                thinking={streamingThinking}
                                toolCalls={streamingToolCalls}
                                directionHint={promptDirection}
                              />
                            )}
                          </div>
                        </NowContext.Provider>
                      )}
                    </div>
                  )}

                  {!isEmptyChat && !atBottom && (
                    <button
                      onClick={scrollToBottom}
                      className="absolute left-1/2 z-20 flex h-8 w-8 -translate-x-1/2 items-center justify-center rounded-full border border-border-strong bg-card/90 text-secondary shadow-lg shadow-black/30 backdrop-blur transition-colors hover:bg-elevated hover:text-primary"
                      style={{ bottom: composerPadPx + 12 }}
                      title={t('chat.scrollToBottom')}
                      aria-label={t('chat.scrollToBottom')}
                    >
                      <ChevronDown size={16} />
                    </button>
                  )}

                  <ChatComposerDock
                    centered={isEmptyChat}
                    dropZoneRef={chatDropZoneRef}
                    floatingRef={composerWrapRef}
                    lead={isEmptyChat ? centeredLead : floatingLead}
                    trail={isEmptyChat && (
                      <div className={clsx('w-full px-4', messageColumn)}>
                        <ChatProjectPicker />
                      </div>
                    )}
                  />
                </>
              )
            })()}
          </div>
        </div>

        {sidePanelPane}
        {paneLayout.review !== null && <ReviewRail placement={paneLayout.review} />}
      </div>

      {/* Terminal panel */}
      <TerminalPanel />

      {/* File search modal */}
      <FileSearch isOpen={fileSearchOpen} onClose={toggleFileSearch} />
    </div>
  )
}
