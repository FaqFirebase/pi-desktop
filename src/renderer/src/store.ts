import { create } from 'zustand'
import { applyThemeSettings, rememberBootTheme, setUserThemes, watchSystemTheme } from './utils/theme'
import { applyLanguageSetting } from './i18n'
import { applyUiFont } from './utils/ui-font'
import { unsavedSettingsDraft } from './utils/settings-autosave'
import { t } from '../../shared/i18n'
import { agentEngineLabel, DEFAULT_AGENT_ENGINE_LABEL } from '../../shared/agent-engine-label'
import { buildPlanningPrompt } from '../../shared/planning-prompt'
import { isContinueShortcut } from '../../shared/continue-turn'
import { composePrompt, resendPrompt } from './utils/compose-prompt'
import { firstQueued, withQueued, withoutQueued, withoutChats, type SendQueueHold, type SendQueueHolds, type SendQueues } from './send-queue'
import { withEditorTerminal, withoutEditorTerminal } from './editor-terminal-state'
import type { TerminalSlot } from '../../shared/terminal-slot'
import type { ExtensionStatuses } from '../../shared/extension-status'
import { hiddenTabsAfterActivation, moveProjectTab, projectTabs, readHiddenProjectTabs, readProjectTabOrder, rememberHiddenProjectTabs, rememberProjectTabOrder } from './utils/tab-navigation'
import { readWorkspaceLayout, toggleWorkspaceLayout, type WorkspaceLayout } from './utils/focus-mode'
import type { DisplayAttachment, DisplayMessage } from './message-parsing'
import { appendPromptHistory, applyChatStreamUpdate, applyChatToolExecution, chatEventNotice, parseChatMessage, retainChatMessageIdentity, turnErrorText, type ChatToolCall } from './chat-session-state'
import { isStoppedAnswer } from '../../shared/stopped-answer'
import { createStaleGuard } from './utils/stale-guard'
import { createChatSearchJumpRequest, type ChatSearchJumpRequest } from './utils/chat-search-jump'
import { formatIpcError } from './utils/ipc-error'
import { createFrameBatch } from './frame-batch'
import { splitClaudeCliMarkers } from './claude-cli-markers'
import { markUnansweredToolCallsRunning, settleRunningToolCall } from './reattached-tool-calls'
import { normalizePiCommands, type PiCommand } from '../../shared/pi-command'
import { expandsAsPromptTemplate, normalizeSkillCommand } from '../../shared/expanded-commands'
import type { SkillGroup } from '../../shared/skill-groups'
import { forkPointForUserMessage, normalizeForkMessages, type ForkPoint } from '../../shared/fork-point'
import { buildLineageTree, type LineageNode } from '../../shared/session-lineage'
import { clampSidebarWidth } from '../../shared/sidebar-width'
import { workspaceNameFromFolderPath } from '../../shared/folder-drop'
import { pathsEqual } from '../../shared/path-compare'
import { isBrowserPaneUrl } from '../../shared/browser-pane'
import { SPLIT_PANE_SLOTS, type SplitPaneSlot } from '../../shared/split-pane'
import type { QuickChatTarget } from '../../shared/quick-chat'
import { EDITED_TITLE_MAX_CHARS, sessionPreview, stripInjectedPreamble, truncateTitle } from '../../shared/session-preview'
import { validateModelsConfig, mergeModelsConfig, type ModelsConfig } from '../../shared/models-config'
import {
  applyOmpLifecycle,
  applyOmpProgress,
  applyOmpSubagentList,
  applySubagentToolEvent,
  isSubagentTool,
  PI_ASYNC_WIDGET_KEY,
  replacePiAsyncRuns,
  tasksFromPiAsyncWidget,
  type SubagentTask,
  type SubagentTaskStatus,
  type SubagentToolEvent,
} from '../../shared/subagent-task'
import {
  resolveActiveMembers,
  hasQuorum,
  buildImplementationPrompt,
  type CouncilAgentId,
  type ConsultantResult,
} from '../../shared/council-config'
import type {
  PiRpcEvent,
  PiStatus,
  AgentEngineKind,
  PiProcessStatus,
  PiStartupPhase,
  SessionState,
  SessionStats,
  SessionListItem,
  AppSettings,
  PiMessageStartEvent,
  PiMessageUpdateEvent,
  PiToolExecutionStartEvent,
  PiToolExecutionEndEvent,
  PiAgentEndEvent,
  PiToolExecutionUpdateEvent,
  PiQueueUpdateEvent,
  PiAutoRetryStartEvent,
  PiAutoRetryEndEvent,
  PiCompactionEndEvent,
  PiResponseEvent,
  PiExtensionUiRequest,
  Workspace,
  LinkedTaskOptions,
  InstalledPackage,
  InstalledSkill,
  CatalogPackage,
  PackageUpdate,
  TimelineEvent,
  PermissionMode,
  Note,
  NoteInput,
  NoteUpdate,
  UpdateCheckResult,
  GitAvailability,
  PromptImage,
  CouncilArbiterRequest,
  PermissionRule,
  PermissionRulesScope,
  PendingPromptCounts,
  WorkspaceActivityMap,
  WorkflowRunSummary,
  SessionRuntimeInfo,
  SessionLaunchTaskOptions,
  SessionDeleteResult,
  ModelsFileInfo,
  ModelInfo,
  PiPromptResultEvent,
  PinnedSessionsMap,
  UnreadSessionsMap,
} from '../../shared/ipc-contracts'
import {
  BLOCKING_UI_METHODS, isRuntimeBusy, promptRanWithoutAgent, promptRefusal, promptResultRefusal, reportsNoAgentRun, reportsPromptOutcome,
} from '../../shared/ipc-contracts'

export type { DisplayAttachment, DisplayMessage } from './message-parsing'

// ─── Preview Target ──────────────────────────────────────────────────────────

/**
 * What the side-panel preview is currently showing. `code` opens the editor
 * (with a Source/Preview toggle for markdown & HTML); `image` opens the image
 * viewer. `path` is absolute; `relativePath` (code only) drives the editor.
 */
export interface PreviewTarget {
  kind: 'code' | 'image'
  name: string
  path: string
  relativePath?: string
}

/** A secondary view in the chat's side slot. */
export type ChatSidePanel = 'files' | 'diff' | 'tasks' | 'browser'

/**
 * Whether a side panel takes the whole side slot. The chat then shows no file
 * preview beside it, so opening it unmounts the editor and its unsaved buffer.
 * The layout and the actions that open a panel read this one rule.
 */
export function sidePanelHidesPreview(panel: ChatSidePanel | null): boolean {
  return panel === 'diff' || panel === 'tasks' || panel === 'browser'
}

// ─── Composer Draft ──────────────────────────────────────────────────────────

// A staged attachment: inlined as text, sent to Pi as an image block, or referenced by disk path.
export type ComposerAttachment =
  | { kind: 'text'; name: string; path: string; content: string }
  | { kind: 'image'; name: string; path: string; image: PromptImage }
  | { kind: 'file'; name: string; path: string; stageId?: string }

/** Unsent composer content for one workspace: its text and staged files. */
export interface ComposerDraft {
  text: string
  attachments: ComposerAttachment[]
}

export const EMPTY_COMPOSER_DRAFT: ComposerDraft = { text: '', attachments: [] }

// ─── Council Run State ───────────────────────────────────────────────────────

export type CouncilPhase = 'detecting' | 'consulting' | 'merging' | 'awaiting-approval' | 'refused'

/** The chat a council run was started in: its workspace and session runtime id. */
export interface CouncilOwner {
  workspaceId: string
  chatId: string
}

/** Which council run a state belongs to, so a cancelled or replaced run never writes over a newer one. */
interface CouncilRunIdentity {
  id: string
  owner: CouncilOwner
}

export interface CouncilRunState extends CouncilRunIdentity {
  phase: CouncilPhase
  request: string
  results: ConsultantResult[]
  // Active consultants for this run (used to render live cards while consulting).
  members?: CouncilAgentId[]
  // Live output streamed per consultant during the consulting phase.
  partials?: Record<string, string>
  // Epoch ms when the consulting phase started (drives the elapsed indicator).
  startedAt?: number
  reason?: string
  // The arbiter's consensus plan text: streamed live during 'merging', then the
  // final plan shown at 'awaiting-approval'. Produced by an isolated read-only
  // Pi subprocess, so untrusted consultant output never reaches the live session.
  consensus?: string
}

// ─── Confirmation Dialog ─────────────────────────────────────────────────────

export interface ConfirmOptions {
  title?: string
  message: string
  confirmLabel?: string
  cancelLabel?: string
  // A third, non-destructive choice shown between Cancel and confirm.
  alternativeLabel?: string
  // Style the confirm button as destructive (red).
  danger?: boolean
}

export type ConfirmChoice = 'confirm' | 'alternative' | 'cancel'

export interface ConfirmRequest extends ConfirmOptions {
  resolve: (choice: ConfirmChoice) => void
}

/** The actions that abandon the live turn, by replacing the session, leaving it, or restarting its Pi. */
export type SessionChangeAction = 'switch' | 'new' | 'fork' | 'clone' | 'workspace' | 'changeFolder' | 'permissionMode'

/**
 * The confirm dialog's message + confirm label for each session-change action.
 * Built at call time (never at module load) since the text is translated; the
 * enum drives explicit full-sentence keys rather than interpolating a shared
 * verb fragment, so each language can restructure the sentence.
 */
function sessionChangePrompt(action: SessionChangeAction): { message: string; confirmLabel: string } {
  switch (action) {
    case 'switch':
      return { message: t('store.confirm.switchMessage'), confirmLabel: t('store.confirm.switchAnywayLabel') }
    case 'new':
      return { message: t('store.confirm.newMessage'), confirmLabel: t('store.confirm.startAnywayLabel') }
    case 'fork':
      return { message: t('store.confirm.forkMessage'), confirmLabel: t('store.confirm.forkAnywayLabel') }
    case 'clone':
      return { message: t('store.confirm.cloneMessage'), confirmLabel: t('store.confirm.cloneAnywayLabel') }
    // Leaving a workspace does not tear the session down — each workspace has its
    // own Pi process and nothing stops it. The turn keeps running in the
    // background: its output lands in the session file and is restored on
    // switch-back, and any blocking prompt it raises while the user is away is
    // held by the main process and re-shown when this workspace is active again.
    case 'workspace':
      return { message: t('store.confirm.workspaceMessage'), confirmLabel: t('store.confirm.switchAnywayLabel') }
    // Unlike a workspace switch, this restarts the workspace's Pi (its working
    // directory is bound at spawn), so the turn does not survive in the background.
    case 'changeFolder':
      return { message: t('store.confirm.changeFolderMessage'), confirmLabel: t('store.confirm.changeAnywayLabel') }
    // mode is bound at spawn too (tool list, extension env), so the restart ends the turn
    case 'permissionMode':
      return { message: t('store.confirm.permissionModeMessage'), confirmLabel: t('store.confirm.changeAnywayLabel') }
  }
}

/** Total prompts held for workspaces other than the active one (whose prompt is already on screen). */
export function countPromptsWaitingElsewhere(
  counts: PendingPromptCounts,
  activeWorkspaceId: string | null
): number {
  let total = 0
  for (const [workspaceId, count] of Object.entries(counts)) {
    if (workspaceId !== activeWorkspaceId) total += count
  }
  return total
}

/** Badge/status label for held prompts, e.g. "2 Pi prompts waiting". */
export function formatPromptsWaiting(count: number): string {
  return t('store.promptsWaiting', { count })
}

/**
 * Extension statuses of the chat on screen. Main keeps them on each runtime's
 * snapshot, so a session shows its own entries, including those set while it
 * ran in the background.
 */
export function selectActiveExtensionStatuses(
  state: Pick<AppState, 'sessionRuntimes' | 'activeSessionRuntimeId'>
): ExtensionStatuses | undefined {
  const runtimeId = state.activeSessionRuntimeId
  return runtimeId ? state.sessionRuntimes[runtimeId]?.extensionStatuses : undefined
}

function councilErrorMessage(error: unknown): string {
  return t('store.messages.councilFailed', { detail: error instanceof Error ? error.message : String(error) })
}

/**
 * The per-turn state left behind once a turn is over. `isStreaming` otherwise
 * only clears on `agent_end` / `turn_end`, so any path that ends a turn without
 * those events has to apply this or the chat keeps a streaming bubble that no
 * incoming event can close. Built fresh each call: the tool-call map is mutable
 * and must never be shared between turns.
 */
function idleTurnState(): Pick<
  AppState,
  | 'isStreaming'
  | 'streamingContent'
  | 'streamingThinking'
  | 'streamingToolCalls'
  | 'pendingSteering'
  | 'pendingFollowUp'
  | 'reattachedMidTurn'
> {
  return {
    isStreaming: false,
    streamingContent: '',
    streamingThinking: '',
    streamingToolCalls: new Map(),
    pendingSteering: [],
    pendingFollowUp: [],
    reattachedMidTurn: false,
  }
}

/**
 * Whether a workspace's Pi is reachable right now.
 *
 * Only the runtime main marked active backs that workspace's Pi manager, so a
 * sibling still running in the background says nothing about whether a prompt
 * can be delivered. Reading any runtime here reported a live workspace whose
 * active runtime was stopped, which skipped the lazy start and lost the
 * prompt in `getActivePi()`.
 */
function workspaceHasLivePi(
  runtimes: Record<string, SessionRuntimeInfo>,
  workspaceId: string
): boolean {
  return Object.values(runtimes).some(
    (runtime) => runtime.workspaceId === workspaceId && runtime.active && runtime.status === 'running'
  )
}

/**
 * The shown session's new name, in its state and its list row, so the chat
 * header, the sidebar row and the session tab change together. `sessionFile`
 * is the session the name belongs to (null: one without a file yet); a name
 * for any other session is dropped, since the user may have switched away
 * while the rename ran.
 */
function sessionNamePatch(
  state: Pick<AppState, 'sessionState' | 'sessionList'>,
  sessionFile: string | null,
  name: string | null,
  sessionId?: string
): Partial<Pick<AppState, 'sessionState' | 'sessionList'>> {
  const current = state.sessionState
  if (!current) return {}
  const currentFile = current.sessionFile ?? null
  const sameSession = sessionFile && currentFile ? pathsEqual(currentFile, sessionFile) : sessionFile === currentFile
  if (!sameSession) return {}
  return {
    sessionState: { ...current, sessionName: name, ...(sessionId ? { sessionId } : {}) },
    ...(sessionFile
      ? { sessionList: state.sessionList.map((s) => (pathsEqual(s.path, sessionFile) ? { ...s, name } : s)) }
      : {}),
  }
}

// ─── Store Shape ─────────────────────────────────────────────────────────────

/**
 * The start view picks a repo set (`setId`: the one to select first); the edit
 * view changes one (`setId` null: a new set).
 */
export type LinkedTaskDialogView = { view: 'start'; setId?: string } | { view: 'edit'; setId: string | null }

export type SplitColumn = 'main' | SplitPaneSlot
export type SplitPlacement = 'before' | 'after' | 'swap'

/** One open split pane; `target` and `focus` apply when it mounts. */
export interface SplitPaneEntry {
  slot: SplitPaneSlot
  target: QuickChatTarget | null
  focus: boolean
  /** The runtime the pane shows now; its session tab is marked as shown beside. */
  runtimeId: string | null
  /** Share of the row (flex grow), against the main chat's `mainSplitWeight`. */
  weight: number
}

interface AppState extends WorkspaceLayout {
  // Pi process
  piStatus: PiProcessStatus
  /** Non-null only while piStatus is 'starting'. */
  piStartupPhase: PiStartupPhase | null
  piPid: number | null
  piError: string | null
  /** Which engine the live process actually is, so the UI names it correctly. */
  piEngine: AgentEngineKind

  // Session
  sessionState: SessionState | null
  sessionStats: SessionStats | null
  sessionList: SessionListItem[]
  // Live Pi runtimes keyed by runtime id. Several can share one project cwd.
  sessionRuntimes: Record<string, SessionRuntimeInfo>
  activeSessionRuntimeId: string | null
  forkMessages: ForkPoint[]

  // Messages
  messages: DisplayMessage[]
  // Shell-style recall of prompts sent this session (oldest→newest); reset per
  // session in clearMessages. Recorded raw (before attachment inlining).
  promptHistory: string[]
  streamingContent: string
  streamingThinking: string
  streamingToolCalls: Map<string, ChatToolCall>
  isStreaming: boolean
  /**
   * History may be incomplete after a mid-turn attach or a snapshot racing
   * live output. Final message events recover individual bodies; backfill any
   * earlier history once the active run is idle.
   */
  reattachedMidTurn: boolean
  /** True while a session history load is in flight (switch/reload). */
  sessionLoading: boolean

  // Queue
  pendingSteering: string[]
  pendingFollowUp: string[]

  // UI
  currentView: 'home' | 'chat' | 'mission-control' | 'settings' | 'sessions' | 'timeline' | 'packages' | 'diff' | 'notes' | 'skills' | 'diagnostics'
  // Scope for the Sessions view: 'current' shows only the active workspace's
  // sessions, 'all' keeps every project's history visible. Entry points set it
  // (sidebar Sessions = current, View all / command palette = all); the panel's
  // toggle flips it live.
  sessionsScope: 'all' | 'current'
  workflowPanelOpen: boolean
  // When set, the workflow navigator only lists runs recorded for this Pi
  // session id (run.sessionId). null = no session scope.
  workflowPanelFilter: string | null
  // Project/workspace scope for the sidebar Activity entry. null = global.
  workflowPanelWorkspaceId: string | null
  // Bumped to request the chat scroll jump to the bottom (used when resuming a
  // session/workspace from Home). In-app session switches leave it untouched so
  // the chat restores each session's remembered scroll position instead.
  chatScrollBottomNonce: number
  // A Sessions content-search jump waiting for its session's history to
  // settle on screen; the chat panel consumes it exactly once (apply or
  // drop) via consumeChatSearchJump. Null when no jump is pending.
  pendingChatSearchJump: ChatSearchJumpRequest | null
  // Chat side panel: which secondary view (file tree, diff, or Tasks) is open
  // in the chat workspace. Lifted into the store so it survives navigating
  // away from chat (e.g. into Settings) and back.
  chatSidePanel: ChatSidePanel | null
  /** Keep mounted slots stable; only the visual order changes on a move. */
  splitPanes: SplitPaneEntry[]
  splitOrder: SplitColumn[]
  /** The main chat's share of the row while panes are open. */
  mainSplitWeight: number
  terminalOpen: boolean
  // Workspaces with a terminal editor in their editor slot, and the slot each
  // workspace's terminal panel shows (see editor-terminal-state.ts).
  editorTerminalWorkspaces: string[]
  shownTerminalSlot: Record<string, TerminalSlot>
  reviewOpen: boolean
  settings: AppSettings | null
  // Settings panel edits not yet on disk (theme, piPath, permission mode,
  // toggles, font sizes). The panel saves them by itself a moment after the
  // last change. Overlaid on `settings` so previews (terminal/editor font
  // sizes, chat width) follow an edit at once.
  settingsDraft: Partial<AppSettings>
  // Per-scope permission-rules edits from the Settings panel not yet on disk;
  // saved like settingsDraft. null = no pending edits for that scope.
  permissionRulesDrafts: Record<PermissionRulesScope, PermissionRule[] | null>
  commands: PiCommand[]

  // Extension UI
  // Blocking dialog slot (select/confirm/input/editor). Main retains every
  // request it delivers here and replays it on demand (flushPendingPrompts),
  // so clearing this slot never loses the prompt.
  extensionUiRequest: PiExtensionUiRequest | null
  // Fire-and-forget notify toast. Its own slot so a toast can never clobber
  // an unanswered blocking dialog (and vice versa); both can be on screen.
  extensionNotify: PiExtensionUiRequest | null
  // Blocking prompts held by main per workspace id (zero entries omitted).
  pendingPromptCounts: PendingPromptCounts
  // Per-workspace background activity derived in main (idle entries omitted).
  workspaceActivity: WorkspaceActivityMap
  // Dynamic workflow runs read from the extension's persisted run journal.
  workflowRuns: WorkflowRunSummary[]
  // Subagent rows shared by the Tasks panel, the rail badge and the composer strip.
  subagentTasks: SubagentTask[]
  // OMP answered get_subagents: its rows come from subagent events, not tool events.
  subagentEventsSupported: boolean
  // Row open in the Tasks panel's transcript view; null shows the list.
  selectedSubagentTaskId: string | null

  // App-level confirmation dialog (themed replacement for window.confirm)
  confirmRequest: ConfirmRequest | null

  // Workspaces
  workspaces: Workspace[]
  projectTabOrder: string[]
  // Projects kept in the sidebar whose tab the user closed; never the active one.
  hiddenProjectTabIds: string[]
  activeWorkspace: Workspace | null

  // Timeline
  timelineEvents: TimelineEvent[]

  // Packages
  installedPackages: InstalledPackage[]
  catalogPackages: CatalogPackage[]
  packageLoading: boolean // install/remove/update operations (affects the Installed tab)
  catalogLoading: boolean // catalog crawl (Catalog tab only)
  packageNotification: { type: 'success' | 'error'; message: string } | null
  packageUpdates: PackageUpdate[] // installed packages with a newer registry version
  packageUpdatesChecking: boolean

  // Skills
  installedSkills: InstalledSkill[]

  // Custom models config: the models file of the engine in use
  customModels: ModelsConfig | null
  customModelsError: string | null
  /** Engine and file main resolved for the custom-models editor; Save writes this file. */
  customModelsFile: ModelsFileInfo | null
  /**
   * The custom-models editor holds edits it has not saved. They keep the file
   * they were made on: a change of engine reloads the editor only without them.
   */
  customModelsEdited: boolean

  /**
   * The council run (null when none is open). One run at a time: its progress
   * events carry no run id. It belongs to the chat it was started in and is
   * kept while the user is elsewhere, so no consultant work is lost; only
   * that chat shows it (see councilRunOnScreen) and can approve its plan.
   */
  councilRun: CouncilRunState | null

  // File preview. A single target drives the side-panel preview; `kind` selects
  // the viewer (code editor with Source/Preview toggle, or image viewer). `path`
  // is absolute (readable via readAttachment / file:// even outside the
  // workspace); `relativePath` drives the code editor's language + header.
  previewTarget: PreviewTarget | null

  // Mirror of the editor pane's unsaved-changes state. The buffer itself is
  // component-local; this flag is what lets store actions that would destroy
  // it (new preview target, a side panel that hides it, workspace switch) ask
  // first.
  editorDirty: boolean

  // File search
  fileSearchOpen: boolean

  // Session tags
  sessionTags: Record<string, string[]>
  allUsedTags: string[]
  // Machine-derived tags for sessions the user hasn't tagged (sessionId → tag)
  autoTags: Record<string, string>

  // Archived sessions (GUI-only registry — Pi has no archive concept)
  archivedSessions: Record<string, number>
  showArchived: boolean

  // Pinned sessions sort to the top of their folder group (GUI-only registry)
  pinnedSessions: PinnedSessionsMap
  // Sessions whose last turn ended out of view; main owns this map
  unreadSessions: UnreadSessionsMap

  // Notes (reusable prompts / commands)
  notes: Note[]
  notePickerOpen: boolean
  /**
   * The last collapse-or-expand-all command for thinking blocks: true opens them all, false
   * closes them all, null until the first command. Each block can still be toggled on its own.
   */
  allThinkingExpanded: boolean | null
  commandPaletteOpen: boolean
  taskLauncherOpen: boolean
  /** The linked task dialog on screen, or null when it is closed. */
  linkedTaskDialog: LinkedTaskDialogView | null
  // Unsent composer text and attachments per workspace id ('' when no
  // workspace is open), so switching projects never carries one project's
  // draft into another.
  composerDrafts: Record<string, ComposerDraft>
  saveComposerDraft: (workspaceId: string, draft: ComposerDraft) => void
  /**
   * Messages sent while the agent was busy, per chat (session runtime id, see
   * send-queue.ts). A chat's queue shows and goes out only in that chat.
   */
  sendQueues: SendQueues
  /** Chats whose queue waits for the user, and why (see SendQueueHold). */
  heldSendQueues: SendQueueHolds
  queuePrompt: (chatId: string, text: string, attachments: ComposerAttachment[]) => void
  removeQueuedPrompt: (chatId: string, promptId: string) => void
  /** Send one queued message of the chat on screen at once: into the running turn, or as a new prompt when idle. */
  sendQueuedPromptNow: (chatId: string, promptId: string) => Promise<void>
  // Set by the diff shortcuts; the diff viewer or Git actions consume and clear it.
  diffShortcutRequest: 'review' | 'commitPush' | null
  // A prompt queued for insertion into the chat input. The nonce lets the
  // chat input re-apply the same text on repeated inserts. Attachments are
  // staged beside the text (a Browser pane pick); nothing is sent.
  pendingInsert: { text: string; nonce: number; replace?: boolean; attachments?: ComposerAttachment[] } | null
  // Set when a session opens; the chat input takes focus once it can, unless
  // the user leaves chat or focuses something else first.
  composerFocusRequested: boolean
  // Whether the model picker is open. Kept here, not in the picker, because
  // opening it can start the runtime, which remounts the composer.
  modelPickerOpen: boolean
  // Body text captured (e.g. from a message) to seed a new note in the Notes
  // panel. Non-null opens the panel's New Note form pre-filled.
  noteDraft: string | null

  // Update check (GitHub releases). Set when a newer version is available.
  updateInfo: UpdateCheckResult | null
  updateDismissed: boolean

  // Git check. Dismiss is memory-only, so it lasts until the next app start.
  gitAvailability: GitAvailability | null
  gitBannerDismissed: boolean
  gitCheckRunning: boolean

  // Cross-session lineage tree
  lineage: LineageNode[]
}

interface AppActions {
  // Pi lifecycle
  startPi: (options?: Record<string, unknown>) => Promise<void>
  /**
   * Show the session a start would continue for the active project: its
   * bound runtime's session or, with "Resume Last Session" on, its newest
   * session. Resolves true when a session was opened; false leaves the empty
   * new-session view, which every start then honors.
   */
  openLastSession: () => Promise<boolean>
  stopPi: () => Promise<void>
  restartPi: (options?: Record<string, unknown>) => Promise<void>
  /**
   * Reload the active session's agent process (extensions, skills, commands,
   * and settings) while keeping its bound session. Refuses to interrupt a turn
   * in progress.
   */
  reloadPi: () => Promise<void>
  /**
   * Bring every live session to the saved permission mode. A session that is
   * idle restarts at once; one in the middle of a turn keeps running with its
   * old tool set until the user restarts it (see the chat panel notice).
   */
  applyPermissionModeToSessions: () => Promise<void>

  // Messages
  addMessage: (message: DisplayMessage) => void
  setMessages: (messages: DisplayMessage[]) => void
  clearMessages: () => void
  recordPrompt: (text: string) => void

  // Prompts
  sendPrompt: (message: string, options?: { images?: PromptImage[]; attachments?: DisplayAttachment[] }, onRefused?: () => void) => Promise<boolean>
  sendSteer: (message: string) => Promise<void>
  sendFollowUp: (message: string) => Promise<void>
  /** Continue the previous turn without a new user message. */
  continueTurn: () => Promise<boolean>
  runCouncil: (request: string) => Promise<void>
  approveCouncilPlan: () => Promise<void>
  reviseCouncilPlan: (feedback: string) => Promise<void>
  cancelCouncil: () => void
  abort: () => Promise<void>
  confirmSessionChange: (action: SessionChangeAction) => Promise<boolean>

  // Session
  createNewSession: () => Promise<void>
  launchTask: (options: SessionLaunchTaskOptions) => Promise<boolean>
  closeSessionTab: (runtimeId: string) => Promise<void>
  switchSession: (path: string, projectPath?: string) => Promise<void>
  /**
   * Activate a specific runtime by id without a session path (Quick Chat
   * "Open in Main" on a file-less tab). Runs the same dirty-editor and
   * streaming-turn confirms as any other session change.
   */
  activateRuntime: (workspaceId: string, runtimeId: string) => Promise<boolean>
  /**
   * Open a session row from any surface (sidebar, session panel, quick
   * switcher): auto-switches or creates the owning workspace first, then
   * switches to the session and shows Chat. The previous session runtime keeps
   * running in the background while the new one hydrates.
   *
   * `options.searchQuery` (Sessions content matches only) additionally asks
   * the chat to open its find bar at that query's first hit once this
   * session settles on screen. The request is registered only after the
   * workspace guard passes, so a declined confirm leaves no jump behind;
   * a plain open (no query) supersedes any jump still pending.
   */
  openSessionItem: (session: SessionListItem, options?: { searchQuery?: string }) => Promise<void>
  /**
   * Drop the pending chat-search jump with `nonce` (applied or stale). A
   * newer click's request carries a higher nonce and survives.
   */
  consumeChatSearchJump: (nonce: number) => void
  reloadActiveSession: (options?: { refreshList?: boolean }) => Promise<void>
  refreshSessionState: () => Promise<void>
  refreshSubagentTasks: () => Promise<void>
  selectSubagentTask: (id: string | null) => void
  setSubagentTaskStatus: (id: string, status: SubagentTaskStatus) => void
  refreshSessionStats: () => Promise<void>
  refreshSessionList: () => Promise<void>
  setSessionName: (name: string) => Promise<void>
  loadForkMessages: () => Promise<void>
  /**
   * True once the session continues from just before the entry. False when
   * the user or an extension cancelled it, or, with the reason in the chat,
   * when the agent refused it.
   */
  forkFrom: (entryId: string) => Promise<boolean>
  /**
   * Branch from here: continue the session from just before the sent user
   * message `messageId`, the same fork as the Timeline makes. False, with the
   * reason in the chat, when the session could not branch there.
   */
  branchFromMessage: (messageId: string) => Promise<boolean>
  /**
   * Replace a sent user message: continue the session from just before it
   * (the same fork as Branch from here), then send `text`. False, with the
   * reason in the chat, when the message could not be replaced.
   */
  editAndResend: (messageId: string, text: string) => Promise<boolean>
  cloneBranch: () => Promise<void>

  // Model
  setModel: (provider: string, modelId: string) => Promise<boolean>
  saveDefaultModel: (provider: string, modelId: string) => Promise<void>
  cycleModel: () => Promise<void>
  listModels: () => Promise<ModelInfo[]>

  // Thinking and model speed
  setThinkingLevel: (level: string) => Promise<boolean>
  cycleThinkingLevel: () => Promise<void>
  setFastMode: (enabled: boolean) => Promise<void>

  // Context compaction
  compactContext: () => Promise<void>

  // UI
  setCurrentView: (view: AppState['currentView']) => void
  setSessionsScope: (scope: 'all' | 'current') => void
  setWorkflowPanelOpen: (open: boolean) => void
  openWorkflowRunsForSession: (sessionId: string) => void
  openWorkflowRunsForWorkspace: (workspaceId: string | null) => void
  refreshWorkflowRuns: () => Promise<void>
  requestChatScrollToBottom: () => void
  // Resolves false when a dirty-editor discard was declined (only a panel
  // that hides the preview asks).
  setChatSidePanel: (panel: ChatSidePanel | null) => Promise<boolean>
  /** Open a pane showing `target`, or a new task; false when every slot is in use. */
  openSplitPane: (target?: QuickChatTarget, index?: number) => boolean
  placeSplitColumn: (source: SplitColumn | { runtimeId: string }, target: SplitColumn, placement: SplitPlacement) => void
  /** Close a pane. Its session keeps running; one the pane only looked at closes. */
  closeSplitPane: (slot: SplitPaneSlot) => void
  setSplitPaneRuntime: (slot: SplitPaneSlot, runtimeId: string | null) => void
  /** Split the combined share of two neighbouring columns; `leftShare` is the left one's fraction. */
  resizeSplitColumns: (left: SplitColumn, right: SplitColumn, leftShare: number) => void
  toggleSidebar: () => void
  toggleLayout: (item: keyof WorkspaceLayout) => void
  toggleTerminal: () => void
  // Show the editor slot of a workspace's terminal panel in the chat view.
  showEditorTerminal: (workspaceId: string) => void
  // The terminal editor exited: drop its slot and show the shell again.
  closeEditorTerminal: (workspaceId: string) => void
  setShownTerminalSlot: (workspaceId: string, slot: TerminalSlot) => void
  toggleReview: () => void
  loadSettings: () => Promise<void>
  setSettingsDraft: (patch: Partial<AppSettings>) => void
  clearSettingsDraft: () => void
  // Drop the draft keys that `written` saved; keys edited again keep waiting.
  settleSettingsDraft: (written: Partial<AppSettings>) => void
  // Drop a scope's rules draft once `written` is on disk, unless it changed since.
  settlePermissionRulesDraft: (scope: PermissionRulesScope, written: PermissionRule[]) => void
  setPermissionRulesDraft: (scope: PermissionRulesScope, rules: PermissionRule[] | null) => void
  setPermissionMode: (mode: PermissionMode) => Promise<void>
  toggleSessionGroupCollapsed: (projectPath: string) => Promise<void>
  // Remember the last Browser pane page of a workspace (http/https only).
  saveBrowserPaneUrl: (workspacePath: string, url: string) => Promise<void>
  updateSkillGroups: (change: (groups: SkillGroup[]) => SkillGroup[]) => Promise<void>
  /** Pins or unpins SSH servers shown on Home and in the sidebar; saved at once. */
  updateSshHosts: (change: (hosts: string[]) => string[]) => Promise<void>
  saveSidebarWidth: (width: number) => Promise<void>
  loadCommands: () => Promise<void>

  // Events
  /** An event from main: streamed text waits for the next frame, the rest applies now. */
  receivePiEvent: (event: PiRpcEvent) => void
  /** Applies one event to the shown chat. */
  handlePiEvent: (event: PiRpcEvent) => void
  handlePendingPromptCounts: (counts: PendingPromptCounts) => void
  handleWorkspaceActivity: (map: WorkspaceActivityMap) => void
  handleSessionRuntime: (runtime: SessionRuntimeInfo) => void
  /**
   * Boot/reload recovery: the dialog slot and the counts are renderer memory
   * only, while main keeps every held prompt. Pulls the counts snapshot and
   * asks main to re-broadcast the active workspace's dialog. Never rejects.
   */
  recoverPendingPrompts: () => Promise<void>

  // Extension UI
  respondExtensionUi: (id: string, response: Record<string, unknown>) => void
  dismissExtensionUi: () => void
  dismissExtensionNotify: () => void

  // App confirmation dialog (promise-based; resolves true on confirm)
  requestConfirm: (options: ConfirmOptions) => Promise<boolean>
  // The same dialog with a third button (options.alternativeLabel).
  requestChoice: (options: ConfirmOptions) => Promise<ConfirmChoice>
  // true = confirm, false = cancel, 'alternative' = the third button.
  resolveConfirm: (answer: boolean | 'alternative') => void

  // Shows the one-time "this workspace has its own permission rules" notice
  // and records the acknowledgment in settings.
  maybeWarnWorkspacePermissionRules: () => Promise<void>

  // Workspaces
  loadWorkspaces: () => Promise<void>
  reorderProjectTab: (sourceId: string, targetId: string, placement: 'before' | 'after') => void
  createWorkspace: (name: string, path: string) => Promise<void>
  /** Create a clean Git worktree and start it as a new independent tab. */
  createWorktreeTab: () => Promise<void>
  /**
   * Open a linked task from a repo set as a new tab and switch to it. Resolves
   * false when the editor discard was declined; rejects when the task failed
   * to start, so the dialog can show why.
   */
  createLinkedTaskTab: (options: LinkedTaskOptions) => Promise<boolean>
  /** Pick a folder and add its repository to the active linked task. */
  addRepoToLinkedTask: () => Promise<void>
  /**
   * Open a folder as a workspace (create if needed, switch into it, show Chat).
   * Used by File → Open Project and by drag-dropping a folder onto the window.
   * Resolves false if the editor discard was declined or the switch failed.
   */
  openFolderAsWorkspace: (folderPath: string) => Promise<boolean>
  /**
   * Resolves false when the editor discard was declined or the switch failed.
   * Workspace tabs keep their Pi processes running in the background.
   * Never spawns a process. awaitingSession: a switchSession follows
   * immediately — hold the loading state instead of flashing the empty
   * new-session view in between.
   */
  activateWorkspace: (workspaceId: string, options?: { awaitingSession?: boolean; skipDirtyConfirm?: boolean }) => Promise<boolean>
  removeWorkspace: (workspaceId: string) => Promise<void>
  /**
   * The project tab's close action. Asks whether to remove the project
   * (removeWorkspace) or close only its tab: the project stays in the sidebar,
   * its Pi processes keep running, and activating it shows the tab again.
   */
  closeProjectTab: (workspaceId: string) => Promise<void>
  renameWorkspace: (workspaceId: string, name: string) => Promise<void>
  changeWorkspaceFolder: (workspaceId: string, newPath: string) => Promise<void>

  // Timeline
  addTimelineEvent: (event: TimelineEvent) => void
  clearTimeline: () => void

  // Packages
  loadInstalledPackages: () => Promise<void>
  installPackage: (spec: string) => Promise<void>
  removePackage: (spec: string) => Promise<void>
  updatePackage: (spec: string) => Promise<void>
  updateAllPackages: () => Promise<void>
  checkPackageUpdates: () => Promise<void>
  loadCatalog: () => Promise<void>
  clearPackageNotification: () => void

  // Skills
  loadSkills: () => Promise<void>

  // Custom models config
  loadCustomModels: () => Promise<void>
  saveCustomModels: (edited: ModelsConfig) => Promise<{ ok: boolean; errors?: string[] }>
  setCustomModelsEdited: (edited: boolean) => void

  // File preview. Resolves false when a dirty-editor discard was declined and
  // the target was left unchanged.
  setPreviewTarget: (target: PreviewTarget | null) => Promise<boolean>
  setEditorDirty: (dirty: boolean) => void
  // True when the caller may proceed to destroy the editor's unsaved buffer.
  confirmDiscardEditorChanges: () => Promise<boolean>

  // File search
  toggleFileSearch: () => void

  // Session tags
  loadTags: () => Promise<void>
  addSessionTag: (sessionId: string, tag: string) => Promise<void>
  removeSessionTag: (sessionId: string, tag: string) => Promise<void>
  getTagsForSession: (sessionId: string) => string[]
  ensureAutoTags: (sessions: Array<{ sessionId: string; path: string }>) => Promise<void>
  removeAutoTag: (sessionId: string) => Promise<void>

  // Archive / delete
  loadArchivedSessions: () => Promise<void>
  archiveSession: (sessionId: string) => Promise<void>
  unarchiveSession: (sessionId: string) => Promise<void>
  deleteSession: (session: SessionListItem) => Promise<SessionDeleteResult>
  toggleShowArchived: () => void

  // Pinned / unread
  loadPinnedSessions: () => Promise<void>
  pinSession: (sessionId: string) => Promise<void>
  unpinSession: (sessionId: string) => Promise<void>
  loadUnreadSessions: () => Promise<void>
  handleUnreadSessions: (map: UnreadSessionsMap) => void

  // Notes
  loadNotes: () => Promise<void>
  saveNote: (input: NoteInput) => Promise<void>
  updateNote: (id: string, patch: NoteUpdate) => Promise<void>
  deleteNote: (id: string) => Promise<void>
  insertPrompt: (text: string, replace?: boolean) => void
  clearPendingInsert: () => void
  // Stage a Browser pane pick in the composer of `workspaceId`. False (and
  // nothing staged) when that workspace is no longer the active one.
  stagePickedAttachments: (workspaceId: string, attachments: ComposerAttachment[]) => boolean
  setNotePickerOpen: (open: boolean) => void
  toggleAllThinking: () => void
  setCommandPalette: (open: boolean) => void
  setTaskLauncherOpen: (open: boolean) => void
  setLinkedTaskDialog: (view: LinkedTaskDialogView | null) => void
  requestModelSelectorOpen: () => void
  startNoteFromText: (text: string) => void
  clearNoteDraft: () => void

  // Update check
  checkForUpdates: () => Promise<void>
  dismissUpdate: () => void

  // Git check
  loadGitAvailability: () => Promise<void>
  recheckGitAvailability: () => Promise<void>
  dismissGitBanner: () => void

  // Lineage
  loadLineage: () => Promise<void>
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

let messageCounter = 0
function generateId(): string {
  return `msg-${Date.now()}-${++messageCounter}`
}

/** A session registry map without one session's entry (a new object). */
function withoutSession(map: Record<string, number>, sessionId: string): Record<string, number> {
  const next = { ...map }
  delete next[sessionId]
  return next
}


// Navigation invalidates all session I/O. History and state requests also
// have their own sequence so overlapping loads of one session cannot rewind it.
let sessionLoadGeneration = 0
let historyLoadId = 0
let sessionStateRequestId = 0
// Each Sessions content-match click gets a fresh jump nonce, so repeat clicks
// on the same session/query re-apply instead of looking already consumed.
let chatSearchJumpSeq = 0
let historyLoadingRuntime: string | null = null
// Activation intents have their own sequence: a declined or superseded request
// must not invalidate the retained chat's session I/O, which is what
// sessionLoadGeneration guards. Last activation intent wins.
let activationIntentGeneration = 0
// compaction_start events of the active chat, so compactContext can tell a
// command the engine refused (no start, so no end notice either) from one
// whose outcome the compaction_end notice reports.
let compactionStarts = 0

/**
 * Texts of prompts this GUI just sent to Pi, awaiting their echo on the RPC
 * event stream. Pi emits a `message_start` for every user message added to
 * the session — both ours and ones injected inside the Pi process by
 * extensions (e.g. pi-nvim's socket bridge). Externally injected prompts must
 * be rendered from that event or they never appear in the thread; our own
 * prompts must be skipped, since sendPrompt already adds the bubble locally
 * at send time. Entries expire so a prompt whose echo never arrives (send
 * failure, process restart) cannot swallow an identical future external
 * message.
 */
const pendingLocalEchoes: { text: string; expandsAsTemplate: boolean; sentAt: number }[] = []
const LOCAL_ECHO_TTL_MS = 5 * 60 * 1000
const LOCAL_ECHO_MAX = 50

// Pi rewrites a prompt template (`/name args`) before its echo, so that echo
// cannot be matched by text: it is the next user message no other echo matches.
function recordLocalEcho(text: string, commands: readonly PiCommand[]): void {
  pendingLocalEchoes.push({ text, expandsAsTemplate: expandsAsPromptTemplate(text, commands), sentAt: Date.now() })
  if (pendingLocalEchoes.length > LOCAL_ECHO_MAX) pendingLocalEchoes.shift()
}

/** Consume the oldest pending local echo matching this content, if any. */
function consumeLocalEcho(text: string): boolean {
  const now = Date.now()
  for (let i = pendingLocalEchoes.length - 1; i >= 0; i--) {
    if (now - pendingLocalEchoes[i].sentAt > LOCAL_ECHO_TTL_MS) pendingLocalEchoes.splice(i, 1)
  }
  // The echo of a `/skill:` send comes back as the command (see skillCommandText).
  let idx = pendingLocalEchoes.findIndex((entry) => entry.text === text || normalizeSkillCommand(entry.text) === text)
  if (idx === -1) idx = pendingLocalEchoes.findIndex((entry) => entry.expandsAsTemplate)
  if (idx === -1) return false
  pendingLocalEchoes.splice(idx, 1)
  return true
}

// Latest path requested for switch — rapid clicks only run the final one.
let pendingSwitchPath: string | null = null
let switchCoalesceTimer: ReturnType<typeof setTimeout> | null = null
/** Resolve for the in-flight coalesce wait — invoked immediately when superseded. */
let switchCoalesceResolve: (() => void) | null = null
// Only one get_messages/switch pipeline at a time (Pi + IPC can't keep up).
let switchPipeline: Promise<void> = Promise.resolve()
// The last-session lookup a start must wait for, so a send or a model-picker
// open during the lookup joins the resumed session instead of racing it.
let pendingLastSessionOpen: Promise<boolean> | null = null
/** The GUI command that restarts the chat's agent process (typed as `/reload`). */
export const RELOAD_COMMAND_NAME = 'reload'
const RELOAD_COMMAND = `/${RELOAD_COMMAND_NAME}`
// Scopes (runtime or workspace) with a /reload restart in flight, so rapid
// repeated triggers do not double-restart the same session.
const reloadingScopes = new Set<string>()
/** The one reload scope of a chat with no workspace open. */
const NO_WORKSPACE_RELOAD_SCOPE = 'no-workspace'

// Attach backfills ride the same pipeline as session switches so their
// get_messages can never run concurrently with a switch's (each response is a
// multi-MB IPC clone, and an agent_end landing inside a switch's coalesce
// window would otherwise race it). Generation checks inside
// reloadActiveSession still drop a backfill a newer switch superseded.
function enqueueAttachBackfill(get: () => AppState & AppActions): Promise<void> {
  const gen = sessionLoadGeneration
  const workspaceId = get().activeWorkspace?.id
  const runtimeId = get().activeSessionRuntimeId
  const load = async (): Promise<void> => {
    if (gen !== sessionLoadGeneration || workspaceId !== get().activeWorkspace?.id || runtimeId !== get().activeSessionRuntimeId) return
    if (get().isStreaming) {
      useAppStore.setState({ reattachedMidTurn: true })
      return
    }
    await get().reloadActiveSession({ refreshList: false })
  }
  switchPipeline = switchPipeline.then(load, load)
  return switchPipeline
}

/**
 * A check that an async step still serves the chat it started in: no session
 * load or workspace switch happened since. Main answers for the workspace
 * active when the call went out, so a stale answer must not land on another.
 */
function captureChatScope(get: () => AppState & AppActions): () => boolean {
  const gen = sessionLoadGeneration
  const workspaceId = get().activeWorkspace?.id
  return () => gen === sessionLoadGeneration && workspaceId === get().activeWorkspace?.id
}

/**
 * Agent runs the chat on screen saw start. A prompt reads it before it is sent,
 * so its answer can tell whether a run followed it.
 */
let agentRunStarts = 0

/**
 * The prompt this window sent last: the chat it went to (its
 * sessionLoadGeneration) and agentRunStarts when it went out. A prompt_result
 * settles that prompt only while no turn has started since, because OMP
 * reports a turn's prompt after the turn's own agent_end: a late report for an
 * earlier prompt must not end a newer turn.
 */
let latestPrompt: { generation: number; runsAtSend: number; onResult?: (event: PiPromptResultEvent) => void } | null = null

/** The chat text for a prompt the engine refused, which may come with no reason. */
function refusalText(reason: string): string {
  return t('store.messages.error', { detail: reason || t('store.messages.unknownError') })
}

/**
 * A prompt that ran no agent turn: stop waiting for one. A refused prompt
 * shows the engine's reason. OMP reports one refusal twice, as an error
 * response and as a prompt_result, in either order, so only the signal that
 * still finds the turn open shows it.
 */
function endTurnWithoutAgent(set: ZustandSet, get: () => AppState & AppActions, refusal?: string): void {
  if (refusal !== undefined && get().isStreaming) {
    get().addMessage({ id: generateId(), role: 'system', content: refusalText(refusal), timestamp: Date.now() })
  }
  set(idleTurnState())
  void get().refreshSessionState()
  settleSendQueue(set, get, refusal !== undefined)
}

// ─── Send Queue ─────────────────────────────────────────────────────────────

function activeWorkspaceId(get: () => AppState & AppActions): string {
  return get().activeWorkspace?.id ?? ''
}

/**
 * Hold a chat's queue; a null chat (none bound yet) has no queue to hold. An
 * 'ended-off-screen' hold stays: an interruption after it must not let the
 * user's next send release messages older than that send.
 */
function holdSendQueue(set: ZustandSet, chatId: string | null, hold: SendQueueHold): void {
  if (chatId === null) return
  set((state) => state.heldSendQueues[chatId] === 'ended-off-screen' || state.heldSendQueues[chatId] === hold
    ? state
    : { heldSendQueues: { ...state.heldSendQueues, [chatId]: hold } })
}

/** The user sends again: an interrupted queue may go on after this turn. */
function releaseInterruptedSendQueue(set: ZustandSet, chatId: string | null): void {
  set((state) => chatId !== null && state.heldSendQueues[chatId] === 'interrupted'
    ? { heldSendQueues: withoutChats(state.heldSendQueues, [chatId]) }
    : state)
}

/**
 * The turn of the chat on screen is over: send its oldest queued message,
 * unless the turn failed (then hold the queue: the next one would likely fail
 * too) or the queue is already held (the user stopped the turn).
 */
function settleSendQueue(set: ZustandSet, get: () => AppState & AppActions, failed: boolean): void {
  const chatId = get().activeSessionRuntimeId
  if (failed) {
    holdSendQueue(set, chatId, 'interrupted')
    return
  }
  if (chatId === null || chatId in get().heldSendQueues) return
  const next = firstQueued(get().sendQueues, chatId)
  if (next) void get().sendQueuedPromptNow(chatId, next.id)
}

/**
 * A chat off screen finished its turn. The renderer never sees that turn's
 * end, so its queue cannot go out in order; hold it until the user is back
 * and sends it. A chat that only leaves the screen while idle keeps the hold
 * it has: no turn ended off screen, so an 'interrupted' hold stays.
 */
function holdQueueOfIdleBackgroundChat(set: ZustandSet, get: () => AppState & AppActions, runtime: SessionRuntimeInfo): void {
  if (runtime.active || isRuntimeBusy(runtime.activity)) return
  if (!get().sendQueues[runtime.runtimeId]) return
  const turnEnded = isRuntimeBusy(get().sessionRuntimes[runtime.runtimeId]?.activity)
  if (!turnEnded && runtime.runtimeId in get().heldSendQueues) return
  holdSendQueue(set, runtime.runtimeId, 'ended-off-screen')
}

/**
 * Drop what the store keeps for chats that are gone: their queues, their holds
 * and a council run they own, whose consultants main then stops.
 */
function forgetChats(set: ZustandSet, get: StoreGet, chatIds: readonly string[]): void {
  if (chatIds.length === 0) return
  const run = get().councilRun
  const droppedRun = run && chatIds.includes(run.owner.chatId) ? run : null
  set((state) => ({
    sendQueues: withoutChats(state.sendQueues, chatIds),
    heldSendQueues: withoutChats(state.heldSendQueues, chatIds),
    ...(droppedRun ? { councilRun: null } : {}),
  }))
  if (droppedRun) stopCouncilRun(droppedRun)
}

// ─── Turn Activity ──────────────────────────────────────────────────────────

// When the running turn started (or this window attached to it) and when the
// agent last sent any event. Kept out of the store state: every streamed token
// updates the second one, and only the ticking activity line reads them.
let turnStartedAt = 0
let lastAgentEventAt = 0

/** The running turn's start and the agent's last event, for the activity line. */
export function turnActivityTimes(): { startedAt: number; lastEventAt: number } {
  return { startedAt: turnStartedAt, lastEventAt: lastAgentEventAt }
}

// Streamed text waits for the next frame (createFrameBatch). A held update
// belongs to the chat shown when it arrived: one that comes due after a switch
// is dropped, and the chat now shown fills its stream from main.
const streamUpdates = createFrameBatch<{ event: PiRpcEvent; runtimeId: string | null }>(
  ({ event, runtimeId }) => {
    const state = useAppStore.getState()
    if (runtimeId === state.activeSessionRuntimeId) state.handlePiEvent(event)
  },
  ({ event }) => event.type === 'message_update',
)

// Whether the last finished assistant message of the running turn carried an
// error. A later message (an automatic retry that worked) clears it.
let turnFailed = false
// Set from auto_retry_start until the retry's own agent run starts. OMP sends
// auto_retry_start before the plain agent_end of the failed attempt; Pi sends
// it after an agent_end that says willRetry.
let retryScheduled = false

/**
 * Pi answers a prompt that an extension command or an input handler took with
 * success, and starts no run for it: no agent_start or agent_end will come.
 * The engine's state tells whether a run is going.
 */
async function endTurnUnlessRunning(
  set: ZustandSet,
  get: () => AppState & AppActions,
  isCurrent: () => boolean,
  runsAtSend: number
): Promise<void> {
  const state = await window.piDesktop.session.getState()
  if (isCurrent() && agentRunStarts === runsAtSend && reportsNoAgentRun(state)) endTurnWithoutAgent(set, get)
}

/**
 * A stopped runtime starts on the first send: the bound session when the chat
 * shows one, otherwise a new session for the empty chat. False when it did not
 * start. Callers check piStatus first, so a send to a running runtime goes
 * out with no extra await.
 */
async function startStoppedRuntime(get: () => AppState & AppActions): Promise<boolean> {
  await get().startPi()
  return get().piStatus === 'running'
}

/**
 * Send a command that starts an agent turn and settle the turn when its answer
 * says no turn runs. `outcomeEvent`: the engine reports the outcome as a
 * prompt_result event instead (see the event below).
 */
async function sendTurnCommand(
  set: ZustandSet,
  get: () => AppState & AppActions,
  send: () => Promise<unknown>,
  outcomeEvent: boolean,
  onRefused?: () => void,
): Promise<boolean> {
  const gen = sessionLoadGeneration
  const workspaceId = get().activeWorkspace?.id
  // The answer belongs to the chat the command was sent from.
  const isCurrent = (): boolean => gen === sessionLoadGeneration && workspaceId === get().activeWorkspace?.id
  const runsAtSend = agentRunStarts
  // Set before the command goes out: OMP can report the outcome before its answer.
  let refused = false
  const early = new Set<string>()
  let acknowledgedId: string | undefined = undefined
  latestPrompt = { generation: gen, runsAtSend, onResult: onRefused && ((event) => {
    if (!event.id || !promptResultRefusal(event)) return
    if (!acknowledgedId) early.add(event.id)
    else if (event.id === acknowledgedId && !refused) { refused = true; onRefused() }
  }) }
  const response = await send()
  acknowledgedId = (response as { id?: string } | null)?.id
  refused = !!acknowledgedId && early.has(acknowledgedId)
  // None of these answers starts a turn, so no agent_end will end the stream.
  const refusal = promptRefusal(response)
  if (!isCurrent()) return !refusal && !refused
  if (refusal) endTurnWithoutAgent(set, get, refusal.reason)
  // OMP answers a local slash command (`/context`) in the response itself.
  else if (promptRanWithoutAgent(response)) endTurnWithoutAgent(set, get)
  else if (agentRunStarts === runsAtSend && !outcomeEvent) {
    await endTurnUnlessRunning(set, get, isCurrent, runsAtSend)
  }
  return !refusal && !refused
}

// Keeps the refusal line's React key stable across history loads.
const PROMPT_REFUSAL_ID_SUFFIX = '-prompt-refusal'

/**
 * `messages` with the line that tells why the engine refused the prompt of a
 * New Task (see SessionRuntimeInfo.promptRefusal). The refused prompt is not
 * in the session history, so each history load of that chat adds it again.
 */
function withPromptRefusal(messages: DisplayMessage[], runtime: SessionRuntimeInfo | undefined): DisplayMessage[] {
  if (runtime?.promptRefusal === undefined) return messages
  return [...messages, {
    id: `${runtime.runtimeId}${PROMPT_REFUSAL_ID_SUFFIX}`,
    role: 'system',
    content: refusalText(runtime.promptRefusal),
    timestamp: Date.now(),
  }]
}

/** The title a session shows in the list: its name, else a preview of its first prompt. */
function sessionTitleForFork(sessionName: string | null | undefined, messages: DisplayMessage[]): string | null {
  const name = sessionName?.trim()
  if (name) return name
  const firstPrompt = messages.find((message) => message.role === 'user')?.content
  return firstPrompt ? sessionPreview(stripInjectedPreamble(firstPrompt)) : null
}

// Coalesce filesystem session-list walks: rapid switches used to stack N full
// directory scans and freeze the renderer/main.
let sessionListRefreshInFlight = false
let sessionListRefreshQueued = false
let sessionListRefreshTimer: ReturnType<typeof setTimeout> | null = null

/**
 * Adopt an active-workspace change the main process made on its own: creating a
 * workspace whose path is already registered activates the existing one, as does
 * creating the very first workspace, and removing the active one promotes
 * another. None of those go through activateWorkspace, so the renderer has to
 * resync the extension-UI surfaces here or a prompt held for the workspace now
 * on screen stays invisible — the badge counts other workspaces only — and its
 * Pi turn blocks forever.
 *
 * The stale dialog is cleared WITHOUT answering: main retains the request and
 * replays it on switch-back, while a synthesized deny would hard-block the tool
 * that asked.
 */
function adoptMainSideActivation(
  get: () => AppState & AppActions,
  set: (partial: Partial<AppState>) => void,
  previousActiveId: string | null
): void {
  const active = get().activeWorkspace
  if (active?.id === previousActiveId) return

  // The preview, the chat, and an unsaved workspace-rules draft belong to the
  // workspace that just disappeared or was activated by main. Reset them
  // before attaching the replacement manager; otherwise closing the active tab
  // leaves the old conversation on screen, and Save writes the draft into the
  // promoted workspace's rules file.
  sessionLoadGeneration += 1
  get().setPermissionRulesDraft('workspace', null)
  set({
    extensionUiRequest: null,
    previewTarget: null,
    editorDirty: false,
    sessionState: null,
    sessionStats: null,
    activeSessionRuntimeId: null,
    timelineEvents: [],
    piStatus: 'stopped',
    piStartupPhase: null,
    piPid: null,
    piError: null,
    ...idleTurnState(),
  })
  if (!active) return

  void window.piDesktop.ui.flushPendingPrompts(active.id)
  // A main-side activation is used by workspace removal and first-workspace
  // creation, neither of which goes through activateWorkspace's session open.
  // Start the promoted workspace when there was a previous active workspace;
  // the first-workspace open flow starts it through its regular switch path.
  if (previousActiveId !== null) {
    void get().openLastSession().then((opened) => {
      if (!opened && get().activeWorkspace?.id === active.id) void get().startPi()
    })
  }
}

/** A burst of session changes reloads the session list once it settles. */
export const SESSION_LIST_REFRESH_DELAY_MS = 250

/**
 * Whether the session lists hold the active session. A new session is missing
 * until a list reload after its first prompt, and its first turn can run for
 * minutes, so a prompt and a turn start list it when it is missing.
 */
function isActiveSessionListed(state: AppState): boolean {
  const sessionFile = state.sessionState?.sessionFile
  return !!sessionFile && state.sessionList.some((item) => item.path === sessionFile)
}

function scheduleSessionListRefresh(get: () => AppState & AppActions): void {
  if (sessionListRefreshTimer) clearTimeout(sessionListRefreshTimer)
  sessionListRefreshTimer = setTimeout(() => {
    sessionListRefreshTimer = null
    void get().refreshSessionList()
  }, SESSION_LIST_REFRESH_DELAY_MS)
}

/**
 * Show the chat as loading a different session. The runtime being left keeps
 * running in the background; only the renderer's pointers to it are cleared.
 */
function beginSessionLoad(set: ZustandSet, get: StoreGet, extraState: Partial<AppState> = {}): void {
  set({
    sessionLoading: true,
    sessionState: null,
    sessionStats: null,
    activeSessionRuntimeId: null,
    // The dialog belongs to the runtime being left. Main retains its
    // origin and replays it when the user switches back.
    extensionUiRequest: null,
    ...extraState,
  })
  get().clearMessages()
}

/** Point the chat at the runtime main activated and start its hydration. */
function applyActivatedRuntime(
  set: ZustandSet,
  get: StoreGet,
  runtime: SessionRuntimeInfo | null,
  workspaceId: string | undefined,
  extraState: Partial<AppState> = {}
): void {
  set({
    composerFocusRequested: true,
    sessionLoading: runtime?.status !== 'running',
    ...(runtime ? {
      activeSessionRuntimeId: runtime.runtimeId,
      piStatus: runtime.status,
      piPid: runtime.pid,
      piEngine: runtime.engine ?? 'pi',
      piError: runtime.error,
    } : {}),
    ...extraState,
  })
  // Main retains a pending dialog until the renderer asks for it, and a
  // runtime swap inside one workspace emits no workspace-change replay.
  if (workspaceId) void window.piDesktop.ui.flushPendingPrompts(workspaceId)
  if (isRuntimeBusy(runtime?.activity)) set({ isStreaming: true, reattachedMidTurn: true })
  // A runtime still starting is hydrated by handleSessionRuntime on its running event.
  void get().reloadActiveSession({ refreshList: false })
  scheduleSessionListRefresh(get)
}

function failSessionLoad(set: ZustandSet, get: StoreGet, content: string): void {
  set({ sessionLoading: false, ...idleTurnState() })
  get().addMessage({ id: generateId(), role: 'system', content, timestamp: Date.now() })
}

function reportSessionSwitchError(set: ZustandSet, get: StoreGet, gen: number, err: unknown): void {
  if (gen !== sessionLoadGeneration) return
  failSessionLoad(set, get, t('store.messages.switchSessionError', { detail: err instanceof Error ? err.message : String(err) }))
}

const PARSE_CHUNK = 50

/** Parse history in chunks, yielding to the event loop so the UI can paint. */
async function parseMessagesChunked(
  raw: unknown[],
  gen: number
): Promise<DisplayMessage[] | null> {
  const out: DisplayMessage[] = []
  for (let i = 0; i < raw.length; i += PARSE_CHUNK) {
    if (gen !== sessionLoadGeneration) return null
    const end = Math.min(i + PARSE_CHUNK, raw.length)
    for (let j = i; j < end; j++) {
      const parsed = parseChatMessage(raw[j])
      if (parsed) out.push(parsed)
    }
    // Yield so Windows doesn't mark the window "Not Responding".
    await new Promise<void>((r) => setTimeout(r, 0))
  }
  if (gen !== sessionLoadGeneration) return null
  return out
}

/**
 * Walk the timeline backwards, find the most recent event matching the
 * predicate that still has status 'running', and close it with the given
 * status (recording duration). Returns a new array (or the same array if
 * nothing matched).
 */
function closeMostRecentRunning(
  events: TimelineEvent[],
  match: (event: TimelineEvent) => boolean,
  status: 'success' | 'error' | 'cancelled'
): TimelineEvent[] {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e.status !== 'running') continue
    if (!match(e)) continue
    const next = events.slice()
    next[i] = { ...e, status, duration: Date.now() - e.timestamp }
    return next
  }
  return events
}

// ─── Store ───────────────────────────────────────────────────────────────────

type StoreGet = () => AppState & AppActions
type StoreSet = (partial: Partial<AppState & AppActions>) => void

interface ArbiterStepBase {
  request: string
  results: ConsultantResult[]
}

type CouncilRunStep = Omit<CouncilRunState, keyof CouncilRunIdentity>

/**
 * Tell main to stop the consultant and arbiter processes of a run the store
 * dropped, so it spends no more model credits. Main ignores a run that is
 * already over, and the run is gone from the store either way.
 */
function stopCouncilRun(run: CouncilRunIdentity): void {
  void window.piDesktop.council.cancel({ runId: run.id }).catch(() => undefined)
}

/** Show a step of that council run, unless it was cancelled or replaced meanwhile. */
function showCouncilStep(get: StoreGet, set: StoreSet, identity: CouncilRunIdentity, step: CouncilRunStep): void {
  if (get().councilRun?.id !== identity.id) return
  set({ councilRun: { ...identity, ...step } })
}

/** Whether the chat on screen is the one that owns the council run. */
function isCouncilOwnerOnScreen(state: AppState, owner: CouncilOwner): boolean {
  return owner.workspaceId === state.activeWorkspace?.id && owner.chatId === state.activeSessionRuntimeId
}

/** The council run of the chat on screen; a run another chat owns stays out of sight. */
export function councilRunOnScreen(state: AppState): CouncilRunState | null {
  const run = state.councilRun
  return run && isCouncilOwnerOnScreen(state, run.owner) ? run : null
}

/**
 * Drive one arbiter round (merge or revise) through the isolated read-only Pi
 * subprocess, streaming its output live into councilRun.consensus. Returns the
 * final plan text, or an error string if the arbiter failed. Callers own the
 * resulting phase transition.
 */
async function runArbiterStep(
  payload: CouncilArbiterRequest,
  base: ArbiterStepBase,
  identity: CouncilRunIdentity,
  get: StoreGet,
  set: StoreSet,
): Promise<{ plan?: string; error?: string }> {
  showCouncilStep(get, set, identity, { phase: 'merging', request: base.request, results: base.results, consensus: '' })
  const unsubscribe = window.piDesktop.council.onProgress(({ runId, chunk }) => {
    const run = get().councilRun
    if (runId !== identity.id || !run || run.id !== identity.id || run.phase !== 'merging') return
    set({ councilRun: { ...run, consensus: (run.consensus ?? '') + chunk } })
  })
  try {
    const { plan } = await window.piDesktop.council.arbiter(payload)
    return { plan }
  } catch (err) {
    return { error: t('store.messages.arbiterFailed', { detail: err instanceof Error ? err.message : String(err) }) }
  } finally {
    unsubscribe()
  }
}

/** Keep the pin map main returns; a failure becomes a system message. */
async function applyPinChange(
  set: StoreSet,
  get: StoreGet,
  change: () => Promise<PinnedSessionsMap>,
  errorText: (detail: string) => string,
): Promise<void> {
  try {
    set({ pinnedSessions: await change() })
  } catch (err) {
    get().addMessage({
      id: generateId(),
      role: 'system',
      content: errorText(err instanceof Error ? err.message : String(err)),
      timestamp: Date.now(),
    })
  }
}

/** Put a notice in the chat as a system message. */
function addSystemNotice(get: StoreGet, content: string): void {
  get().addMessage({ id: generateId(), role: 'system', content, timestamp: Date.now() })
}

/** Put the reason an action failed in the chat as a system message. */
function reportChatError(get: StoreGet, errorText: (detail: string) => string, err: unknown): void {
  addSystemNotice(get, errorText(formatIpcError(err)))
}

/** The reply of a session command (fork, clone) the agent can refuse. */
interface SessionCommandResult {
  success?: boolean
  error?: string
  data?: { cancelled?: boolean }
}

/**
 * Run a session command (fork, clone). A refusal (`{ success: false, error }`)
 * or a failed call (no agent running, for example) puts the reason in the
 * chat and gives null.
 */
async function runSessionCommand(
  get: StoreGet,
  command: () => Promise<unknown>,
  errorText: (detail: string) => string,
): Promise<SessionCommandResult | null> {
  try {
    const result = (await command()) as SessionCommandResult | null
    if (!result?.success) throw new Error(result?.error ?? t('store.messages.unknownError'))
    return result
  } catch (err) {
    reportChatError(get, errorText, err)
    return null
  }
}

/** The fork point of the sent user message `messageId`; throws when the saved session does not hold it. */
async function forkPointOfMessage(get: StoreGet, messageId: string): Promise<ForkPoint> {
  await get().loadForkMessages()
  const point = forkPointForUserMessage(get().messages, messageId, get().forkMessages)
  if (!point) throw new Error(t('store.messages.messageNotInSession'))
  return point
}

/** Keep a git check result unless a newer check started meanwhile. */
async function applyLatestGitAvailability(set: StoreSet, read: () => Promise<GitAvailability>): Promise<void> {
  const isLatest = gitAvailabilityLoads.begin()
  try {
    const gitAvailability = await read()
    if (isLatest()) set({ gitAvailability })
  } catch {
    // Best effort, like the update check: the banner stays as it was
  }
}

/**
 * Run one package install/remove/update under the Installed tab's shared
 * loading flag and notification banner. The list refreshes even on failure:
 * a multi-package update can fail after changing some packages.
 */
async function runPackageMutation(
  get: StoreGet,
  set: StoreSet,
  mutation: () => Promise<{ success: boolean; output: string }>,
  successMessage: string,
  failureMessage: string,
): Promise<void> {
  set({ packageLoading: true, packageNotification: null })
  try {
    const result = await mutation()
    await get().loadInstalledPackages()
    set({
      packageNotification: result.success
        ? { type: 'success', message: successMessage }
        : { type: 'error', message: result.output || failureMessage },
    })
  } catch (err) {
    set({ packageNotification: { type: 'error', message: err instanceof Error ? err.message : String(err) } })
  } finally {
    set({ packageLoading: false })
  }
}

// Only the newest update check may write its result: a check started before an
// update finished would otherwise overwrite the fresh one with stale versions.
let latestPackageUpdateCheck = 0

// Engine changes can start reads of two models files at once; the last one wins.
const customModelsLoads = createStaleGuard()
// The startup check can end after a Check again; only the newest result is kept.
const gitAvailabilityLoads = createStaleGuard()

export const useAppStore = create<AppState & AppActions>((set, get) => ({
  // ─── Initial State ────────────────────────────────────────────────────

  piStatus: 'stopped',
  piStartupPhase: null,
  piPid: null,
  piError: null,
  piEngine: 'pi',

  sessionState: null,
  sessionStats: null,
  sessionList: [],
  sessionRuntimes: {},
  activeSessionRuntimeId: null,
  forkMessages: [],

  messages: [],
  promptHistory: [],
  streamingContent: '',
  streamingThinking: '',
  streamingToolCalls: new Map(),
  isStreaming: false,
  reattachedMidTurn: false,
  sessionLoading: false,

  pendingSteering: [],
  pendingFollowUp: [],

  // Default to the Home/launcher view; useInitialize switches to 'chat' when
  // the openToHomeOnLaunch setting is off (legacy boot-into-chat behavior).
  currentView: 'home',
  sessionsScope: 'all',
  workflowPanelOpen: false,
  workflowPanelFilter: null,
  workflowPanelWorkspaceId: null,
  chatScrollBottomNonce: 0,
  pendingChatSearchJump: null,
  chatSidePanel: null,
  splitPanes: [],
  splitOrder: ['main'],
  mainSplitWeight: 1,
  ...readWorkspaceLayout(),
  terminalOpen: false,
  editorTerminalWorkspaces: [],
  shownTerminalSlot: {},
  reviewOpen: false,
  settings: null,
  settingsDraft: {},
  permissionRulesDrafts: { global: null, workspace: null },
  commands: [],

  extensionUiRequest: null,
  extensionNotify: null,
  pendingPromptCounts: {},
  workspaceActivity: {},
  workflowRuns: [],
  subagentTasks: [],
  subagentEventsSupported: false,
  selectedSubagentTaskId: null,
  confirmRequest: null,

  workspaces: [],
  projectTabOrder: readProjectTabOrder(),
  hiddenProjectTabIds: readHiddenProjectTabs(),
  activeWorkspace: null,

  timelineEvents: [],

  installedPackages: [],
  catalogPackages: [],
  packageLoading: false,
  catalogLoading: false,
  packageNotification: null,
  packageUpdates: [],
  packageUpdatesChecking: false,

  installedSkills: [],

  customModels: null,
  customModelsError: null,
  customModelsFile: null,
  customModelsEdited: false,
  councilRun: null,

  previewTarget: null,
  editorDirty: false,

  fileSearchOpen: false,

  sessionTags: {},
  autoTags: {},
  allUsedTags: [],

  archivedSessions: {},
  showArchived: false,

  pinnedSessions: {},
  unreadSessions: {},

  notes: [],
  notePickerOpen: false,
  allThinkingExpanded: null,
  commandPaletteOpen: false,
  taskLauncherOpen: false,
  linkedTaskDialog: null,
  composerDrafts: {},
  saveComposerDraft: (workspaceId, draft) => set((state) => {
    // The composer saves on unmount and on workspace change, which also fires
    // after its workspace was removed; a removed workspace keeps no draft.
    const isRemovedWorkspace = workspaceId !== '' && !state.workspaces.some((w) => w.id === workspaceId)
    const composerDrafts = { ...state.composerDrafts }
    const hasContent = draft.text !== '' || draft.attachments.length > 0
    if (hasContent && !isRemovedWorkspace) composerDrafts[workspaceId] = draft
    else delete composerDrafts[workspaceId]
    return { composerDrafts }
  }),
  sendQueues: {},
  heldSendQueues: {},
  queuePrompt: (chatId, text, attachments) =>
    set((state) => ({ sendQueues: withQueued(state.sendQueues, chatId, { id: generateId(), text, attachments }) })),
  removeQueuedPrompt: (chatId, promptId) =>
    set((state) => {
      const sendQueues = withoutQueued(state.sendQueues, chatId, promptId)
      // A hold on an emptied queue holds nothing; the next queued message starts fresh.
      return chatId in sendQueues
        ? { sendQueues }
        : { sendQueues, heldSendQueues: withoutChats(state.heldSendQueues, [chatId]) }
    }),
  sendQueuedPromptNow: async (chatId, promptId) => {
    // sendPrompt reaches the agent of the chat on screen only.
    if (chatId !== get().activeSessionRuntimeId) return
    const queued = get().sendQueues[chatId]?.find((prompt) => prompt.id === promptId)
    if (!queued) return
    get().removeQueuedPrompt(chatId, promptId)
    const { message, options } = composePrompt(queued.text, queued.attachments)
    await get().sendPrompt(message, options)
  },
  diffShortcutRequest: null,
  pendingInsert: null,
  composerFocusRequested: false,
  modelPickerOpen: false,
  noteDraft: null,
  updateInfo: null,
  updateDismissed: false,
  gitAvailability: null,
  gitBannerDismissed: false,
  gitCheckRunning: false,

  lineage: [],

  // ─── Pi Lifecycle ─────────────────────────────────────────────────────

  startPi: async (options) => {
    if (pendingLastSessionOpen) await pendingLastSessionOpen
    // Don't start if already running
    if (get().piStatus === 'running') return
    const isCurrent = captureChatScope(get)

    try {
      // The renderer starts only what the chat shows. A resumed session is
      // already bound to its runtime (its --session outranks this flag), so an
      // unbound start is always the empty new-session view and must never
      // pick up an earlier conversation through --continue.
      const status = await window.piDesktop.pi.start({ continueSession: false, ...options })
      if (!isCurrent()) return
      set({ piStatus: status.status, piStartupPhase: status.startupPhase ?? null, piPid: status.pid, piError: status.error, piEngine: status.engine ?? 'pi' })

      if (status.status === 'running') {
        await get().refreshSessionState()
        if (!isCurrent()) return
        await get().refreshSessionStats()
        if (!isCurrent()) return
        await get().refreshSessionList()
        if (!isCurrent()) return
        await get().maybeWarnWorkspacePermissionRules()
      }
    } catch (err) {
      if (!isCurrent()) return
      set({ piStatus: 'error', piStartupPhase: null, piError: err instanceof Error ? err.message : String(err) })
    }
  },

  openLastSession: async () => {
    const workspace = get().activeWorkspace
    if (!workspace) return false
    const gen = sessionLoadGeneration
    const isCurrent = (): boolean => gen === sessionLoadGeneration && workspace.id === get().activeWorkspace?.id
    const open = async (): Promise<boolean> => {
      // Hold the empty new-session view back while the lookup runs; showing
      // it and then swapping in the resumed history would flash.
      set({ sessionLoading: true })
      let sessionPath: string | null = null
      try {
        sessionPath = await window.piDesktop.session.resumeTarget(workspace.path)
      } catch {
        // A failed lookup leaves the empty chat, and starts then match it.
      }
      if (!isCurrent()) return false
      if (!sessionPath) {
        set({ sessionLoading: false })
        return false
      }
      await get().switchSession(sessionPath, workspace.path)
      return true
    }
    const lookup = open()
    pendingLastSessionOpen = lookup
    try {
      return await lookup
    } finally {
      if (pendingLastSessionOpen === lookup) pendingLastSessionOpen = null
    }
  },

  stopPi: async () => {
    try {
      const status = await window.piDesktop.pi.stop()
      set({ piStatus: status.status, piStartupPhase: status.startupPhase ?? null, piPid: status.pid, piError: status.error, piEngine: status.engine ?? 'pi' })
    } catch (err) {
      set({ piStatus: 'error', piStartupPhase: null, piError: err instanceof Error ? err.message : String(err) })
    }
  },

  restartPi: async (options) => {
    // Main restarts the workspace active when the call starts and answers
    // with that workspace's status; a chat switched to meanwhile is not it.
    const isCurrent = captureChatScope(get)
    try {
      const status = await window.piDesktop.pi.restart(options as Record<string, unknown> | undefined)
      if (isCurrent()) await adoptRestartedPi(set, get, status, isCurrent)
    } catch (err) {
      if (!isCurrent()) return
      set({ piStatus: 'error', piStartupPhase: null, piError: err instanceof Error ? err.message : String(err) })
    }
  },

  reloadPi: async () => {
    const { piStatus, isStreaming, piEngine, activeSessionRuntimeId, activeWorkspace } = get()
    const scopeKey = activeSessionRuntimeId ?? activeWorkspace?.id ?? NO_WORKSPACE_RELOAD_SCOPE
    if (reloadingScopes.has(scopeKey)) return
    const agent = agentEngineLabel(piEngine) ?? DEFAULT_AGENT_ENGINE_LABEL
    if (piStatus === 'starting') {
      addSystemNotice(get, t('store.messages.reloadWhileStarting', { agent }))
      return
    }
    if (isStreaming) {
      addSystemNotice(get, t('store.messages.reloadWhileStreaming', { agent }))
      return
    }
    reloadingScopes.add(scopeKey)
    const isCurrent = captureChatScope(get)
    try {
      if (piStatus === 'running') {
        await get().restartPi()
      } else {
        await get().startPi()
      }
      if (!isCurrent()) return
      const next = get()
      if (next.piStatus === 'running') {
        addSystemNotice(get, t('store.messages.reloaded', { agent: agentEngineLabel(next.piEngine) ?? DEFAULT_AGENT_ENGINE_LABEL }))
      } else if (next.piStatus === 'error') {
        addSystemNotice(get, t('store.messages.error', { detail: next.piError || t('store.messages.unknownError') }))
      }
    } finally {
      reloadingScopes.delete(scopeKey)
    }
  },

  applyPermissionModeToSessions: async () => {
    const isCurrent = captureChatScope(get)
    const restartedRuntimeIds = await window.piDesktop.pi.applyPermissionMode()
    if (!isCurrent()) return
    const activeRuntime = Object.values(get().sessionRuntimes).find((runtime) => runtime.active)
    if (activeRuntime && restartedRuntimeIds.includes(activeRuntime.runtimeId)) {
      const status = await window.piDesktop.pi.getStatus()
      if (isCurrent()) await adoptRestartedPi(set, get, status, isCurrent)
    }
  },

  // ─── Messages ─────────────────────────────────────────────────────────

  addMessage: (message) =>
    set((state) => ({
      messages: [...state.messages, message],
    })),

  setMessages: (messages) => set({ messages }),

  // Tears down the whole chat context. The turn being left behind ends with it,
  // so its streaming state and queue counters go too — otherwise the newly
  // loaded session inherits a stuck spinner and a stale "queued steers" badge.
  clearMessages: () => {
    historyLoadId += 1
    historyLoadingRuntime = null
    set({
      messages: [],
      promptHistory: [],
      subagentTasks: [],
      subagentEventsSupported: false,
      selectedSubagentTaskId: null,
      ...idleTurnState(),
    })
  },

  recordPrompt: (text) => set((state) => ({ promptHistory: appendPromptHistory(state.promptHistory, text) })),

  // ─── Prompts ──────────────────────────────────────────────────────────

  sendPrompt: async (message, options, onRefused) => {
    const trimmed = message.trim().toLowerCase()
    if (trimmed === '/workflow' || trimmed === '/workflows') {
      // Route through the action so a session-scoped filter can never leak
      // into the global view opened from chat.
      get().setWorkflowPanelOpen(true)
      return true
    }
    if (trimmed.startsWith('/workflows run ')) get().setWorkflowPanelOpen(true)

    if (!options?.images?.length && !options?.attachments?.length && trimmed === RELOAD_COMMAND) {
      await get().reloadPi()
      return true
    }

    if (!options?.images?.length && isContinueShortcut(message)) {
      return get().continueTurn()
    }
    if (get().piStatus !== 'running' && !(await startStoppedRuntime(get))) return false
    releaseInterruptedSendQueue(set, get().activeSessionRuntimeId)

    const { sessionState, settings } = get()

    // Extract #tags from message
    const tagMatches = message.match(/#([a-z0-9_-]+)/gi)
    if (tagMatches && sessionState?.sessionId) {
      for (const match of tagMatches) {
        const tag = match.slice(1).toLowerCase()
        await get().addSessionTag(sessionState.sessionId, tag)
      }
    }

    const { isStreaming } = get()
    // Add user message immediately
    get().addMessage({
      id: generateId(),
      role: 'user',
      content: message,
      timestamp: Date.now(),
      attachments: options?.attachments,
    })

    if (!isStreaming) {
      set({ isStreaming: true, streamingContent: '', streamingThinking: '', streamingToolCalls: new Map() })
      if (!isActiveSessionListed(get())) scheduleSessionListRefresh(get)
    }

    try {
      if (isStreaming) {
        // Queue as steering during streaming, carrying any image attachments.
        recordLocalEcho(message, get().commands)
        return !promptRefusal(await window.piDesktop.commands.steer(message, options?.images))
      } else {
        const prompt = settings?.permissionMode === 'plan-readonly'
          ? buildPlanningPrompt(message)
          : message
        // The echo is matched after parsing, which drops the plan-mode wrapper.
        recordLocalEcho(stripInjectedPreamble(prompt), get().commands)
        return await sendTurnCommand(set, get, () => window.piDesktop.commands.prompt(prompt, options), reportsPromptOutcome(get().piEngine), onRefused)
      }
    } catch (err) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.error', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
      if (!isStreaming) set({ isStreaming: false })
      return false
    }
  },

  sendSteer: async (message) => {
    try {
      // Steers are intentionally not rendered as bubbles; record the echo so
      // the message_start handler does not render one as an external prompt.
      recordLocalEcho(message, get().commands)
      await window.piDesktop.commands.steer(message)
    } catch (err) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.steerError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
    }
  },

  sendFollowUp: async (message) => {
    try {
      // Same as sendSteer: suppress the echo-rendered external bubble.
      recordLocalEcho(message, get().commands)
      await window.piDesktop.commands.followUp(message)
    } catch (err) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.followUpError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
    }
  },

  continueTurn: async () => {
    if (get().piStatus !== 'running' && !(await startStoppedRuntime(get))) return false
    const { isStreaming, activeSessionRuntimeId } = get()
    if (isStreaming) {
      // Continuing a running turn stops it first, as the Stop button does: its
      // end must not send the next queued message.
      holdSendQueue(set, activeSessionRuntimeId, 'interrupted')
    } else {
      releaseInterruptedSendQueue(set, activeSessionRuntimeId)
      set({ isStreaming: true, streamingContent: '', streamingThinking: '', streamingToolCalls: new Map() })
    }
    try {
      // OMP sends no prompt_result for resume, and Pi none at all.
      return await sendTurnCommand(set, get, () => window.piDesktop.commands.continueTurn(), false)
    } catch (err) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.error', { detail: formatIpcError(err) }),
        timestamp: Date.now(),
      })
      if (!isStreaming) set({ isStreaming: false })
      return false
    }
  },

  runCouncil: async (request) => {
    const { piStatus, settings, activeWorkspace, activeSessionRuntimeId: chatId } = get()
    if (piStatus !== 'running' || !request.trim() || !activeWorkspace || chatId === null) return
    const config = settings?.council
    if (!config) return
    // One run at a time, and a run another chat owns is that chat's work:
    // replacing it from here would throw its consultants' plans away.
    const openRun = get().councilRun
    if (openRun && !isCouncilOwnerOnScreen(get(), openRun.owner)) {
      get().addMessage({ id: generateId(), role: 'system', content: t('store.messages.councilOpenElsewhere'), timestamp: Date.now() })
      return
    }

    const identity: CouncilRunIdentity = { id: generateId(), owner: { workspaceId: activeWorkspace.id, chatId } }
    set({ councilRun: { ...identity, phase: 'detecting', request, results: [] } })
    const show = (step: CouncilRunStep): void => showCouncilStep(get, set, identity, step)

    try {
      const detectResult = await window.piDesktop.council.detect()
      const detected = { pi: false, claude: false, codex: false } as Record<CouncilAgentId, boolean>
      for (const a of detectResult.agents) detected[a.id] = a.found
      // Cancelled or replaced while detecting: start no consultant for it.
      if (get().councilRun?.id !== identity.id) return

      const resolution = resolveActiveMembers(config, detected)
      if (!resolution.canRun) {
        show({ phase: 'refused', request, results: [], reason: resolution.reason })
        return
      }

      show({
        phase: 'consulting',
        request,
        results: [],
        members: resolution.active,
        partials: {},
        startedAt: Date.now(),
      })

      // Stream live consultant output into councilRun.partials while consulting.
      const unsubscribe = window.piDesktop.council.onProgress(({ runId, id, chunk }) => {
        const run = get().councilRun
        if (runId !== identity.id || !run || run.id !== identity.id || run.phase !== 'consulting') return
        const partials = { ...(run.partials ?? {}) }
        partials[id] = (partials[id] ?? '') + chunk
        set({ councilRun: { ...run, partials } })
      })

      let results: ConsultantResult[]
      try {
        ;({ results } = await window.piDesktop.council.runConsultants({
          runId: identity.id,
          workspaceId: identity.owner.workspaceId,
          request,
          members: resolution.active,
          timeoutSeconds: config.timeoutSeconds,
          consensusMode: config.consensusMode,
        }))
      } finally {
        unsubscribe()
      }
      if (get().councilRun?.id !== identity.id) return

      if (!hasQuorum(results)) {
        show({
          phase: 'refused',
          request,
          results,
          reason: t('store.messages.councilNoQuorum'),
        })
        return
      }

      // The arbiter runs in an isolated read-only Pi subprocess. Consultant plans
      // are untrusted input, so they are never fed to the live (writable) session —
      // only the vetted consensus plan is, and only after the user approves it.
      const merged = await runArbiterStep(
        { kind: 'merge', runId: identity.id, workspaceId: identity.owner.workspaceId, request, results, timeoutSeconds: config.timeoutSeconds },
        { request, results },
        identity,
        get,
        set,
      )
      if (merged.error) {
        show({ phase: 'refused', request, results, reason: merged.error })
        return
      }
      show({ phase: 'awaiting-approval', request, results, consensus: merged.plan })
    } catch (error) {
      show({ phase: 'refused', request, results: [], reason: councilErrorMessage(error) })
    }
  },

  approveCouncilPlan: async () => {
    // Only the chat that started the run may send its plan: the plan was made
    // for that workspace, and sendPrompt reaches the chat on screen.
    const run = councilRunOnScreen(get())
    if (!run || run.phase !== 'awaiting-approval' || !run.consensus?.trim()) return
    const plan = run.consensus
    set({ councilRun: null })
    // Only the approved plan crosses into the writable session — never raw
    // consultant output — so it cannot drive tools before this approval gate.
    await get().sendPrompt(buildImplementationPrompt(plan))
  },

  reviseCouncilPlan: async (feedback) => {
    const run = councilRunOnScreen(get())
    if (!run || run.phase !== 'awaiting-approval' || !feedback.trim() || !run.consensus) return
    const { request, results, consensus, id, owner } = run
    const identity: CouncilRunIdentity = { id, owner }
    const config = get().settings?.council
    if (!config) return
    const revised = await runArbiterStep(
      { kind: 'revise', runId: id, workspaceId: owner.workspaceId, request, plan: consensus, feedback, timeoutSeconds: config.timeoutSeconds },
      { request, results },
      identity,
      get,
      set,
    )
    if (revised.error) {
      // Keep the previous plan at the approval gate and surface the failure.
      showCouncilStep(get, set, identity, { phase: 'awaiting-approval', request, results, consensus, reason: revised.error })
      return
    }
    showCouncilStep(get, set, identity, { phase: 'awaiting-approval', request, results, consensus: revised.plan })
  },

  cancelCouncil: () => {
    const run = get().councilRun
    if (!run) return
    set({ councilRun: null })
    stopCouncilRun(run)
  },

  abort: async () => {
    // The user stopped this turn: its end must not send the next queued message.
    holdSendQueue(set, get().activeSessionRuntimeId, 'interrupted')
    try {
      await window.piDesktop.commands.abort()
      set({ isStreaming: false })
    } catch {
      // Abort may fail if nothing is running
    }
  },

  // Gate destructive actions that still replace or discard work in the active
  // runtime. Session navigation itself is deliberately not included: every
  // session owns a separate Pi process, so leaving it running is safe.
  //
  // Must be consulted BEFORE anything calls clearMessages(): that resets
  // `isStreaming`, which is the signal this gate reads.
  confirmSessionChange: async (action) => {
    if (!get().isStreaming) return true
    const { message, confirmLabel } = sessionChangePrompt(action)
    return get().requestConfirm({
      title: t('store.confirm.stillWorkingTitle'),
      message,
      confirmLabel,
      cancelLabel: t('store.confirm.keepWorkingLabel'),
      // Discards work in progress, so the confirm button reads as destructive and
      // "Keep working" takes the initial focus.
      danger: true,
    })
  },

  // ─── Session ──────────────────────────────────────────────────────────

  createNewSession: async () => {
    const gen = ++sessionLoadGeneration
    try {
      // A new session owns a new Pi process. Never stop or warn about the
      // session the user is leaving; it continues working in the background.
      const result = await window.piDesktop.session.createNew() as SessionRuntimeInfo | { success?: boolean; error?: string } | null
      if (gen !== sessionLoadGeneration) return
      if (result && 'success' in result && result.success === false) {
        get().addMessage({
          id: generateId(),
          role: 'system',
          content: result.error ?? t('store.messages.cannotCreateSession'),
          timestamp: Date.now(),
        })
        set(idleTurnState())
        return
      }
      get().clearMessages()
      const runtime = result && 'runtimeId' in result ? result : null
      set({
        currentView: 'chat',
        sessionState: null,
        sessionStats: null,
        composerFocusRequested: true,
        // A new session has no history to wait for. Show the empty chat
        // immediately; the runtime event hydrates its generated session path
        // when Pi is ready, while piStatus still communicates startup.
        sessionLoading: false,
        ...(runtime ? {
          activeSessionRuntimeId: runtime.runtimeId,
          piStatus: runtime.status === 'stopped' ? 'starting' : runtime.status,
          piPid: runtime.pid,
          piEngine: runtime.engine ?? 'pi',
          piError: runtime.error,
        } : {}),
      })
      // The runtime start is intentionally asynchronous. Its runtime event
      // hydrates this empty chat once Pi is ready.
      scheduleSessionListRefresh(get)
    } catch (err) {
      if (gen !== sessionLoadGeneration) return
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.newSessionError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
    }
  },

  launchTask: async (options) => {
    const prompt = options.prompt.trim()
    if (!prompt) return false
    let workspaceId = options.workspaceId
    let gen = 0
    try {
      if (get().activeWorkspace?.id !== workspaceId) {
        if (!(await get().activateWorkspace(workspaceId, { awaitingSession: true }))) return false
      }
      let reusedWorktree = false
      if (options.isolated) {
        const label = prompt.split(/\r?\n/, 1)[0]?.trim().slice(0, 60) || t('store.messages.defaultTaskLabel')
        const knownWorkspaceIds = new Set(get().workspaces.map((workspace) => workspace.id))
        const workspace = await window.piDesktop.workspace.createTab({
          name: label,
          sourceWorkspaceId: workspaceId,
          taskPrompt: prompt,
          startPi: false,
        })
        reusedWorktree = knownWorkspaceIds.has(workspace.id) || workspace.managed === false
        await get().loadWorkspaces()
        if (!(await get().activateWorkspace(workspace.id, { awaitingSession: true }))) return false
        workspaceId = workspace.id
      }

      gen = ++sessionLoadGeneration
      const runtime = await window.piDesktop.session.launchTask({
        workspaceId,
        prompt,
      })
      if (gen !== sessionLoadGeneration) return false
      get().clearMessages()
      set({
        currentView: 'chat',
        sessionState: null,
        sessionStats: null,
        sessionLoading: true,
        activeSessionRuntimeId: runtime.runtimeId,
        piStatus: runtime.status === 'stopped' ? 'starting' : runtime.status,
        piPid: runtime.pid,
        piEngine: runtime.engine ?? 'pi',
        piError: runtime.error,
      })
      if (reusedWorktree) {
        get().addMessage({
          id: generateId(),
          role: 'system',
          content: t('store.messages.reusedWorktree'),
          timestamp: Date.now(),
        })
      }
      scheduleSessionListRefresh(get)
      return true
    } catch (err) {
      if (gen !== 0 && gen !== sessionLoadGeneration) return false
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.taskLaunchError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
      set({ sessionLoading: false })
      return false
    }
  },

  closeSessionTab: async (runtimeId) => {
    const runtime = get().sessionRuntimes[runtimeId]
    if (!runtime) return

    if (isRuntimeBusy(runtime.activity)) {
      const confirmed = await get().requestConfirm({
        title: t('store.confirm.closeSessionTabTitle'),
        message: t('store.confirm.closeSessionTabMessage'),
        confirmLabel: t('store.confirm.closeTabLabel'),
        cancelLabel: t('store.confirm.keepWorkingLabel'),
        danger: true,
      })
      if (!confirmed) return
    }

    const wasActive = runtimeId === get().activeSessionRuntimeId || runtime.active
    try {
      const result = await window.piDesktop.session.closeRuntime(runtimeId)
      if (!result) return

      // The main process broadcasts the closed marker, but remove locally too
      // so a renderer that races that event cannot leave a ghost tab behind.
      forgetChats(set, get, [runtimeId])
      set((state) => {
        const { [runtimeId]: _closed, ...remaining } = state.sessionRuntimes
        return {
          sessionRuntimes: remaining,
          ...(state.activeSessionRuntimeId === runtimeId ? { activeSessionRuntimeId: null } : {}),
        }
      })

      if (wasActive) {
        const replacementPath = result.replacementSessionPath
        if (replacementPath) {
          await get().switchSession(replacementPath, get().activeWorkspace?.path)
        } else {
          get().clearMessages()
          set({
            sessionState: null,
            sessionStats: null,
            sessionLoading: false,
            activeSessionRuntimeId: null,
            piStatus: 'stopped',
            piPid: null,
            piError: null,
          })
        }
      }
      void get().refreshSessionList()
    } catch (err) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.closeSessionError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
    }
  },

  switchSession: async (path, projectPath) => {
    // Already on this session — avoid a full history reload. The explicit
    // sessionLoading check still handles a fast workspace switch that cleared
    // the view before the target runtime was bound.
    if (
      get().sessionState?.sessionFile === path &&
      !get().sessionLoading &&
      get().messages.length > 0
    ) {
      // A focus request outside chat is dropped, so open chat with it.
      set({ currentView: 'chat', composerFocusRequested: true })
      return
    }

    // Coalesce rapid clicks: only the last target starts hydration.
    pendingSwitchPath = path
    const gen = ++sessionLoadGeneration
    if (switchCoalesceTimer) {
      clearTimeout(switchCoalesceTimer)
      switchCoalesceTimer = null
    }
    if (switchCoalesceResolve) {
      const prev = switchCoalesceResolve
      switchCoalesceResolve = null
      prev()
    }
    await new Promise<void>((resolve) => {
      switchCoalesceResolve = resolve
      switchCoalesceTimer = setTimeout(() => {
        switchCoalesceTimer = null
        switchCoalesceResolve = null
        resolve()
      }, 40)
    })
    if (gen !== sessionLoadGeneration || pendingSwitchPath !== path) return

    const run = async (): Promise<void> => {
      if (gen !== sessionLoadGeneration || pendingSwitchPath !== path) return
      try {
        beginSessionLoad(set, get)
        const result = await window.piDesktop.session.switch(path, projectPath) as SessionRuntimeInfo | { success?: boolean; error?: string } | null
        if (gen !== sessionLoadGeneration) return
        if (result && 'success' in result && result.success === false) {
          failSessionLoad(set, get, result.error ?? t('store.messages.cannotActivateSession'))
          return
        }
        const runtime = result && 'runtimeId' in result ? result : null
        applyActivatedRuntime(set, get, runtime, get().activeWorkspace?.id, { currentView: 'chat' })
      } catch (err) {
        reportSessionSwitchError(set, get, gen, err)
      }
    }

    switchPipeline = switchPipeline.then(run, run)
    await switchPipeline
  },

  /**
   * Activate a runtime by id. A file-less session has no path for
   * switchSession, so Quick Chat's "Open in Main" comes here.
   */
  activateRuntime: async (workspaceId, runtimeId) => {
    const intent = ++activationIntentGeneration
    const loadGen = sessionLoadGeneration
    const superseded = (): boolean => intent !== activationIntentGeneration || loadGen !== sessionLoadGeneration
    if (!(await get().confirmDiscardEditorChanges()) || superseded()) return false
    // A workspace switch keeps the old turn running in the background; only a
    // swap inside one workspace abandons it.
    const sameWorkspace = get().activeWorkspace?.id === workspaceId
    if (sameWorkspace && !(await get().confirmSessionChange('switch'))) return false
    if (superseded()) return false
    // The catch reads gen, so it is declared outside the try.
    let gen = 0
    try {
      if (!sameWorkspace) {
        if (!(await get().activateWorkspace(workspaceId, { awaitingSession: true, skipDirtyConfirm: true }))) return false
        if (intent !== activationIntentGeneration) return false
      }
      gen = ++sessionLoadGeneration
      const workspace = get().activeWorkspace
      if (!workspace || workspace.id !== workspaceId) return false
      beginSessionLoad(set, get, { currentView: 'chat' })
      const runtime = await window.piDesktop.session.activateRuntime(workspaceId, runtimeId)
      if (gen !== sessionLoadGeneration || !runtime) return false
      applyActivatedRuntime(set, get, runtime, workspaceId)
      return true
    } catch (err) {
      reportSessionSwitchError(set, get, gen, err)
      return false
    }
  },

  reloadActiveSession: async (options) => {
    const gen = sessionLoadGeneration
    const refreshList = options?.refreshList ?? true

    // A runtime that has not finished starting cannot answer get_messages —
    // its 'running' event re-runs this. Ending the loading state here would
    // flash the empty new-session view between the click and startup.
    if (get().piStatus !== 'running') return

    const loadId = ++historyLoadId
    const runtimeId = get().activeSessionRuntimeId
    const workspaceId = get().activeWorkspace?.id
    const messagesAtStart = get().messages
    historyLoadingRuntime = runtimeId
    const isCurrent = (): boolean => loadId === historyLoadId && gen === sessionLoadGeneration &&
      runtimeId === get().activeSessionRuntimeId && workspaceId === get().activeWorkspace?.id
    set({ sessionLoading: true })
    void get().refreshSessionState()
    void get().refreshSessionStats()

    try {
      const response = await window.piDesktop.session.getMessages()
      if (!isCurrent()) return

      if (response && typeof response === 'object') {
        const resp = response as {
          success?: boolean
          data?: {
            messages?: unknown[]
            truncatedFromStart?: boolean
            totalMessageCount?: number
          }
        }
        if (resp.success && resp.data?.messages) {
          const rawMessages = resp.data.messages as unknown[]
          const shippedCount = rawMessages.length
          const loaded = await parseMessagesChunked(rawMessages, gen)
          if (loaded === null || !isCurrent()) return
          // A snapshot taken before a live commit must never replace that commit.
          // Recover missing pre-attach history at the next idle boundary instead.
          if (get().messages !== messagesAtStart || (get().isStreaming && messagesAtStart.length > 0)) {
            set({ sessionLoading: false, reattachedMidTurn: get().isStreaming })
            if (!get().isStreaming) void enqueueAttachBackfill(get)
            return
          }
          const truncated = resp.data.truncatedFromStart === true
          const total = typeof resp.data.totalMessageCount === 'number' ? resp.data.totalMessageCount : shippedCount
          // Surface a one-line notice when older turns were dropped for perf.
          // Use the raw shipped count (not parse survivors) for "latest N of M".
          if (truncated && shippedCount > 0) {
            loaded.unshift({
              id: generateId(),
              role: 'system',
              content: t('store.messages.truncatedHistory', { count: shippedCount, total }),
              timestamp: Date.now(),
            })
          }
          const messages = retainChatMessageIdentity(loaded, messagesAtStart)
          // Back in a turn that is still running: its unanswered tools are running.
          const reattached = get().isStreaming && get().reattachedMidTurn
          set({
            messages: withPromptRefusal(
              reattached ? markUnansweredToolCallsRunning(messages) : messages,
              runtimeId ? get().sessionRuntimes[runtimeId] : undefined
            ),
            sessionLoading: false,
          })
        } else {
          set({ sessionLoading: false })
        }
      } else {
        set({ sessionLoading: false })
      }
      if (refreshList) scheduleSessionListRefresh(get)
    } catch {
      if (isCurrent()) set({ sessionLoading: false })
    } finally {
      if (loadId === historyLoadId) historyLoadingRuntime = null
    }
  },

  openSessionItem: async (session, options) => {
    const intent = ++chatSearchJumpSeq
    if (get().pendingChatSearchJump) set({ pendingChatSearchJump: null })
    // Auto-switch workspace if the session is from a different project. Skip
    // the resume+history load — switchSession below loads the target session
    // once. Paths are compared the way main compares them (case-insensitive on
    // Windows): a casing mismatch here would route an existing workspace down
    // the create path, which main turns into a silent activation.
    const { activeWorkspace, workspaces } = get()
    const projectPath = session.projectPath
    if (projectPath && !(activeWorkspace && pathsEqual(activeWorkspace.path, projectPath))) {
      const matchingWs = workspaces.find((w) => pathsEqual(w.path, projectPath))
      if (matchingWs) {
        if (!(await get().activateWorkspace(matchingWs.id, { awaitingSession: true }))) return
      } else {
        await get().createWorkspace(session.projectName, projectPath)
        const newWs = get().workspaces.find((w) => pathsEqual(w.path, projectPath))
        if (newWs && !(await get().activateWorkspace(newWs.id, { awaitingSession: true }))) return
      }
    }
    if (intent !== chatSearchJumpSeq) return
    // switchSession's working-workspace guard covers the live-turn cases from
    // here on: the turn's own session re-attaches instead of switching, and
    // opening a different session of a mid-turn workspace warns first.
    await get().switchSession(session.path, projectPath)
    if (intent !== chatSearchJumpSeq) return
    if (options?.searchQuery) {
      const jump = createChatSearchJumpRequest(session, options.searchQuery, intent)
      if (jump) set({ pendingChatSearchJump: jump })
    }
    // Bring the chat into view (may be on Settings/Notes/etc.). In-app
    // switches keep their remembered scroll position, so no force-to-bottom.
    get().setCurrentView('chat')
  },

  consumeChatSearchJump: (nonce) => {
    if (get().pendingChatSearchJump?.nonce !== nonce) return
    set({ pendingChatSearchJump: null })
  },

  refreshSessionState: async () => {
    const requestId = ++sessionStateRequestId
    const gen = sessionLoadGeneration
    const runtimeId = get().activeSessionRuntimeId
    const workspaceId = get().activeWorkspace?.id
    try {
      const response = await window.piDesktop.session.getState()
      if (requestId !== sessionStateRequestId || gen !== sessionLoadGeneration ||
        runtimeId !== get().activeSessionRuntimeId || workspaceId !== get().activeWorkspace?.id) return
      if (response && typeof response === 'object') {
        const resp = response as { success?: boolean; data?: SessionState }
        if (resp.success && resp.data) {
          set({ sessionState: resp.data })
          void get().refreshSubagentTasks()
        }
      }
    } catch {
      // Silent failure
    }
  },

  // Seed OMP's running subagents and learn whether OMP reports them by event.
  // Called with every session-state refresh, so a chat switch re-seeds it.
  refreshSubagentTasks: async () => {
    const gen = sessionLoadGeneration
    const runtimeId = get().activeSessionRuntimeId
    if (!runtimeId) return
    try {
      const result = await window.piDesktop.subagents.list(runtimeId)
      if (gen !== sessionLoadGeneration || runtimeId !== get().activeSessionRuntimeId) return
      set((state) => ({
        subagentEventsSupported: result.supported,
        subagentTasks: result.supported ? applyOmpSubagentList(state.subagentTasks, result.tasks) : state.subagentTasks,
      }))
    } catch {
      // No list: the rows the events and tools gave stay as they are.
    }
  },

  selectSubagentTask: (id) => set({ selectedSubagentTaskId: id }),

  setSubagentTaskStatus: (id, status) =>
    set((state) => ({
      subagentTasks: state.subagentTasks.map((task) =>
        task.id === id && task.status !== status ? { ...task, status, currentTool: undefined } : task
      ),
    })),

  refreshSessionStats: async () => {
    try {
      const response = await window.piDesktop.session.getStats()
      if (response && typeof response === 'object') {
        const resp = response as { success?: boolean; data?: SessionStats }
        if (resp.success && resp.data) {
          set({ sessionStats: resp.data })
        }
      }
    } catch {
      // Silent failure
    }
  },

  refreshSessionList: async () => {
    if (sessionListRefreshInFlight) {
      sessionListRefreshQueued = true
      return
    }
    sessionListRefreshInFlight = true
    try {
      const list = await window.piDesktop.session.list()
      const sessionState = get().sessionState
      const activeWorkspace = get().activeWorkspace
      // A prompt on screen counts: the engine may not have recorded it yet.
      const activeHasContent =
        (sessionState?.messageCount ?? 0) > 0 || get().messages.some((message) => message.role === 'user')
      const hasActiveSession = activeHasContent && sessionState?.sessionFile
        ? list.some((item) =>
            pathsEqual(item.path, sessionState.sessionFile!) ||
            item.sessionId === sessionState.sessionId ||
            (item.piSessionId !== undefined && item.piSessionId === sessionState.sessionId)
          )
        : false

      const sessionList = hasActiveSession
        ? list
        : activeHasContent && sessionState?.sessionFile
        ? [
            {
              path: sessionState.sessionFile,
              name: sessionState.sessionName,
              // The engine may not have written the file yet, so the preview is
              // the first prompt on screen until a list refresh reads the file.
              preview: get().messages.find((message) => message.role === 'user')?.content ?? null,
              sessionId: sessionState.sessionId,
              piSessionId: sessionState.sessionId,
              lastModified: Date.now(),
              messageCount: sessionState.messageCount,
              projectPath: activeWorkspace?.path ?? '',
              projectName: activeWorkspace?.name ?? '',
            },
            ...list,
          ]
        : list

      set({ sessionList })
    } catch {
      // Silent failure
    } finally {
      sessionListRefreshInFlight = false
      if (sessionListRefreshQueued) {
        sessionListRefreshQueued = false
        void get().refreshSessionList()
      }
    }
  },

  setSessionName: async (name) => {
    const sessionFile = get().sessionState?.sessionFile ?? null
    try {
      const response = await window.piDesktop.session.setName(name) as { success?: boolean } | null
      // Pi also emits `session_info_changed` for the new name; OMP sends no
      // event, so a confirmed rename is applied here. Both carry the same name.
      if (response?.success !== true) return
      set((state) => sessionNamePatch(state, sessionFile, name))
    } catch {
      // Silent failure
    }
  },

  loadForkMessages: async () => {
    try {
      const raw = await window.piDesktop.session.getForkMessages()
      set({ forkMessages: normalizeForkMessages(raw) })
    } catch {
      set({ forkMessages: [] })
    }
  },

  forkFrom: async (entryId) => {
    if (!(await get().confirmSessionChange('fork'))) return false
    const result = await runSessionCommand(get, () => window.piDesktop.session.fork(entryId),
      (detail) => t('store.messages.forkError', { detail }))
    if (!result) return false
    await get().reloadActiveSession()
    // An extension can cancel the fork; the session then stays where it was.
    return result.data?.cancelled !== true
  },

  branchFromMessage: async (messageId) => {
    let point: ForkPoint
    try {
      point = await forkPointOfMessage(get, messageId)
    } catch (err) {
      reportChatError(get, (detail) => t('store.messages.forkError', { detail }), err)
      return false
    }
    return get().forkFrom(point.entryId)
  },

  editAndResend: async (messageId, text) => {
    // The fork replaces the message list, so take the images first.
    const prompt = resendPrompt(text, get().messages.find((message) => message.id === messageId)?.attachments)
    try {
      const point = await forkPointOfMessage(get, messageId)
      const title = sessionTitleForFork(get().sessionState?.sessionName, get().messages)
      if (!(await get().forkFrom(point.entryId))) return false
      // The fork starts with the same first message, so unnamed it would list
      // under the same title as the session it came from.
      if (title) {
        await get().setSessionName(t('store.messages.editedSessionName', { title: truncateTitle(title, EDITED_TITLE_MAX_CHARS) }))
      }
    } catch (err) {
      reportChatError(get, (detail) => t('store.messages.editResendError', { detail }), err)
      return false
    }
    await get().sendPrompt(prompt.message, prompt.options)
    return true
  },

  cloneBranch: async () => {
    if (!(await get().confirmSessionChange('clone'))) return
    const result = await runSessionCommand(get, () => window.piDesktop.session.clone(),
      (detail) => t('store.messages.cloneError', { detail }))
    if (result) await get().reloadActiveSession()
  },

  // ─── Model ────────────────────────────────────────────────────────────

  setModel: async (provider, modelId) => {
    try {
      // The runtime stopped after the picker listed: keep the choice for the next start.
      if (get().piStatus !== 'running') {
        await get().saveDefaultModel(provider, modelId)
        return true
      }
      const response = await window.piDesktop.model.set(provider, modelId) as { success?: boolean; error?: string } | null
      if (!response?.success) throw new Error(response?.error ?? t('store.messages.unknownError'))
      try {
        await get().saveDefaultModel(provider, modelId)
      } catch {
        // Non-fatal — model still applied for this session.
      }
      set({ composerFocusRequested: true })
      get().refreshSessionState()
      return true
    } catch (err) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.modelError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
      return false
    }
  },

  // Remember for next Pi start / home composer (settings defaults).
  saveDefaultModel: async (provider, modelId) => {
    const updated = await window.piDesktop.settings.save({
      defaultProvider: provider,
      defaultModel: modelId,
    })
    set({ settings: updated })
  },

  cycleModel: async () => {
    try {
      await window.piDesktop.model.cycle()
      get().refreshSessionState()
    } catch {
      // Silent failure
    }
  },

  listModels: async () => {
    const isCurrent = captureChatScope(get)
    // The picker is also usable on a fresh composer. Starting the runtime
    // discovers the engine's real catalog without sending a prompt; like every
    // renderer start it opens what the chat shows (see startPi).
    if (get().piStatus !== 'running') await get().startPi()
    if (!isCurrent() || get().piStatus !== 'running') {
      throw new Error(t('models.selector.loadFailed'))
    }
    const response = (await window.piDesktop.model.listAvailable()) as {
      success?: boolean
      data?: { models?: ModelInfo[] }
    } | null
    if (!isCurrent() || !response?.success || !Array.isArray(response.data?.models)) {
      throw new Error(t('models.selector.loadFailed'))
    }
    return response.data.models
  },

  // ─── Thinking ─────────────────────────────────────────────────────────

  setThinkingLevel: async (level) => {
    try {
      const response = await window.piDesktop.thinking.setLevel(level) as { success?: boolean } | null
      if (!response?.success) return false
    } catch {
      return false
    }
    try {
      set({ settings: await window.piDesktop.settings.save({ defaultThinkingLevel: level }) })
    } catch {
      // The level applied; only saving it as the default failed.
    }
    await get().refreshSessionState()
    return true
  },

  setFastMode: async (enabled) => {
    const response = await window.piDesktop.fastMode.set(enabled) as { success?: boolean; error?: string } | null
    if (!response?.success) throw new Error(response?.error || t('store.messages.unknownError'))
    await get().refreshSessionState()
  },

  cycleThinkingLevel: async () => {
    try {
      const response = await window.piDesktop.thinking.cycleLevel() as { success?: boolean } | null
      if (!response?.success) return
      const state = await window.piDesktop.session.getState() as { success?: boolean; data?: SessionState } | null
      if (state?.success && state.data?.thinkingLevel) {
        try {
          const updated = await window.piDesktop.settings.save({ defaultThinkingLevel: state.data.thinkingLevel })
          set({ settings: updated })
        } finally {
          await get().refreshSessionState()
        }
      }
    } catch {
      // Silent failure
    }
  },

  compactContext: async () => {
    const runtimeId = get().activeSessionRuntimeId
    const startsBefore = compactionStarts
    // Spin at once: the engine's compaction_start can take a moment to arrive.
    setCompacting(set, true)
    let failure: string | null = null
    try {
      const response = (await window.piDesktop.session.compact()) as PiResponseEvent | null
      if (response?.success === false) failure = response.error || t('store.messages.unknownError')
    } catch (err) {
      failure = formatIpcError(err)
    }
    if (runtimeId !== get().activeSessionRuntimeId) return
    // After a compaction_start, compaction_end owns the spinner and the notice
    // (a timed-out command means the compaction still runs). Without one, the
    // engine refused the command, or it reports compaction only in its reply.
    if (compactionStarts === startsBefore) {
      setCompacting(set, false)
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: failure ? t('store.messages.error', { detail: failure }) : t('store.messages.contextCompacted'),
        timestamp: Date.now(),
      })
    }
    void get().refreshSessionState()
    void get().refreshSessionStats()
  },

  // ─── UI ───────────────────────────────────────────────────────────────

  setCurrentView: (view) => set({ currentView: view }),
  // Lifted into the store so the scope survives SessionPanel remounts (it
  // unmounts on every navigation) and so sidebar entry points can set it.
  setSessionsScope: (scope) => set({ sessionsScope: scope }),
  // A direct global entry point (slash command) clears project/session scope.
  // Closing merely hides the panel and PRESERVES the scope so a reopen stays in
  // the same project or session.
  setWorkflowPanelOpen: (open) =>
    set((state) => ({
      workflowPanelOpen: open,
      workflowPanelFilter: open ? null : state.workflowPanelFilter,
      workflowPanelWorkspaceId: open ? null : state.workflowPanelWorkspaceId,
    })),
  openWorkflowRunsForSession: (sessionId) => set({
    workflowPanelOpen: true,
    workflowPanelFilter: sessionId,
    workflowPanelWorkspaceId: null,
  }),
  // Project/workspace scope for the sidebar Activity entry. null = global.
  // The signature is null-widened: the Tools entry opens the global list with
  // an explicit null (the same value a direct global open falls back to).
  openWorkflowRunsForWorkspace: (workspaceId: string | null) => set({
    workflowPanelOpen: true,
    workflowPanelFilter: null,
    workflowPanelWorkspaceId: workspaceId,
  }),
  refreshWorkflowRuns: async () => {
    try {
      const workflowRuns = await window.piDesktop.workflows.list()
      set({ workflowRuns })
    } catch {
      set({ workflowRuns: [] })
    }
  },
  requestChatScrollToBottom: () =>
    set((state) => ({ chatScrollBottomNonce: state.chatScrollBottomNonce + 1 })),
  setChatSidePanel: async (panel) => {
    // A panel that hides the preview unmounts a dirty FilePreview, so it asks
    // first. The file tree leaves the editor mounted beside it.
    if (sidePanelHidesPreview(panel)) {
      if (!(await get().confirmDiscardEditorChanges())) return false
      set({ chatSidePanel: panel, editorDirty: false })
      return true
    }
    set({ chatSidePanel: panel })
    return true
  },

  openSplitPane: (target, index) => {
    const { splitOrder, splitPanes } = get()
    const slot = SPLIT_PANE_SLOTS.find((candidate) => !splitOrder.includes(candidate))
    if (slot === undefined) return false
    const order = splitOrder.slice()
    order.splice(index ?? order.length, 0, slot)
    set({
      currentView: 'chat',
      splitOrder: order,
      splitPanes: [...splitPanes, { slot, target: target ?? null, focus: true, runtimeId: null, weight: 1 }],
    })
    return true
  },
  placeSplitColumn: (source, target, placement) => {
    const { splitOrder, splitPanes, sessionRuntimes, openSplitPane } = get()
    const to = splitOrder.indexOf(target)
    if (to < 0) return
    let column: SplitColumn
    if (typeof source === 'object') {
      const runtime = sessionRuntimes[source.runtimeId]
      if (!runtime || runtime.closed) return
      const pane = splitPanes.find((item) => item.runtimeId === runtime.runtimeId)
      if (!pane) {
        openSplitPane(source, to + (placement === 'before' ? 0 : 1))
        return
      }
      column = pane.slot
    } else column = source
    const from = splitOrder.indexOf(column)
    if (from < 0 || from === to) return
    const order = splitOrder.slice()
    if (placement === 'swap') {
      order[from] = target
      order[to] = column
    } else {
      order.splice(from, 1)
      order.splice(order.indexOf(target) + (placement === 'after' ? 1 : 0), 0, column)
    }
    if (order[from] !== column) set({ splitOrder: order })
  },
  closeSplitPane: (slot) => {
    set((state) => {
      const splitPanes = state.splitPanes.filter((pane) => pane.slot !== slot)
      // The next split starts from equal columns again.
      const splitOrder = state.splitOrder.filter((column) => column !== slot)
      return { splitPanes, splitOrder, ...(splitPanes.length ? {} : { mainSplitWeight: 1 }) }
    })
    // Unbinding releases the session; main closes it only if the pane merely looked at it.
    window.piDesktop.splitPanes[slot].newDraft().catch((error: unknown) => console.error('[split-pane] Failed to release a pane:', error))
  },
  resizeSplitColumns: (left, right, leftShare) => set((state) => {
    const weightOf = (column: 'main' | SplitPaneSlot): number =>
      column === 'main' ? state.mainSplitWeight : state.splitPanes.find((pane) => pane.slot === column)?.weight ?? 1
    const total = weightOf(left) + weightOf(right)
    const leftWeight = total * leftShare
    return {
      mainSplitWeight: left === 'main' ? leftWeight : right === 'main' ? total - leftWeight : state.mainSplitWeight,
      splitPanes: state.splitPanes.map((pane) =>
        pane.slot === left ? { ...pane, weight: leftWeight } : pane.slot === right ? { ...pane, weight: total - leftWeight } : pane),
    }
  }),
  setSplitPaneRuntime: (slot, runtimeId) => set((state) => {
    if (!state.splitPanes.some((pane) => pane.slot === slot && pane.runtimeId !== runtimeId)) return state
    return { splitPanes: state.splitPanes.map((pane) => pane.slot === slot ? { ...pane, runtimeId } : pane) }
  }),

  toggleSidebar: () => get().toggleLayout('sidebarOpen'),
  toggleLayout: (item) => set((state) => toggleWorkspaceLayout(state, item)),

  toggleTerminal: () => set((state) => ({ terminalOpen: !state.terminalOpen })),

  showEditorTerminal: (workspaceId) =>
    set((state) => ({ ...withEditorTerminal(state, workspaceId), terminalOpen: true, currentView: 'chat' })),

  closeEditorTerminal: (workspaceId) => set((state) => withoutEditorTerminal(state, workspaceId)),

  setShownTerminalSlot: (workspaceId, slot) =>
    set((state) => ({ shownTerminalSlot: { ...state.shownTerminalSlot, [workspaceId]: slot } })),

  toggleReview: () => set((state) => ({ reviewOpen: !state.reviewOpen })),

  loadSettings: async () => {
    try {
      const settings = await window.piDesktop.settings.getAll()
      set({ settings })

      // User themes are optional: when the list fails, the built-in themes,
      // font size, and language below must still apply.
      try {
        const { themes, warnings } = await window.piDesktop.themes.list()
        for (const warning of warnings) {
          console.warn(warning)
        }
        setUserThemes(themes)
      } catch (error) {
        console.warn('[settings] user themes unavailable', error)
      }

      applyThemeSettings(settings)
      rememberBootTheme(settings)
      // Re-apply on OS light/dark changes while the app is open, but only
      // when the effective (draft or saved) theme is 'system'.
      watchSystemTheme(() => {
        const state = get()
        return state.settingsDraft.theme ?? state.settings?.theme ?? 'system'
      })

      // Apply font size
      document.documentElement.style.fontSize = `${settings.fontSize}px`
      applyUiFont(settings.uiFontFamily)

      // Settings reload after each save, so this also applies a changed language.
      await applyLanguageSetting(settings.language)
    } catch {
      // Silent failure
    }
  },

  setSettingsDraft: (patch) =>
    set((state) => ({ settingsDraft: { ...state.settingsDraft, ...patch } })),

  setPermissionRulesDraft: (scope, rules) =>
    set((state) => ({ permissionRulesDrafts: { ...state.permissionRulesDrafts, [scope]: rules } })),

  clearSettingsDraft: () =>
    set({ settingsDraft: {}, permissionRulesDrafts: { global: null, workspace: null } }),

  settleSettingsDraft: (written) =>
    set((state) => ({ settingsDraft: unsavedSettingsDraft(state.settingsDraft, written) })),

  settlePermissionRulesDraft: (scope, written) =>
    set((state) => state.permissionRulesDrafts[scope] === written
      ? { permissionRulesDrafts: { ...state.permissionRulesDrafts, [scope]: null } }
      : {}),

  setPermissionMode: async (mode) => {
    if (!(await get().confirmSessionChange('permissionMode'))) return
    const updated = await window.piDesktop.settings.save({ permissionMode: mode })
    set({ settings: updated })
    if (get().piStatus === 'running') {
      await get().restartPi()
    }
    await get().applyPermissionModeToSessions()
  },

  updateSkillGroups: async (change) => {
    const current = get().settings
    if (!current) return
    // Shown at once and saved after, so quick edits (collapse, then move)
    // each build on the last one instead of on a save still in flight.
    const skillGroups = change(current.skillGroups)
    set({ settings: { ...current, skillGroups } })
    try {
      const updated = await window.piDesktop.settings.save({ skillGroups })
      if (get().settings?.skillGroups === skillGroups) set({ settings: updated })
    } catch {
      await get().loadSettings()
    }
  },

  updateSshHosts: async (change) => {
    const current = get().settings
    if (!current) return
    const sshHosts = change(current.sshHosts)
    set({ settings: { ...current, sshHosts } })
    try {
      const updated = await window.piDesktop.settings.save({ sshHosts })
      if (get().settings?.sshHosts === sshHosts) set({ settings: updated })
    } catch {
      await get().loadSettings()
    }
  },

  saveSidebarWidth: async (width) => {
    // Called once when a drag ends, never per mousemove — the live width is local
    // to the sidebar so dragging does not write settings.json on every pixel.
    const updated = await window.piDesktop.settings.save({
      sidebarWidth: clampSidebarWidth(width),
    })
    set({ settings: updated })
  },

  toggleSessionGroupCollapsed: async (projectPath) => {
    const current = get().settings?.collapsedSessionGroups ?? []
    const next = current.includes(projectPath)
      ? current.filter((p) => p !== projectPath)
      : [...current, projectPath]
    const updated = await window.piDesktop.settings.save({ collapsedSessionGroups: next })
    set({ settings: updated })
  },

  saveBrowserPaneUrl: async (workspacePath, url) => {
    const current = get().settings?.browserPaneUrls ?? {}
    if (!isBrowserPaneUrl(url) || current[workspacePath] === url) return
    const updated = await window.piDesktop.settings.save({ browserPaneUrls: { ...current, [workspacePath]: url } })
    set({ settings: updated })
  },

  loadCommands: async () => {
    try {
      set({ commands: normalizePiCommands(await window.piDesktop.piCommands.list()) })
    } catch {
      set({ commands: [] })
    }
  },

  // ─── Event Handling ───────────────────────────────────────────────────

  receivePiEvent: (event) => {
    lastAgentEventAt = Date.now()
    streamUpdates.push({ event, runtimeId: get().activeSessionRuntimeId })
  },

  handlePiEvent: (event) => {
    if ((event.type === 'message_update' || event.type === 'tool_execution_start' || event.type === 'tool_execution_update') && !get().isStreaming) {
      // An attach can miss agent_start. Live output is stronger evidence than
      // a runtime snapshot that is still loading.
      set({ isStreaming: true, reattachedMidTurn: true })
    }
    switch (event.type) {
      case 'message_start': {
        // User messages can enter the session without passing through this
        // GUI — pi-nvim and other socket/extension bridges inject prompts
        // directly inside the Pi process. Render those here, or the thread
        // shows only the assistant's replies. Our own prompts arrive on this
        // event too, but sendPrompt already rendered them at send time, so a
        // matching pending echo means skip. Assistant-role message_start is
        // ignored: assistant content renders via message_update / message_end.
        const startedMessage = (event as PiMessageStartEvent).message
        if (startedMessage && (startedMessage as { role?: unknown }).role === 'user') {
          const parsed = parseChatMessage(startedMessage)
          if (parsed && parsed.content.trim() && !consumeLocalEcho(parsed.content)) {
            get().addMessage(parsed)
            // Mirror sendPrompt's turn-start state so the external turn gets
            // a live streaming bubble instead of content appearing only at
            // message_end. agent_end clears isStreaming as usual. When a turn
            // is already streaming (an external steer injected mid-turn), the
            // in-progress content and tool-call state must survive.
            if (!get().isStreaming) {
              set({
                isStreaming: true,
                streamingContent: '',
                streamingThinking: '',
                streamingToolCalls: new Map(),
              })
            }
            get().addTimelineEvent({
              id: generateId(),
              type: 'system',
              timestamp: Date.now(),
              title: t('timeline.externalPromptReceived'),
              status: 'success',
            })
          }
        }
        break
      }

      case 'message_update':
        handleMessageUpdate(event as PiMessageUpdateEvent, set, get)
        break

      case 'message_end': {
        const endedMessage = (event as { message?: Record<string, unknown> }).message
        // Tool results and user echoes do not finish the assistant stream.
        // In particular, other tools may still be executing in parallel.
        if (endedMessage?.role !== 'assistant') break
        handleTurnComplete(set, endedMessage, false)
        // turn_end re-delivers the same message, so errors surface only here.
        const turnError = turnErrorText(endedMessage)
        turnFailed = turnError !== null
        addEventNotice(event, get)
        get().addTimelineEvent({
          id: generateId(),
          type: 'assistant_message',
          timestamp: Date.now(),
          title: turnError ? t('timeline.assistantResponseFailed') : t('timeline.assistantResponseComplete'),
          status: turnError ? 'error' : 'success',
        })
        break
      }

      case 'turn_end':
        handleTurnComplete(set, (event as { message?: Record<string, unknown> }).message, true)
        break

      case 'agent_start': {
        agentRunStarts += 1
        turnFailed = false
        retryScheduled = false
        // A fresh turn means real stream context from its first byte — any
        // pending mid-turn-attach backfill was already handled at agent_end.
        set({ isStreaming: true, reattachedMidTurn: false })
        get().addTimelineEvent({
          id: generateId(),
          type: 'system',
          kind: 'agent-run',
          timestamp: Date.now(),
          title: t('timeline.agentStarted'),
          status: 'running',
        })
        // A turn this window did not prompt (a queued or external prompt) can
        // also be a new session's first. The fresh session state names its file.
        if (!isActiveSessionListed(get())) {
          void get().refreshSessionState().then(() => scheduleSessionListRefresh(get))
        }
        break
      }

      case 'agent_end': {
        // A failed attempt the engine retries by itself: the run goes on, so the
        // chat stays busy and the queue waits for the attempt that ends the run.
        const retrying = (event as PiAgentEndEvent).willRetry === true || retryScheduled
        handleTurnComplete(set, undefined, true)
        set((state) => ({
          isStreaming: retrying,
          // Close out the matching agent-run entry so its spinner stops.
          // Without this, the run-state indicator on the start entry
          // persists forever even after the agent completes.
          timelineEvents: closeMostRecentRunning(state.timelineEvents, (e) => e.kind === 'agent-run', 'success'),
        }))
        get().refreshSessionStats()
        // Pi writes a new session's file only after its first assistant
        // message, so a finished turn is when the session lists can show it.
        // The fresh session state names that file and its message count.
        void get().refreshSessionState().then(() => scheduleSessionListRefresh(get))
        get().addTimelineEvent({
          id: generateId(),
          type: 'system',
          timestamp: Date.now(),
          title: t('timeline.agentFinished'),
          status: 'success',
        })
        // Attached mid-turn and the turn just ended: the stream buffers never
        // held the full response, so pull the finished messages from the
        // session instead of leaving the pre-attach view on screen.
        if (get().reattachedMidTurn) {
          set({ reattachedMidTurn: false })
          void enqueueAttachBackfill(get)
        }
        if (!retrying) settleSendQueue(set, get, turnFailed)
        break
      }

      case 'tool_execution_start':
        handleToolStart(event as PiToolExecutionStartEvent, set)
        get().addTimelineEvent({
          id: generateId(),
          type: 'tool_start',
          timestamp: Date.now(),
          title: t('timeline.tool', { tool: (event as PiToolExecutionStartEvent).toolName }),
          detail: JSON.stringify((event as PiToolExecutionStartEvent).args).slice(0, 200),
          status: 'running',
          metadata: { toolCallId: (event as PiToolExecutionStartEvent).toolCallId },
        })
        break

      case 'tool_execution_update':
        handleToolUpdate(event as PiToolExecutionUpdateEvent, set)
        break

      case 'tool_execution_end': {
        handleToolEnd(event as PiToolExecutionEndEvent, set)
        const toolEvent = event as PiToolExecutionEndEvent
        set((state) => ({
          // Close out the matching tool_start entry (paired by toolCallId)
          // so its spinner stops.
          timelineEvents: closeMostRecentRunning(state.timelineEvents, (e) =>
            e.type === 'tool_start' &&
            (e.metadata as Record<string, unknown> | undefined)?.toolCallId === toolEvent.toolCallId
          , toolEvent.isError ? 'error' : 'success'),
        }))
        get().addTimelineEvent({
          id: generateId(),
          type: 'tool_end',
          timestamp: Date.now(),
          title: t('timeline.tool', { tool: toolEvent.toolName }),
          status: toolEvent.isError ? 'error' : 'success',
          metadata: { toolCallId: toolEvent.toolCallId },
        })
        break
      }

      case 'queue_update':
        handleQueueUpdate(event as PiQueueUpdateEvent, set)
        break

      case 'compaction_start':
      case 'compaction_end': {
        const ended = event.type === 'compaction_end' ? (event as PiCompactionEndEvent) : null
        if (!ended) compactionStarts++
        setCompacting(set, !ended)
        addEventNotice(event, get)
        get().addTimelineEvent({
          id: generateId(),
          type: 'compaction',
          timestamp: Date.now(),
          title: ended ? t('timeline.compactionComplete') : t('timeline.compactionStarted'),
          status: !ended ? 'running' : ended.errorMessage ? 'error' : 'success',
        })
        // Context usage changes with every compaction, manual or automatic.
        if (ended) {
          void get().refreshSessionState()
          void get().refreshSessionStats()
        }
        break
      }

      case 'auto_retry_start':
      case 'auto_retry_end':
        addEventNotice(event, get)
        if (event.type === 'auto_retry_start') {
          retryScheduled = true
        } else if (!(event as PiAutoRetryEndEvent).success) {
          retryScheduled = false
          set({ isStreaming: false })
          get().refreshSessionStats()
          // The retries ran out or were cancelled: the run ended failed.
          settleSendQueue(set, get, true)
        }
        get().addTimelineEvent({
          id: generateId(),
          type: 'retry',
          timestamp: Date.now(),
          title: event.type === 'auto_retry_start' ? t('timeline.retryAttempt', { attempt: (event as PiAutoRetryStartEvent).attempt }) : t('timeline.retryComplete'),
          status: event.type === 'auto_retry_start' ? 'running' : ((event as PiAutoRetryEndEvent).success ? 'success' : 'error'),
        })
        break

      case 'available_commands_update':
        set({ commands: normalizePiCommands((event as { commands?: unknown }).commands) })
        break

      case 'command_output':
        addEventNotice(event, get)
        break

      case 'prompt_result': {
        // Before any turn started for it, the prompt ran none: a refusal after
        // admission (its error reaches no message_end), a finished command, or a stop.
        if (latestPrompt?.generation === sessionLoadGeneration && latestPrompt.runsAtSend === agentRunStarts) {
          latestPrompt.onResult?.(event as PiPromptResultEvent)
          endTurnWithoutAgent(set, get, promptResultRefusal(event as PiPromptResultEvent)?.reason)
        }
        break
      }

      case 'subagent_lifecycle':
        set((state) => ({ subagentTasks: applyOmpLifecycle(state.subagentTasks, event.payload) }))
        break

      case 'subagent_progress':
        set((state) => ({ subagentTasks: applyOmpProgress(state.subagentTasks, event.payload) }))
        break

      case 'config_update':
        void get().refreshSessionState()
        break

      case 'extension_ui_request': {
        const uiEvent = event as PiExtensionUiRequest
        if (uiEvent.method === 'open_url') {
          const url = uiEvent.launchUrl ?? uiEvent.url
          if (url) void window.piDesktop.system.openExternal(url)
        } else if (uiEvent.method === 'cancel') {
          set((state) => state.extensionUiRequest?.id === uiEvent.targetId ? { extensionUiRequest: null } : state)
        } else if (uiEvent.method === 'setWidget') {
          // pi-subagents reports background runs as one JSON line. Its inspect
          // replies are consumed in main; other widgets have no surface yet.
          if (uiEvent.widgetKey === PI_ASYNC_WIDGET_KEY) {
            const snapshot = tasksFromPiAsyncWidget(uiEvent.widgetLines)
            if (snapshot) set((state) => ({ subagentTasks: replacePiAsyncRuns(state.subagentTasks, snapshot) }))
          }
        } else if (
          uiEvent.method === 'setStatus' || uiEvent.method === 'setTitle' || uiEvent.method === 'set_editor_text'
        ) {
          // Fire-and-forget: nothing to store in state. Main keeps statuses on
          // the runtime snapshot (selectActiveExtensionStatuses).
        } else if (uiEvent.method === 'notify') {
          // Toast slot: kept apart from the dialog slot so a notification can
          // never clobber an unanswered blocking prompt.
          set({ extensionNotify: uiEvent })
        } else if (BLOCKING_UI_METHODS.has(uiEvent.method)) {
          set({ extensionUiRequest: uiEvent })
        }
        break
      }

      case 'session_info_changed':
      case 'session_info_update': {
        // Live title update (auto-title extension, /name, or our rename).
        // Apply the new name directly to the active session's state + list row
        // so both the Current Session panel and its Recent row update instantly,
        // with no file read or RPC round-trip.
        const info = event as { name?: unknown; title?: unknown; sessionId?: unknown }
        const rawName = info.name ?? info.title
        const newName = (typeof rawName === 'string' && rawName.trim()) || null
        set((state) => sessionNamePatch(
          state,
          state.sessionState?.sessionFile ?? null,
          newName,
          typeof info.sessionId === 'string' ? info.sessionId : undefined
        ))
        break
      }

      case 'status_change': {
        const statusEvent = event as unknown as PiStatus
        set({
          piStatus: statusEvent.status,
          piStartupPhase: statusEvent.startupPhase ?? null,
          piPid: statusEvent.pid,
          piError: statusEvent.error,
          ...(statusEvent.engine ? { piEngine: statusEvent.engine } : {}),
        })
        if ((statusEvent.status === 'stopped' || statusEvent.status === 'error') && get().isStreaming) {
          handleTurnComplete(set, undefined, true)
          set({ isStreaming: false, reattachedMidTurn: false })
        }
        if (statusEvent.status === 'running') {
          get().loadCommands()
          get().loadSkills()
        }
        break
      }
    }
  },

  respondExtensionUi: (id, response) => {
    const { extensionUiRequest } = get()
    if (!extensionUiRequest || extensionUiRequest.id !== id) return

    if (extensionUiRequest.method === 'confirm') {
      window.piDesktop.ui.respondConfirm(id, !!response.confirmed)
    } else if (extensionUiRequest.method === 'select' || extensionUiRequest.method === 'input' || extensionUiRequest.method === 'editor') {
      window.piDesktop.ui.respondInput(id, String(response.value ?? ''))
    }

    set({ extensionUiRequest: null })
  },

  dismissExtensionUi: () => {
    const { extensionUiRequest } = get()
    if (extensionUiRequest) {
      if (extensionUiRequest.method === 'confirm') {
        window.piDesktop.ui.respondConfirm(extensionUiRequest.id, false)
      } else {
        // A cancel is a real answer, not an empty value: an empty string would
        // be rejected for select (no such option) and submitted as text for
        // input/editor. The engine resolves cancelled to undefined.
        window.piDesktop.ui.respondCancel(extensionUiRequest.id)
      }
      set({ extensionUiRequest: null })
    }
  },

  dismissExtensionNotify: () => {
    const { extensionNotify } = get()
    if (!extensionNotify) return
    // Pi ignores responses to unknown ids, so answering a fire-and-forget
    // notify is harmless — and it must never touch the dialog slot.
    window.piDesktop.ui.respondInput(extensionNotify.id, '')
    set({ extensionNotify: null })
  },

  handlePendingPromptCounts: (counts) => set({ pendingPromptCounts: counts }),

  handleWorkspaceActivity: (map) => {
    // Workspace activity aggregates sibling sessions; it cannot drive this
    // chat's streaming lifecycle. Only the active runtime's events may do that.
    set({ workspaceActivity: map })
  },

  handleSessionRuntime: (runtime) => {
    const expectedRuntimeId = get().activeSessionRuntimeId
    const refusalArrived = runtime.promptRefusal !== undefined &&
      runtime.promptRefusal !== get().sessionRuntimes[runtime.runtimeId]?.promptRefusal
    if (runtime.closed) {
      forgetChats(set, get, [runtime.runtimeId])
      set((current) => {
        const { [runtime.runtimeId]: _closed, ...remaining } = current.sessionRuntimes
        return {
          sessionRuntimes: remaining,
          ...(current.activeSessionRuntimeId === runtime.runtimeId ? { activeSessionRuntimeId: null } : {}),
        }
      })
      return
    }
    holdQueueOfIdleBackgroundChat(set, get, runtime)
    set((current) => ({
      sessionRuntimes: { ...current.sessionRuntimes, [runtime.runtimeId]: runtime },
      activeSessionRuntimeId: runtime.active
        ? runtime.runtimeId
        : current.activeSessionRuntimeId === runtime.runtimeId
          ? null
          : current.activeSessionRuntimeId,
      ...(runtime.active ? {
        piStatus: runtime.status,
        piPid: runtime.pid,
        piEngine: runtime.engine ?? 'pi',
        piError: runtime.error,
        ...(runtime.status === 'error' || runtime.status === 'stopped' ? { sessionLoading: false } : {}),
      } : {}),
    }))
    // A newly-created session is intentionally empty, so its renderer stays
    // in sessionLoading until Pi reports the generated session path. Hydrate
    // that expected active runtime even though loading is still true; the old
    // guard made New Session look stuck forever after Pi was already ready.
    const current = get()
    if (runtime.active && runtime.workspaceId === current.activeWorkspace?.id) {
      const working = isRuntimeBusy(runtime.activity)
      if ((runtime.status === 'stopped' || runtime.status === 'error') && current.isStreaming) {
        handleTurnComplete(set, undefined, true)
        set({ isStreaming: false, reattachedMidTurn: false })
      } else if (working && !current.isStreaming && (!current.sessionLoading || expectedRuntimeId === runtime.runtimeId)) {
        set({ isStreaming: true, reattachedMidTurn: true })
      } else if (!working && current.reattachedMidTurn) {
        set({ isStreaming: false, reattachedMidTurn: false })
        void enqueueAttachBackfill(get)
      } else if (refusalArrived) {
        // The refusal of a task prompt shows with the chat's history.
        void enqueueAttachBackfill(get)
      }
    }
    if (
      runtime.active &&
      runtime.status === 'running' &&
      runtime.sessionPath &&
      current.sessionState?.sessionFile !== runtime.sessionPath &&
      historyLoadingRuntime !== runtime.runtimeId &&
      (!current.sessionLoading || current.activeSessionRuntimeId === runtime.runtimeId)
    ) {
      void get().reloadActiveSession({ refreshList: false })
    }
  },

  recoverPendingPrompts: async () => {
    // Isolated: the activity snapshot is cosmetic and must never block the
    // prompt flush below, which recovers a held blocking dialog.
    try {
      get().handleWorkspaceActivity(await window.piDesktop.workspace.getActivity())
    } catch {
      // Non-fatal: the next activity broadcast catches the renderer up.
    }
    try {
      get().handlePendingPromptCounts(await window.piDesktop.ui.getPendingPrompts())
      const workspace = await window.piDesktop.workspace.getActive()
      if (workspace) await window.piDesktop.ui.flushPendingPrompts(workspace.id)
    } catch {
      // Non-fatal: the next counts broadcast or flush catches the renderer up.
    }
  },

  requestConfirm: async (options) => (await get().requestChoice(options)) === 'confirm',

  requestChoice: (options) =>
    new Promise<ConfirmChoice>((resolve) => {
      // Resolve any dialog already open (treated as cancelled) before showing.
      const pending = get().confirmRequest
      if (pending) pending.resolve('cancel')
      set({ confirmRequest: { ...options, resolve } })
    }),

  resolveConfirm: (answer) => {
    const req = get().confirmRequest
    if (req) req.resolve(answer === 'alternative' ? 'alternative' : answer ? 'confirm' : 'cancel')
    set({ confirmRequest: null })
  },

  maybeWarnWorkspacePermissionRules: async () => {
    try {
      const status = await window.piDesktop.permissionRules.workspaceStatus()
      if (!status.hasWorkspaceRules || status.acknowledged || !status.workspacePath) return

      if (status.hasAllowRules && !status.trusted) {
        // The repo defines allow rules that would let Pi skip permission prompts.
        // They stay inert until the user explicitly trusts this workspace.
        const trust = await get().requestConfirm({
          title: t('store.confirm.trustWorkspaceTitle'),
          message: t('store.confirm.trustWorkspaceMessage'),
          confirmLabel: t('permissionRules.trustWorkspaceButton'),
          cancelLabel: t('store.confirm.keepUntrustedLabel'),
        })
        if (trust) {
          await window.piDesktop.permissionRules.setWorkspaceTrust(true)
        }
      } else {
        await get().requestConfirm({
          title: t('store.confirm.workspaceRulesNoticeTitle'),
          message: t('store.confirm.workspaceRulesNoticeMessage'),
          confirmLabel: t('store.confirm.okLabel'),
          cancelLabel: t('common.dismiss'),
        })
      }

      // Acknowledge so the prompt does not fire on every Pi start. Fetch fresh
      // settings rather than trusting the possibly-stale store snapshot, so a
      // concurrent settings save elsewhere can't be clobbered by an ack list
      // built from data that predates it.
      const current = await window.piDesktop.settings.getAll()
      const acked = current.permissionRulesAckWorkspaces ?? []
      if (!acked.includes(status.workspacePath)) {
        const updated = await window.piDesktop.settings.save({
          permissionRulesAckWorkspaces: [...acked, status.workspacePath],
        })
        set({ settings: updated })
      }
    } catch {
      // Non-fatal: the warning tries again on the next Pi start.
    }
  },

  // ─── Workspaces ──────────────────────────────────────────────────────

  reorderProjectTab: (sourceId, targetId, placement) => {
    const state = get()
    const order = projectTabs(state.workspaces, state.projectTabOrder).map((workspace) => workspace.id)
    const next = moveProjectTab(order, sourceId, targetId, placement)
    if (next.every((id, index) => id === order[index])) return
    set({ projectTabOrder: next })
    rememberProjectTabOrder(next)
  },

  loadWorkspaces: async () => {
    try {
      const workspaces = await window.piDesktop.workspace.list()
      const active = await window.piDesktop.workspace.getActive()
      set({ workspaces, activeWorkspace: active })
      showActiveProjectTab(get, set)
    } catch {
      // Silent failure
    }
  },

  createWorkspace: async (name, path) => {
    // Main activates an existing workspace on a duplicate path — inside the
    // create call, with none of the switch teardown. Route the duplicate
    // through activateWorkspace instead, so every caller gets the dirty-editor
    // ask, the chat clear, and the status resync; the already-active duplicate
    // needs nothing at all.
    const duplicate = get().workspaces.find((w) => pathsEqual(w.path, path))
    if (duplicate) {
      if (duplicate.id !== get().activeWorkspace?.id) {
        await get().activateWorkspace(duplicate.id)
      }
      return
    }
    const previousActiveId = get().activeWorkspace?.id ?? null
    try {
      await window.piDesktop.workspace.create(name, path)
      await get().loadWorkspaces()
      adoptMainSideActivation(get, set, previousActiveId)
    } catch (err) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.createWorkspaceError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
    }
  },

  createWorktreeTab: async () => {
    if (!(await get().confirmDiscardEditorChanges())) return
    try {
      // A new tab starts from the repository's HEAD, never by copying the
      // source tab's dirty files. That makes opening a tab safe while the old
      const workspace = await window.piDesktop.workspace.createTab()
      await get().loadWorkspaces()
      const switched = await get().activateWorkspace(workspace.id, { skipDirtyConfirm: true })
      if (switched) {
        get().setCurrentView('chat')
        if (workspace.sourceWasDirty) {
          get().addMessage({
            id: generateId(),
            role: 'system',
            content: t('store.messages.tabFromLastCommit'),
            timestamp: Date.now(),
          })
        }
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      const content = /not a git repository/i.test(detail)
        ? t('store.messages.notGitRepository')
        : t('store.messages.newIsolatedTabError', { detail })
      get().addMessage({
        id: generateId(),
        role: 'system',
        content,
        timestamp: Date.now(),
      })
    }
  },

  createLinkedTaskTab: async (options) => {
    if (!(await get().confirmDiscardEditorChanges())) return false
    const workspace = await window.piDesktop.linkedTask.create(options)
    await get().loadWorkspaces()
    // Repositories whose checkout had uncommitted changes are marked in the repo bar.
    if (await get().activateWorkspace(workspace.id, { skipDirtyConfirm: true })) get().setCurrentView('chat')
    return true
  },

  addRepoToLinkedTask: async () => {
    const workspace = get().activeWorkspace
    if (!workspace?.linkedTask) return
    const path = await window.piDesktop.system.openDialog({ title: t('repoSets.edit.pickFolderTitle') })
    if (!path) return
    try {
      await window.piDesktop.linkedTask.addRepo(workspace.id, path)
      await get().loadWorkspaces()
    } catch (err) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.addRepositoryError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
    }
  },

  openFolderAsWorkspace: async (folderPath) => {
    // No trim: leading/trailing spaces are legal in POSIX folder names, and the
    // path arrives verbatim from the OS (drop or dialog), never from typing.
    if (!folderPath) return false
    try {
      const kind = await window.piDesktop.system.pathKind(folderPath)
      if (!kind.exists || !kind.isDirectory) {
        get().addMessage({
          id: generateId(),
          role: 'system',
          content: t('store.messages.notAFolder', { path: folderPath }),
          timestamp: Date.now(),
        })
        get().setCurrentView('chat')
        return false
      }
      // Re-drop / re-open of the current project: nothing to switch, just make
      // sure the chat is on screen and Pi is up.
      const active = get().activeWorkspace
      if (active && pathsEqual(active.path, folderPath)) {
        get().setCurrentView('chat')
        if (get().piStatus !== 'running') await get().startPi()
        return true
      }
      // An already-registered folder must NOT go through createWorkspace:
      // main's create activates a duplicate path immediately, before
      // activateWorkspace can ask about unsaved editor changes — declining
      // then would leave main and the chat pane on different workspaces.
      // Only a genuinely new path gets created (main leaves the active
      // workspace alone then, except for the very first workspace, where
      // there is no prior state for the confirm to protect).
      let ws = get().workspaces.find((w) => pathsEqual(w.path, folderPath))
      if (!ws) {
        await get().createWorkspace(workspaceNameFromFolderPath(folderPath), folderPath)
        ws = get().workspaces.find((w) => pathsEqual(w.path, folderPath))
        if (!ws) return false
      }
      const switched = await get().activateWorkspace(ws.id)
      if (switched) get().setCurrentView('chat')
      return switched
    } catch (err) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.openFolderError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
      return false
    }
  },

  // Instant navigation: committing the project pointer never spawns a
  // process. A workspace with a live runtime shows that session right away
  // (the process is already up — only history hydrates); anything else shows
  // the empty new-session view immediately. Pi starts lazily on first prompt.
  activateWorkspace: async (workspaceId, options) => {
    if (get().activeWorkspace?.id === workspaceId) return true
    if (!options?.skipDirtyConfirm && !(await get().confirmDiscardEditorChanges())) return false
    try {
      const workspace = await window.piDesktop.workspace.setActive(workspaceId)
      // The switch has committed. An unsaved workspace-rules draft belongs to
      // the workspace being left: drop it before the next workspace shows, or
      // Settings loads it as that workspace's rules and Save writes it there.
      get().setPermissionRulesDraft('workspace', null)
      sessionLoadGeneration += 1
      get().clearMessages()
      // Decide from the runtime snapshots the main process already pushed —
      // one IPC roundtrip total, no serial status probe before first render.
      // The status broadcast that follows the main-side activation corrects
      // any snapshot staleness.
      const live = workspaceHasLivePi(get().sessionRuntimes, workspace.id)
      set((state) => ({
        workspaces: state.workspaces.some((item) => item.id === workspace.id)
          ? state.workspaces.map((item) => item.id === workspace.id ? workspace : item)
          : [...state.workspaces, workspace],
        activeWorkspace: workspace,
        sessionState: null,
        sessionStats: null,
        extensionUiRequest: null,
        previewTarget: null,
        editorDirty: false,
        piStatus: live ? 'running' : 'stopped',
        piPid: null,
        piError: null,
        sessionLoading: live || options?.awaitingSession === true,
      }))
      showActiveProjectTab(get, set)
      void window.piDesktop.ui.flushPendingPrompts(workspace.id)
      scheduleSessionListRefresh(get)
      if (!live && options?.awaitingSession !== true) {
        // Show the conversation a start would continue, if any.
        void get().openLastSession()
      } else if (live && options?.awaitingSession !== true) {
        void get().reloadActiveSession({ refreshList: false })
        // A turn may already be running here (that is what the sidebar dot
        // advertised). Arm the mid-turn attach so the next turn boundary
        // backfills the prefix the stream buffers never saw.
        const activity = Object.values(get().sessionRuntimes).find((runtime) => runtime.active && runtime.workspaceId === workspaceId)?.activity
        if (isRuntimeBusy(activity)) {
          set({ isStreaming: true, reattachedMidTurn: true })
        }
      }
      return true
    } catch (err) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.switchWorkspaceError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
      return false
    }
  },

  removeWorkspace: async (workspaceId) => {
    const prompt = workspaceRemovalPrompt(get().workspaces.find((w) => w.id === workspaceId), workspaceId, get().piEngine)
    if (!(await get().requestConfirm(prompt))) return
    await removeConfirmedWorkspace(get, set, workspaceId)
  },

  closeProjectTab: async (workspaceId) => {
    const workspace = get().workspaces.find((w) => w.id === workspaceId)
    const prompt = workspaceRemovalPrompt(workspace, workspaceId, get().piEngine)
    const choice = await get().requestChoice({
      ...prompt,
      title: t('store.confirm.closeTabLabel'),
      message: `${prompt.message}\n\n${t('store.confirm.keepInSidebarHint', { name: workspace?.name ?? workspaceId, agent: engineDisplayName(get().piEngine) })}`,
      // both choices close the tab, so the red one says remove
      confirmLabel: t('common.remove'),
      alternativeLabel: t('store.confirm.keepInSidebarLabel'),
    })
    if (choice === 'confirm') {
      await removeConfirmedWorkspace(get, set, workspaceId)
      return
    }
    if (choice !== 'alternative') return
    const state = get()
    if (workspaceId === state.activeWorkspace?.id) {
      // The project on screen always has a tab: move to a neighbouring tab
      // first (the next one, else the previous one), the way a browser does.
      const tabs = projectTabs(state.workspaces, state.projectTabOrder, state.hiddenProjectTabIds)
      const index = tabs.findIndex((tab) => tab.id === workspaceId)
      const neighbour = tabs[index + 1] ?? tabs[index - 1]
      if (!neighbour || neighbour.id === workspaceId) return
      if (!(await get().activateWorkspace(neighbour.id))) return
    }
    const latest = get()
    if (latest.hiddenProjectTabIds.includes(workspaceId) || latest.activeWorkspace?.id === workspaceId) return
    if (!latest.workspaces.some((w) => w.id === workspaceId)) return
    const hidden = [...latest.hiddenProjectTabIds, workspaceId]
    set({ hiddenProjectTabIds: hidden })
    rememberHiddenProjectTabs(hidden)
  },

  renameWorkspace: async (workspaceId, name) => {
    try {
      await window.piDesktop.workspace.rename(workspaceId, name)
      await get().loadWorkspaces()
      await get().refreshSessionList()
    } catch {
      // Silent failure
    }
  },

  changeWorkspaceFolder: async (workspaceId, newPath) => {
    // Repointing the active workspace restarts its Pi below (the working
    // directory is bound at spawn — without a restart Pi keeps operating in
    // the old folder while the UI shows the new one) and strands the open
    // preview (the file service refuses paths outside the new root). Ask
    // about the in-flight turn and the editor buffer before touching anything.
    const isActive = workspaceId === get().activeWorkspace?.id
    if (isActive && !(await get().confirmSessionChange('changeFolder'))) return
    if (isActive && !(await get().confirmDiscardEditorChanges())) return
    const restartNeeded = isActive && get().piStatus === 'running'
    try {
      await window.piDesktop.workspace.changePath(workspaceId, newPath)
      await get().loadWorkspaces()
      if (isActive) set({ previewTarget: null, editorDirty: false })
      // Main stopped this workspace's Pi with the repoint; bring the active
      // one back up in the new folder.
      if (restartNeeded) await get().restartPi()
    } catch (err) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.changeFolderError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
    }
  },

  // ─── Timeline ────────────────────────────────────────────────────────

  addTimelineEvent: (event) =>
    set((state) => ({
      timelineEvents: [...state.timelineEvents, event].slice(-500), // Keep last 500 events
    })),

  clearTimeline: () => set({ timelineEvents: [] }),

  // ─── Packages ────────────────────────────────────────────────────────

  loadInstalledPackages: async () => {
    try {
      const packages = await window.piDesktop.packages.listInstalled()
      set({ installedPackages: packages })
    } catch {
      // Silent failure
    }
  },

  installPackage: (spec) =>
    runPackageMutation(
      get,
      set,
      () => window.piDesktop.packages.install(spec),
      t('store.messages.installedPackage', { spec }),
      t('store.messages.installFailed'),
    ),

  removePackage: (spec) =>
    runPackageMutation(
      get,
      set,
      () => window.piDesktop.packages.remove(spec),
      t('store.messages.removedPackage', { spec }),
      t('store.messages.removePackageFailed'),
    ),

  // Updates re-check afterwards, even on failure, since an "Update all" can
  // partly succeed.
  updatePackage: async (spec) => {
    await runPackageMutation(
      get,
      set,
      () => window.piDesktop.packages.update(spec),
      t('store.messages.updatedPackage', { spec }),
      t('store.messages.updatePackageFailed'),
    )
    await get().checkPackageUpdates()
  },

  updateAllPackages: async () => {
    await runPackageMutation(
      get,
      set,
      () => window.piDesktop.packages.updateAll(),
      t('store.messages.updatedAllPackages'),
      t('store.messages.updatePackageFailed'),
    )
    await get().checkPackageUpdates()
  },

  checkPackageUpdates: async () => {
    const checkId = ++latestPackageUpdateCheck
    set({ packageUpdatesChecking: true })
    try {
      const updates = await window.piDesktop.packages.checkUpdates()
      if (checkId === latestPackageUpdateCheck) set({ packageUpdates: updates })
    } catch {
      // Silent failure: keep the last known result
    } finally {
      if (checkId === latestPackageUpdateCheck) set({ packageUpdatesChecking: false })
    }
  },

  // Load the full catalog once; the Catalog tab filters it locally on each
  // keystroke (no per-keystroke IPC). catalogLoading gates only this one-time load.
  loadCatalog: async () => {
    set({ catalogLoading: true })
    try {
      const packages = await window.piDesktop.packages.fetchCatalog()
      set({ catalogPackages: packages })
    } catch {
      // Silent failure
    } finally {
      set({ catalogLoading: false })
    }
  },

  clearPackageNotification: () => set({ packageNotification: null }),

  // ─── Skills ──────────────────────────────────────────────────────────

  loadSkills: async () => {
    try {
      const skills = await window.piDesktop.skills.list()
      set({ installedSkills: skills })
    } catch {
      // Silent failure
    }
  },

  loadCustomModels: async () => {
    const isLatest = customModelsLoads.begin()
    // A newer read wins, and edits begun during this one keep the file they
    // were made on. Every load starts without unsaved edits.
    const isWanted = (): boolean => isLatest() && !get().customModelsEdited
    try {
      const result = await window.piDesktop.models.read()
      if (!isWanted()) return
      if ('error' in result) {
        set({ customModels: null, customModelsError: result.error, customModelsFile: result.location })
      } else if (!isSameModelsFile(get(), result.config, result.location)) {
        set({ customModels: result.config, customModelsError: null, customModelsFile: result.location })
      }
    } catch (err) {
      if (!isWanted()) return
      set({ customModels: null, customModelsError: err instanceof Error ? err.message : String(err), customModelsFile: null })
    }
  },

  saveCustomModels: async (edited) => {
    const errors = validateModelsConfig(edited)
    if (errors.length > 0) return { ok: false, errors }
    // The edits belong to the file the editor shows, so the save names its
    // engine; main must not pick the engine in use again.
    const loaded = get().customModelsFile
    if (!loaded) return { ok: false, errors: [t('store.messages.modelsFileNotLoaded')] }
    const original = get().customModels ?? { providers: {} }
    const merged = mergeModelsConfig(original, edited)
    const result = await window.piDesktop.models.write(merged, loaded.engine)
    if (!result.success) return { ok: false, errors: [result.error ?? t('store.messages.writeFailed')] }
    set({ customModelsEdited: false })
    await get().loadCustomModels()
    return { ok: true }
  },

  setCustomModelsEdited: (edited) => {
    if (get().customModelsEdited !== edited) set({ customModelsEdited: edited })
  },

  setPreviewTarget: async (target) => {
    const current = get().previewTarget
    // Same code file re-selected: FilePreview's load effect keys on `path`, so
    // it won't re-run and the edit buffer survives — nothing to confirm, and
    // the dirty flag must stand.
    const sameCodeFile =
      target?.kind === 'code' && current?.kind === 'code' && target.path === current.path
    if (sameCodeFile) {
      set({ previewTarget: target })
      return true
    }
    if (!(await get().confirmDiscardEditorChanges())) return false
    // The dirty flag falls with the buffer it described: the component reloads
    // (or unmounts) from the new target and re-syncs from a clean slate.
    set({ previewTarget: target, editorDirty: false })
    return true
  },

  setEditorDirty: (dirty) => {
    if (get().editorDirty !== dirty) set({ editorDirty: dirty })
  },

  confirmDiscardEditorChanges: async () => {
    if (!get().editorDirty) return true
    const name = get().previewTarget?.name
    return get().requestConfirm({
      title: t('editorGuard.title'),
      message: name ? t('editorGuard.discardFile', { fileName: name }) : t('editorGuard.discard'),
      confirmLabel: t('editorGuard.discardButton'),
      cancelLabel: t('editorGuard.keepEditing'),
      danger: true,
    })
  },

  toggleFileSearch: () => {
    set((state) => ({ fileSearchOpen: !state.fileSearchOpen }))
  },

  // ─── Session Tags ────────────────────────────────────────────────────

  loadTags: async () => {
    try {
      const [allTags, usedTags, autoTags] = await Promise.all([
        window.piDesktop.tags.getAll(),
        window.piDesktop.tags.getAllUsed(),
        window.piDesktop.tags.autoGetAll(),
      ])
      set({ sessionTags: allTags, allUsedTags: usedTags, autoTags })
    } catch {
      // Silent failure
    }
  },

  addSessionTag: async (sessionId, tag) => {
    try {
      const tags = await window.piDesktop.tags.add(sessionId, tag)
      set((state) => {
        // A manual tag supersedes the auto-tag (backend drops it too).
        const { [sessionId]: _dropped, ...autoTags } = state.autoTags
        return {
          sessionTags: { ...state.sessionTags, [sessionId]: tags },
          autoTags,
        }
      })
      // Refresh used tags
      const usedTags = await window.piDesktop.tags.getAllUsed()
      set({ allUsedTags: usedTags })
    } catch {
      // Silent failure
    }
  },

  ensureAutoTags: async (sessions) => {
    try {
      const autoTags = await window.piDesktop.tags.autoEnsure(sessions)
      set({ autoTags })
    } catch {
      // Silent failure
    }
  },

  removeAutoTag: async (sessionId) => {
    try {
      await window.piDesktop.tags.autoRemove(sessionId)
      set((state) => {
        const { [sessionId]: _dropped, ...autoTags } = state.autoTags
        return { autoTags }
      })
    } catch {
      // Silent failure
    }
  },

  removeSessionTag: async (sessionId, tag) => {
    try {
      const tags = await window.piDesktop.tags.remove(sessionId, tag)
      set((state) => ({
        sessionTags: { ...state.sessionTags, [sessionId]: tags },
      }))
      const usedTags = await window.piDesktop.tags.getAllUsed()
      set({ allUsedTags: usedTags })
    } catch {
      // Silent failure
    }
  },

  getTagsForSession: (sessionId) => {
    return get().sessionTags[sessionId] ?? []
  },

  // ─── Archive / Delete ─────────────────────────────────────────────────

  loadArchivedSessions: async () => {
    try {
      const archived = await window.piDesktop.session.listArchived()
      set({ archivedSessions: archived })
    } catch {
      // Silent failure — archive registry is best-effort
    }
  },

  archiveSession: async (sessionId) => {
    try {
      const archived = await window.piDesktop.session.archive(sessionId)
      // Main unpins an archived session; mirror that without another round trip.
      set((state) => ({ archivedSessions: archived, pinnedSessions: withoutSession(state.pinnedSessions, sessionId) }))
    } catch (err) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.archiveError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
    }
  },

  unarchiveSession: async (sessionId) => {
    try {
      const archived = await window.piDesktop.session.unarchive(sessionId)
      set({ archivedSessions: archived })
    } catch (err) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.unarchiveError', { detail: err instanceof Error ? err.message : String(err) }),
        timestamp: Date.now(),
      })
    }
  },

  deleteSession: async (session) => {
    try {
      const result = await window.piDesktop.session.delete(session.path)
      if (result.ok) {
        // Refresh list and prune the archive and pin entries locally
        set((state) => ({
          archivedSessions: withoutSession(state.archivedSessions, session.sessionId),
          pinnedSessions: withoutSession(state.pinnedSessions, session.sessionId),
        }))

        await get().refreshSessionList()

        // The deleted session was the one on screen. Main already closed its
        // runtime and promoted a sibling in the same workspace, so follow that
        // promotion — creating a session here would spawn a third runtime and
        // steal activation from the one main just made active. Only a delete
        // that left nothing running falls back to the empty new-session view.
        if (get().sessionState?.sessionFile === session.path) {
          const replacement = result.replacementSessionPath
          if (replacement) {
            await get().switchSession(replacement, get().activeWorkspace?.path)
          } else {
            get().clearMessages()
            await get().createNewSession()
          }
        }
      }
      return result
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.deleteError', { detail: message }),
        timestamp: Date.now(),
      })
      return { ok: false, method: 'unlink' as const, error: message }
    }
  },

  toggleShowArchived: () => set((state) => ({ showArchived: !state.showArchived })),

  // ─── Pinned / Unread ──────────────────────────────────────────────────

  loadPinnedSessions: async () => {
    try {
      set({ pinnedSessions: await window.piDesktop.session.listPinned() })
    } catch {
      // Silent failure — the pin registry is best-effort
    }
  },

  pinSession: (sessionId) => applyPinChange(set, get,
    () => window.piDesktop.session.pin(sessionId),
    (detail) => t('store.messages.pinError', { detail })),

  unpinSession: (sessionId) => applyPinChange(set, get,
    () => window.piDesktop.session.unpin(sessionId),
    (detail) => t('store.messages.unpinError', { detail })),

  loadUnreadSessions: async () => {
    try {
      set({ unreadSessions: await window.piDesktop.session.listUnread() })
    } catch {
      // Silent failure — the next change event carries the full map
    }
  },

  handleUnreadSessions: (map) => set({ unreadSessions: map }),

  // ─── Notes ────────────────────────────────────────────────────────────

  loadNotes: async () => {
    try {
      const notes = await window.piDesktop.notes.list()
      set({ notes })
    } catch {
      // Silent failure — notes are non-critical
    }
  },

  saveNote: async (input) => {
    const note = await window.piDesktop.notes.create(input)
    set((state) => ({ notes: [...state.notes, note] }))
  },

  updateNote: async (id, patch) => {
    const updated = await window.piDesktop.notes.update(id, patch)
    set((state) => ({
      notes: state.notes.map((n) => (n.id === id ? updated : n)),
    }))
  },

  deleteNote: async (id) => {
    await window.piDesktop.notes.remove(id)
    set((state) => ({ notes: state.notes.filter((n) => n.id !== id) }))
  },

  insertPrompt: (text, replace = false) =>
    set((state) => ({
      // Stay on Home if the user is there; otherwise jump to chat (notes/palette).
      currentView: state.currentView === 'home' ? 'home' : 'chat',
      notePickerOpen: false,
      pendingInsert: { text, nonce: Date.now(), replace },
    })),

  clearPendingInsert: () => set({ pendingInsert: null }),

  stagePickedAttachments: (workspaceId, attachments) => {
    // A capture that ends after a workspace switch must not land in another composer.
    if (activeWorkspaceId(get) !== workspaceId) return false
    set({ pendingInsert: { text: '', nonce: Date.now(), attachments } })
    return true
  },

  setNotePickerOpen: (open) => set({ notePickerOpen: open }),

  // Thinking blocks start closed, so the first command opens them all.
  toggleAllThinking: () => set((state) => ({ allThinkingExpanded: !state.allThinkingExpanded })),

  setCommandPalette: (open) => set({ commandPaletteOpen: open }),
  setTaskLauncherOpen: (open) => set({ taskLauncherOpen: open }),
  setLinkedTaskDialog: (view) => set({ linkedTaskDialog: view }),

  // The Ctrl/Cmd+Shift+M shortcut. The open state lives in the store (see
  // modelPickerOpen), so a composer remount keeps the picker open.
  requestModelSelectorOpen: () => set({ modelPickerOpen: true }),

  startNoteFromText: (text) =>
    set({ noteDraft: text, notePickerOpen: false, currentView: 'notes' }),

  clearNoteDraft: () => set({ noteDraft: null }),

  // ─── Update check ─────────────────────────────────────────────────────

  checkForUpdates: async () => {
    try {
      const info = await window.piDesktop.updates.check()
      if (info.updateAvailable) set({ updateInfo: info, updateDismissed: false })
    } catch {
      // Silent — update check is best-effort
    }
  },

  dismissUpdate: () => set({ updateDismissed: true }),

  // ─── Git check ────────────────────────────────────────────────────────

  loadGitAvailability: () => applyLatestGitAvailability(set, () => window.piDesktop.gitCheck.get()),

  recheckGitAvailability: async () => {
    set({ gitCheckRunning: true })
    try {
      await applyLatestGitAvailability(set, () => window.piDesktop.gitCheck.recheck())
    } finally {
      set({ gitCheckRunning: false })
    }
  },

  dismissGitBanner: () => set({ gitBannerDismissed: true }),

  // ─── Lineage ──────────────────────────────────────────────────────────

  loadLineage: async () => {
    try {
      const records = await window.piDesktop.session.getLineage()
      set({ lineage: buildLineageTree(records) })
    } catch {
      set({ lineage: [] })
    }
  },
}))

// Mirror editor-dirty transitions to main, which guards quit, window close,
// and reload behind a discard confirmation — teardown outruns any
// renderer-side ask, so the decision must be local to main. A subscription
// (rather than a call inside setEditorDirty) catches every write path:
// several actions clear the flag with a direct set() alongside other keys,
// and a stale main-side cache would make quit nag after an in-app discard.
useAppStore.subscribe((state, prev) => {
  if (state.editorDirty === prev.editorDirty) return
  window.piDesktop.ui.setEditorDirty(
    state.editorDirty,
    state.editorDirty ? (state.previewTarget?.name ?? null) : null
  )
})

// A turn starts the activity clock. Many paths set isStreaming (a send, the
// engine's agent_start, an external prompt, an attach mid-turn), so a
// subscription catches every one. The first event counts as the start too.
useAppStore.subscribe((state, prev) => {
  if (!state.isStreaming || prev.isStreaming) return
  turnStartedAt = Date.now()
  lastAgentEventAt = turnStartedAt
})

// A composer focus request and an open model picker are only for the chat the
// user is looking at. Once they leave chat, drop both, so a later return to
// chat never pulls focus from whatever they opened meanwhile or shows a stale
// picker. Several actions change the view with a direct set(), so a
// subscription catches every path.
useAppStore.subscribe((state) => {
  if ((state.composerFocusRequested || state.modelPickerOpen) && state.currentView !== 'chat') {
    useAppStore.setState({ composerFocusRequested: false, modelPickerOpen: false })
  }
})

/**
 * What main reads to pick the engine whose models file it serves (see
 * activeEngineKind there): the active workspace and session runtime, the
 * engine that runtime runs, and the engine setting.
 */
/**
 * The store already holds this models file with this content. Every chat
 * bubble reads customModels for model names, so a reload that finds the same
 * file keeps the same object and renders nothing again.
 */
function isSameModelsFile(state: AppState, config: ModelsConfig, location: ModelsFileInfo): boolean {
  return state.customModelsError === null
    && state.customModelsFile?.file === location.file
    && JSON.stringify(state.customModels) === JSON.stringify(config)
}

function modelsEngineInputs(state: AppState): readonly unknown[] {
  return [
    state.activeWorkspace?.id,
    state.activeSessionRuntimeId,
    state.piEngine,
    state.settings?.piEngine,
    state.settings?.piExecutablePath,
  ]
}

// The custom-models editor shows the models file of the engine in use, and
// Save writes the file it shows. When that engine may have changed, read the
// file again so the rows and labels follow it; unsaved edits keep their file.
useAppStore.subscribe((state, prev) => {
  if (state.customModelsEdited) return
  const inputs = modelsEngineInputs(state)
  const before = modelsEngineInputs(prev)
  if (inputs.some((input, index) => input !== before[index])) void state.loadCustomModels()
})

// ─── Event Handlers ──────────────────────────────────────────────────────────

// Zustand set supports both object and callback forms
type ZustandSet = (partial: Partial<AppState> | ((state: AppState) => Partial<AppState>)) => void

/** Keeps the active project's tab shown and drops hidden ids of removed projects. */
function showActiveProjectTab(get: StoreGet, set: ZustandSet): void {
  const state = get()
  const hidden = hiddenTabsAfterActivation(state.hiddenProjectTabIds, state.workspaces, state.activeWorkspace?.id)
  if (hidden === state.hiddenProjectTabIds) return
  set({ hiddenProjectTabIds: hidden })
  rememberHiddenProjectTabs(hidden)
}

function engineDisplayName(engine: AgentEngineKind): string {
  return agentEngineLabel(engine) ?? DEFAULT_AGENT_ENGINE_LABEL
}

function workspaceRemovalPrompt(workspace: Workspace | undefined, workspaceId: string, engine: AgentEngineKind): ConfirmOptions {
  const isWorktree = workspace?.kind === 'worktree'
  const isManagedWorktree = isWorktree && workspace?.managed !== false
  const linkedTask = workspace?.linkedTask
  const isTab = isWorktree || !!linkedTask
  const workspaceLabel = workspace?.name ?? workspaceId
  return {
    title: isTab ? t('store.confirm.closeTabLabel') : t('store.confirm.removeWorkspaceTitle'),
    message: linkedTask
      ? linkedTask.mode === 'isolated'
        ? t('store.confirm.closeIsolatedLinkedTaskMessage', { name: workspaceLabel })
        : t('store.confirm.closeInPlaceLinkedTaskMessage', { name: workspaceLabel })
      : isWorktree
      ? isManagedWorktree
        ? t('store.confirm.closeManagedWorktreeMessage', { name: workspaceLabel })
        : t('store.confirm.closeUnmanagedWorktreeMessage', { name: workspaceLabel })
      : t('store.confirm.removeWorkspaceMessage', { name: workspaceLabel, agent: engineDisplayName(engine) }),
    confirmLabel: isTab ? t('store.confirm.closeTabLabel') : t('common.remove'),
    cancelLabel: t('common.cancel'),
    danger: true,
  }
}

/** Removes a workspace the user agreed to remove; main stops its Pi processes. */
async function removeConfirmedWorkspace(get: StoreGet, set: ZustandSet, workspaceId: string): Promise<void> {
  // Removing the active workspace closes its preview via the adoption
  // below — a dirty editor gets the same ask a workspace switch gives it.
  if (workspaceId === get().activeWorkspace?.id) {
    if (!(await get().confirmDiscardEditorChanges())) return
  }
  const previousActiveId = get().activeWorkspace?.id ?? null
  try {
    const result = await window.piDesktop.workspace.remove(workspaceId)
    await get().loadWorkspaces()
    get().saveComposerDraft(workspaceId, EMPTY_COMPOSER_DRAFT)
    // Main stops the workspace's chats without a closed marker for each.
    forgetChats(set, get, Object.values(get().sessionRuntimes)
      .filter((runtime) => runtime.workspaceId === workspaceId)
      .map((runtime) => runtime.runtimeId))
    adoptMainSideActivation(get, set, previousActiveId)
    if (result.preservedWorktreePaths) {
      get().addMessage({
        id: generateId(),
        role: 'system',
        content: t('store.messages.tabClosedWorktreePreserved', { path: result.preservedWorktreePaths.join(', ') }),
        timestamp: Date.now(),
      })
    }
  } catch (err) {
    get().addMessage({
      id: generateId(),
      role: 'system',
      content: t('store.messages.removeWorkspaceError', { detail: err instanceof Error ? err.message : String(err) }),
      timestamp: Date.now(),
    })
  }
}


// Counts committed assistant messages, so a streamed-text snapshot requested
// for one message is never applied to the next.
let committedStreamCount = 0
let streamingTextBackfill: Promise<void> | null = null

/**
 * Show the status of the restarted process. The caller checked `isCurrent`
 * before this: the status belongs to the chat on screen. A chat switched to
 * during the refresh below keeps its own state.
 */
async function adoptRestartedPi(
  set: ZustandSet,
  get: () => AppState & AppActions,
  status: PiStatus,
  isCurrent: () => boolean
): Promise<void> {
  set({ piStatus: status.status, piStartupPhase: status.startupPhase ?? null, piPid: status.pid, piError: status.error, piEngine: status.engine ?? 'pi' })

  // Re-read session state after a restart so the status bar's model label
  // and stats reflect a changed models.json (mirrors startPi). Without this
  // the label keeps the pre-restart model.
  if (status.status === 'running') {
    await get().refreshSessionState()
    if (!isCurrent()) return
    await get().refreshSessionStats()
    if (!isCurrent()) return
    await get().refreshSessionList()
  }
}

/**
 * Fill the start of a message this view missed: after switching back to a
 * project whose turn kept running, the deltas resume in the middle of the
 * message. Main keeps what the message streamed so far; take it, and the
 * following deltas continue from its end. When it cannot be had, nothing
 * mid-sentence is shown: the "still working" banner stands in until the turn
 * ends and the attach backfill loads the full answer.
 */
function backfillStreamingText(get: () => AppState & AppActions, set: ZustandSet): void {
  if (streamingTextBackfill) return
  const scope = { streamed: committedStreamCount, gen: sessionLoadGeneration, runtimeId: get().activeSessionRuntimeId }
  streamingTextBackfill = window.piDesktop.session.getStreamingText()
    .then((snapshot) => {
      if (!snapshot || scope.streamed !== committedStreamCount || scope.gen !== sessionLoadGeneration ||
        scope.runtimeId !== get().activeSessionRuntimeId) return
      set((state) => ({
        streamingContent: snapshot.content.length >= state.streamingContent.length ? snapshot.content : state.streamingContent,
        streamingThinking: snapshot.thinking.length >= state.streamingThinking.length ? snapshot.thinking : state.streamingThinking,
      }))
    })
    .catch(() => undefined)
    .finally(() => { streamingTextBackfill = null })
}

function handleMessageUpdate(
  event: PiMessageUpdateEvent,
  set: ZustandSet,
  get: () => AppState & AppActions,
): void {
  let missingPrefix = false
  set((state) => {
    const next = applyChatStreamUpdate({
      content: state.streamingContent,
      thinking: state.streamingThinking,
      tools: state.streamingToolCalls,
    }, event.assistantMessageEvent)
    missingPrefix = next.missingPrefix
    return {
      streamingContent: next.content,
      streamingThinking: next.thinking,
      streamingToolCalls: next.tools,
    }
  })
  if (missingPrefix) backfillStreamingText(get, set)
}

/** Append the shared transcript notice for an engine event, when it has one. */
function addEventNotice(event: PiRpcEvent, get: () => AppState & AppActions): void {
  const content = chatEventNotice(event)
  if (content) get().addMessage({ id: generateId(), role: 'system', content, timestamp: Date.now() })
}

/** Show or clear the compact buttons' spinner until the next state refresh. */
function setCompacting(set: ZustandSet, isCompacting: boolean): void {
  set((state) => state.sessionState && state.sessionState.isCompacting !== isCompacting
    ? { sessionState: { ...state.sessionState, isCompacting } }
    : {})
}

function handleTurnComplete(
  set: ZustandSet,
  message: Record<string, unknown> | undefined,
  completeTools: boolean
): void {
  committedStreamCount += 1
  set((state) => {
    const newMessages = [...state.messages]
    // Final messages contain the full body, including bytes emitted before a
    // mid-turn attach. Deltas alone can only reconstruct the suffix we saw.
    const final = !completeTools && Array.isArray(message?.content) ? parseChatMessage(message) : null
    const nativeIds = new Set((Array.isArray(message?.content) ? message.content : [])
      .filter((block: Record<string, unknown>) => block?.type === 'toolCall')
      .map((block: Record<string, unknown>) => block.id))
    const pendingTools = new Map(state.streamingToolCalls)
    for (const call of final?.toolCalls ?? []) {
      if (!nativeIds.has(call.id)) continue
      pendingTools.set(call.id, {
        ...pendingTools.get(call.id), name: call.name, args: call.arguments,
        isExecuting: pendingTools.get(call.id)?.isExecuting ?? true,
      })
    }
    const text = final
      ? { content: final.content, toolCalls: (final.toolCalls ?? []).filter((call) => !nativeIds.has(call.id)) }
      : splitClaudeCliMarkers(state.streamingContent, state.sessionState?.model?.provider)
    const thinking = final ? final.thinking : state.streamingThinking
    // The assistant message ends before its tools execute. Keep their live
    // state until turn_end so each call is committed only once, with its result.
    const entries = completeTools ? Array.from(state.streamingToolCalls.entries()) : []
    // turn_end re-delivers the ended message; only its message_end marks it.
    const stopped = !completeTools && isStoppedAnswer(message)

    // Commit streaming content as assistant message. A stopped answer is kept
    // even when nothing streamed, so its "Stopped" notice still shows.
    if (text.content || thinking || text.toolCalls.length > 0 || entries.length > 0 || stopped) {
      const toolCalls = [
        ...entries.map(([id, tc]) => ({
          id,
          name: tc.name,
          arguments: tc.args,
          result: tc.result,
          isError: tc.isError,
          isExecuting: false,
          durationMs: tc.durationMs,
        })),
        ...text.toolCalls,
      ]

      // Prefer the model/provider Pi records on this specific message (the
      // authoritative source, robust to mid-turn model switches); fall back to
      // the currently-selected model when the event omits them.
      const activeModel = state.sessionState?.model
      const model = typeof message?.model === 'string' ? message.model : activeModel?.id
      const provider = typeof message?.provider === 'string' ? message.provider : activeModel?.provider
      newMessages.push({
        id: generateId(),
        role: 'assistant',
        content: text.content,
        timestamp: final?.timestamp ?? Date.now(),
        thinking: thinking || undefined,
        initiallyShowThinking: Boolean(state.streamingThinking),
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        model,
        provider,
        stopped: stopped || undefined,
      })

      for (const [id, tc] of entries) {
        if (!tc.result && !tc.attachments) continue
        newMessages.push({
          id: `${id}-result`,
          role: 'toolResult',
          content: tc.result ?? '',
          timestamp: Date.now(),
          toolCallId: id,
          toolName: tc.name,
          attachments: tc.attachments,
        })
      }
    }

    return {
      messages: newMessages.length === state.messages.length ? state.messages : newMessages,
      streamingContent: '',
      streamingThinking: '',
      streamingToolCalls: completeTools ? new Map() : pendingTools,
    }
  })
}

/**
 * Spawn-tool events feed the subagent rows, except under an OMP that reports
 * subagents by event: its `task` tool returns at once while the agents run on,
 * so the tool end would mark them done too early. Null: no change.
 */
function subagentTasksAfterTool(
  state: AppState,
  toolName: string,
  event: Omit<SubagentToolEvent, 'source'>
): SubagentTask[] | null {
  if (!isSubagentTool(toolName)) return null
  if (state.piEngine === 'omp' && state.subagentEventsSupported) return null
  const next = applySubagentToolEvent(state.subagentTasks, {
    ...event,
    source: state.piEngine === 'omp' ? 'omp' : 'pi-subagents',
  })
  return next === state.subagentTasks ? null : next
}

function handleToolStart(
  event: PiToolExecutionStartEvent,
  set: ZustandSet
): void {
  set((state) => {
    const newMap = applyChatToolExecution(state.streamingToolCalls, event)
    const subagentTasks = subagentTasksAfterTool(state, event.toolName, {
      toolCallId: event.toolCallId,
      args: event.args,
      details: undefined,
      phase: 'start',
      isError: false,
    })
    return subagentTasks ? { streamingToolCalls: newMap, subagentTasks } : { streamingToolCalls: newMap }
  })
}

function handleToolUpdate(
  event: PiToolExecutionUpdateEvent,
  set: ZustandSet
): void {
  set((state) => {
    const newMap = applyChatToolExecution(state.streamingToolCalls, event)

    const subagentTasks = subagentTasksAfterTool(state, event.toolName, {
      toolCallId: event.toolCallId,
      args: event.args,
      details: event.partialResult.details,
      phase: 'update',
      isError: false,
    })
    return subagentTasks ? { streamingToolCalls: newMap, subagentTasks } : { streamingToolCalls: newMap }
  })
}

function handleToolEnd(
  event: PiToolExecutionEndEvent,
  set: ZustandSet
): void {
  set((state) => {
    const existing = state.streamingToolCalls.get(event.toolCallId)
    const newMap = applyChatToolExecution(state.streamingToolCalls, event)

    const subagentTasks = subagentTasksAfterTool(state, event.toolName, {
      toolCallId: event.toolCallId,
      args: undefined,
      details: event.result.details,
      phase: 'end',
      isError: event.isError,
    })

    return {
      streamingToolCalls: newMap,
      ...(subagentTasks ? { subagentTasks } : {}),
      // A tool that started before a mid-turn return lives only in history.
      ...(existing ? {} : { messages: settleRunningToolCall(state.messages, event.toolCallId, event.isError) }),
    }
  })
}

function handleQueueUpdate(
  event: PiQueueUpdateEvent,
  set: ZustandSet
): void {
  set({
    pendingSteering: event.steering,
    pendingFollowUp: event.followUp,
  })
}
