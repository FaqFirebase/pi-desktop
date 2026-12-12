import { BrowserWindow, dialog, ipcMain } from 'electron'
import { randomUUID } from 'node:crypto'
import { SSH_ARGUMENT, SSH_CONNECT, SSH_DISCONNECTED, isSshTarget, type SshTarget } from '../shared/ssh'
import { IPC_CHANNELS } from '../shared/ipc-contracts'
import { t } from '../shared/i18n'
import { createEditorGuard } from './editor-guard'
import { assertTrustedSender } from './ipc/validation'
import { SshClient } from './ssh-client'
import { remoteCalls } from './ssh-wire'

export function registerSshWindows(getMain: () => BrowserWindow | null, preload: string, renderer: string): void {
  ipcMain.handle(SSH_CONNECT, async (event, target: unknown) => {
    assertTrustedSender(event)
    if (event.sender !== getMain()?.webContents || event.senderFrame !== event.sender.mainFrame || !isSshTarget(target)) {
      throw new Error('Invalid SSH connection request')
    }
    await openRemoteWindow(target, preload, renderer)
  })
}

async function openRemoteWindow(target: SshTarget, preload: string, renderer: string): Promise<void> {
  const title = `SSH · ${target.host} — Pi Desktop`
  const win = new BrowserWindow({
    title, width: 1240, height: 840, show: false,
    webPreferences: {
      preload, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false,
      partition: `ssh-${randomUUID()}`, additionalArguments: [SSH_ARGUMENT + target.host],
    },
  })
  win.setMenu(null)
  win.on('page-title-updated', event => event.preventDefault())
  const contents = win.webContents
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
  contents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  contents.session.setPermissionCheckHandler(() => false)
  contents.session.on('will-download', event => event.preventDefault())
  const guard = createEditorGuard()
  win.on('close', event => {
    if (!guard.needsPrompt()) return
    const answer = dialog.showMessageBoxSync(win, {
      type: 'warning', title: t('editorGuard.title'), message: guard.promptMessage(),
      buttons: [t('editorGuard.discardButton'), t('editorGuard.keepEditing')], defaultId: 1, cancelId: 1,
    })
    if (answer !== 0) event.preventDefault()
    else guard.confirmDiscard()
  })
  contents.ipc.on(IPC_CHANNELS.UI_EDITOR_DIRTY_SET, (event, dirty, file) => {
    if (event.senderFrame === contents.mainFrame) guard.setDirty(dirty === true, typeof file === 'string' ? file : null)
  })

  // WebContents-scoped handlers win over ipcMain. The local sender guard deliberately
  // excludes this window: a missing remote method can never execute on the desktop.
  let disconnected = false
  const client = new SshClient(target, (channel, data) => {
    if (!contents.isDestroyed()) contents.send(channel, data)
  }, () => {
    disconnected = true
    if (!contents.isDestroyed()) {
      win.setTitle(`${title} — ${t('ssh.disconnected')}`)
      contents.send(SSH_DISCONNECTED)
    }
  })
  win.once('closed', () => client.close())
  for (const channel of remoteCalls) {
    contents.ipc.handle(channel, (event, ...args) => {
      assertTrustedSender(event)
      if (event.senderFrame !== contents.mainFrame) throw new Error('Unauthorized SSH sender')
      return client.call(channel, args)
    })
  }
  try {
    await client.start(target.folder)
    win.on('focus', () => { void client.call('focus', [true]).catch(() => client.close()) })
    win.on('blur', () => { void client.call('focus', [false]).catch(() => client.close()) })
    await win.loadURL(renderer)
    if (disconnected) throw new Error('SSH disconnected during startup')
    win.show()
  } catch (error) {
    client.close()
    if (!win.isDestroyed()) win.destroy()
    throw error
  }
}
