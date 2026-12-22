import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { KeepAwakeStatus } from '../shared/keep-awake'
import type { CheckpointApi } from '../shared/turn-checkpoint'
import type { TerminalSlot } from '../shared/terminal-slot'
import type { DetectedEditor, OpenPathRequest, OpenPathResult } from '../shared/editors'
import type {
  AgentEngineKind,
  PiRpcEvent,
  PiStartOptions,
  PiStatus,
  SessionListItem,
  SessionSearchOptions,
  SessionSearchMatch,
  SessionDeleteResult,
  ArchivedSessionsMap,
  PinnedSessionsMap,
  UnreadSessionsMap,
  AppSettings,
  AgentDetectionOptions,
  AgentInstallationsResult,
  Workspace,
  WorkspaceTabOptions,
  WorkspaceRemoveResult,
  InstalledPackage,
  InstalledSkill,
  OmpUsageResult,
  CatalogPackage,
  PackageUpdate,
  FileTreeNode,
  FileSearchResult,
  FileChangeEvent,
  GitFileStatus,
  TerminalExitEvent,
  TerminalDataEvent,
  TerminalStartOptions,
  TerminalStartResult,
  Note,
  NoteInput,
  NoteUpdate,
  UpdateCheckResult,
  SessionLineageRecord,
  ModelsConfig,
  ModelsReadResult,
  CouncilDetectResult,
  CouncilRunRequest,
  CouncilRunResult,
  CouncilArbiterRequest,
  CouncilArbiterResult,
  CouncilCancelRequest,
  CouncilProgressEvent,
  VoiceStatus,
  TypeSafeStatus,
  TypeSafeSaveKeyResult,
  VoiceInstallRequest,
  VoiceProgressEvent,
  VoiceSaveServerKeyResult,
  AttachmentReadResult,
  StagedAttachmentResult,
  AttachmentStorage,
  OpenDialogOptions,
  OpenAttachmentDialogOptions,
  PathKindResult,
  PromptImage,
  ActivityStatsResult,
  DiagnosticsReport,
  LogExportResult,
  RendererErrorRecord,
  GitAvailability,
  ThemesListResult,
  ThemeImportResult,
  ThemeExportResult,
  ThemeGalleryResult,
  ThemeGalleryImageResult,
  PermissionRule,
  PermissionRulesScope,
  PermissionRulesGetResult,
  PermissionRulesSetResult,
  PermissionRulesImportResult,
  PermissionRulesExportResult,
  PermissionRulesWorkspaceStatus,
  PermissionRulesRemoveResult,
  PendingPromptCounts,
  WorkspaceActivityMap,
  WorkflowRunSummary,
  WorkflowRunDetail,
  WorkflowControlAction,
  WorkflowControlResult,
  SessionRuntimeInfo,
  StreamingTextSnapshot,
  SessionRuntimeCloseResult,
  SessionLaunchTaskOptions,
  WorkspaceActivationIntent,
  LinkedRepoStatus,
  LinkedShipRequest,
  LinkedShipResult,
  LinkedTaskOptions,
  RepoFolderInfo,
  RepoSet,
  RepoSetDraft,
  GitBranchSwitchResult,
  GitConveyorStatus,
  GitCommitMessageRequest,
  GitCommitMessageSuggestion,
  GitConveyorCommitOptions,
  GitConveyorPullRequestOptions,
  GitConveyorPullRequestResult,
  I18nEnvironment,
  ModelInfo,
} from '../shared/ipc-contracts'
import type { ThemeFile } from '../shared/theme/theme-file'
import type { SubagentListResult, SubagentTranscriptRef, SubagentTranscriptResult } from '../shared/subagent-task'
import type { AgentMonitor, AgentChange } from '../shared/agent-monitor'
import type { RoleSelectors } from '../shared/agent-roles'
import { IPC_CHANNELS } from '../shared/ipc-contracts'
import {
  SSH_ALIASES, SSH_ARGUMENT, SSH_CONNECT, SSH_COPY_TEXT, SSH_DISCONNECTED, SSH_INSPECT, SSH_INSTALL, SSH_RECONNECT, isSshCopyText,
  type SshTarget, type SshProblem, type SshInspection,
} from '../shared/ssh'
import type { QuickChatApi, QuickChatShortcutStatus } from '../shared/quick-chat'
import { SPLIT_PANE_SLOTS, SPLIT_PANE_UPDATE, splitPaneChannels, type SplitPaneSlot, type SplitPaneUpdate } from '../shared/split-pane'
import type { BrowserPaneGuestEvent } from '../shared/browser-pane'
import type { ChatImportListing, ChatImportListRequest, ChatImportProgress, ChatImportRequest, ChatImportResult } from '../shared/chat-import'

// Quick Chat can open Settings before the main renderer's hooks have mounted.
let pendingSettingsMenu = false
let settingsMenuSubscribed = false
ipcRenderer.on('menu:settings', () => {
  if (!settingsMenuSubscribed) pendingSettingsMenu = true
})

// ─── Type Definitions for the Exposed API ────────────────────────────────────

interface PiDesktopAPI {
  ssh: {
    host: string | null
    aliases(): Promise<string[]>
    inspect(host: string): Promise<SshInspection>
    install(host: string): Promise<SshProblem | 'cancelled' | null>
    connect(target: SshTarget): Promise<SshProblem | null>
    reconnect(): Promise<SshProblem | 'cancelled' | null>
    copyText(text: string): Promise<void>
    onDisconnect(callback: () => void): () => void
    setPathPicker(picker: (title: string | undefined, directory: boolean) => Promise<string | null>): void
  }
  // Pi process lifecycle
  pi: {
    start(options?: PiStartOptions): Promise<PiStatus>
    stop(): Promise<PiStatus>
    restart(options?: PiStartOptions): Promise<PiStatus>
    applyPermissionMode(): Promise<string[]>
    getStatus(): Promise<PiStatus>
    detectInstallations(options?: AgentDetectionOptions): Promise<AgentInstallationsResult>
  }

  // Pi commands
  commands: {
    prompt(message: string, options?: { images?: PromptImage[]; streamingBehavior?: string }): Promise<unknown>
    steer(message: string, images?: PromptImage[]): Promise<unknown>
    followUp(message: string): Promise<unknown>
    abort(): Promise<unknown>
    /** Continue the previous turn without a new user message. */
    continueTurn(): Promise<unknown>
    bash(command: string): Promise<unknown>
    abortBash(): Promise<unknown>
  }

  // Session management
  session: {
    createNew(): Promise<SessionRuntimeInfo>
    launchTask(options: SessionLaunchTaskOptions): Promise<SessionRuntimeInfo>
    closeRuntime(runtimeId: string): Promise<SessionRuntimeCloseResult | null>
    /** Activate a specific runtime (e.g. a file-less New Session tab) without a path. */
    activateRuntime(workspaceId: string, runtimeId: string): Promise<SessionRuntimeInfo>
    switch(sessionPath: string, cwd?: string): Promise<SessionRuntimeInfo>
    listRuntimes(): Promise<SessionRuntimeInfo[]>
    fork(entryId?: string): Promise<unknown>
    clone(): Promise<unknown>
    list(cwd?: string): Promise<SessionListItem[]>
    listAll(cwd?: string): Promise<SessionListItem[]>
    search(options: SessionSearchOptions): Promise<SessionSearchMatch[]>
    /** The session any start would continue for a registered project; null means a new session. */
    resumeTarget(cwd: string): Promise<string | null>
    getState(): Promise<unknown>
    getMessages(): Promise<unknown>
    getStats(): Promise<unknown>
    setName(name: string): Promise<unknown>
    exportHtml(outputPath?: string): Promise<unknown>
    getForkMessages(): Promise<unknown>
    /** What the active session's current assistant message has streamed so far; null without a running Pi. */
    getStreamingText(): Promise<StreamingTextSnapshot | null>
    delete(sessionPath: string): Promise<SessionDeleteResult>
    archive(sessionId: string): Promise<ArchivedSessionsMap>
    unarchive(sessionId: string): Promise<ArchivedSessionsMap>
    listArchived(): Promise<ArchivedSessionsMap>
    pin(sessionId: string): Promise<PinnedSessionsMap>
    unpin(sessionId: string): Promise<PinnedSessionsMap>
    listPinned(): Promise<PinnedSessionsMap>
    listUnread(): Promise<UnreadSessionsMap>
    /** The session file the main view shows, or null when it shows none. */
    setVisible(sessionPath: string | null): Promise<void>
    getLineage(): Promise<SessionLineageRecord[]>
    compact(customInstructions?: string): Promise<unknown>
  }

  // Model management
  model: {
    set(provider: string, modelId: string): Promise<unknown>
    cycle(): Promise<unknown>
    listAvailable(): Promise<unknown>
  }

  // Fast mode (OMP models that support it)
  fastMode: {
    set(enabled: boolean): Promise<unknown>
  }

  // Thinking
  thinking: {
    setLevel(level: string): Promise<unknown>
    cycleLevel(): Promise<unknown>
  }

  // Settings
  settings: {
    getAll(): Promise<AppSettings>
    save(settings: Partial<AppSettings>): Promise<AppSettings>
    getQuickChatShortcutStatus(): Promise<QuickChatShortcutStatus>
    /** False when this launch has a data folder of its own, which cannot run on startup. */
    isRunOnStartupAvailable(): Promise<boolean>
    openQuickChat(): Promise<void>
    getKeepAwakeStatus(): Promise<KeepAwakeStatus>
  }

  // Interface language
  i18n: {
    getEnvironment(): Promise<I18nEnvironment>
  }

  // Permission rules
  permissionRules: {
    get(scope: PermissionRulesScope): Promise<PermissionRulesGetResult>
    set(scope: PermissionRulesScope, rules: PermissionRule[]): Promise<PermissionRulesSetResult>
    importFromFile(): Promise<PermissionRulesImportResult>
    exportToFile(rules: PermissionRule[]): Promise<PermissionRulesExportResult>
    workspaceStatus(): Promise<PermissionRulesWorkspaceStatus>
    removeWorkspace(): Promise<PermissionRulesRemoveResult>
    setWorkspaceTrust(trusted: boolean): Promise<PermissionRulesWorkspaceStatus>
  }

  // Themes (user-created theme storage)
  themes: {
    list(): Promise<ThemesListResult>
    save(file: ThemeFile, existingId?: string): Promise<{ id: string }>
    delete(id: string): Promise<void>
    installFromUrl(url: string): Promise<ThemeImportResult>
    export(file: ThemeFile): Promise<ThemeExportResult>
    import(): Promise<ThemeImportResult>
    gallery(): Promise<ThemeGalleryResult>
    galleryImage(url: string): Promise<ThemeGalleryImageResult>
    /** Native window background, as a computed `rgb()`/`rgba()` color. */
    setWindowBackground(color: string): Promise<void>
  }

  // Workspace management
  workspace: {
    list(): Promise<Workspace[]>
    create(name: string, path: string): Promise<Workspace>
    createTab(options?: WorkspaceTabOptions): Promise<Workspace>
    remove(workspaceId: string): Promise<WorkspaceRemoveResult>
    rename(workspaceId: string, name: string): Promise<void>
    changePath(workspaceId: string, newPath: string): Promise<void>
    pathExists(): Promise<boolean>
    setActive(workspaceId: string): Promise<Workspace>
    getActive(): Promise<Workspace | null>
    startPi(workspaceId: string, options?: PiStartOptions): Promise<PiStatus>
    stopPi(workspaceId: string): Promise<PiStatus>
    /** Snapshot of the per-workspace activity map (reload recovery). */
    getActivity(): Promise<WorkspaceActivityMap>
    /**
     * Consume the activation intent from a notification clicked while no
     * window existed (macOS closed-window case). Null when there is none.
     */
    takePendingActivation(): Promise<WorkspaceActivationIntent | null>
  }

  // Saved groups of git repositories for linked tasks
  repoSets: {
    list(): Promise<RepoSet[]>
    save(draft: RepoSetDraft): Promise<RepoSet>
    delete(id: string): Promise<void>
    /** Resolve a picked folder to the top of its git checkout; rejects a non-repository. */
    inspectFolder(path: string): Promise<RepoFolderInfo>
  }

  // One task across the repositories of a set (a repo set tab)
  linkedTask: {
    create(options: LinkedTaskOptions): Promise<Workspace>
    addRepo(workspaceId: string, path: string): Promise<Workspace>
    /** Show this repository in the diff, file, and git panels. */
    focusRepo(workspaceId: string, name: string): Promise<void>
    status(workspaceId: string): Promise<LinkedRepoStatus[]>
    ship(workspaceId: string, request: LinkedShipRequest): Promise<LinkedShipResult>
  }

  // Package management
  packages: {
    listInstalled(): Promise<InstalledPackage[]>
    install(spec: string): Promise<{ success: boolean; output: string }>
    remove(spec: string): Promise<{ success: boolean; output: string }>
    update(spec: string): Promise<{ success: boolean; output: string }>
    updateAll(): Promise<{ success: boolean; output: string }>
    checkUpdates(): Promise<PackageUpdate[]>
    fetchCatalog(query?: string): Promise<CatalogPackage[]>
  }

  // Custom models config: the active engine's models file
  models: {
    read(): Promise<ModelsReadResult>
    /** Writes the models file of `engine`: the one the editor read, whatever runs now. */
    write(config: ModelsConfig, engine: AgentEngineKind): Promise<{ success: boolean; error?: string }>
  }

  council: {
    detect(): Promise<CouncilDetectResult>
    runConsultants(payload: CouncilRunRequest): Promise<CouncilRunResult>
    arbiter(payload: CouncilArbiterRequest): Promise<CouncilArbiterResult>
    cancel(payload: CouncilCancelRequest): Promise<void>
    onProgress(callback: (event: CouncilProgressEvent) => void): () => void
  }

  // Voice dictation: on-device speech-to-text models, or the user's transcription server
  voice: {
    status(): Promise<VoiceStatus>
    install(request: VoiceInstallRequest): Promise<VoiceStatus>
    cancel(): Promise<void>
    remove(modelId: string): Promise<VoiceStatus>
    select(request: { modelId: string | null; precision: VoiceInstallRequest['precision'] }): Promise<VoiceStatus>
    /** Send one segment of mono 16 kHz samples to the server in the settings; resolves to its text. */
    transcribe(audio: Float32Array): Promise<string>
    saveServerKey(key: string): Promise<VoiceSaveServerKeyResult>
    clearServerKey(): Promise<VoiceStatus>
    onProgress(callback: (event: VoiceProgressEvent) => void): () => void
    /** The system-wide dictation key was pressed. */
    onShortcut(callback: () => void): () => void
  }

  // TypeSafe (Jev): saved API key and the agent skill. The key goes in once
  // and never comes back out.
  typesafe: {
    status(): Promise<TypeSafeStatus>
    saveKey(key: string): Promise<TypeSafeSaveKeyResult>
    clearKey(): Promise<TypeSafeStatus>
    installSkill(): Promise<TypeSafeStatus>
    removeSkill(): Promise<TypeSafeStatus>
  }

  // Chat import: Claude Code and Codex chats into Pi or OMP sessions.
  chatImport: {
    list(request: ChatImportListRequest): Promise<ChatImportListing>
    run(request: ChatImportRequest): Promise<ChatImportResult>
    onProgress(callback: (progress: ChatImportProgress) => void): () => void
  }

  // Browser pane: pane keys and refused downloads that main caught in a guest page.
  browserPane: {
    onGuestEvent(callback: (event: BrowserPaneGuestEvent) => void): () => void
  }

  // Skills, Commands, MCP, Tags
  skills: {
    list(): Promise<InstalledSkill[]>
    /** A listed skill's markdown; any other path is refused. */
    read(filePath: string): Promise<string>
  }
  piCommands: {
    list(): Promise<unknown[]>
  }
  mcpServers: {
    list(): Promise<unknown[]>
  }
  ompUsage: {
    /** `omp usage --json` for the engine in view; null under Pi. `refresh` drops OMP's cached reports first. */
    get(options?: { refresh?: boolean }): Promise<OmpUsageResult | null>
  }
  tags: {
    get(sessionId: string): Promise<string[]>
    set(sessionId: string, tags: string[]): Promise<string[]>
    add(sessionId: string, tag: string): Promise<string[]>
    remove(sessionId: string, tag: string): Promise<string[]>
    getAll(): Promise<Record<string, string[]>>
    getAllUsed(): Promise<string[]>
    autoGetAll(): Promise<Record<string, string>>
    autoEnsure(sessions: Array<{ sessionId: string; path: string }>): Promise<Record<string, string>>
    autoRemove(sessionId: string): Promise<void>
  }

  // Git issue-to-PR conveyor. All mutating actions require explicit renderer clicks.
  git: {
    status(): Promise<GitConveyorStatus>
    /** Suggest an English subject for the pending commit diff; never throws for model failures. */
    generateCommitMessage(request: GitCommitMessageRequest): Promise<GitCommitMessageSuggestion>
    localBranches(): Promise<string[]>
    switchBranch(workspaceId: string, branch: string): Promise<GitBranchSwitchResult>
    createBranch(workspaceId: string, name: string): Promise<GitBranchSwitchResult>
    commit(options: GitConveyorCommitOptions): Promise<GitConveyorStatus>
    push(): Promise<GitConveyorStatus>
    createPullRequest(options: GitConveyorPullRequestOptions): Promise<GitConveyorPullRequestResult>
  }

  // Notes (reusable prompts / commands)
  notes: {
    list(): Promise<Note[]>
    create(input: NoteInput): Promise<Note>
    update(id: string, patch: NoteUpdate): Promise<Note>
    remove(id: string): Promise<void>
  }

  checkpoints: CheckpointApi

  // File operations
  files: {
    /** One folder of the active workspace ('' = its root), in tree order. */
    listDir(relativeDir: string): Promise<FileTreeNode[]>
    search(query: string): Promise<FileSearchResult[]>
    searchContent(query: string): Promise<FileSearchResult[]>
    read(path: string): Promise<string>
    readAttachment(path: string): Promise<AttachmentReadResult>
    stageDroppedAttachment(name: string, dataBase64: string): Promise<StagedAttachmentResult>
    settleAttachment(id: string, action: 'keep' | 'discard'): Promise<void>
    attachmentStorage(): Promise<AttachmentStorage>
    cleanAttachmentStorage(): Promise<AttachmentStorage>
    write(path: string, content: string): Promise<{ ok: boolean }>
    getDiff(filePath?: string): Promise<string>
    getStagedDiff(filePath?: string): Promise<string>
    discardDiff(workspaceId: string, patches: string[]): Promise<void>
    /**
     * Declare whether a live files panel consumes file-change events. The
     * main process attaches the workspace watcher only while demanded.
     */
    setWatchDemand(demanded: boolean): Promise<{ watching: boolean }>
    getGitStatus(): Promise<Record<string, GitFileStatus>>
    getGitBranch(): Promise<string | null>
    /** The workspace's directory inside its repository ('' at the root); diff paths start at the root. */
    getGitPrefix(): Promise<string>
  }

  // System
  system: {
    openDialog(options?: OpenDialogOptions): Promise<string | null>
    /** Pick one or more files to attach; every picked path is approved for readAttachment. */
    openAttachmentDialog(options?: OpenAttachmentDialogOptions): Promise<string[]>
    getPath(name: string): Promise<string>
    /** Absolute path for a File from a drag-drop (Electron webUtils). */
    getPathForFile(file: File): string
    /** Whether a path exists and is a directory (folder open). */
    pathKind(path: string): Promise<PathKindResult>
    openExternal(url: string): Promise<void>
    getVersion(): Promise<string>
    /**
     * Host OS platform from the preload process polyfill. Sync — sandboxed
     * renderer pages have no Node `process`, so path helpers read this for
     * win32 case-folding.
     */
    platform: NodeJS.Platform
    /** Open in editor, open with the system app, or show in the file manager. */
    openPath(request: OpenPathRequest): Promise<OpenPathResult>
  }

  // Editors found on this computer
  editors: {
    /** `force` searches again instead of returning the cached list. */
    detect(force?: boolean): Promise<DetectedEditor[]>
  }

  // Activity stats
  activity: {
    getStats(): Promise<ActivityStatsResult>
  }

  // Dynamic workflow run monitoring
  workflows: {
    list(): Promise<WorkflowRunSummary[]>
    getRun(workspaceId: string, runId: string): Promise<WorkflowRunDetail>
    /**
     * Dispatch stop/resume to the run's owning workspace Pi process. Never
     * fakes a local status change; the persisted run flips on the next poll.
     */
    control(workspaceId: string, runId: string, action: WorkflowControlAction): Promise<WorkflowControlResult>
    setPersistAgentSessions(enabled: boolean): Promise<void>
  }

  /** One bound-chat API per split pane slot (the Quick Chat protocol on the pane's own channels). */
  splitPanes: Record<SplitPaneSlot, QuickChatApi>

  // Subagent panel: OMP subagent list and per-subagent transcripts
  subagents: {
    /** These calls are scoped to the active session runtime. */
    monitor(runtimeId: string, refresh: boolean): Promise<AgentMonitor | null>
    changeRole(runtimeId: string, change: AgentChange): Promise<boolean>
    /** Smol/Slow/Advisor as OMP's own config.yml assigns them; read only. */
    roleDefaults(): Promise<RoleSelectors>
    /** OMP's model catalog, even with no chat or project open. */
    roleModels(): Promise<ModelInfo[]>
    list(runtimeId: string): Promise<SubagentListResult>
    getTranscript(runtimeId: string, ref: SubagentTranscriptRef, cursor: number): Promise<SubagentTranscriptResult>
  }

  // Diagnostics report
  diagnostics: {
    get(): Promise<DiagnosticsReport>
    /** Save dialog, then one JSON file: the report and both log files, secrets redacted. */
    exportLogs(): Promise<LogExportResult>
  }

  /** Renderer errors for the app log; main rate-limits them. */
  rendererErrors: {
    report(record: RendererErrorRecord): Promise<void>
  }

  /** Startup git check; `recheck` runs `git --version` again */
  gitCheck: {
    get(): Promise<GitAvailability>
    recheck(): Promise<GitAvailability>
  }

  // Update check (GitHub releases)
  updates: {
    check(): Promise<UpdateCheckResult>
  }

  terminal: {
    start(workspaceId: string, options?: TerminalStartOptions): Promise<TerminalStartResult>
    input(workspaceId: string, data: string, slot?: TerminalSlot): Promise<void>
    resize(workspaceId: string, cols: number, rows: number, slot?: TerminalSlot): Promise<void>
    stop(workspaceId: string, slot?: TerminalSlot): Promise<void>
    onData(callback: (event: TerminalDataEvent) => void): () => void
    onExit(callback: (event: TerminalExitEvent) => void): () => void
  }

  // Extension UI responses
  ui: {
    respondSelect(id: string, value: string): void
    respondConfirm(id: string, confirmed: boolean): void
    respondInput(id: string, value: string): void
    respondEditor(id: string, value: string): void
    /**
     * Answer a blocking select/input/editor prompt with a true cancel. The
     * engine resolves it to undefined — unlike an empty value, which a select
     * would reject as a non-option and an input would submit as empty text.
     */
    respondCancel(id: string): void
    /**
     * Ask main to (re-)deliver the workspace's held blocking prompt.
     * No-op unless the workspace is active when the flush executes.
     */
    flushPendingPrompts(workspaceId: string): Promise<void>
    getPendingPrompts(): Promise<PendingPromptCounts>
    /**
     * Mirror the editor pane's unsaved-changes state to main, which guards
     * quit, window close, and reload behind a discard confirmation.
     */
    setEditorDirty(dirty: boolean, fileName: string | null): void
  }

  // Event subscription
  onEvent(callback: (event: PiRpcEvent) => void): () => void
  onPendingPrompts(callback: (counts: PendingPromptCounts) => void): () => void
  onWorkspaceActivity(callback: (map: WorkspaceActivityMap) => void): () => void
  onUnreadSessions(callback: (map: UnreadSessionsMap) => void): () => void
  onKeepAwakeStatus(callback: (status: KeepAwakeStatus) => void): () => void
  onSessionRuntime(callback: (runtime: SessionRuntimeInfo) => void): () => void
  onRuntimeState(callback: (payload: { runtimeId: string }) => void): () => void
  onActivateWorkspace(callback: (payload: WorkspaceActivationIntent) => void): () => void
  onFileChange(callback: (event: FileChangeEvent) => void): () => void
  onMenuAction(callback: (action: string) => void): () => void
}

// ─── Implementation ──────────────────────────────────────────────────────────

// same calls as preload/quick-chat.ts on the pane's channels. kept apart on purpose:
// a sandboxed preload can't require a shared chunk, and QuickChatApi plus the
// split-pane channel record make a missing call a compile error in both
function splitPaneApi(slot: SplitPaneSlot): QuickChatApi {
  const channel = splitPaneChannels(slot)
  return {
    getContext: () => ipcRenderer.invoke(channel.context),
    selectTarget: (target) => ipcRenderer.invoke(channel.select, target),
    createSession: (workspaceId) => ipcRenderer.invoke(channel.createSession, workspaceId),
    newDraft: () => ipcRenderer.invoke(channel.newDraft),
    pickWorkspace: (path) => ipcRenderer.invoke(channel.pickWorkspace, path),
    stop: (version) => ipcRenderer.invoke(channel.stop, version),
    getSnapshot: (version) => ipcRenderer.invoke(channel.snapshot, version),
    submitText: (input) => ipcRenderer.invoke(channel.submit, input),
    respond: (input) => ipcRenderer.invoke(channel.respond, input),
    listModels: (target) => ipcRenderer.invoke(channel.listModels, target),
    searchFiles: (input) => ipcRenderer.invoke(channel.searchFiles, input),
    listCommands: (target) => ipcRenderer.invoke(channel.listCommands, target),
    voiceStatus: () => ipcRenderer.invoke(channel.voiceStatus),
    voiceTranscribe: (audio) => ipcRenderer.invoke(channel.voiceTranscribe, audio),
    openSettings: () => ipcRenderer.invoke(channel.openSettings),
    setRuntimeModel: (input) => ipcRenderer.invoke(channel.setRuntimeModel, input),
    setRuntimeThinking: (input) => ipcRenderer.invoke(channel.setRuntimeThinking, input),
    setRuntimeFastMode: (input) => ipcRenderer.invoke(channel.setRuntimeFastMode, input),
    hide: () => ipcRenderer.invoke(channel.hide),
    pickAttachment: () => ipcRenderer.invoke(channel.pickAttachment),
    stageDroppedAttachment: (input) => ipcRenderer.invoke(channel.stageDroppedAttachment, input),
    settleAttachment: (id, action) => ipcRenderer.invoke(channel.settleAttachment, { id, action }),
    attachmentStorage: () => ipcRenderer.invoke(channel.attachmentStorage),
    cleanAttachmentStorage: () => ipcRenderer.invoke(channel.cleanAttachmentStorage),
    getPathForFile: (file) => sshHost ? '' : webUtils.getPathForFile(file),
    openInMain: () => ipcRenderer.invoke(channel.openInMain),
    onUpdate: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, message: SplitPaneUpdate): void => {
        if (message.slot === slot) callback(message.update)
      }
      ipcRenderer.on(SPLIT_PANE_UPDATE, listener)
      return () => { ipcRenderer.removeListener(SPLIT_PANE_UPDATE, listener) }
    },
    reportRendererError: (record) => ipcRenderer.invoke(IPC_CHANNELS.RENDERER_ERROR_REPORT, record),
  }
}

const sshHost = process.argv.find(arg => arg.startsWith(SSH_ARGUMENT))?.slice(SSH_ARGUMENT.length) || null
let pickRemotePath: Parameters<PiDesktopAPI['ssh']['setPathPicker']>[0]
let disconnected = false
if (sshHost) ipcRenderer.on(SSH_DISCONNECTED, () => { disconnected = true })

const api: PiDesktopAPI = {
  ssh: {
    host: sshHost,
    aliases: () => ipcRenderer.invoke(SSH_ALIASES),
    inspect: host => ipcRenderer.invoke(SSH_INSPECT, host),
    install: host => ipcRenderer.invoke(SSH_INSTALL, host),
    connect: target => ipcRenderer.invoke(SSH_CONNECT, target),
    async reconnect() {
      if (!sshHost || !disconnected || !navigator.userActivation.isActive) throw new Error('Invalid SSH reconnect request')
      return ipcRenderer.invoke(SSH_RECONNECT)
    },
    async copyText(text) {
      if (!sshHost || !navigator.userActivation.isActive || !isSshCopyText(text)) throw new Error('Invalid SSH copy request')
      await ipcRenderer.invoke(SSH_COPY_TEXT, text)
    },
    onDisconnect(callback) {
      if (disconnected) callback()
      const notify = (): void => callback()
      ipcRenderer.on(SSH_DISCONNECTED, notify)
      return () => ipcRenderer.removeListener(SSH_DISCONNECTED, notify)
    },
    setPathPicker: picker => { pickRemotePath = picker },
  },
  pi: {
    start: (options?: PiStartOptions) => ipcRenderer.invoke(IPC_CHANNELS.PI_START, options),
    stop: () => ipcRenderer.invoke(IPC_CHANNELS.PI_STOP),
    restart: (options?: PiStartOptions) => ipcRenderer.invoke(IPC_CHANNELS.PI_RESTART, options),
    applyPermissionMode: () => ipcRenderer.invoke(IPC_CHANNELS.PI_APPLY_PERMISSION_MODE),
    getStatus: () => ipcRenderer.invoke(IPC_CHANNELS.PI_STATUS),
    detectInstallations: (options) => ipcRenderer.invoke(IPC_CHANNELS.PI_DETECT_INSTALLATIONS, options),
  },

  commands: {
    prompt: (message, options) => ipcRenderer.invoke(IPC_CHANNELS.PI_PROMPT, message, options),
    steer: (message, images) => ipcRenderer.invoke(IPC_CHANNELS.PI_STEER, message, images),
    followUp: (message) => ipcRenderer.invoke(IPC_CHANNELS.PI_FOLLOW_UP, message),
    abort: () => ipcRenderer.invoke(IPC_CHANNELS.PI_ABORT),
    continueTurn: () => ipcRenderer.invoke(IPC_CHANNELS.PI_CONTINUE),
    bash: (command) => ipcRenderer.invoke(IPC_CHANNELS.PI_BASH, command),
    abortBash: () => ipcRenderer.invoke(IPC_CHANNELS.PI_ABORT_BASH),
  },

  session: {
    createNew: () => ipcRenderer.invoke(IPC_CHANNELS.SESSION_NEW),
    launchTask: (options) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_LAUNCH_TASK, options),
    closeRuntime: (runtimeId) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_CLOSE_RUNTIME, runtimeId),
    activateRuntime: (workspaceId, runtimeId) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_ACTIVATE_RUNTIME, { workspaceId, runtimeId }),
    switch: (sessionPath, cwd) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_SWITCH, sessionPath, cwd),
    listRuntimes: () => ipcRenderer.invoke(IPC_CHANNELS.SESSION_LIST_RUNTIMES),
    fork: (entryId) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_FORK, entryId),
    clone: () => ipcRenderer.invoke(IPC_CHANNELS.SESSION_CLONE),
    list: (cwd) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_LIST, cwd),
    listAll: (cwd) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_LIST_ALL, cwd),
    search: (options) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_SEARCH, options),
    resumeTarget: (cwd) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_RESUME_TARGET, cwd),
    getState: () => ipcRenderer.invoke(IPC_CHANNELS.SESSION_GET_STATE),
    getMessages: () => ipcRenderer.invoke(IPC_CHANNELS.SESSION_GET_MESSAGES),
    getStats: () => ipcRenderer.invoke(IPC_CHANNELS.SESSION_GET_STATS),
    setName: (name) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_SET_NAME, name),
    exportHtml: (outputPath) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_EXPORT_HTML, outputPath),
    getForkMessages: () => ipcRenderer.invoke(IPC_CHANNELS.SESSION_GET_FORK_MESSAGES),
    getStreamingText: () => ipcRenderer.invoke(IPC_CHANNELS.SESSION_GET_STREAMING_TEXT),
    getLineage: () => ipcRenderer.invoke(IPC_CHANNELS.SESSION_GET_LINEAGE),
    compact: (customInstructions) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_COMPACT, customInstructions),
    delete: (sessionPath) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_DELETE, sessionPath),
    archive: (sessionId) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_ARCHIVE, sessionId),
    unarchive: (sessionId) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_UNARCHIVE, sessionId),
    listArchived: () => ipcRenderer.invoke(IPC_CHANNELS.SESSION_LIST_ARCHIVED),
    pin: (sessionId) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_PIN, sessionId),
    unpin: (sessionId) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_UNPIN, sessionId),
    listPinned: () => ipcRenderer.invoke(IPC_CHANNELS.SESSION_LIST_PINNED),
    listUnread: () => ipcRenderer.invoke(IPC_CHANNELS.SESSION_LIST_UNREAD),
    setVisible: (sessionPath) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_SET_VISIBLE, sessionPath),
  },

  model: {
    set: (provider, modelId) => ipcRenderer.invoke(IPC_CHANNELS.MODEL_SET, provider, modelId),
    cycle: () => ipcRenderer.invoke(IPC_CHANNELS.MODEL_CYCLE),
    listAvailable: () => ipcRenderer.invoke(IPC_CHANNELS.MODEL_LIST_AVAILABLE),
  },

  fastMode: {
    set: (enabled) => ipcRenderer.invoke(IPC_CHANNELS.FAST_MODE_SET, enabled),
  },

  thinking: {
    setLevel: (level) => ipcRenderer.invoke(IPC_CHANNELS.THINKING_SET_LEVEL, level),
    cycleLevel: () => ipcRenderer.invoke(IPC_CHANNELS.THINKING_CYCLE_LEVEL),
  },

  settings: {
    getAll: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_GET_ALL),
    save: (settings) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_SAVE, settings),
    getQuickChatShortcutStatus: () => ipcRenderer.invoke(IPC_CHANNELS.QUICK_CHAT_SHORTCUT_STATUS),
    isRunOnStartupAvailable: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_RUN_ON_STARTUP_AVAILABLE),
    openQuickChat: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_OPEN_QUICK_CHAT),
    getKeepAwakeStatus: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_KEEP_AWAKE_STATUS),
  },

  i18n: {
    getEnvironment: () => ipcRenderer.invoke(IPC_CHANNELS.I18N_GET_ENVIRONMENT),
  },

  permissionRules: {
    get: (scope) => ipcRenderer.invoke(IPC_CHANNELS.PERMISSION_RULES_GET, scope),
    set: (scope, rules) => ipcRenderer.invoke(IPC_CHANNELS.PERMISSION_RULES_SET, scope, rules),
    importFromFile: () => ipcRenderer.invoke(IPC_CHANNELS.PERMISSION_RULES_IMPORT),
    exportToFile: (rules) => ipcRenderer.invoke(IPC_CHANNELS.PERMISSION_RULES_EXPORT, rules),
    workspaceStatus: () => ipcRenderer.invoke(IPC_CHANNELS.PERMISSION_RULES_WORKSPACE_STATUS),
    removeWorkspace: () => ipcRenderer.invoke(IPC_CHANNELS.PERMISSION_RULES_REMOVE_WORKSPACE),
    setWorkspaceTrust: (trusted) => ipcRenderer.invoke(IPC_CHANNELS.PERMISSION_RULES_SET_WORKSPACE_TRUST, trusted),
  },

  themes: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.THEMES_LIST),
    save: (file, existingId) => ipcRenderer.invoke(IPC_CHANNELS.THEMES_SAVE, file, existingId),
    delete: (id) => ipcRenderer.invoke(IPC_CHANNELS.THEMES_DELETE, id),
    installFromUrl: (url) => ipcRenderer.invoke(IPC_CHANNELS.THEMES_INSTALL_URL, url),
    export: (file) => ipcRenderer.invoke(IPC_CHANNELS.THEMES_EXPORT, file),
    import: () => ipcRenderer.invoke(IPC_CHANNELS.THEMES_IMPORT),
    gallery: () => ipcRenderer.invoke(IPC_CHANNELS.THEMES_GALLERY_LIST),
    galleryImage: (url) => ipcRenderer.invoke(IPC_CHANNELS.THEMES_GALLERY_IMAGE, url),
    setWindowBackground: (color) => ipcRenderer.invoke(IPC_CHANNELS.THEMES_SET_WINDOW_BACKGROUND, color),
  },

  workspace: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_LIST),
    create: (name, path) => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_CREATE, name, path),
    remove: (workspaceId) => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_REMOVE, workspaceId),
    rename: (workspaceId, name) => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_RENAME, workspaceId, name),
    changePath: (workspaceId, newPath) => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_CHANGE_PATH, workspaceId, newPath),
    pathExists: () => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_PATH_EXISTS),
    setActive: (workspaceId) => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_SET_ACTIVE, workspaceId),
    getActive: () => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_GET_ACTIVE),
    startPi: (workspaceId, options) => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_START_PI, workspaceId, options),
    stopPi: (workspaceId) => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_STOP_PI, workspaceId),
    createTab: (options) => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_CREATE_TAB, options),
    getActivity: () => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_ACTIVITY_GET),
    takePendingActivation: () => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_TAKE_PENDING_ACTIVATION),
  },

  repoSets: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.REPO_SET_LIST),
    save: (draft) => ipcRenderer.invoke(IPC_CHANNELS.REPO_SET_SAVE, draft),
    delete: (id) => ipcRenderer.invoke(IPC_CHANNELS.REPO_SET_DELETE, id),
    inspectFolder: (path) => ipcRenderer.invoke(IPC_CHANNELS.REPO_SET_INSPECT_FOLDER, path),
  },

  linkedTask: {
    create: (options) => ipcRenderer.invoke(IPC_CHANNELS.LINKED_TASK_CREATE, options),
    addRepo: (workspaceId, path) => ipcRenderer.invoke(IPC_CHANNELS.LINKED_TASK_ADD_REPO, workspaceId, path),
    focusRepo: (workspaceId, name) => ipcRenderer.invoke(IPC_CHANNELS.LINKED_TASK_FOCUS_REPO, workspaceId, name),
    status: (workspaceId) => ipcRenderer.invoke(IPC_CHANNELS.LINKED_TASK_STATUS, workspaceId),
    ship: (workspaceId, request) => ipcRenderer.invoke(IPC_CHANNELS.LINKED_TASK_SHIP, workspaceId, request),
  },

  packages: {
    listInstalled: () => ipcRenderer.invoke(IPC_CHANNELS.PACKAGE_LIST_INSTALLED),
    install: (spec) => ipcRenderer.invoke(IPC_CHANNELS.PACKAGE_INSTALL, spec),
    remove: (spec) => ipcRenderer.invoke(IPC_CHANNELS.PACKAGE_REMOVE, spec),
    update: (spec) => ipcRenderer.invoke(IPC_CHANNELS.PACKAGE_UPDATE, spec),
    updateAll: () => ipcRenderer.invoke(IPC_CHANNELS.PACKAGE_UPDATE_ALL),
    checkUpdates: () => ipcRenderer.invoke(IPC_CHANNELS.PACKAGE_CHECK_UPDATES),
    fetchCatalog: (query) => ipcRenderer.invoke(IPC_CHANNELS.PACKAGE_CATALOG_FETCH, query),
  },

  models: {
    read: () => ipcRenderer.invoke(IPC_CHANNELS.MODELS_READ),
    write: (config, engine) => ipcRenderer.invoke(IPC_CHANNELS.MODELS_WRITE, config, engine),
  },

  council: {
    detect: () => ipcRenderer.invoke(IPC_CHANNELS.COUNCIL_DETECT),
    runConsultants: (payload) => ipcRenderer.invoke(IPC_CHANNELS.COUNCIL_RUN_CONSULTANTS, payload),
    arbiter: (payload) => ipcRenderer.invoke(IPC_CHANNELS.COUNCIL_ARBITER, payload),
    cancel: (payload) => ipcRenderer.invoke(IPC_CHANNELS.COUNCIL_CANCEL, payload),
    onProgress: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, data: CouncilProgressEvent) => callback(data)
      ipcRenderer.on(IPC_CHANNELS.EVENT_COUNCIL_PROGRESS, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.EVENT_COUNCIL_PROGRESS, handler)
    },
  },

  voice: {
    status: () => ipcRenderer.invoke(IPC_CHANNELS.VOICE_STATUS),
    install: (request) => ipcRenderer.invoke(IPC_CHANNELS.VOICE_INSTALL, request),
    cancel: () => ipcRenderer.invoke(IPC_CHANNELS.VOICE_CANCEL),
    remove: (modelId) => ipcRenderer.invoke(IPC_CHANNELS.VOICE_REMOVE, modelId),
    select: (request) => ipcRenderer.invoke(IPC_CHANNELS.VOICE_SELECT, request),
    transcribe: (audio) => ipcRenderer.invoke(IPC_CHANNELS.VOICE_TRANSCRIBE, audio),
    saveServerKey: (key) => ipcRenderer.invoke(IPC_CHANNELS.VOICE_SAVE_SERVER_KEY, key),
    clearServerKey: () => ipcRenderer.invoke(IPC_CHANNELS.VOICE_CLEAR_SERVER_KEY),
    onProgress: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, data: VoiceProgressEvent) => callback(data)
      ipcRenderer.on(IPC_CHANNELS.EVENT_VOICE_PROGRESS, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.EVENT_VOICE_PROGRESS, handler)
    },
    onShortcut: (callback) => {
      const handler = () => callback()
      ipcRenderer.on(IPC_CHANNELS.EVENT_VOICE_SHORTCUT, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.EVENT_VOICE_SHORTCUT, handler)
    },
  },

  typesafe: {
    status: () => ipcRenderer.invoke(IPC_CHANNELS.TYPESAFE_STATUS),
    saveKey: (key) => ipcRenderer.invoke(IPC_CHANNELS.TYPESAFE_SAVE_KEY, key),
    clearKey: () => ipcRenderer.invoke(IPC_CHANNELS.TYPESAFE_CLEAR_KEY),
    installSkill: () => ipcRenderer.invoke(IPC_CHANNELS.TYPESAFE_INSTALL_SKILL),
    removeSkill: () => ipcRenderer.invoke(IPC_CHANNELS.TYPESAFE_REMOVE_SKILL),
  },

  chatImport: {
    list: (request) => ipcRenderer.invoke(IPC_CHANNELS.CHAT_IMPORT_LIST, request),
    run: (request) => ipcRenderer.invoke(IPC_CHANNELS.CHAT_IMPORT_RUN, request),
    onProgress: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, data: ChatImportProgress) => callback(data)
      ipcRenderer.on(IPC_CHANNELS.EVENT_CHAT_IMPORT_PROGRESS, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.EVENT_CHAT_IMPORT_PROGRESS, handler)
    },
  },

  browserPane: {
    onGuestEvent: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, data: BrowserPaneGuestEvent) => callback(data)
      ipcRenderer.on(IPC_CHANNELS.EVENT_BROWSER_PANE_GUEST, handler)
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.EVENT_BROWSER_PANE_GUEST, handler)
      }
    },
  },

  skills: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.SKILLS_LIST),
    read: (filePath) => ipcRenderer.invoke(IPC_CHANNELS.SKILLS_READ, filePath),
  },
  piCommands: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.COMMANDS_LIST),
  },
  mcpServers: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.MCP_SERVERS_LIST),
  },
  ompUsage: {
    get: (options?: { refresh?: boolean }) => ipcRenderer.invoke(IPC_CHANNELS.OMP_USAGE_GET, options?.refresh === true),
  },
  tags: {
    get: (sessionId) => ipcRenderer.invoke(IPC_CHANNELS.TAG_GET, sessionId),
    set: (sessionId, tags) => ipcRenderer.invoke(IPC_CHANNELS.TAG_SET, sessionId, tags),
    add: (sessionId, tag) => ipcRenderer.invoke(IPC_CHANNELS.TAG_ADD, sessionId, tag),
    remove: (sessionId, tag) => ipcRenderer.invoke(IPC_CHANNELS.TAG_REMOVE, sessionId, tag),
    getAll: () => ipcRenderer.invoke(IPC_CHANNELS.TAG_GET_ALL),
    getAllUsed: () => ipcRenderer.invoke(IPC_CHANNELS.TAG_GET_ALL_USED),
    autoGetAll: () => ipcRenderer.invoke(IPC_CHANNELS.TAG_AUTO_GET_ALL),
    autoEnsure: (sessions) => ipcRenderer.invoke(IPC_CHANNELS.TAG_AUTO_ENSURE, sessions),
    autoRemove: (sessionId) => ipcRenderer.invoke(IPC_CHANNELS.TAG_AUTO_REMOVE, sessionId),
  },

  git: {
    status: () => ipcRenderer.invoke(IPC_CHANNELS.GIT_CONVEYOR_STATUS),
    generateCommitMessage: (request) => ipcRenderer.invoke(IPC_CHANNELS.GIT_COMMIT_MESSAGE_GENERATE, request),
    localBranches: () => ipcRenderer.invoke(IPC_CHANNELS.GIT_LOCAL_BRANCHES),
    switchBranch: (workspaceId, branch) => ipcRenderer.invoke(IPC_CHANNELS.GIT_SWITCH_BRANCH, workspaceId, branch),
    createBranch: (workspaceId, name) => ipcRenderer.invoke(IPC_CHANNELS.GIT_CREATE_BRANCH, workspaceId, name),
    commit: (options) => ipcRenderer.invoke(IPC_CHANNELS.GIT_CONVEYOR_COMMIT, options),
    push: () => ipcRenderer.invoke(IPC_CHANNELS.GIT_CONVEYOR_PUSH),
    createPullRequest: (options) => ipcRenderer.invoke(IPC_CHANNELS.GIT_CONVEYOR_CREATE_PR, options),
  },

  notes: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.NOTES_LIST),
    create: (input) => ipcRenderer.invoke(IPC_CHANNELS.NOTES_CREATE, input),
    update: (id, patch) => ipcRenderer.invoke(IPC_CHANNELS.NOTES_UPDATE, id, patch),
    remove: (id) => ipcRenderer.invoke(IPC_CHANNELS.NOTES_REMOVE, id),
  },

  checkpoints: {
    list: (scope) => ipcRenderer.invoke(IPC_CHANNELS.CHECKPOINT_LIST, scope),
    setEnabled: (scope, enabled) => ipcRenderer.invoke(IPC_CHANNELS.CHECKPOINT_ENABLE, scope, enabled),
    preview: (scope, id, path) => ipcRenderer.invoke(IPC_CHANNELS.CHECKPOINT_PREVIEW, scope, id, path),
    restore: (scope, id, paths) => ipcRenderer.invoke(IPC_CHANNELS.CHECKPOINT_RESTORE, scope, id, paths),
  },

  files: {
    listDir: (relativeDir) => ipcRenderer.invoke(IPC_CHANNELS.FILE_LIST_DIR, relativeDir),
    search: (query) => ipcRenderer.invoke(IPC_CHANNELS.FILE_SEARCH, query),
    searchContent: (query) => ipcRenderer.invoke(IPC_CHANNELS.FILE_SEARCH_CONTENT, query),
    read: (path) => ipcRenderer.invoke(IPC_CHANNELS.FILE_READ, path),
    readAttachment: (path) => ipcRenderer.invoke(IPC_CHANNELS.FILE_READ_ATTACHMENT, path),
    stageDroppedAttachment: (name, dataBase64) => ipcRenderer.invoke(IPC_CHANNELS.FILE_STAGE_DROPPED_ATTACHMENT, name, dataBase64),
    settleAttachment: (id, action) => ipcRenderer.invoke(IPC_CHANNELS.FILE_SETTLE_ATTACHMENT, id, action),
    attachmentStorage: () => ipcRenderer.invoke(IPC_CHANNELS.FILE_ATTACHMENT_STORAGE),
    cleanAttachmentStorage: () => ipcRenderer.invoke(IPC_CHANNELS.FILE_CLEAN_ATTACHMENT_STORAGE),
    write: (path, content) => ipcRenderer.invoke(IPC_CHANNELS.FILE_WRITE, path, content),
    getDiff: (filePath) => ipcRenderer.invoke(IPC_CHANNELS.FILE_DIFF, filePath),
    getStagedDiff: (filePath) => ipcRenderer.invoke(IPC_CHANNELS.FILE_STAGED_DIFF, filePath),
    discardDiff: (workspaceId, patches) => ipcRenderer.invoke(IPC_CHANNELS.FILE_DISCARD_DIFF, workspaceId, patches),
    setWatchDemand: (demanded) => ipcRenderer.invoke(IPC_CHANNELS.FILE_WATCH_DEMAND, demanded),
    getGitStatus: () => ipcRenderer.invoke(IPC_CHANNELS.GIT_STATUS),
    getGitBranch: () => ipcRenderer.invoke(IPC_CHANNELS.GIT_BRANCH),
    getGitPrefix: () => ipcRenderer.invoke(IPC_CHANNELS.GIT_PREFIX),
  },

  system: {
    openDialog: (options) => sshHost ? pickRemotePath(options?.title, !options?.mode || options.mode === 'directory') : ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_OPEN_DIALOG, options),
    openAttachmentDialog: async (options) => {
      if (!sshHost) return ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_OPEN_ATTACHMENT_DIALOG, options)
      const path = await pickRemotePath(options?.title, false)
      return path ? [path] : []
    },
    getPath: (name) => ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_GET_PATH, name),
    getPathForFile: (file) => sshHost ? '' : webUtils.getPathForFile(file),
    pathKind: (path) => ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_PATH_KIND, path),
    // Sandboxed preload still has a process polyfill with platform.
    platform: process.platform,
    openExternal: (url) => ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_OPEN_EXTERNAL, url),
    getVersion: () => ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_GET_VERSION),
    openPath: (request) => ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_OPEN_PATH, request),
  },

  editors: {
    detect: (force) => ipcRenderer.invoke(IPC_CHANNELS.EDITORS_DETECT, force),
  },

  activity: {
    getStats: () => ipcRenderer.invoke(IPC_CHANNELS.ACTIVITY_GET_STATS),
  },

  workflows: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.WORKFLOW_LIST),
    getRun: (workspaceId, runId) => ipcRenderer.invoke(IPC_CHANNELS.WORKFLOW_GET_RUN, workspaceId, runId),
    control: (workspaceId, runId, action) => ipcRenderer.invoke(IPC_CHANNELS.WORKFLOW_CONTROL, workspaceId, runId, action),
    setPersistAgentSessions: (enabled) => ipcRenderer.invoke(IPC_CHANNELS.WORKFLOW_SET_PERSISTENCE, enabled),
  },

  splitPanes: Object.fromEntries(SPLIT_PANE_SLOTS.map((slot) => [slot, splitPaneApi(slot)])) as Record<SplitPaneSlot, QuickChatApi>,

  subagents: {
    monitor: (runtimeId, refresh) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_MONITOR_READ, runtimeId, refresh),
    changeRole: (runtimeId, change) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_MONITOR_CHANGE, runtimeId, change),
    roleDefaults: () => ipcRenderer.invoke(IPC_CHANNELS.AGENT_ROLE_DEFAULTS),
    roleModels: () => ipcRenderer.invoke(IPC_CHANNELS.AGENT_ROLE_MODELS),
    list: (runtimeId) => ipcRenderer.invoke(IPC_CHANNELS.SUBAGENT_LIST, runtimeId),
    getTranscript: (runtimeId, ref, cursor) => ipcRenderer.invoke(IPC_CHANNELS.SUBAGENT_GET_TRANSCRIPT, runtimeId, ref, cursor),
  },

  diagnostics: {
    get: () => ipcRenderer.invoke(IPC_CHANNELS.DIAGNOSTICS_GET),
    exportLogs: () => ipcRenderer.invoke(IPC_CHANNELS.DIAGNOSTICS_EXPORT_LOGS),
  },

  rendererErrors: {
    report: (record) => ipcRenderer.invoke(IPC_CHANNELS.RENDERER_ERROR_REPORT, record),
  },

  gitCheck: {
    get: () => ipcRenderer.invoke(IPC_CHANNELS.GIT_AVAILABILITY_GET),
    recheck: () => ipcRenderer.invoke(IPC_CHANNELS.GIT_AVAILABILITY_RECHECK),
  },

  updates: {
    check: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_CHECK),
  },

  terminal: {
    start: (workspaceId, options) => ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_START, workspaceId, options),
    input: (workspaceId, data, slot) => ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_INPUT, workspaceId, data, slot),
    resize: (workspaceId, cols, rows, slot) => ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_RESIZE, workspaceId, { cols, rows }, slot),
    stop: (workspaceId, slot) => ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_STOP, workspaceId, slot),
    onData: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, data: TerminalDataEvent) => callback(data)
      ipcRenderer.on(IPC_CHANNELS.EVENT_TERMINAL_DATA, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.EVENT_TERMINAL_DATA, handler)
    },
    onExit: (callback) => {
      const handler = (_event: Electron.IpcRendererEvent, data: TerminalExitEvent) => callback(data)
      ipcRenderer.on(IPC_CHANNELS.EVENT_TERMINAL_EXIT, handler)
      return () => ipcRenderer.removeListener(IPC_CHANNELS.EVENT_TERMINAL_EXIT, handler)
    },
  },

  ui: {
    respondSelect: (id, value) => ipcRenderer.invoke(IPC_CHANNELS.UI_SELECT_RESPONSE, id, value),
    respondConfirm: (id, confirmed) => ipcRenderer.invoke(IPC_CHANNELS.UI_CONFIRM_RESPONSE, id, confirmed),
    respondInput: (id, value) => ipcRenderer.invoke(IPC_CHANNELS.UI_INPUT_RESPONSE, id, value),
    respondEditor: (id, value) => ipcRenderer.invoke(IPC_CHANNELS.UI_EDITOR_RESPONSE, id, value),
    respondCancel: (id) => ipcRenderer.invoke(IPC_CHANNELS.UI_CANCEL_RESPONSE, id),
    flushPendingPrompts: (workspaceId) => ipcRenderer.invoke(IPC_CHANNELS.UI_PENDING_FLUSH, workspaceId),
    getPendingPrompts: () => ipcRenderer.invoke(IPC_CHANNELS.UI_PENDING_GET),
    setEditorDirty: (dirty, fileName) =>
      ipcRenderer.send(
        IPC_CHANNELS.UI_EDITOR_DIRTY_SET,
        dirty === true,
        typeof fileName === 'string' ? fileName : null
      ),
  },

  onEvent: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, data: PiRpcEvent) => callback(data)
    ipcRenderer.on(IPC_CHANNELS.EVENT_PI, handler)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.EVENT_PI, handler)
    }
  },

  onPendingPrompts: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, data: PendingPromptCounts) => callback(data)
    ipcRenderer.on(IPC_CHANNELS.EVENT_PENDING_PROMPTS, handler)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.EVENT_PENDING_PROMPTS, handler)
    }
  },

  onWorkspaceActivity: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, data: WorkspaceActivityMap) => callback(data)
    ipcRenderer.on(IPC_CHANNELS.EVENT_WORKSPACE_ACTIVITY, handler)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.EVENT_WORKSPACE_ACTIVITY, handler)
    }
  },

  onUnreadSessions: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, data: UnreadSessionsMap) => callback(data)
    ipcRenderer.on(IPC_CHANNELS.EVENT_UNREAD_SESSIONS, handler)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.EVENT_UNREAD_SESSIONS, handler)
    }
  },

  onKeepAwakeStatus: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, status: KeepAwakeStatus) => callback(status)
    ipcRenderer.on(IPC_CHANNELS.EVENT_KEEP_AWAKE_STATUS, handler)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.EVENT_KEEP_AWAKE_STATUS, handler)
    }
  },

  onSessionRuntime: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, data: SessionRuntimeInfo) => callback(data)
    ipcRenderer.on(IPC_CHANNELS.EVENT_SESSION_RUNTIME, handler)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.EVENT_SESSION_RUNTIME, handler)
    }
  },

  onRuntimeState: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, data: { runtimeId: string }) => callback(data)
    ipcRenderer.on(IPC_CHANNELS.EVENT_RUNTIME_STATE_CHANGED, handler)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.EVENT_RUNTIME_STATE_CHANGED, handler)
    }
  },

  onActivateWorkspace: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, data: WorkspaceActivationIntent) => callback(data)
    ipcRenderer.on(IPC_CHANNELS.EVENT_ACTIVATE_WORKSPACE, handler)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.EVENT_ACTIVATE_WORKSPACE, handler)
    }
  },

  onFileChange: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, data: FileChangeEvent) => callback(data)
    ipcRenderer.on(IPC_CHANNELS.EVENT_FILE_CHANGE, handler)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.EVENT_FILE_CHANGE, handler)
    }
  },

  onMenuAction: (callback) => {
    const handlers: Array<() => void> = []
    const actions = ['menu:new-session', 'menu:close-session', 'menu:new-workspace', 'menu:open-project', 'menu:settings']

    for (const action of actions) {
      const handler = () => callback(action)
      ipcRenderer.on(action, handler)
      handlers.push(() => ipcRenderer.removeListener(action, handler))
    }
    settingsMenuSubscribed = true
    if (pendingSettingsMenu) {
      pendingSettingsMenu = false
      callback('menu:settings')
    }

    return () => {
      settingsMenuSubscribed = false
      for (const cleanup of handlers) cleanup()
    }
  },
}

// ─── Expose to Renderer ──────────────────────────────────────────────────────

contextBridge.exposeInMainWorld('piDesktop', api)

// Re-export the type for renderer usage
export type { PiDesktopAPI }
