import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { build } from 'esbuild'
import { SSH_ARGUMENT } from '../shared/ssh'

test('Copy in an SSH renderer crosses the isolated preload only on a focused user gesture', async () => {
  // Exercise the production bridge with a write-only spy, never the user's system clipboard.
  const dir = await mkdtemp(join(tmpdir(), 'pi-ssh-copy-'))
  try {
    const renderer = join(dir, 'renderer')
    await mkdir(renderer)
    const page = join(renderer, 'index.html')
    const preload = join(dir, 'preload.cjs')
    await Promise.all([
      build({ entryPoints: ['src/preload/index.ts'], outfile: preload, platform: 'node', bundle: true, external: ['electron'] }),
      build({ entryPoints: ['src/main/ssh-clipboard.ts'], outfile: join(dir, 'main', 'handler.cjs'), platform: 'node', bundle: true }),
      build({ entryPoints: ['src/renderer/src/utils/copy-text.ts'], outfile: join(renderer, 'action.js'), globalName: 'action', bundle: true }),
      writeFile(page, '<!doctype html><meta charset="utf-8"><button>Copy</button><script src="action.js"></script><script>document.querySelector("button").onclick = () => { window.result = action.copyText("ação\\n第二行") }</script>'),
    ])
    const probe = join(dir, 'probe.cjs')
    await writeFile(probe, `
      const { app, BrowserWindow } = require('electron');
      const { registerSshClipboard } = require('./main/handler.cjs');
      app.setPath('userData', ${JSON.stringify(join(dir, 'profile'))});
      app.whenReady().then(async () => {
        const win = new BrowserWindow({ show: false, webPreferences: { preload: ${JSON.stringify(preload)}, partition: 'test-ssh', contextIsolation: true, sandbox: true, nodeIntegration: false, additionalArguments: [${JSON.stringify(SSH_ARGUMENT + 'test')}] } });
        const wc = win.webContents;
        wc.session.setPermissionCheckHandler(() => false);
        wc.session.setPermissionRequestHandler((_wc, _p, reply) => reply(false));
        const writes = [];
        let focused = true;
        registerSshClipboard(wc, () => focused, text => writes.push(text));
        await win.loadURL(require('node:url').pathToFileURL(${JSON.stringify(page)}).href);
        const click = gesture => wc.executeJavaScript('document.querySelector("button").click(); window.result', gesture);
        const automatic = await click(false);
        focused = false;
        const background = await click(true);
        focused = true;
        const user = await click(true);
        console.log(JSON.stringify({ automatic, background, user, writes }));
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
    assert.deepEqual(JSON.parse(result.stdout.trim()), { automatic: false, background: false, user: true, writes: ['ação\n第二行'] })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
