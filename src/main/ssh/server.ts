import { basename, isAbsolute, join } from 'node:path'
import { homedir } from 'node:os'
import { realpath, stat } from 'node:fs/promises'
import { Console } from 'node:console'
import type { BrowserWindow } from 'electron'
import { configureGuiDataDir, getGuiDataDir } from '../app-data-paths'
import { configureSessionClaims, SESSION_CLAIMS_DIR_NAME } from '../session-claims'
import { WorkspaceManager } from '../workspace-manager'
import { registerIpcHandlers, loadAppSettings, type IpcRegistration } from '../ipc-handlers'
import { applyOmpLaunchArgs } from '../ipc/settings'
import { setPiExecutableOverride } from '../pi-rpc-manager'
import { setRoleDefaults } from '../agent-roles'
import { applyLanguageSetting } from '../i18n'
import { isHeartbeat, readFrames, SSH_SILENCE_TIMEOUT_MS, watchSilence } from '../ssh-wire'
import { app, invoke, peer, sendToClient, setFocused, stopOnClientBacklog } from './host'
import { createSshDispatcher } from './dispatch'

// stdout belongs exclusively to the protocol, including during agent startup.
globalThis.console = new Console(process.stderr)
process.umask(0o077)
configureGuiDataDir(process.env.PI_DESKTOP_USER_DATA_DIR || join(homedir(), '.config', 'pi-desktop-ssh'))
configureSessionClaims(join(getGuiDataDir(), SESSION_CLAIMS_DIR_NAME))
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

async function stop(): Promise<void> {
  if (closing) return
  closing = true
  app.emit('will-quit')
  registration?.terminals.stopAll()
  await manager.stopAll()
  process.exit(0)
}
const dispatch = createSshDispatcher({ start, setFocused, invoke, reply: frame => { if (!closing) sendToClient(frame) } })
for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.once(signal, () => void stop())
process.stdout.once('error', () => void stop())
stopOnClientBacklog(() => void stop())
// cleanup still runs: terminals and agents must not outlive the helper
process.on('uncaughtException', error => {
  console.error(error)
  void stop()
})
const frameReceived = watchSilence(SSH_SILENCE_TIMEOUT_MS, () => void stop())
void readFrames(process.stdin, frame => {
  frameReceived()
  if (!isHeartbeat(frame)) void dispatch(frame).catch(stop)
}).then(stop, stop)
