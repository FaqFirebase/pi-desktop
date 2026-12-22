import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test, type TestContext } from 'node:test'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkpointRecords, checkpointSession, storeCheckpoint } from '../../resources/checkpoint-store'
import { readCheckpointFile } from '../../resources/checkpoint-path'
import { IPC_CHANNELS, type SessionRuntimeInfo } from '../shared/ipc-contracts'
import { configureGuiDataDir, GUI_DATA_ENV_VAR } from './app-data-paths'
import { createCheckpointApi, forgetCheckpoints, workspaceCheckpoints } from './turn-checkpoints'
import { remoteCalls } from './ssh-wire'

async function setup(t: TestContext) {
  const temp = await mkdtemp(join(tmpdir(), 'checkpoint-api-'))
  const previous = process.env[GUI_DATA_ENV_VAR]
  configureGuiDataDir(join(temp, 'gui'))
  t.after(async () => {
    if (previous) configureGuiDataDir(previous)
    else delete process.env[GUI_DATA_ENV_VAR]
    await rm(temp, { recursive: true, force: true, maxRetries: 5 })
  })
  const workspace = { id: 'workspace', path: join(temp, 'work'), name: 'test', color: '', createdAt: 0, lastActiveAt: 0 }
  await mkdir(workspace.path)
  const scope = { workspaceId: workspace.id, runtimeId: 'rt-1' }
  const runtime: SessionRuntimeInfo = {
    ...scope, sessionPath: join(temp, 'example.jsonl'), sessionId: 's1', active: true,
    activity: null, status: 'running', pid: 1, error: null,
  }
  const runtimes = [runtime]
  const manager = {
    getActiveWorkspace: () => workspace, getActiveSessionRuntime: () => runtime, getSessionRuntimes: () => runtimes,
  }
  const api = createCheckpointApi(manager)
  const dir = workspaceCheckpoints(workspace)
  const session = checkpointSession(runtime.sessionPath, runtime.runtimeId)
  await api.setEnabled(scope, true)
  const path = join(workspace.path, 'a.ts')
  await writeFile(path, 'after')
  const { mode } = await readCheckpointFile(workspace.path, 'a.ts')
  const file = { path: 'a.ts', before: 'before', after: 'after', beforeMode: mode, afterMode: mode }
  await storeCheckpoint(dir, session, { files: [file], partial: false, userEntryId: 'entry' })
  const [id] = await checkpointRecords(dir)
  return { api, scope, id, manager, workspace, file, session, dir, path, runtime, runtimes }
}

test('preview and restore are bound to the current project, session file and runtime, not a caller-provided path', async t => {
  const { api, scope, id, runtime, workspace, path } = await setup(t)
  const list = await api.list(scope)
  assert.equal(list.enabled, true)
  assert.deepEqual(list.turns[0].files, [{ path: 'a.ts', change: 'modified', conflict: false }])
  assert.deepEqual(await api.preview(scope, id, 'a.ts'), { before: 'before', after: 'after' })
  assert.equal(await api.restore(scope, id, ['../a.ts']), 'unavailable')
  assert.equal(await api.restore(scope, id, ['a.ts', 'a.ts']), 'unavailable')
  assert.equal(await api.preview(scope, '../' + id, 'a.ts'), null)
  assert.equal(await api.restore({ ...scope, runtimeId: 'other' }, id, ['a.ts']), 'unavailable')
  const saved = runtime.sessionPath
  runtime.sessionPath = 'another.jsonl'
  assert.deepEqual((await api.list(scope)).turns, [])
  assert.equal(await api.restore(scope, id, ['a.ts']), 'unavailable')
  runtime.sessionPath = saved
  workspace.path = join(workspace.path, 'elsewhere')
  assert.equal((await api.list(scope)).enabled, false)
  assert.equal(await api.preview(scope, id, 'a.ts'), null)
  assert.equal(await readFile(path, 'utf8'), 'after')
})

test('refuses a busy sibling and stale content, restores just selected files, and detects the restored state', async t => {
  const { api, scope, id, runtime, runtimes, path } = await setup(t)
  runtimes.push({ ...runtime, runtimeId: 'sibling', activity: 'working' })
  assert.equal(await api.restore(scope, id, ['a.ts']), 'busy')
  runtimes.pop()
  await writeFile(path, 'manual')
  assert.equal(await api.restore(scope, id, ['a.ts']), 'conflict')
  assert.equal(await readFile(path, 'utf8'), 'manual')
  await writeFile(path, 'after')
  await api.setEnabled(scope, false)
  assert.equal(await api.restore(scope, id, ['a.ts']), 'restored')
  assert.equal(await readFile(path, 'utf8'), 'before')
  assert.equal((await api.list(scope)).turns[0].files[0].conflict, true)
})

test('changed or invalid checkpoint data cannot replace the previously reviewed text', async t => {
  const { api, scope, id, dir, path, file } = await setup(t)
  await writeFile(join(dir, id), JSON.stringify({ files: [{ ...file, before: 'different' }], partial: false, userEntryId: null }))
  assert.equal(await api.preview(scope, id, 'a.ts'), null)
  assert.equal(await api.restore(scope, id, ['a.ts']), 'unavailable')
  assert.equal(await readFile(path, 'utf8'), 'after')
})

test('prunes old workspace history and removes only the deleted conversation', async t => {
  const { dir, session, runtime, file } = await setup(t)
  for (let i = 0; i < 22; i++) {
    await storeCheckpoint(dir, session, { files: [file], partial: false, userEntryId: `entry-${i}` })
  }
  assert.equal((await checkpointRecords(dir)).length, 20)
  const other = checkpointSession('different.jsonl', 'rt-2')
  await storeCheckpoint(dir, other, { files: [file], partial: true, userEntryId: null })
  await forgetCheckpoints(runtime.sessionPath!)
  const records = await checkpointRecords(dir)
  assert.equal(records.length, 1)
  assert.ok(records[0].includes(other))
  assert.deepEqual(await checkpointRecords(dir, Date.now() + 31 * 86400000), [])
})

test('remote calls use the same validated IPC and reject wrong senders and malformed payloads', async t => {
  const { manager, scope, id, path } = await setup(t)
  const require = createRequire(import.meta.url)
  const electronPath = require.resolve('electron')
  require('electron')
  const mod = require.cache[electronPath]!
  const previous = mod.exports
  t.after(() => { mod.exports = previous })
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  mod.exports = { ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler) } }
  const { registerCheckpointHandlers } = await import('./ipc/checkpoint-handlers')
  const main = {}
  registerCheckpointHandlers({ workspaceManager: manager, assertMainSender(event: unknown) {
    if (event !== main) throw new Error('not main')
  } } as never)
  for (const channel of [IPC_CHANNELS.CHECKPOINT_ENABLE, IPC_CHANNELS.CHECKPOINT_LIST, IPC_CHANNELS.CHECKPOINT_PREVIEW, IPC_CHANNELS.CHECKPOINT_RESTORE]) {
    assert.equal(remoteCalls.has(channel), true)
    const handler = handlers.get(channel)!
    assert.throws(() => handler({}, scope, id, ['a.ts']), /not main/)
    assert.throws(() => handler(main, null), /scope/)
  }
  assert.throws(() => handlers.get(IPC_CHANNELS.CHECKPOINT_ENABLE)!(main, scope, 'yes'), /preference/)
  const restore = handlers.get(IPC_CHANNELS.CHECKPOINT_RESTORE)!
  assert.throws(() => restore(main, scope, id, [{ path: 'a.ts', before: 'injected' }]), /selection/)
  assert.equal(await restore(main, scope, id, ['a.ts']), 'restored')
  assert.equal(await readFile(path, 'utf8'), 'before')
})
