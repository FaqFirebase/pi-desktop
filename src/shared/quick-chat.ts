import type { AppSettings, AttachmentReadResult, AttachmentStorage, FileSearchResult, I18nEnvironment, ModelInfo, PermissionMode, PiExtensionUiRequest, PiResponseEvent, PiRpcEvent, PromptImage, RendererErrorRecord, SessionListItem, SessionRuntimeInfo, StagedAttachmentResult, StreamingTextSnapshot, UserThemeRecord, VoiceStatus, Workspace } from './ipc-contracts'

export const QUICK_CHAT_CHANNELS = {
  context: 'quick-chat:context', select: 'quick-chat:select', snapshot: 'quick-chat:snapshot',
  submit: 'quick-chat:submit', respond: 'quick-chat:respond', hide: 'quick-chat:hide',
  openInMain: 'quick-chat:open-in-main', update: 'quick-chat:update',
  createSession: 'quick-chat:create-session', newDraft: 'quick-chat:new-draft',
  pickWorkspace: 'quick-chat:pick-workspace', stop: 'quick-chat:stop',
  listModels: 'quick-chat:list-models', setRuntimeModel: 'quick-chat:set-runtime-model',
  setRuntimeThinking: 'quick-chat:set-runtime-thinking', setRuntimeFastMode: 'quick-chat:set-runtime-fast-mode',
  searchFiles: 'quick-chat:search-files', listCommands: 'quick-chat:list-commands',
  voiceStatus: 'quick-chat:voice-status', voiceTranscribe: 'quick-chat:voice-transcribe',
  openSettings: 'quick-chat:open-settings',
  pickAttachment: 'quick-chat:pick-attachment',
  stageDroppedAttachment: 'quick-chat:stage-dropped-attachment',
  settleAttachment: 'quick-chat:settle-attachment',
  attachmentStorage: 'quick-chat:attachment-storage',
  cleanAttachmentStorage: 'quick-chat:clean-attachment-storage',
  // Same intake as IPC_CHANNELS.RENDERER_ERROR_REPORT. A separate name keeps
  // this sandboxed preload free of ipc-contracts: a module both preloads
  // import becomes a shared chunk, which a sandboxed preload cannot load.
  rendererError: 'quick-chat:renderer-error',
} as const
export interface QuickChatBinding {
  version: number
  runtime: SessionRuntimeInfo
}
export type QuickChatTarget = { runtimeId: string } | { workspaceId: string; sessionPath: string }
export type QuickChatQueryTarget = { kind: 'runtime'; version: number } | { kind: 'draft'; workspaceId: string }
export interface QuickChatContext {
  binding: QuickChatBinding | null
  runtimes: SessionRuntimeInfo[]
  sessions: SessionListItem[]
  workspaces: Workspace[]
  defaultWorkspaceId: string | null
  runtimeUpdatedAt: Record<string, number>
  settings: AppSettings
  i18nEnvironment: I18nEnvironment
  themes: UserThemeRecord[]
}
export interface QuickChatSnapshot {
  binding: QuickChatBinding
  messages: unknown[]
  streaming: StreamingTextSnapshot | null
  request: PiExtensionUiRequest | null
  /** The model the bound runtime actually runs, from the engine's get_state. */
  model: ModelInfo | null
  /** The thinking level the bound runtime actually uses, from get_state. */
  thinkingLevel: string | null
  /** OMP fast-mode state; null under Pi or while runtime state is unconfirmed. */
  fastModeEnabled: boolean | null
  fastModeActive: boolean | null
  /**
   * The permission mode the runtime started with, recorded at its last start.
   * Null when the runtime never started through the app's startup path (so a
   * fresh global setting is never presented as the runtime's own mode).
   */
  permissionMode: PermissionMode | null
}
export type QuickChatUpdate =
  | { type: 'binding'; binding: QuickChatBinding | null }
  | { type: 'event'; version: number; runtimeId: string; event: PiRpcEvent }
  | { type: 'approval'; version: number; request: PiExtensionUiRequest | null }
  | { type: 'settings'; settings: AppSettings }
  | { type: 'themes'; themes: UserThemeRecord[] }
  | { type: 'runtimes'; runtimes: SessionRuntimeInfo[]; updatedAt: Record<string, number> }
  | { type: 'runtime-state'; runtimeId: string }
  | { type: 'visibility'; visible: boolean }
export interface QuickChatAttachmentBatch {
  attachments: Array<AttachmentReadResult & { path: string }>
  errors: string[]
}
export interface QuickChatApi {
  getContext(): Promise<QuickChatContext>
  selectTarget(target: QuickChatTarget): Promise<QuickChatBinding>
  createSession(workspaceId: string): Promise<QuickChatBinding>
  newDraft(): Promise<void>
  /** Over SSH the window picks the remote path itself and sends it for validation, since a headless server cannot show a dialog. */
  pickWorkspace(path?: string): Promise<Workspace | null>
  stop(version: number): Promise<void>
  /** Null when the binding changed before the read finished. */
  getSnapshot(version: number): Promise<QuickChatSnapshot | null>
  submitText(input: {
    version: number
    text: string
    mode: 'prompt' | 'steer'
    /** Draft-selected model, applied to the runtime right after it starts. */
    model?: { provider: string; modelId: string }
    /** Draft-selected thinking level, applied right after the runtime starts. */
    thinkingLevel?: string
    images?: PromptImage[]
  }): Promise<PiResponseEvent | null>
  respond(input: { version: number; id: string; response: Record<string, unknown> }): Promise<void>
  hide(): Promise<void>
  pickAttachment(): Promise<QuickChatAttachmentBatch>
  stageDroppedAttachment?(input: { name: string; dataBase64: string }): Promise<StagedAttachmentResult>
  settleAttachment?(id: string, action: 'keep' | 'discard'): Promise<void>
  attachmentStorage?(): Promise<AttachmentStorage>
  cleanAttachmentStorage?(): Promise<AttachmentStorage>
  getPathForFile?(file: File): string
  openInMain(): Promise<void>
  /** Resolve catalogs only in the popup's explicit runtime or selected workspace. */
  listModels(target: QuickChatQueryTarget): Promise<ModelInfo[]>
  searchFiles(input: { target: QuickChatQueryTarget; query: string }): Promise<FileSearchResult[]>
  listCommands(target: QuickChatQueryTarget): Promise<unknown[]>
  voiceStatus(): Promise<VoiceStatus>
  /** Same as the main window's voice.transcribe. */
  voiceTranscribe(audio: Float32Array): Promise<string>
  openSettings(): Promise<void>
  /** Switch the bound runtime's model. Refused while busy, awaiting approval, stopping, or stopped. */
  setRuntimeModel(input: { version: number; provider: string; modelId: string }): Promise<PiResponseEvent | null>
  /** Switch the bound runtime's thinking level. Refused under the same guards. */
  setRuntimeThinking(input: { version: number; level: string }): Promise<PiResponseEvent | null>
  /** Toggle fast mode on the bound OMP runtime; the engine validates model support. */
  setRuntimeFastMode(input: { version: number; enabled: boolean }): Promise<PiResponseEvent | null>
  onUpdate(callback: (update: QuickChatUpdate) => void): () => void
  /** The popup's renderer errors, to the same app-log intake as the main window's. */
  reportRendererError(record: RendererErrorRecord): Promise<void>
}

export interface QuickChatShortcutStatus {
  binding: string | null
  registered: boolean
}
