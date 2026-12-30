import assert from 'node:assert/strict'
import { appendFile, link, mkdir, mkdtemp, open, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createAgentLedgerReader } from './agent-ledger'

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-ledger-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  return { root, file: join(root, 'session.jsonl'), dir: join(root, 'session'), read: createAgentLedgerReader() }
}

function jsonl(...rows: unknown[]): string {
  return rows.map(row => JSON.stringify(row)).join('\n') + '\n'
}

function assistant(id: string, totalTokens: number, cost: number, model = 'shared') {
  return {
    type: 'message', id,
    message: {
      role: 'assistant', provider: 'provider', model, timestamp: 1000,
      usage: { totalTokens, input: totalTokens - 1, output: 1, reasoningTokens: 1, cost: { total: cost, input: cost } },
    },
  }
}

const session = { type: 'session', id: 'root' }

test('attributes only explicit side calls and each transcript’s own usage, without counting the same entry twice', async t => {
  const { file, dir, read } = await fixture(t)
  const turn = assistant('a', 9, 0.5)
  await writeFile(file, jsonl(
    { type: 'title', title: 'Example' }, session, turn, turn,
    { type: 'model_usage', role: 'smol', model: 'shared', provider: 'provider', timestamp: '2026-01-01T00:00:00Z',
      usage: { input: 3, output: 4, cacheRead: 7, cacheWrite: 1, reasoningTokens: 2, cost: { input: 0.25, output: 0.5 } } },
    { type: 'model_usage', role: 'slow', usage: { totalTokens: 0, cost: { total: 0 } } },
    { type: 'model_usage', role: 'typesafe', usage: { totalTokens: 999, cost: { total: 99 } } },
    { type: 'model_usage', purpose: 'title', model: 'shared', usage: { totalTokens: 999 } },
    { type: 'message', message: { role: 'toolResult', usage: turn.message.usage } },
  ))
  await mkdir(dir)
  await writeFile(join(dir, 'Scout.jsonl'), jsonl(
    { type: 'session', id: 'worker', parentSession: file, forkTrigger: 'task' },
    { type: 'session_init', modelRole: 'smol' }, assistant('a', 5, 0.25),
    { type: 'model_usage', role: 'slow', usage: { totalTokens: 3, cost: { total: 0 } } },
  ))
  await writeFile(join(dir, '__advisor.jsonl'), jsonl({ type: 'session', id: 'default' }, assistant('a', 6, 0.125)))
  await writeFile(join(dir, '__advisor.code-review.jsonl'), jsonl(
    { type: 'session', id: 'named' }, assistant('b', 7, 0.25),
    { type: 'model_usage', role: 'advisor', purpose: 'compaction:advisor', usage: { totalTokens: 4, cost: { total: 0.125 } } },
  ))
  await writeFile(join(dir, 'changes.jsonl'), jsonl({ type: 'edit' }))
  const result = await read(file)
  assert.equal(result.partial, false)
  assert.deepEqual(result.usage.main, { tokens: 9, cost: 0.5, model: 'provider/shared', lastUsed: 1000 })
  assert.deepEqual(result.usage.smol, { tokens: 15, cost: 0.75, model: 'provider/shared', lastUsed: Date.UTC(2026, 0, 1) })
  assert.deepEqual(result.usage.slow, { tokens: 3, cost: 0 })
  assert.deepEqual(result.tasks, { Scout: { tokens: 5, cost: 0.25, model: 'provider/shared', lastUsed: 1000 } })
  assert.deepEqual(result.advisors.map(({ name, tokens, cost }) => ({ name, tokens, cost })), [
    { name: 'Advisor', tokens: 6, cost: 0.125 }, { name: 'code-review', tokens: 11, cost: 0.375 },
  ])
  assert.deepEqual(result.usage.advisor, { tokens: 17, cost: 0.5, model: 'provider/shared', lastUsed: 1000 })
  assert.deepEqual(await read(file), result)
})

test('returns only delivered recommendations, not markup in prompts, tool output, reasoning or unaccepted calls', async t => {
  const { file, dir, read } = await fixture(t)
  const decoy = '<advisory severity="blocker">private</advisory>'
  const rendered = '<advisory severity="nit">Use x</advisory>'
  await writeFile(file, jsonl(
    session,
    { type: 'message', message: { role: 'user', content: decoy } },
    { type: 'message', message: { role: 'toolResult', content: [{ type: 'text', text: decoy }] } },
    { type: 'custom_message', customType: 'other', content: decoy },
    { type: 'custom_message', customType: 'advisor', attribution: 'user', content: decoy },
    { type: 'custom_message', customType: 'advisor', attribution: 'agent', timestamp: '2026-01-01T00:00:00Z',
      details: { notes: [{ note: 'Use x', severity: 'nit' }, { note: 'private', accepted: false }] }, content: rendered },
    { type: 'custom', customType: 'advisor', data: { accepted: true, note: 'Check y', severity: 'concern', advisorName: 'Review' } },
    { type: 'message', message: { role: 'custom', customType: 'advisor', content: [
      { type: 'thinking', thinking: decoy },
      { type: 'text', text: 'private\n<advisory advisor="A &amp; B" severity="blocker" turns_ago="1">\nA &lt; B &amp; C\n</advisory>\n<advisory severity="nit">Second</advisory>' },
    ] } },
    { type: 'model_usage', completion: { prompt: decoy, reply: decoy } },
  ))
  await mkdir(dir)
  const review = assistant('a', 4, 0)
  await writeFile(join(dir, '__advisor.jsonl'), jsonl(
    { type: 'session', id: 'a' }, { type: 'message', message: { role: 'user', synthetic: true, attribution: 'agent', content: decoy } },
    { ...review, message: { ...review.message, content: [
      { type: 'thinking', thinking: decoy }, { type: 'text', text: decoy },
      { type: 'toolCall', name: 'advise', arguments: { note: 'private' } },
    ] } },
  ))
  const result = await read(file)
  assert.deepEqual(result.notes, [
    { text: 'Use x', severity: 'nit', timestamp: Date.UTC(2026, 0, 1) },
    { text: 'Check y', severity: 'concern', advisor: 'Review' },
    { text: 'A < B & C', severity: 'blocker', advisor: 'A & B' },
    { text: 'Second', severity: 'nit' },
  ])
  assert.doesNotMatch(JSON.stringify(result), /private/)
})

test('recovers split UTF-8 appends once, then discards stale totals on in-place rewrite and atomic rotation', async t => {
  const { root, file, read } = await fixture(t)
  const bytes = Buffer.from(jsonl(assistant('b', 7, 0.25, 'revisão')))
  const split = bytes.indexOf('ã') + 1
  await writeFile(file, jsonl(session, assistant('a', 4, 0.5)))
  await appendFile(file, bytes.subarray(0, split))
  const partial = await read(file)
  assert.equal(partial.partial, true)
  assert.equal(partial.usage.main?.tokens, 4)
  await appendFile(file, bytes.subarray(split))
  const [a, b] = await Promise.all([read(file), read(file)])
  assert.deepEqual(a, b)
  assert.equal(a.partial, false)
  assert.deepEqual(a.usage.main, { tokens: 11, cost: 0.75, model: 'provider/revisão', lastUsed: 1000 })
  assert.equal(partial.usage.main?.tokens, 4)

  await writeFile(file, jsonl(session, assistant('a', 10, 1), assistant('b', 20, 2), assistant('c', 30, 3)))
  assert.equal((await read(file)).usage.main?.tokens, 60)
  const replacement = join(root, 'replacement')
  await writeFile(replacement, jsonl(session, assistant('a', 2, 0)))
  await rename(replacement, file)
  assert.equal((await read(file)).usage.main?.tokens, 2)
  await appendFile(file, '{bad}\n' + jsonl({ type: 'model_usage', role: 'slow', usage: { totalTokens: 8 } }))
  const incomplete = await read(file)
  assert.equal(incomplete.partial, true)
  assert.deepEqual(incomplete.usage.slow, { tokens: 8, cost: null })
})

test('keeps missing usage unknown and distinguishes it from measured zero', async t => {
  const { file, read } = await fixture(t)
  await writeFile(file, jsonl(
    session,
    { type: 'message', message: { role: 'assistant', model: 'no-metrics' } },
    { type: 'model_usage', role: 'smol', usage: { cost: { total: 0 } } },
    { type: 'model_usage', role: 'slow', usage: { totalTokens: 0 } },
  ))
  const result = await read(file)
  assert.equal(result.partial, true)
  assert.deepEqual(result.usage.main, { model: 'no-metrics', tokens: null, cost: null })
  assert.deepEqual(result.usage.smol, { tokens: null, cost: 0 })
  assert.deepEqual(result.usage.slow, { tokens: 0, cost: null })
})

test('catches up past an oversized record without losing either neighboring turn', async t => {
  const { file, read } = await fixture(t)
  const stream = await open(file, 'w')
  try {
    await stream.write(jsonl(session, assistant('a', 4, 0)))
    await stream.write('\n' + jsonl(assistant('b', 8, 0)), 9 * 1024 * 1024)
  } finally {
    await stream.close()
  }
  const first = await read(file)
  assert.equal(first.partial, true)
  assert.equal(first.usage.main?.tokens, 4)
  await read(file)
  const recovered = await read(file)
  assert.equal(recovered.partial, true)
  assert.equal(recovered.usage.main?.tokens, 12)
})

test('does not follow other sessions, arbitrary parent paths, nested artifacts, hard links or directory links', async t => {
  const { root, file, dir, read } = await fixture(t)
  await writeFile(file, jsonl(session, assistant('main', 8, 0)))
  const other = join(root, 'other.jsonl')
  await writeFile(other, jsonl({ type: 'session', id: 'other' }, assistant('x', 100, 5)))
  await mkdir(dir)
  assert.deepEqual((await read(`${dir}/../other.jsonl`)).usage, {})
  const wrongId = join(root, '2026-01-01T00-00-00-000Z_019f9166-642a-7905-ae5a-f4dbbc6baadb.jsonl')
  await writeFile(wrongId, jsonl(session, assistant('x', 100, 5)))
  assert.deepEqual((await read(wrongId)).usage, {})
  await link(other, join(dir, '__advisor.jsonl'))
  await writeFile(join(dir, 'Foreign.jsonl'), jsonl({ type: 'session', id: 'x', parentSession: other, forkTrigger: 'task' }, assistant('a', 50, 1)))
  await mkdir(join(dir, 'child'))
  await writeFile(join(dir, 'child', '__advisor.jsonl'), jsonl({ type: 'session', id: 'nested' }, assistant('a', 50, 1)))
  const result = await read(file)
  assert.equal(result.partial, true)
  assert.equal(result.usage.main?.tokens, 8)
  assert.deepEqual(result.tasks, {})
  assert.deepEqual(result.advisors, [])

  const outside = join(root, 'outside')
  await rename(dir, outside)
  await writeFile(join(outside, '__advisor.extra.jsonl'), jsonl({ type: 'session', id: 'linked' }, assistant('x', 11, 2)))
  await symlink(outside, dir, process.platform === 'win32' ? 'junction' : 'dir')
  const linked = await read(file)
  assert.equal(linked.partial, true)
  assert.deepEqual(linked.advisors, [])
})

test('missing journals and session switches cannot replay cached data', async t => {
  const { root, file, dir, read } = await fixture(t)
  assert.equal((await read(null)).partial, true)
  assert.equal((await read(file)).partial, true)
  await writeFile(file, jsonl(session, assistant('a', 3, 0)))
  await mkdir(dir)
  const task = join(dir, 'Worker.jsonl')
  await writeFile(task, jsonl({ type: 'session', id: 'worker', parentSession: 'root' }, assistant('a', 4, 1)))
  assert.equal((await read(file)).tasks.Worker.tokens, 4)
  await rm(task)
  const missing = await read(file)
  assert.equal(missing.partial, true)
  assert.deepEqual(missing.tasks, {})
  const next = join(root, 'next.jsonl')
  await writeFile(next, jsonl({ type: 'session', id: 'next' }, assistant('a', 5, 0)))
  const current = await read(next)
  assert.equal(current.partial, false)
  assert.equal(current.usage.main?.tokens, 5)
  await rm(next)
  assert.deepEqual(await read(next), { usage: {}, tasks: {}, advisors: [], notes: [], partial: true })
})

test('reads a session whose parent folder is a link, but not a linked journal in it', async t => {
  const { root, file, dir } = await fixture(t)
  await writeFile(file, jsonl(session, assistant('main', 8, 0)))
  await mkdir(dir)
  await writeFile(join(dir, '__advisor.jsonl'), jsonl({ type: 'session', id: 'default' }, assistant('a', 6, 0.125)))
  const linkedRoot = join(root, 'linked-home')
  await mkdir(linkedRoot)
  const sessions = join(linkedRoot, 'sessions')
  await symlink(root, sessions, process.platform === 'win32' ? 'junction' : 'dir')
  const read = createAgentLedgerReader()
  const viaLink = await read(join(sessions, 'session.jsonl'))
  assert.equal(viaLink.partial, false)
  assert.equal(viaLink.usage.main?.tokens, 8)
  assert.deepEqual(viaLink.advisors.map(({ name, tokens }) => ({ name, tokens })), [{ name: 'Advisor', tokens: 6 }])

  // a file link needs extra rights on Windows
  if (process.platform === 'win32') return
  await symlink(file, join(root, 'linked.jsonl'))
  const rejected = await createAgentLedgerReader()(join(sessions, 'linked.jsonl'))
  assert.equal(rejected.partial, true)
  assert.deepEqual(rejected.usage, {})
})
