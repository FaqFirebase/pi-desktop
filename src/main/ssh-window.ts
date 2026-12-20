import { app, BrowserWindow, clipboard, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { createHash } from 'node:crypto'
import {
  SSH_ALIASES, SSH_ARGUMENT, SSH_CONNECT, SSH_DISCONNECTED, SSH_INSPECT, SSH_INSTALL,
  isSshHost, isSshTarget, type SshTarget, type SshProblem,
} from '../shared/ssh'
import { inspectSsh, installSshHelper, localSshAliases } from './ssh-setup'
import { IPC_CHANNELS } from '../shared/ipc-contracts'
import { t } from '../shared/i18n'
import { createEditorGuard } from './editor-guard'
import { assertTrustedSender } from './ipc/validation'
import { SSH_BUSY_ERROR, SshClient } from './ssh-client'
import { remoteCalls, SSH_FOCUS } from './ssh-wire'
import { watchWindowZoomKeys } from './window-zoom'
import { registerSshClipboard } from './ssh-clipboard'
import { registerSshReconnect, SshReconnectSession } from './ssh-reconnect'

export function registerSshWindows(getMain: () => BrowserWindow | null, preload: string, renderer: string): void {
  function localWindow(event: IpcMainInvokeEvent): BrowserWindow {
    assertTrustedSender(event)
    const window = getMain()
    if (!window || event.sender !== window.webContents || event.senderFrame !== event.sender.mainFrame) {
      throw new Error('Invalid SSH connection request')
    }
    return window
  }
  ipcMain.handle(SSH_ALIASES, event => {
    localWindow(event)
    return localSshAliases()
  })
  ipcMain.handle(SSH_INSPECT, (event, host: unknown) => {
    localWindow(event)
    if (!isSshHost(host)) throw new Error('Invalid SSH host')
    return inspectSsh(host, app.getAppPath())
  })
  ipcMain.handle(SSH_INSTALL, async (event, host: unknown) => {
    const window = localWindow(event)
    if (!isSshHost(host)) throw new Error('Invalid SSH host')
    const { response } = await dialog.showMessageBox(window, {
      type: 'question', message: t('ssh.installPrompt', { host }),
      detail: t('ssh.installDetail'), buttons: [t('common.cancel'), t('common.install')],
      defaultId: 0, cancelId: 0,
    })
    if (response !== 1) return 'cancelled'
    return installSshHelper(host, app.getAppPath())
  })
  ipcMain.handle(SSH_CONNECT, async (event, target: unknown): Promise<SshProblem | null> => {
    localWindow(event)
    if (!isSshTarget(target)) throw new Error('Invalid SSH connection request')
    try {
      await openRemoteWindow(target, preload, renderer)
      return null
    } catch (error) {
      return sshConnectProblem(error)
    }
  })
}

/** Busy: another window holds the server's session lock. Folder: the helper could not open the directory. */
export function sshConnectProblem(error: unknown): SshProblem {
  if (!(error instanceof Error)) return 'failed'
  if (error.message === SSH_BUSY_ERROR) return 'busy'
  if (/^(ENOENT|ENOTDIR|EACCES):|^Not a directory/.test(error.message)) return 'folder'
  return 'failed'
}

/** The window storage of one server, the same on every connection to it. */
function sshPartition(host: string): string {
  return `persist:ssh-${createHash('sha256').update(host.toLowerCase()).digest('hex').slice(0, 16)}`
}

// A server's session outlives its window, so it is hardened once, not per connection.
const hardenedSessions = new WeakSet<Electron.Session>()
function hardenSession(session: Electron.Session): void {
  if (hardenedSessions.has(session)) return
  hardenedSessions.add(session)
  session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  session.setPermissionCheckHandler(() => false)
  session.on('will-download', event => event.preventDefault())
}

async function openRemoteWindow(target: SshTarget, preload: string, renderer: string): Promise<void> {
  const title = `SSH · ${target.host} — Pi Desktop`
  const win = new BrowserWindow({
    title, width: 1240, height: 840, show: false,
    webPreferences: {
      preload, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false,
      // One window per server account at a time (the helper's lock), so a
      // partition per host keeps its tab order, closed project tabs and layout.
      partition: sshPartition(target.host), additionalArguments: [SSH_ARGUMENT + target.host],
    },
  })
  win.setMenu(null)
  win.on('page-title-updated', event => event.preventDefault())
  const contents = win.webContents
  watchWindowZoomKeys(contents)
  // SSH windows have no native menu. Keep the same project shortcuts as the local window.
  contents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.isAutoRepeat || input.isComposing || input.alt) return
    if (!(process.platform === 'darwin' ? input.meta : input.control)) return
    if (input.code !== (input.shift ? 'KeyN' : 'KeyO')) return
    event.preventDefault()
    contents.send('menu:open-project')
  })
  contents.on('will-navigate', event => event.preventDefault())
  contents.on('will-redirect', event => event.preventDefault())
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  hardenSession(contents.session)
  const guard = createEditorGuard()
  function discardPrompt(): Electron.MessageBoxOptions {
    return {
      type: 'warning', title: t('editorGuard.title'), message: guard.promptMessage(),
      buttons: [t('editorGuard.discardButton'), t('editorGuard.keepEditing')], defaultId: 1, cancelId: 1,
    }
  }
  win.on('close', event => {
    if (!guard.needsPrompt()) return
    if (dialog.showMessageBoxSync(win, discardPrompt()) !== 0) event.preventDefault()
    else guard.confirmDiscard()
  })
  contents.ipc.on(IPC_CHANNELS.UI_EDITOR_DIRTY_SET, (event, dirty, file) => {
    if (event.senderFrame === contents.mainFrame) guard.setDirty(dirty === true, typeof file === 'string' ? file : null)
  })
  registerSshClipboard(contents, () => win.isFocused(), text => clipboard.writeText(text))

  // WebContents-scoped handlers win over ipcMain. The local sender guard deliberately
  // excludes this window: a missing remote method can never execute on the desktop.
  // Reconnect swaps in a fresh client for this same pinned target and reloads the
  // renderer onto it, in this window and its partition. Requests the dead client
  // rejected are dropped, never resent to the new one.
  const spawnClient = (): SshClient => {
    const client = new SshClient(target, (channel, data) => {
      if (!contents.isDestroyed() && session.client === client && !session.disconnected) contents.send(channel, data)
    }, () => session.linkLost(client))
    return client
  }
  const session: SshReconnectSession<SshClient> = new SshReconnectSession(spawnClient(), {
    makeClient: spawnClient,
    problem: sshConnectProblem,
    allowReload: async () => {
      if (win.isDestroyed()) return false
      if (!guard.needsPrompt()) return true
      // Keep sending heartbeats while the user decides whether to reload.
      const answer = await dialog.showMessageBox(win, discardPrompt())
      return answer.response === 0 && !win.isDestroyed()
    },
    activate: async () => {
      guard.reset()
      await win.loadURL(renderer)
      await session.client.call(SSH_FOCUS, [win.isFocused()])
    },
    ready: () => { if (!win.isDestroyed()) win.setTitle(title) },
    lost: () => {
      if (win.isDestroyed() || contents.isDestroyed()) return
      win.setTitle(`${title} — ${t('ssh.disconnected')}`)
      contents.send(SSH_DISCONNECTED)
    },
  })
  win.once('closed', () => session.close())
  win.on('focus', () => {
    const link = session.client
    void link.call(SSH_FOCUS, [true]).catch(() => link.close())
  })
  win.on('blur', () => {
    const link = session.client
    void link.call(SSH_FOCUS, [false]).catch(() => link.close())
  })
  contents.ipc.handle(SSH_INSPECT, (event, host: unknown) => {
    assertTrustedSender(event)
    if (event.senderFrame !== contents.mainFrame || session.disconnected || host !== target.host) {
      throw new Error('Invalid SSH inspection request')
    }
    return inspectSsh(target.host, app.getAppPath())
  })
  registerSshReconnect(contents, session)
  for (const channel of remoteCalls) {
    contents.ipc.handle(channel, (event, ...args) => {
      assertTrustedSender(event)
      if (event.senderFrame !== contents.mainFrame) throw new Error('Unauthorized SSH sender')
      return session.client.call(channel, args)
    })
  }
  try {
    await session.client.start(target.folder)
    await win.loadURL(renderer)
    if (session.disconnected) throw new Error('SSH disconnected during startup')
    win.show()
  } catch (error) {
    session.client.close()
    if (!win.isDestroyed()) win.destroy()
    throw error
  }
}
