import { ipcMain } from 'electron'
import { IPC_CHANNELS, isRuntimeBusy, type AppSettings, type PiStartOptions } from '../../shared/ipc-contracts'
import { runtimeNeedsPermissionRestart } from '../../shared/permission-mode'
import { access } from 'fs/promises'
import { homedir } from 'os'
import { isString, isObject } from './validation'
import { validateStartOptions, applyDefaultArgs, applyModelDefaults, applyResumePreference, applyPermissionModeToStartOptions } from './pi-start-options'
import { loadAppSettings } from './settings'
import type { IpcContext } from './context'
import { detectPiInstallations, getConfiguredEngineKind } from '../pi-rpc-manager'
import { t } from '../../shared/i18n'
import { sendContinue } from '../continue-turn-command'

function restartStartOptions(cwd: string, options: PiStartOptions, settings: AppSettings): PiStartOptions {
  return applyPermissionModeToStartOptions(
    applyResumePreference(applyDefaultArgs(applyModelDefaults({ cwd, ...options }, settings), settings), settings),
    settings
  )
}

export function registerPiHandlers(ctx: IpcContext): void {
  const { workspaceManager, getActivePi } = ctx

  // ─── Pi Process Lifecycle ───────────────────────────────────────────────

  ipcMain.handle(IPC_CHANNELS.PI_START, async (_event, options?: unknown) => {
    const opts = validateStartOptions(options)
    const settings = await loadAppSettings(workspaceManager)
    const activeWs = workspaceManager.getActiveWorkspace()
    if (!activeWs) throw new Error(t('errors.workspace.noneActive'))

    // Validate cwd exists; fall back to home directory if not
    let cwd = activeWs.path
    try {
      await access(cwd)
    } catch {
      cwd = homedir()
    }

    await workspaceManager.startPiForWorkspace(
      activeWs.id,
      applyPermissionModeToStartOptions(
        applyResumePreference(applyDefaultArgs(applyModelDefaults({ ...opts, cwd }, settings), settings), settings),
        settings
      )
    )
    const pi = workspaceManager.getPiManager(activeWs.id)
    if (!pi) throw new Error(t('errors.pi.failedToCreateManager'))

    return pi.getStatus()
  })

  ipcMain.handle(IPC_CHANNELS.PI_STOP, async () => {
    const activeWs = workspaceManager.getActiveWorkspace()
    if (activeWs) {
      workspaceManager.stopPiForWorkspace(activeWs.id)
    }
    return { status: 'stopped', pid: null, error: null }
  })

  ipcMain.handle(IPC_CHANNELS.PI_RESTART, async (_event, options?: unknown) => {
    const opts = validateStartOptions(options)
    const settings = await loadAppSettings(workspaceManager)
    const activeWs = workspaceManager.getActiveWorkspace()
    if (!activeWs) throw new Error(t('errors.workspace.noneActive'))

    const pi = workspaceManager.getPiManager(activeWs.id)
    if (!pi) throw new Error(t('errors.pi.noManagerForWorkspace'))

    // Restart the runtime, not just its process: the runtime owns the session
    // binding, and restartSessionRuntime re-applies it. Starting the manager
    // directly would drop it — `--continue` picks whatever file on disk is
    // newest (possibly another live runtime's), and without the resume setting
    // Pi opens a blank session, either way leaving the tab lying about which
    // session it shows.
    const runtimeId = workspaceManager.runtimeIdFor(pi)
    const runtime = runtimeId ? workspaceManager.getSessionRuntime(runtimeId) : null
    const startOptions = restartStartOptions(activeWs.path, opts, settings)
    if (runtime) {
      await workspaceManager.restartSessionRuntime(runtime.runtimeId, startOptions)
      // The full status, engine included: the renderer reads a missing engine as Pi
      return pi.getStatus()
    }

    pi.stop()
    return pi.start(startOptions)
  })

  // A process keeps the tool list it was spawned with, so a changed permission
  // mode reaches a session only through a restart. A session in the middle of a
  // turn is left alone: restarting it would cut the answer off. The renderer
  // tells the user to restart those once they finish.
  ipcMain.handle(IPC_CHANNELS.PI_APPLY_PERMISSION_MODE, async (): Promise<string[]> => {
    const settings = await loadAppSettings(workspaceManager)
    const workspaces = workspaceManager.getWorkspaces()
    const idleStale = workspaceManager
      .getSessionRuntimes()
      .filter((runtime) => runtimeNeedsPermissionRestart(runtime, settings.permissionMode) && !isRuntimeBusy(runtime.activity))
    await Promise.all(idleStale.map((runtime) => {
      const workspace = workspaces.find((item) => item.id === runtime.workspaceId)
      if (!workspace) throw new Error(t('errors.workspace.notFound', { workspaceId: runtime.workspaceId }))
      return workspaceManager.restartSessionRuntime(runtime.runtimeId, restartStartOptions(workspace.path, {}, settings))
    }))
    return idleStale.map((runtime) => runtime.runtimeId)
  })

  ipcMain.handle(IPC_CHANNELS.PI_STATUS, async () => {
    const pi = workspaceManager.getActivePiManager()
    // No manager yet is the normal state at launch. Report the engine that
    // would start anyway, or the status bar names Pi until something runs.
    if (!pi) return { status: 'stopped', pid: null, error: null, engine: getConfiguredEngineKind() }
    return pi.getStatus()
  })

  // `{ force: true }` is what the Rescan button must send: without it the
  // handler may answer from a cache up to 30 s old and an engine installed
  // moments ago never appears.
  ipcMain.handle(IPC_CHANNELS.PI_DETECT_INSTALLATIONS, async (_event, options?: unknown) => ({
    installations: detectPiInstallations(isObject(options) && options.force === true),
  }))

  // ─── Pi Commands ────────────────────────────────────────────────────────

  ipcMain.handle(IPC_CHANNELS.PI_PROMPT, async (_event, message: unknown, options?: unknown) => {
    if (!isString(message)) throw new Error('message must be a string')
    const cmd: Record<string, unknown> = { type: 'prompt', message }
    if (isObject(options)) {
      if (options.images) cmd.images = options.images
      if (options.streamingBehavior) cmd.streamingBehavior = options.streamingBehavior
    }
    return getActivePi().sendCommand(cmd)
  })

  ipcMain.handle(IPC_CHANNELS.PI_STEER, async (_event, message: unknown, images?: unknown) => {
    if (!isString(message)) throw new Error('message must be a string')
    const cmd: Record<string, unknown> = { type: 'steer', message }
    if (Array.isArray(images) && images.length > 0) cmd.images = images
    return getActivePi().sendCommand(cmd)
  })

  ipcMain.handle(IPC_CHANNELS.PI_FOLLOW_UP, async (_event, message: unknown) => {
    if (!isString(message)) throw new Error('message must be a string')
    return getActivePi().sendCommand({ type: 'follow_up', message })
  })

  ipcMain.handle(IPC_CHANNELS.PI_ABORT, async () => {
    return getActivePi().sendCommand({ type: 'abort' })
  })

  ipcMain.handle(IPC_CHANNELS.PI_CONTINUE, async () => sendContinue(getActivePi()))

  ipcMain.handle(IPC_CHANNELS.PI_BASH, async (_event, command: unknown) => {
    if (!isString(command)) throw new Error('command must be a string')
    return getActivePi().sendCommand({ type: 'bash', command })
  })

  ipcMain.handle(IPC_CHANNELS.PI_ABORT_BASH, async () => {
    return getActivePi().sendCommand({ type: 'abort_bash' })
  })
}
