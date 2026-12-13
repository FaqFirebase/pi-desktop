import { basename, isAbsolute, join } from 'node:path'
import { homedir } from 'node:os'
import { realpath, stat } from 'node:fs/promises'
import { Console } from 'node:console'
import type { BrowserWindow } from 'electron'
import { SSH_PROTOCOL } from '../../shared/ssh'
import { IPC_CHANNELS } from '../../shared/ipc-contracts'
import { configureGuiDataDir } from '../app-data-paths'
import { WorkspaceManager } from '../workspace-manager'
import { registerIpcHandlers, loadAppSettings, type IpcRegistration } from '../ipc-handlers'
import { applyOmpLaunchArgs } from '../ipc/settings'
import { setPiExecutableOverride } from '../pi-rpc-manager'
import { setRoleDefaults } from '../agent-roles'
import { applyLanguageSetting } from '../i18n'
import { readFrames, remoteCalls, sendFrame } from '../ssh-wire'
import { app, invoke, peer, setFocused, unavailable } from './host'

// stdout belongs exclusively to the protocol, including during agent startup.
globalThis.console = new Console(process.stderr)
process.umask(0o077)
configureGuiDataDir(process.env.PI_DESKTOP_USER_DATA_DIR || join(homedir(), '.config', 'pi-desktop-ssh'))
const manager = new WorkspaceManager()
let registration: IpcRegistration | undefined
let closing = false

/** A folder opens as the active project; null keeps the projects and the active one from last time. */
async function start(folder: string | null): Promise<void> {
  const path = folder === null ? null : await openableFolder(folder)
  await manager.initialize()
  if (path) {
    const workspace = await manager.createWorkspace(basename(path) || path, path, { activate: false })
    await manager.setActiveWorkspace(workspace.id)
  }
  const settings = await loadAppSettings(manager)
  setPiExecutableOverride(settings.piExecutablePath, settings.piEngine)
  applyOmpLaunchArgs(settings.defaultArgs)
  setRoleDefaults(settings.ompModelRoles)
  applyLanguageSetting(settings.language)
  // A headless host has no window to show; activation still reaches the remote renderer through its broadcast.
  registration = registerIpcHandlers(manager, { getWindow: () => peer as unknown as BrowserWindow, showWindow: () => {} })
}

async function openableFolder(folder: string): Promise<string> {
  if (!isAbsolute(folder)) throw new Error('Expected an absolute remote directory')
  const path = await realpath(folder)
  if (!(await stat(path)).isDirectory()) throw new Error('Not a directory')
  return path
}

async function dispatch(frame: Record<string, unknown>): Promise<void> {
  const { id, method, args } = frame
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || typeof method !== 'string' || !Array.isArray(args)) throw new Error('Invalid SSH request')
  try {
    let result: unknown
    if (!registration) {
      if (id !== 1 || method !== 'init' || args[0] !== SSH_PROTOCOL || (typeof args[1] !== 'string' && args[1] !== null)) throw new Error('Incompatible SSH helper')
      await start(args[1])
      result = SSH_PROTOCOL
    } else if (method === 'focus') {
      setFocused(args[0] === true)
    } else {
      if (!remoteCalls.has(method) || method === IPC_CHANNELS.SETTINGS_OPEN_QUICK_CHAT) unavailable()
      // JSON arrays otherwise turn omitted optional arguments into explicit nulls.
      if (Array.isArray(frame.omitted)) {
        for (const i of frame.omitted) if (Number.isInteger(i) && i >= 0 && i < args.length) args[i] = undefined
      }
      result = await invoke(method, args)
    }
    if (!closing) sendFrame(process.stdout, { id, result })
  } catch (error) {
    if (!closing) sendFrame(process.stdout, { id, error: error instanceof Error ? error.message : String(error) })
  }
}

async function stop(): Promise<void> {
  if (closing) return
  closing = true
  app.emit('will-quit')
  registration?.terminals.stopAll()
  await manager.stopAll()
  process.exit(0)
}
for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.once(signal, () => void stop())
process.stdout.once('error', () => void stop())
void readFrames(process.stdin, frame => { void dispatch(frame).catch(stop) }).then(stop, stop)
