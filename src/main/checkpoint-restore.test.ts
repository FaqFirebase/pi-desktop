import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import fsPromises, { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { MAX_CHECKPOINT_FILE_BYTES } from '../../resources/checkpoint-path'
import { checkpointConflicts, restoreCheckpoint, type RestoreFile } from './checkpoint-restore'

/** Makes a file inside the temp root writable (recursively) so cleanup can remove it. */
async function makeWritableTree(dir: string): Promise<void> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const absPath = join(dir, entry.name)
    if (entry.isSymbolicLink()) {
      await unlink(absPath).catch(() => undefined)
    } else if (entry.isDirectory()) {
      await chmod(absPath, 0o777).catch(() => undefined)
      await makeWritableTree(absPath)
    } else {
      await chmod(absPath, 0o666).catch(() => undefined)
    }
  }
}

async function makeRoot(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'pi-checkpoint-restore-'))
  t.after(async () => {
    await makeWritableTree(root)
    await rm(root, { recursive: true, force: true })
  })
  return root
}

async function writeText(root: string, relPath: string, text: string): Promise<string> {
  const absPath = join(root, ...relPath.split('/'))
  await mkdir(dirname(absPath), { recursive: true })
  await writeFile(absPath, text, 'utf8')
  return absPath
}

function readText(root: string, relPath: string): Promise<string> {
  return readFile(join(root, ...relPath.split('/')), 'utf8')
}

async function modeOf(root: string, relPath: string): Promise<number> {
  return (await stat(join(root, ...relPath.split('/')))).mode & 0o777
}

async function listing(root: string, relDir = ''): Promise<string[]> {
  return (await readdir(join(root, ...relDir.split('/').filter(Boolean)))).sort()
}

async function exists(absPath: string): Promise<boolean> {
  return lstat(absPath).then(() => true, () => false)
}

function restoreFile(
  path: string,
  before: string | null,
  after: string | null,
  modes: { beforeMode?: number | null; afterMode?: number | null } = {},
): RestoreFile {
  return { path, before, after, beforeMode: modes.beforeMode ?? null, afterMode: modes.afterMode ?? null }
}

/** A modified-file image whose after side matches what is on disk, modes included. */
async function modifiedImage(root: string, path: string, before: string): Promise<RestoreFile> {
  return restoreFile(path, before, await readText(root, path), {
    beforeMode: await modeOf(root, path),
    afterMode: await modeOf(root, path),
  })
}

test('restores a modified file to its before image and leaves siblings untouched', async (t) => {
  const root = await makeRoot(t)
  await writeText(root, 'src/a.txt', 'after a\n')
  await writeText(root, 'src/b.txt', 'untouched\n')
  const file = await modifiedImage(root, 'src/a.txt', 'before a\n')

  assert.equal(await restoreCheckpoint(root, [file], () => true), 'restored')
  assert.equal(await readText(root, 'src/a.txt'), 'before a\n')
  assert.equal(await readText(root, 'src/b.txt'), 'untouched\n')
  assert.deepEqual(await listing(root, 'src'), ['a.txt', 'b.txt'])
})

test('deletes a file created during the turn', async (t) => {
  const root = await makeRoot(t)
  await writeText(root, 'sub/created.txt', 'new file\n')
  const file = restoreFile('sub/created.txt', null, 'new file\n')

  assert.equal(await restoreCheckpoint(root, [file], () => true), 'restored')
  assert.equal(await exists(join(root, 'sub', 'created.txt')), false)
  assert.deepEqual(await listing(root, 'sub'), [])
})

test('recreates a deleted file under folders that no longer exist', async (t) => {
  const root = await makeRoot(t)
  const file = restoreFile('deep/nested/restored.txt', 'back again\n', null)

  assert.equal(await checkpointConflicts(root, [file]).then(s => s.size), 0)
  assert.equal(await restoreCheckpoint(root, [file], () => true), 'restored')
  assert.equal(await readText(root, 'deep/nested/restored.txt'), 'back again\n')
  assert.deepEqual(await listing(root, 'deep/nested'), ['restored.txt'])
})

test('round-trips unicode and CRLF content exactly', async (t) => {
  const root = await makeRoot(t)
  const before = 'héllo 🌍\r\nsecond line\r\ntrailing spaces   \n'
  await writeText(root, 'uni.txt', 'old\n')
  const file = restoreFile('uni.txt', before, 'old\n')

  assert.equal(await restoreCheckpoint(root, [file], () => true), 'restored')
  assert.equal(await readText(root, 'uni.txt'), before)
})

test('reports no conflicts when the tree matches the after images, without writing', async (t) => {
  const root = await makeRoot(t)
  await writeText(root, 'a.txt', 'after\n')
  const files = [await modifiedImage(root, 'a.txt', 'before\n'), restoreFile('gone.txt', 'was here\n', null)]

  assert.deepEqual(await checkpointConflicts(root, files), new Set())
  assert.equal(await readText(root, 'a.txt'), 'after\n')
  assert.deepEqual(await listing(root), ['a.txt'])
})

test('flags changed content, changed mode, missing and unexpected files as conflicts', async (t) => {
  const root = await makeRoot(t)
  await writeText(root, 'changed.txt', 'something else\n')
  await writeText(root, 'mode.txt', 'same\n')
  await writeText(root, 'unexpected.txt', 'surprise\n')
  await chmod(join(root, 'mode.txt'), 0o444)

  const files = [
    restoreFile('changed.txt', 'before\n', 'after\n'),
    restoreFile('mode.txt', 'before\n', 'same\n', { afterMode: 0o666 }),
    restoreFile('missing.txt', 'before\n', 'after\n'),
    restoreFile('unexpected.txt', null, null),
  ]
  const conflicts = await checkpointConflicts(root, files)
  assert.deepEqual(conflicts, new Set(['changed.txt', 'mode.txt', 'missing.txt', 'unexpected.txt']))

  assert.equal(await restoreCheckpoint(root, files, () => true), 'conflict')
  assert.equal(await readText(root, 'changed.txt'), 'something else\n')
  assert.equal(await readText(root, 'mode.txt'), 'same\n')
  assert.equal(await readText(root, 'unexpected.txt'), 'surprise\n')
})

test('refuses the whole batch when one file changed after the turn', async (t) => {
  const root = await makeRoot(t)
  await writeText(root, 'a.txt', 'after a\n')
  await writeText(root, 'b.txt', 'user edit\n')
  const files = [restoreFile('a.txt', 'before a\n', 'after a\n'), restoreFile('b.txt', 'before b\n', 'after b\n')]

  assert.equal(await restoreCheckpoint(root, files, () => true), 'conflict')
  // Preflight is all-or-nothing: even the clean file was not restored.
  assert.equal(await readText(root, 'a.txt'), 'after a\n')
  assert.equal(await readText(root, 'b.txt'), 'user edit\n')
  assert.deepEqual(await listing(root), ['a.txt', 'b.txt'])
})

test('preserves concurrent work raced in during apply and rolls back earlier files', async (t) => {
  const root = await makeRoot(t)
  await writeText(root, 'a.txt', 'after a\n')
  await writeText(root, 'b.txt', 'after b\n')
  const files = [restoreFile('a.txt', 'before a\n', 'after a\n'), restoreFile('b.txt', 'before b\n', 'after b\n')]

  let calls = 0
  const canWrite = () => {
    calls++
    if (calls === 2) writeFileSync(join(root, 'b.txt'), 'concurrent edit\n')
    return true
  }

  assert.equal(await restoreCheckpoint(root, files, canWrite), 'conflict')
  assert.equal(await readText(root, 'a.txt'), 'after a\n')
  assert.equal(await readText(root, 'b.txt'), 'concurrent edit\n')
  assert.deepEqual(await listing(root), ['a.txt', 'b.txt'])
})

test('rolls back and reports busy when canWrite turns false mid-batch', async (t) => {
  const root = await makeRoot(t)
  await writeText(root, 'a.txt', 'after a\n')
  await writeText(root, 'b.txt', 'after b\n')
  const files = [restoreFile('a.txt', 'before a\n', 'after a\n'), restoreFile('b.txt', 'before b\n', 'after b\n')]

  let calls = 0
  const canWrite = () => ++calls < 2

  assert.equal(await restoreCheckpoint(root, files, canWrite), 'busy')
  assert.equal(await readText(root, 'a.txt'), 'after a\n')
  assert.equal(await readText(root, 'b.txt'), 'after b\n')
  assert.deepEqual(await listing(root), ['a.txt', 'b.txt'])
})

test('reports busy immediately when canWrite is false, touching nothing', async (t) => {
  const root = await makeRoot(t)
  await writeText(root, 'a.txt', 'after a\n')
  const file = restoreFile('a.txt', 'before a\n', 'after a\n')

  assert.equal(await restoreCheckpoint(root, [file], () => false), 'busy')
  assert.equal(await readText(root, 'a.txt'), 'after a\n')
  assert.deepEqual(await listing(root), ['a.txt'])
})

test('rollback leaves folders created for a restore in place', async (t) => {
  const root = await makeRoot(t)
  await writeText(root, 'b.txt', 'after b\n')
  const files = [
    restoreFile('made/from-scratch.txt', 'restored\n', null),
    restoreFile('b.txt', 'before b\n', 'after b\n'),
  ]

  let calls = 0
  const canWrite = () => ++calls < 2

  assert.equal(await restoreCheckpoint(root, files, canWrite), 'busy')
  assert.equal(await exists(join(root, 'made', 'from-scratch.txt')), false)
  assert.equal((await lstat(join(root, 'made'))).isDirectory(), true)
  assert.equal(await readText(root, 'b.txt'), 'after b\n')
})

test('refuses a symlinked file and keeps the link and its target', async (t) => {
  const root = await makeRoot(t)
  const target = await writeText(root, 'real.txt', 'after\n')
  try {
    await symlink(target, join(root, 'linked.txt'), 'file')
  } catch {
    t.skip('file symlinks are not permitted in this environment')
    return
  }
  const file = restoreFile('linked.txt', 'before\n', 'after\n')

  assert.deepEqual(await checkpointConflicts(root, [file]), new Set(['linked.txt']))
  assert.equal(await restoreCheckpoint(root, [file], () => true), 'conflict')
  assert.equal((await lstat(join(root, 'linked.txt'))).isSymbolicLink(), true)
  assert.equal(await readText(root, 'real.txt'), 'after\n')
})

test('refuses files under a symlinked folder', async (t) => {
  const root = await makeRoot(t)
  const outside = await writeText(root, 'outside-dir/inner.txt', 'after\n')
  try {
    await symlink(join(root, 'outside-dir'), join(root, 'shortcut'), process.platform === 'win32' ? 'junction' : 'dir')
  } catch {
    t.skip('folder symlinks are not permitted in this environment')
    return
  }
  const file = restoreFile('shortcut/inner.txt', 'before\n', 'after\n')

  assert.deepEqual(await checkpointConflicts(root, [file]), new Set(['shortcut/inner.txt']))
  assert.equal(await restoreCheckpoint(root, [file], () => true), 'conflict')
  assert.equal(await readFile(outside, 'utf8'), 'after\n')
  assert.equal((await lstat(join(root, 'shortcut'))).isSymbolicLink(), true)
})

test('refuses hardlinked files', async (t) => {
  const root = await makeRoot(t)
  const real = await writeText(root, 'real.txt', 'after\n')
  await link(real, join(root, 'hard.txt'))
  const file = restoreFile('hard.txt', 'before\n', 'after\n')

  assert.deepEqual(await checkpointConflicts(root, [file]), new Set(['hard.txt']))
  assert.equal(await restoreCheckpoint(root, [file], () => true), 'conflict')
  assert.equal(await readText(root, 'real.txt'), 'after\n')
  assert.equal(await readText(root, 'hard.txt'), 'after\n')
  assert.deepEqual(await listing(root), ['hard.txt', 'real.txt'])
})

test('refuses unsafe and private paths without touching the tree', async (t) => {
  const root = await makeRoot(t)
  await writeText(root, 'ok.txt', 'after ok\n')
  const badPaths = ['../evil.txt', 'a/../../evil.txt', '/abs.txt', 'sub\\win.txt', '.git/config', 'sub/.git/HEAD', '.env']
  const files = [
    restoreFile('ok.txt', 'before ok\n', 'after ok\n'),
    ...badPaths.map(path => restoreFile(path, 'payload\n', 'after\n')),
  ]

  const conflicts = await checkpointConflicts(root, files)
  assert.deepEqual(conflicts, new Set(badPaths))
  assert.equal(await restoreCheckpoint(root, files, () => true), 'conflict')
  assert.equal(await readText(root, 'ok.txt'), 'after ok\n')
  assert.deepEqual(await listing(root), ['ok.txt'])
  assert.equal(await exists(join(dirname(root), 'evil.txt')), false)
})

test('refuses a folder standing where a file belongs', async (t) => {
  const root = await makeRoot(t)
  await mkdir(join(root, 'thing.txt'))
  const file = restoreFile('thing.txt', 'before\n', 'after\n')

  assert.deepEqual(await checkpointConflicts(root, [file]), new Set(['thing.txt']))
  assert.equal(await restoreCheckpoint(root, [file], () => true), 'conflict')
  assert.equal((await lstat(join(root, 'thing.txt'))).isDirectory(), true)
})

test('refuses binary files currently on disk', async (t) => {
  const root = await makeRoot(t)
  await writeFile(join(root, 'bin.txt'), Buffer.from([0x41, 0x00, 0x42, 0xff]))
  const file = restoreFile('bin.txt', 'before\n', 'AB')

  assert.deepEqual(await checkpointConflicts(root, [file]), new Set(['bin.txt']))
  assert.equal(await restoreCheckpoint(root, [file], () => true), 'conflict')
  assert.deepEqual(await readFile(join(root, 'bin.txt')), Buffer.from([0x41, 0x00, 0x42, 0xff]))
})

test('refuses oversized images on either side', async (t) => {
  const root = await makeRoot(t)
  await writeText(root, 'a.txt', 'after\n')
  const oversized = 'x'.repeat(MAX_CHECKPOINT_FILE_BYTES + 1)
  const files = [
    restoreFile('a.txt', oversized, 'after\n'),
    restoreFile('b.txt', 'before\n', oversized),
  ]

  assert.deepEqual(await checkpointConflicts(root, files), new Set(['a.txt', 'b.txt']))
  assert.equal(await restoreCheckpoint(root, files, () => true), 'conflict')
  assert.equal(await readText(root, 'a.txt'), 'after\n')
  assert.deepEqual(await listing(root), ['a.txt'])
})

test('flags duplicate and overlapping paths as conflicts', async (t) => {
  const root = await makeRoot(t)
  const duplicates = [restoreFile('dup.txt', 'one\n', 'after\n'), restoreFile('dup.txt', 'two\n', 'after\n')]
  assert.deepEqual(await checkpointConflicts(root, duplicates), new Set(['dup.txt']))

  const overlapping = [restoreFile('dir', 'before\n', null), restoreFile('dir/file.txt', 'before\n', null)]
  assert.deepEqual(await checkpointConflicts(root, overlapping), new Set(['dir', 'dir/file.txt']))
  assert.equal(await restoreCheckpoint(root, overlapping, () => true), 'conflict')
  assert.deepEqual(await listing(root), [])
})

test('applies the before mode to the restored file', async (t) => {
  const root = await makeRoot(t)
  const absPath = await writeText(root, 'a.txt', 'after\n')
  const file = restoreFile('a.txt', 'before\n', 'after\n', { beforeMode: 0o444, afterMode: await modeOf(root, 'a.txt') })

  assert.equal(await restoreCheckpoint(root, [file], () => true), 'restored')
  assert.equal(await readText(root, 'a.txt'), 'before\n')
  const mode = (await stat(absPath)).mode & 0o777
  if (process.platform === 'win32') {
    assert.equal(mode & 0o200, 0, 'restored file should be read-only')
  } else {
    assert.equal(mode, 0o444)
  }
})

test('empty batches and unchanged images leave the original file alone', async (t) => {
  const root = await makeRoot(t)
  await writeText(root, 'a.txt', 'same\n')
  let calls = 0
  const canWrite = () => {
    calls++
    return true
  }

  assert.equal(await restoreCheckpoint(root, [], canWrite), 'restored')
  const noop = restoreFile('a.txt', 'same\n', 'same\n')
  assert.equal(await restoreCheckpoint(root, [noop], canWrite), 'restored')
  assert.equal(calls, 1)
  assert.equal(await readText(root, 'a.txt'), 'same\n')
  assert.deepEqual(await listing(root), ['a.txt'])
})

test('reports unavailable for a missing or relative root', async (t) => {
  const root = await makeRoot(t)
  const missing = join(root, 'does-not-exist')
  const file = restoreFile('a.txt', 'before\n', 'after\n')

  assert.deepEqual(await checkpointConflicts(missing, [file]), new Set(['a.txt']))
  assert.equal(await restoreCheckpoint(missing, [file], () => true), 'unavailable')
  assert.deepEqual(await checkpointConflicts('relative/root', [file]), new Set(['a.txt']))
  assert.equal(await restoreCheckpoint('relative/root', [file], () => true), 'unavailable')
})

test('refuses batches over the file-count bound', async (t) => {
  const root = await makeRoot(t)
  const files = Array.from({ length: 33 }, (_, index) => restoreFile(`f${index}.txt`, null, null))

  assert.equal((await checkpointConflicts(root, files)).size, files.length)
  assert.equal(await restoreCheckpoint(root, files, () => true), 'unavailable')
  assert.deepEqual(await listing(root), [])
})

test('restores and rolls back on a drive without hard links', async (t) => {
  const root = await makeRoot(t)
  await writeText(root, 'a.txt', 'after a\n')
  await writeText(root, 'b.txt', 'after b\n')
  const files = [await modifiedImage(root, 'a.txt', 'before a\n'), await modifiedImage(root, 'b.txt', 'before b\n')]
  const noLinks = t.mock.method(fsPromises, 'link', async () => {
    throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
  })
  syncBuiltinESMExports()
  t.after(() => { noLinks.mock.restore(); syncBuiltinESMExports() })

  let calls = 0
  assert.equal(await restoreCheckpoint(root, files, () => ++calls < 2), 'busy')
  assert.equal(await readText(root, 'a.txt'), 'after a\n')
  assert.deepEqual(await listing(root), ['a.txt', 'b.txt'])

  assert.equal(await restoreCheckpoint(root, files, () => true), 'restored')
  assert.ok(noLinks.mock.callCount() > 0)
  assert.equal(await readText(root, 'a.txt'), 'before a\n')
  assert.equal(await readText(root, 'b.txt'), 'before b\n')
  assert.deepEqual(await listing(root), ['a.txt', 'b.txt'])
})
