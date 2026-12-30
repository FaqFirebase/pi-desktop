import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { createExtensionUiRouter, wireExtensionUiIpc } from './extension-ui-ipc'
import { WorkspaceManager } from './workspace-manager'
import { IPC_CHANNELS } from '../shared/ipc-contracts'
import { createIpcContext } from './ipc/context'
import { registerPiHandlers } from './ipc/pi-handlers'
import { registerTerminalHandlers } from './ipc/terminal-handlers'
import { registerSessionHandlers } from './ipc/session-handlers'
import { registerModelHandlers } from './ipc/model-handlers'
import { registerSettingsHandlers } from './ipc/settings'
import { registerKeepAwakeHandlers } from './ipc/keep-awake-handlers'
import { registerPermissionRulesHandlers } from './ipc/permission-rules-handlers'
import { registerThemeHandlers } from './ipc/theme-handlers'
import { registerWorkspaceHandlers } from './ipc/workspace-handlers'
import { registerLinkedTaskHandlers } from './ipc/linked-task-handlers'
import { registerPackageHandlers } from './ipc/package-handlers'
import { registerSkillsMcpHandlers } from './ipc/skills-mcp-handlers'
import { registerOmpUsageHandlers } from './ipc/omp-usage-handlers'
import { registerModelsConfigHandlers } from './ipc/models-config-handlers'
import { registerCouncilHandlers } from './ipc/council-handlers'
import { registerTagHandlers } from './ipc/tag-handlers'
import { registerNotesHandlers } from './ipc/notes-handlers'
import { registerFileHandlers } from './ipc/file-handlers'
import { registerCheckpointHandlers } from './ipc/checkpoint-handlers'
import { registerGitConveyorHandlers } from './ipc/git-conveyor-handlers'
import { registerSystemHandlers } from './ipc/system-handlers'
import { registerEditorHandlers } from './ipc/editor-handlers'
import { registerUpdateHandlers } from './ipc/update-handlers'
import { registerDiagnosticsHandlers } from './ipc/diagnostics-handlers'
import { registerRendererErrorHandlers } from './ipc/renderer-error-handlers'
import { registerGitAvailabilityHandlers } from './ipc/git-availability-handlers'
import { registerVoiceHandlers } from './ipc/voice-handlers'
import { registerTypeSafeHandlers } from './ipc/typesafe-handlers'
import { registerChatImportHandlers } from './ipc/chat-import-handlers'
import { registerWorkflowHandlers } from './ipc/workflow-handlers'
import { registerSubagentHandlers } from './ipc/subagent-handlers'
import { requestWorkspaceActivation, wireWorkspaceActivity, type WindowControls } from './ipc/workspace-activity-wiring'
import { wireSessionUnread } from './ipc/session-unread-wiring'
import type { WorkspaceTerminals } from './workspace-terminals'
import type { WorkspaceActivationIntent } from '../shared/ipc-contracts'
import { createBoundChatHandlers, createQuickChatHandlers } from './ipc/quick-chat-handlers'
import { SPLIT_PANE_SLOTS, SPLIT_PANE_UPDATE, splitPaneChannels } from '../shared/split-pane'

export { loadAppSettings, saveAppSettings } from './ipc/settings'

/**
 * Registers all IPC handlers that the renderer can invoke.
 *
 * Security: every handler validates its input types before processing.
 * The preload bridge is the only path from renderer to these handlers.
 * Returns the terminal pool so the app can stop its shells on quit, and the
 * guarded workspace switch the app uses for a second launch.
 */
export interface IpcRegistration {
  terminals: WorkspaceTerminals
  requestWorkspaceActivation(intent: WorkspaceActivationIntent): void
}

export function registerIpcHandlers(
  workspaceManager: WorkspaceManager,
  windowControls: WindowControls = { getWindow: () => null, showWindow: () => {} },
  iconPath = '',
): IpcRegistration {
  const ctx = createIpcContext(workspaceManager, windowControls.getWindow)

  // Session runtime snapshots are separate from workspace activity: several
  // live Pi processes may share one project cwd.
  workspaceManager.onSessionRuntime((runtime) => {
    ctx.broadcast(IPC_CHANNELS.EVENT_SESSION_RUNTIME, runtime)
  })

  registerPiHandlers(ctx)
  registerTerminalHandlers(ctx)
  registerSessionHandlers(ctx)
  wireSessionUnread(ctx, windowControls)
  registerModelHandlers(ctx)
  registerSettingsHandlers(ctx)
  registerKeepAwakeHandlers(ctx)
  registerPermissionRulesHandlers(ctx)
  registerWorkspaceHandlers(ctx)
  registerLinkedTaskHandlers(ctx)
  registerPackageHandlers(ctx)
  registerSkillsMcpHandlers(ctx)
  registerOmpUsageHandlers(ctx)
  registerModelsConfigHandlers(ctx)
  registerCouncilHandlers(ctx)
  registerTagHandlers(ctx)
  registerNotesHandlers(ctx)
  registerFileHandlers(ctx)
  registerCheckpointHandlers(ctx)
  registerGitConveyorHandlers(ctx)
  registerSystemHandlers(ctx)
  registerEditorHandlers(ctx)
  registerUpdateHandlers()
  registerDiagnosticsHandlers(ctx)
  registerRendererErrorHandlers()
  registerGitAvailabilityHandlers(ctx)
  registerWorkflowHandlers(ctx)
  registerSubagentHandlers(ctx)
  registerVoiceHandlers(ctx)
  registerTypeSafeHandlers()
  registerChatImportHandlers(ctx)

  // ─── Extension UI Responses and Pi Event Forwarding ─────────────────────

  // Cross-workspace activity map + desktop notifications. Wired before the
  // router so it can observe the router's pending-prompt counts below.
  const workspaceActivity = wireWorkspaceActivity(ctx, windowControls, iconPath)
  const quickChat = createQuickChatHandlers(ctx, windowControls)
  // Split panes live in the main window, which already holds the active
  // session's approvals; a pane takes a runtime's approval only while main
  // shows another runtime.
  const splitPanes = SPLIT_PANE_SLOTS.map((slot) => createBoundChatHandlers(ctx, windowControls, {
    key: `split-pane:${slot}`,
    channels: splitPaneChannels(slot),
    windowAccess: { getWindow: windowControls.getWindow, hide: () => {}, onVisibility: () => {}, onFocusChange: () => {} },
    send: (update) => ctx.broadcast(SPLIT_PANE_UPDATE, { slot, update }),
    assertSender: ctx.assertMainSender,
    prefersView: () => false,
  }))
  const router = createExtensionUiRouter({
    workspace: workspaceManager,
    broadcast: ctx.broadcast,
    onPendingCounts: (counts) => workspaceActivity.handlePendingCounts(counts),
    // Panes first: they are on screen, a popup that does not ask for a runtime is hidden or behind.
    secondaryViews: [...splitPanes.map((pane) => pane.routing), quickChat.routing],
  })
  quickChat.register(router)
  for (const pane of splitPanes) pane.register(router)
  registerThemeHandlers((themes) => quickChat.updateThemes(themes))

  // Router construction, the dialog-answer channels, the pending-prompt
  // flush/get pair and the two workspace hooks all live in extension-ui-ipc.ts
  // so they can be tested without Electron.
  wireExtensionUiIpc<IpcMainInvokeEvent>({
    handle: (channel, handler) => ipcMain.handle(channel, handler),
    assertTrustedSender: ctx.assertMainSender,
    router,
    workspace: workspaceManager,
    broadcast: ctx.broadcast,
  })

  // Forward debounced file-change events from the active workspace's watcher
  // so the renderer can refresh the file tree and git status live. The
  // WorkspaceManager only watches the active workspace, so no filtering here.
  workspaceManager.onFileChange((event) => {
    ctx.broadcast(IPC_CHANNELS.EVENT_FILE_CHANGE, event)
  })

  return {
    terminals: ctx.terminalService,
    requestWorkspaceActivation: (intent) => requestWorkspaceActivation(ctx, windowControls, intent),
  }
}
