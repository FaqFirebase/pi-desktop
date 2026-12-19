import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import register from './pi-desktop-checkpoints'
import { CHECKPOINT_DIR_ENV, CHECKPOINT_ROOT_ENV, CHECKPOINT_RUNTIME_ENV, checkpointRecords, checkpointSession, loadCheckpoint, setCheckpointsEnabled } from './checkpoint-store'
import { MAX_CHECKPOINT_FILE_BYTES, checkpointPathAllowed } from './checkpoint-path'

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'turn-checkpoint-'))
  const root = join(dir, 'work')
  const store = join(dir, 'history')
  const sessionFile = join(dir, 'chat.jsonl')
  await mkdir(root)
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const handlers = new Map<string, (event: unknown, context: unknown) => Promise<void>>()
  const api = { on(name: string, handler: (event: unknown, context: unknown) => Promise<void>) { handlers.set(name, handler) } }
  const env = { [CHECKPOINT_DIR_ENV]: store, [CHECKPOINT_ROOT_ENV]: root, [CHECKPOINT_RUNTIME_ENV]: 'rt-1' }
  const previous = Object.keys(env).map(key => [key, process.env[key]] as const)
  try {
    Object.assign(process.env, env)
    register(api as never)
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  const sessionManager = {
    getSessionFile: () => sessionFile,
    getBranch: () => [{ type: 'message', id: 'prompt', message: { role: 'user', content: 'private prompt' } }],
  }
  const call = (name: string, event = {}) => handlers.get(name)!(event, { sessionManager })
  const tool = (id: string, input: unknown, toolName = 'edit') => call('tool_call', { toolCallId: id, input, toolName })
  const result = (id: string, isError = false) => call('tool_result', { toolCallId: id, isError })
  const start = async () => { await setCheckpointsEnabled(store, true); await call('before_agent_start') }
  const finish = async () => {
    await call('agent_end')
    const [id] = await checkpointRecords(store)
    return id ? loadCheckpoint(store, checkpointSession(sessionFile, 'rt-1'), id) : null
  }
  return { store, root, call, tool, result, start, finish }
}

test('capture is off by default and disabling it while a turn runs prevents persistence', async t => {
  const h = await fixture(t)
  const path = join(h.root, 'a.txt')
  await h.call('before_agent_start')
  await h.tool('a', { path }, 'write')
  await writeFile(path, 'not captured')
  await h.result('a')
  assert.equal(await h.finish(), null)
  await h.start()
  await h.tool('b', { path })
  await writeFile(path, 'also not captured')
  await h.result('b')
  await setCheckpointsEnabled(h.store, false)
  assert.equal(await h.finish(), null)
})

test('Pi edits keep pre-existing changes and coalesce repeated writes without storing the prompt', async t => {
  const h = await fixture(t)
  const path = join(h.root, 'a.ts')
  await writeFile(path, 'manual edit\r\n')
  await h.start()
  for (const id of ['first', 'second']) {
    await h.tool(id, { path })
    await writeFile(path, id)
    await h.result(id)
  }
  const turn = await h.finish()
  assert.equal(turn?.userEntryId, 'prompt')
  assert.equal(turn?.files.length, 1)
  assert.equal(turn?.files[0].before, 'manual edit\r\n')
  assert.equal(turn?.files[0].after, 'second')
  assert.equal(turn?.partial, false)
  const [id] = await checkpointRecords(h.store)
  assert.doesNotMatch(await readFile(join(h.store, id), 'utf8'), /private prompt/)
})

test('OMP multi-file rename records both sides, a new empty file and separate parallel calls', async t => {
  const h = await fixture(t)
  const path = join(h.root, 'old.txt')
  const rename = join(h.root, 'new.txt')
  const extra = join(h.root, 'extra.txt')
  await writeFile(path, 'original')
  await h.start()
  await Promise.all([h.tool('a', { edits: [{ path, rename }] }), h.tool('b', { paths: [extra] }, 'ast_edit')])
  await unlink(path)
  await writeFile(rename, 'renamed')
  await writeFile(extra, '')
  await h.result('b')
  await h.result('a')
  const turn = await h.finish()
  assert.deepEqual(turn?.files.map(file => [file.path, file.before, file.after]).sort(), [
    ['extra.txt', null, ''], ['new.txt', null, 'renamed'], ['old.txt', 'original', null],
  ])
})

test('interleaved external edits, concurrent writes and failed tools are not attributed to the turn', async t => {
  const h = await fixture(t)
  const path = join(h.root, 'a.txt')
  await h.start()
  await h.tool('1', { path })
  await writeFile(path, 'agent')
  await h.result('1')
  await writeFile(path, 'user')
  await h.tool('2', { path })
  await writeFile(path, 'agent again')
  await h.result('2')
  const other = join(h.root, 'b.txt')
  await Promise.all([h.tool('3', { path: other }), h.tool('4', { path: other })])
  await writeFile(other, 'ambiguous')
  await h.result('3'); await h.result('4')
  await h.tool('5', { path: join(h.root, 'c.txt') })
  await h.result('5', true)
  const turn = await h.finish()
  assert.equal(turn?.partial, true)
  assert.deepEqual(turn?.files, [])
})

test('private, oversized, binary, glob, shell and outside edits are marked partial, never snapshotted', async t => {
  const h = await fixture(t)
  for (const name of ['.env.local', 'a/.ssh/key', '.git/config', 'a/credentials.json', 'auth-token', 'x.pem', 'NUL.txt', 'x:stream']) {
    assert.equal(checkpointPathAllowed(name), false, name)
  }
  await writeFile(join(h.root, 'large'), Buffer.alloc(MAX_CHECKPOINT_FILE_BYTES + 1, 32))
  await writeFile(join(h.root, 'binary'), Buffer.from([0, 1]))
  await h.start()
  for (const name of ['large', 'binary', '../outside', '*.ts']) {
    await h.tool(name, { path: join(h.root, name) }, 'ast_edit')
    await h.result(name)
  }
  await h.tool('shell', { command: 'echo hello' }, 'bash')
  const turn = await h.finish()
  assert.equal(turn?.partial, true)
  assert.deepEqual(turn?.files, [])
})
