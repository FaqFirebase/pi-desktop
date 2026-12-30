import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { after, before, test } from 'node:test'
import { SSH_ALIASES, SSH_CONNECT, SSH_INSPECT, SSH_INSTALL, SSH_RECONNECT } from '../shared/ssh'
import { RENDERER_INDEX_URL } from './renderer-origin'
import { UNAUTHORIZED_IPC_SENDER_MESSAGE } from './ipc-sender-guard'
import { SSH_BUSY_ERROR } from './ssh-client'
import type * as SshWindowModule from './ssh-window'

type Handler = (...args: unknown[]) => unknown

const require = createRequire(import.meta.url)
const electronPath = require.resolve('electron')
require('electron')
const electronModule = require.cache[electronPath]!
const originalExports = electronModule.exports
const handlers = new Map<string, Handler>()
const INVALID_HOST = 'a b'

function contents(url = RENDERER_INDEX_URL) {
  const mainFrame = { url }
  return { mainFrame }
}
const mainContents = contents()
let mainWindow: { webContents: unknown } | null = { webContents: mainContents }
let sshWindow: typeof SshWindowModule

before(async () => {
  electronModule.exports = {
    app: { getAppPath: () => process.cwd() },
    ipcMain: { handle: (channel: string, handler: Handler) => handlers.set(channel, handler) },
  }
  sshWindow = await import('./ssh-window')
  sshWindow.registerSshWindows(() => mainWindow as never, 'preload.js', 'index.html')
})

after(() => {
  electronModule.exports = originalExports
})

test('only the main window frame may list, check, install or connect servers', async () => {
  const other = contents()
  const untrusted = contents('https://example.test/')
  const refused = [
    { sender: other, senderFrame: other.mainFrame },
    { sender: mainContents, senderFrame: { url: RENDERER_INDEX_URL } },
  ]
  for (const channel of [SSH_ALIASES, SSH_INSPECT, SSH_INSTALL, SSH_CONNECT]) {
    for (const event of refused) {
      await assert.rejects(async () => handlers.get(channel)!(event, INVALID_HOST), /Invalid SSH connection request/)
    }
    await assert.rejects(
      async () => handlers.get(channel)!({ sender: untrusted, senderFrame: untrusted.mainFrame }, INVALID_HOST),
      new RegExp(UNAUTHORIZED_IPC_SENDER_MESSAGE),
    )
  }
  const trusted = { sender: mainContents, senderFrame: mainContents.mainFrame }
  // past the gate, the host check is next
  await assert.rejects(async () => handlers.get(SSH_INSPECT)!(trusted, INVALID_HOST), /Invalid SSH host/)
  mainWindow = null
  try {
    await assert.rejects(async () => handlers.get(SSH_INSPECT)!(trusted, INVALID_HOST), /Invalid SSH connection request/)
  } finally { mainWindow = { webContents: mainContents } }
})

test('reconnect is never an ipcMain channel the local window could invoke', () => {
  // It exists only as a handler scoped to the dropped SSH window's own contents,
  // pinned to the host that window opened with; the local window has no route to it.
  assert.equal(handlers.has(SSH_RECONNECT), false)
})

test('a held session lock reads as busy and a directory error as a folder problem', () => {
  assert.equal(sshWindow.sshConnectProblem(new Error(SSH_BUSY_ERROR)), 'busy')
  for (const message of ["ENOENT: no such file or directory, realpath '/x'", 'ENOTDIR: not a directory', 'EACCES: permission denied', 'Not a directory']) {
    assert.equal(sshWindow.sshConnectProblem(new Error(message)), 'folder')
  }
  for (const error of [new Error('SSH exited (255)'), new Error('Incompatible SSH helper'), SSH_BUSY_ERROR, null]) {
    assert.equal(sshWindow.sshConnectProblem(error), 'failed')
  }
})
