/** Node-only host for the main-process handlers. Bundled in place of Electron in the SSH helper only. */
import { EventEmitter } from 'node:events'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { RENDERER_INDEX_URL } from '../renderer-origin'
import { frameSender, remoteEvents } from '../ssh-wire'
import { getGuiDataDir } from '../app-data-paths'

const home = homedir()
const appData = process.env.XDG_CONFIG_HOME || join(home, '.config')
export const app = Object.assign(new EventEmitter(), {
  isPackaged: false,
  getAppPath: () => __dirname,
  getVersion: () => JSON.parse(readFileSync(join(__dirname, 'package.json'), 'utf8')).version,
  getPreferredSystemLanguages: () => [Intl.DateTimeFormat().resolvedOptions().locale],
  getPath(name: string) {
    const paths: Record<string, string> = { home, appData, userData: getGuiDataDir(), temp: tmpdir(), desktop: join(home, 'Desktop'), documents: join(home, 'Documents') }
    if (!Object.hasOwn(paths, name)) throw new Error('Unknown system path')
    return paths[name]
  },
})

let onClientBacklog = () => {}
/** The helper stops when the client no longer reads its output. */
export function stopOnClientBacklog(stop: () => void): void {
  onClientBacklog = stop
}
export const sendToClient = frameSender(process.stdout, () => onClientBacklog())

// One authenticated stdio connection represents exactly one window. Sender identity is
// assigned here, never deserialized from a request. Handler argument checks still run.
const mainFrame = { url: RENDERER_INDEX_URL }
const webContents = {
  mainFrame,
  send(channel: string, data: unknown) {
    if (remoteEvents.has(channel)) sendToClient({ event: channel, data })
  },
}
// The window methods activation calls are no-ops: there is no server-side window, and the
// client window is already visible. The activation broadcast is what reaches the remote renderer.
export const peer = {
  webContents,
  isDestroyed: () => process.stdout.destroyed,
  isFocused: () => focused,
  isMinimized: () => false,
  restore: () => {},
  show: () => {},
  focus: () => {},
}
let focused = false
export function setFocused(value: boolean): void {
  focused = value
  if (value) app.emit('browser-window-focus', undefined, peer)
}
const sender = { sender: webContents, senderFrame: mainFrame }
type Handler = (event: typeof sender, ...args: unknown[]) => unknown
const handlers = new Map<string, Handler>()
export const ipcMain = {
  handle(channel: string, handler: Handler) {
    if (handlers.has(channel)) throw new Error(`Duplicate remote channel: ${channel}`)
    handlers.set(channel, handler)
  },
}
export function invoke(channel: string, args: unknown[]): unknown {
  const handler = handlers.get(channel)
  if (!handler) throw new Error(`Unsupported remote channel: ${channel}`)
  return handler(sender, ...args)
}

// A headless server has no OS desktop. Never forward native actions to the client.
export function unavailable(): never { throw new Error('This desktop action is unavailable over SSH') }
export class BrowserWindow {
  constructor() { unavailable() }
  static fromWebContents() { return null }
}
export const Notification = { isSupported: () => false }
export const globalShortcut = { register: () => false, unregister: unavailable }
export const dialog = { showOpenDialog: unavailable, showSaveDialog: unavailable, showMessageBox: unavailable }
export const shell = { openExternal: unavailable, openPath: unavailable, showItemInFolder: unavailable, trashItem: unavailable }
export const powerSaveBlocker = { start: unavailable, stop: unavailable, isStarted: () => false }
export const screen = { getPrimaryDisplay: unavailable }
export const Menu = { buildFromTemplate: unavailable }
export const nativeImage = { createFromPath: unavailable }
export const Tray = unavailable
