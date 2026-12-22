import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import register from './pi-desktop-checkpoints'
import { CHECKPOINT_DIR_ENV, CHECKPOINT_ROOT_ENV, CHECKPOINT_RUNTIME_ENV, checkpointRecords, checkpointSession, loadCheckpoint, setCheckpointsEnabled } from './checkpoint-store'
import { MAX_CHECKPOINT_FILE_BYTES, checkpointPathAllowed } from './checkpoint-path'

async function fixture(t: TestContext, linkedRoot = false) {
  const dir = await mkdtemp(join(tmpdir(), 'turn-checkpoint-'))
  const root = join(dir, 'work')
  const store = join(dir, 'history')
  const sessionFile = join(dir, 'chat.jsonl')
  const link = join(dir, 'link')
  await mkdir(root)
  if (linkedRoot) await symlink(root, link, 'junction')
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const handlers = new Map<string, (event: unknown, context: unknown) => Promise<void>>()
  const api = { on(name: string, handler: (event: unknown, context: unknown) => Promise<void>) { handlers.set(name, handler) } }
  const env = { [CHECKPOINT_DIR_ENV]: store, [CHECKPOINT_ROOT_ENV]: linkedRoot ? link : root, [CHECKPOINT_RUNTIME_ENV]: 'rt-1' }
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
  const edit = async (name: string, text: string) => {
    await tool(name + text.length, { path: join(root, name) })
    await writeFile(join(root, name), text)
    await result(name + text.length)
  }
  return { store, root, call, tool, result, start, finish, edit }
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
  const broken = join(h.root, 'c.txt')
  await h.tool('5', { path: broken })
  await writeFile(broken, 'half written')
  await h.result('5', true)
  await h.edit('d.txt', 'good')
  const turn = await h.finish()
  assert.equal(turn?.partial, true)
  assert.deepEqual(turn?.files.map(file => file.path), ['d.txt'])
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
  await h.edit('good.txt', 'good')
  const turn = await h.finish()
  assert.equal(turn?.partial, true)
  assert.deepEqual(turn?.files.map(file => file.path), ['good.txt'])
})

test('a turn with nothing to restore takes no place in the history', async t => {
  const h = await fixture(t)
  await h.start()
  await h.tool('shell', { command: 'ls' }, 'bash')
  await h.result('shell')
  await h.call('agent_end')
  assert.deepEqual(await checkpointRecords(h.store), [])
})

test('a failed edit that wrote nothing keeps the file in the turn', async t => {
  const h = await fixture(t)
  const path = join(h.root, 'a.txt')
  await writeFile(path, 'original')
  await h.start()
  await h.tool('miss', { path })
  await h.result('miss', true)
  await h.edit('a.txt', 'one')
  await h.tool('miss again', { path })
  await h.result('miss again', true)
  const turn = await h.finish()
  assert.deepEqual(turn?.files.map(file => [file.before, file.after]), [['original', 'one']])
  assert.equal(turn?.partial, false)
})

test('edits after an automatic retry are captured without a new prompt', async t => {
  const h = await fixture(t)
  await h.start()
  await h.call('agent_start')
  await h.call('agent_end')
  await h.call('agent_start')
  await h.edit('a.txt', 'retried')
  assert.deepEqual((await h.finish())?.files.map(file => file.after), ['retried'])
})

test('a new prompt saves a run whose end has not arrived yet', async t => {
  const h = await fixture(t)
  await h.start()
  await h.edit('a.txt', 'first run')
  await h.call('before_agent_start')
  assert.equal((await checkpointRecords(h.store)).length, 1)
})

test('OMP ast_edit is captured when the resolve command applies its preview', async t => {
  const h = await fixture(t)
  const path = join(h.root, 'a.ts')
  await writeFile(path, 'old()')
  await h.start()
  await h.tool('preview', { paths: [path] }, 'ast_edit')
  await h.result('preview')
  await h.tool('apply', { command: 'resolve "looks right"' }, 'bash')
  await writeFile(path, 'new()')
  await h.result('apply')
  const turn = await h.finish()
  assert.deepEqual(turn?.files.map(file => [file.before, file.after]), [['old()', 'new()']])
  assert.equal(turn?.partial, false)
})

test('many edits of one file count once against the turn budget', async t => {
  const h = await fixture(t)
  await h.start()
  const large = 'x'.repeat(MAX_CHECKPOINT_FILE_BYTES - 100)
  for (let i = 0; i < 12; i++) await h.edit('a.txt', large + 'y'.repeat(i))
  const turn = await h.finish()
  assert.equal(turn?.files.length, 1)
  assert.equal(turn?.partial, false)
})

test('a workspace opened through a symlink captures the real paths the agent uses', async t => {
  const h = await fixture(t, true)
  await h.start()
  await h.edit('a.txt', 'text')
  assert.deepEqual((await h.finish())?.files.map(file => file.path), ['a.txt'])
})
