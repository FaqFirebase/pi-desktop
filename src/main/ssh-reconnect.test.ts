import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { build } from 'esbuild'
import { SSH_ARGUMENT, SSH_DISCONNECTED, SSH_RECONNECT, type SshProblem } from '../shared/ssh'
import { SSH_BUSY_ERROR } from './ssh-client'
import { registerSshReconnect, SshReconnectSession, type SshLink } from './ssh-reconnect'
import { RENDERER_INDEX_URL } from './renderer-origin'
import { UNAUTHORIZED_IPC_SENDER_MESSAGE } from './ipc-sender-guard'

/** A link whose death is fired by hand, the way `SshClient.close` fires its callback once. */
class FakeLink implements SshLink {
  startFolders: Array<string | undefined> = []
  calls: Array<[string, unknown[]]> = []
  closed = false
  startBehavior: () => Promise<void> = () => Promise.resolve()
  private lost: (() => void) | null = null

  onLost(callback: () => void): void {
    this.lost = callback
  }

  async start(folder?: string): Promise<void> {
    this.startFolders.push(folder)
    return this.startBehavior()
  }

  call(method: string, args: unknown[]): Promise<unknown> {
    this.calls.push([method, args])
    return Promise.resolve(null)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.lost?.()
  }
}

function problem(error: unknown): SshProblem {
  return error instanceof Error && error.message === SSH_BUSY_ERROR ? 'busy' : 'failed'
}

interface Harness {
  session: SshReconnectSession<FakeLink>
  made: FakeLink[]
  events: string[]
  activations: number
  allowReload: boolean | Promise<boolean>
  activateBehavior: () => Promise<void>
  queueStart(behavior: () => Promise<void>): void
}

function harness(): Harness {
  const made: FakeLink[] = []
  const events: string[] = []
  const starts: Array<() => Promise<void>> = []
  const spawn = (): FakeLink => {
    const link = new FakeLink()
    link.onLost(() => h.session.linkLost(link))
    const next = starts.shift()
    if (next) link.startBehavior = next
    made.push(link)
    return link
  }
  const first = spawn()
  let activations = 0
  const h: Harness = {
    made,
    events,
    get activations() { return activations },
    allowReload: true,
    activateBehavior: () => Promise.resolve(),
    queueStart: behavior => { starts.push(behavior) },
    session: new SshReconnectSession(first, {
      makeClient: spawn,
      allowReload: async () => h.allowReload,
      problem,
      activate: async () => { activations++; await h.activateBehavior() },
      ready: () => { events.push('ready') },
      lost: () => { events.push('lost') },
    }),
  }
  return h
}

test('a reconnect asked for on a healthy link changes nothing', async () => {
  const h = harness()
  assert.equal(await h.session.reconnect(), 'failed')
  assert.equal(h.made.length, 1)
  assert.equal(h.activations, 0)
  assert.equal(h.session.disconnected, false)
  assert.deepEqual(h.events, [])
})

test('reconnect starts the same pinned host with no folder, swaps, and replays nothing', async () => {
  const h = harness()
  const before = h.session.client
  // A request the dead link refused must not be resent to its replacement.
  await before.call('pi.prompt', ['hello'])
  before.close()
  assert.equal(h.session.disconnected, true)

  assert.equal(await h.session.reconnect(), null)

  assert.equal(h.made.length, 2)
  const link = h.made[1]
  assert.equal(h.session.client, link)
  assert.deepEqual(link.startFolders, [undefined])
  assert.deepEqual(link.calls, [])
  assert.equal(link.closed, false)
  assert.equal(h.activations, 1)
  assert.equal(h.session.disconnected, false)
  assert.deepEqual(h.events, ['lost', 'ready'])
  // The superseded link dying again (or closing late) cannot tear the new one down.
  h.events.length = 0
  before.close()
  assert.equal(h.session.client, link)
  assert.equal(h.session.disconnected, false)
  assert.deepEqual(h.events, [])
})

test('offline: a failed start keeps the dead link, closes the candidate and can be retried', async () => {
  const h = harness()
  h.session.client.close()
  h.queueStart(() => Promise.reject(new Error('SSH exited (255)')))

  assert.equal(await h.session.reconnect(), 'failed')
  assert.equal(h.made.length, 2)
  assert.equal(h.made[1].closed, true)
  assert.equal(h.session.client, h.made[0])
  assert.equal(h.session.disconnected, true)
  assert.equal(h.activations, 0)
  assert.deepEqual(h.events, ['lost'])

  // The server's session lock still being held reads as its own problem, still retryable.
  h.queueStart(() => Promise.reject(new Error(SSH_BUSY_ERROR)))
  assert.equal(await h.session.reconnect(), 'busy')
  assert.equal(h.session.disconnected, true)

  assert.equal(await h.session.reconnect(), null)
  assert.equal(h.session.client, h.made[3])
  assert.equal(h.session.disconnected, false)
})

test('keeping unsaved edits cancels the handover and leaves the old window retryable', async () => {
  const h = harness()
  h.session.client.close()
  h.queueStart(async () => { h.allowReload = false })
  assert.equal(await h.session.reconnect(), 'cancelled')
  assert.equal(h.activations, 0)
  assert.equal(h.made[1].closed, true)
  assert.equal(h.session.disconnected, true)
  h.allowReload = true
  assert.equal(await h.session.reconnect(), null)
})

test('a connection lost during the editor prompt is never activated', async () => {
  const h = harness()
  h.session.client.close()
  const answer = Promise.withResolvers<boolean>()
  const prompted = Promise.withResolvers<void>()
  Object.defineProperty(h, 'allowReload', { get() { prompted.resolve(); return answer.promise } })
  const reconnect = h.session.reconnect()
  await prompted.promise
  h.made[1].close()
  answer.resolve(true)
  assert.equal(await reconnect, 'failed')
  assert.equal(h.activations, 0)
  assert.equal(h.session.disconnected, true)
})

test('closing a reconnected window releases SSH without notifying its destroyed renderer', async () => {
  const h = harness()
  h.session.client.close()
  assert.equal(await h.session.reconnect(), null)
  h.events.length = 0
  h.session.close()
  assert.equal(h.made[1].closed, true)
  assert.deepEqual(h.events, [])
  assert.equal(await h.session.reconnect(), 'failed')
  assert.equal(h.made.length, 2)
})

test('closing the window during startup releases the new helper without reloading', async () => {
  const h = harness()
  h.session.client.close()
  const gate = Promise.withResolvers<void>()
  h.queueStart(() => gate.promise)
  const reconnect = h.session.reconnect()
  h.session.close()
  assert.equal(h.made[1].closed, true)
  gate.resolve()
  assert.equal(await reconnect, 'failed')
  assert.equal(h.activations, 0)
})

test('concurrent reconnects share one candidate and one activation', async () => {
  const h = harness()
  h.session.client.close()
  const startGate = Promise.withResolvers<void>()
  h.queueStart(() => startGate.promise)
  const activateGate = Promise.withResolvers<void>()
  const activated = Promise.withResolvers<void>()
  h.activateBehavior = () => {
    activated.resolve()
    return activateGate.promise
  }

  const first = h.session.reconnect()
  const second = h.session.reconnect()
  assert.equal(second, first)
  assert.equal(h.made.length, 2)
  startGate.resolve()
  await activated.promise
  assert.equal(h.activations, 1)
  // Still one flight while the renderer reloads onto the new link.
  assert.equal(h.session.reconnect(), first)
  activateGate.resolve()
  assert.deepEqual(await Promise.all([first, second]), [null, null])
  assert.equal(h.made.length, 2)
  assert.equal(h.activations, 1)
})

test('a candidate that dies during activation is reported again and can be retried', async () => {
  const h = harness()
  h.session.client.close()
  h.events.length = 0
  h.activateBehavior = () => {
    h.made[1].close()
    return Promise.resolve()
  }

  assert.equal(await h.session.reconnect(), 'failed')
  assert.equal(h.session.disconnected, true)
  assert.equal(h.session.client, h.made[1])
  // Death notice during the navigation, then the same notice again on the loaded page.
  assert.deepEqual(h.events, ['ready', 'lost', 'lost'])

  h.activateBehavior = () => Promise.resolve()
  assert.equal(await h.session.reconnect(), null)
  assert.equal(h.session.client, h.made[2])
  assert.equal(h.session.disconnected, false)
})

test('a failed activation closes the candidate and stays retryable', async () => {
  const h = harness()
  h.session.client.close()
  h.activateBehavior = () => Promise.reject(new Error('ERR_ABORTED'))

  assert.equal(await h.session.reconnect(), 'failed')
  assert.equal(h.made[1].closed, true)
  assert.equal(h.session.client, h.made[1])
  assert.equal(h.session.disconnected, true)

  h.activateBehavior = () => Promise.resolve()
  assert.equal(await h.session.reconnect(), null)
  assert.equal(h.session.disconnected, false)
})

test('the scoped handler takes only the main frame, ignores any target it is handed, and never fires otherwise', async () => {
  const h = harness()
  const mainFrame = { url: RENDERER_INDEX_URL }
  let handler!: (event: unknown, ...args: unknown[]) => unknown
  const contents = {
    mainFrame,
    ipc: {
      handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => {
        assert.equal(channel, SSH_RECONNECT)
        handler = listener
      },
    },
  }
  registerSshReconnect(contents as never, h.session)
  const sender = { sender: contents, senderFrame: mainFrame }

  // Healthy link: even the right frame gets no new connection.
  assert.equal(await handler(sender), 'failed')
  assert.equal(h.made.length, 1)
  // A subframe of the same page, with a spoofed target, is refused before anything runs.
  const subframe = { sender: contents, senderFrame: { url: RENDERER_INDEX_URL } }
  await assert.rejects(async () => handler(subframe, { host: 'evil.example' }), /Invalid SSH reconnect request/)
  assert.equal(h.made.length, 1)
  // A frame from anywhere else never reaches the handler's own check.
  const foreignFrame = { url: 'https://example.test/' }
  await assert.rejects(async () => handler({ sender: contents, senderFrame: foreignFrame }), new RegExp(UNAUTHORIZED_IPC_SENDER_MESSAGE))
  assert.equal(h.made.length, 1)

  h.session.client.close()
  // The spoofed target argument is never read: the pinned fake host reconnects as usual.
  assert.equal(await handler(sender, { host: 'evil.example', folder: '/etc' }), null)
  assert.equal(h.made.length, 2)
  assert.deepEqual(h.made[1].startFolders, [undefined])
})

test('Reconnect in an SSH renderer crosses the isolated preload only on a focused user gesture while disconnected', async () => {
  // Exercise the production bridge with a spy session, never a live server.
  const dir = await mkdtemp(join(tmpdir(), 'pi-ssh-reconnect-'))
  try {
    const renderer = join(dir, 'renderer')
    await mkdir(renderer)
    const page = join(renderer, 'index.html')
    const preload = join(dir, 'preload.cjs')
    await Promise.all([
      build({ entryPoints: ['src/preload/index.ts'], outfile: preload, platform: 'node', bundle: true, external: ['electron'] }),
      build({ entryPoints: ['src/main/ssh-reconnect.ts'], outfile: join(dir, 'main', 'handler.cjs'), platform: 'node', bundle: true }),
      writeFile(page, '<!doctype html><meta charset="utf-8"><button>Reconnect</button><script>document.querySelector("button").onclick = () => { window.result = window.piDesktop.ssh.reconnect().then(v => v, () => "threw") }</script>'),
    ])
    const probe = join(dir, 'probe.cjs')
    await writeFile(probe, `
      const { app, BrowserWindow } = require('electron');
      const { registerSshReconnect } = require('./main/handler.cjs');
      app.setPath('userData', ${JSON.stringify(join(dir, 'profile'))});
      let calls = 0;
      const fake = { reconnect: async () => { calls++; return 'busy' } };
      async function scenario(dropped) {
        const win = new BrowserWindow({ show: false, webPreferences: { preload: ${JSON.stringify(preload)}, partition: 'test-ssh-reconnect', contextIsolation: true, sandbox: true, nodeIntegration: false, additionalArguments: [${JSON.stringify(SSH_ARGUMENT + 'test')}] } });
        const wc = win.webContents;
        wc.session.setPermissionCheckHandler(() => false);
        wc.session.setPermissionRequestHandler((_wc, _p, reply) => reply(false));
        registerSshReconnect(wc, fake);
        await win.loadURL(require('node:url').pathToFileURL(${JSON.stringify(page)}).href);
        if (dropped) wc.send(${JSON.stringify(SSH_DISCONNECTED)});
        const click = gesture => wc.executeJavaScript('document.querySelector("button").click(); window.result', gesture);
        const automatic = await click(false);
        const user = await click(true);
        return { automatic, user };
      }
      app.whenReady().then(async () => {
        const connected = await scenario(false);
        const dropped = await scenario(true);
        console.log(JSON.stringify({ connected, dropped, calls }));
        app.exit(0);
      }).catch(e => { console.error(e); app.exit(1) });
    `)
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.ELECTRON_RENDERER_URL
    const electron = createRequire(import.meta.url)('electron') as string
    const flags = process.platform === 'linux' ? ['--ozone-platform=headless', '--no-sandbox'] : []
    const result = spawnSync(electron, [...flags, probe], { env, encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL' })
    assert.equal(result.error, undefined, result.error?.message)
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout.trim()), {
      connected: { automatic: 'threw', user: 'threw' },
      dropped: { automatic: 'threw', user: 'busy' },
      calls: 1,
    })
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('a candidate announcing its death before the swap is not mistaken for the live link', async () => {
  const h = harness()
  h.session.client.close()
  h.events.length = 0
  h.queueStart(() => {
    h.made[1].close()
    return Promise.reject(new Error('SSH disconnected'))
  })

  assert.equal(await h.session.reconnect(), 'failed')
  assert.equal(h.session.client, h.made[0])
  assert.equal(h.session.disconnected, true)
  assert.deepEqual(h.events, [])
})
