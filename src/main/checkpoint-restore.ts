import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, copyFile, link, lstat, mkdir, open, realpath, rename, stat, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { checkpointPathAllowed, MAX_CHECKPOINT_FILE_BYTES, readCheckpointFile, type CheckpointImage } from '../../resources/checkpoint-path'
import { MAX_TURN_BYTES, MAX_TURN_FILES, type StoredFile } from '../../resources/checkpoint-store'
import type { CheckpointRestoreResult } from '../shared/turn-checkpoint'

export type RestoreFile = StoredFile

function validText(text: string | null): boolean {
  return text === null || (typeof text === 'string' && !text.includes('\0') && Buffer.byteLength(text) <= MAX_CHECKPOINT_FILE_BYTES)
}

function same(image: CheckpointImage, text: string | null, mode: number | null): boolean {
  if (image.text !== text) return false
  if (mode === null) return true
  if (image.mode === null) return false
  // Windows only preserves the read-only bit.
  return process.platform === 'win32' ? (image.mode & 0o200) === (mode & 0o200) : image.mode === mode
}

async function matches(root: string, path: string, text: string | null, mode: number | null): Promise<boolean> {
  try { return same(await readCheckpointFile(root, path), text, mode) }
  catch { return false }
}

/** Reject duplicates and file/ancestor collisions before any write. */
async function preflight(root: string, files: readonly RestoreFile[]) {
  if (!isAbsolute(root) || files.length > MAX_TURN_FILES) return null
  const base = await realpath(root).catch(() => null)
  if (!base || !(await stat(base).catch(() => null))?.isDirectory()) return null
  const invalid = new Set<string>()
  const seen = new Map<string, string>()
  let bytes = 0
  for (const file of files) {
    if (!checkpointPathAllowed(file.path) || !validText(file.before) || !validText(file.after) ||
        [file.beforeMode, file.afterMode].some(mode => mode !== null && (!Number.isInteger(mode) || mode < 0 || mode > 0o777))) {
      invalid.add(file.path)
      continue
    }
    bytes += Buffer.byteLength(file.before ?? '') + Buffer.byteLength(file.after ?? '')
    if (bytes > MAX_TURN_BYTES) return null
    const key = process.platform === 'linux' ? file.path : file.path.toLowerCase()
    const previous = seen.get(key)
    if (previous) { invalid.add(previous); invalid.add(file.path) }
    seen.set(key, file.path)
  }
  for (const [key, path] of seen) {
    for (let i = key.indexOf('/'); i >= 0; i = key.indexOf('/', i + 1)) {
      const ancestor = seen.get(key.slice(0, i))
      if (ancestor) { invalid.add(ancestor); invalid.add(path) }
    }
  }
  for (const file of files) {
    if (!invalid.has(file.path) && !(await matches(base, file.path, file.after, file.afterMode))) invalid.add(file.path)
  }
  return { base, invalid }
}

export async function checkpointConflicts(root: string, files: readonly RestoreFile[]): Promise<Set<string>> {
  return (await preflight(root, files))?.invalid ?? new Set(files.map(file => file.path))
}

interface Applied {
  file: RestoreFile
  backup: string | null
  published: boolean
}

async function removeOwned(path: string): Promise<void> {
  try { await unlink(path) }
  catch (error) {
    if (process.platform !== 'win32' || !(error instanceof Error) || !('code' in error) || error.code !== 'EPERM') throw error
    const info = await lstat(path)
    if (!info.isFile() || info.nlink !== 1) throw error
    await chmod(path, 0o600)
    await unlink(path)
  }
}

/** Give `source` the name `target`, never over an existing file. Some drives (exFAT, network shares) have no hard links. */
async function linkOrCopy(source: string, target: string): Promise<void> {
  try { await link(source, target) }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') throw error
    await copyFile(source, target, constants.COPYFILE_EXCL)
  }
}

/** Publish without overwriting a file that appeared since preflight. */
async function publish(base: string, record: Applied): Promise<void> {
  const { file } = record
  const target = join(base, file.path)
  if (file.before === null) return
  const temp = join(dirname(target), `.pi-checkpoint-${randomUUID()}.tmp`)
  const handle = await open(temp, 'wx', 0o600)
  let linked = false
  try {
    await handle.writeFile(file.before)
    await handle.sync()
    if (process.platform !== 'win32') await handle.chmod(file.beforeMode ?? 0o644)
    await linkOrCopy(temp, target)
    linked = true
    record.published = true
    await unlink(temp)
    if (process.platform === 'win32' && file.beforeMode !== null) await handle.chmod(file.beforeMode)
  } finally {
    await handle.close()
    if (!linked) await unlink(temp).catch(() => undefined)
  }
}

/** Never remove a foreign replacement. Keep the backup beside it if recovery is unsafe. */
async function undo(base: string, applied: Applied[]): Promise<boolean> {
  let complete = true
  for (const { file, backup, published } of applied.reverse()) {
    const target = join(base, file.path)
    try {
      if (published) {
        if (!(await matches(base, file.path, file.before, file.beforeMode))) { complete = false; continue }
        await removeOwned(target)
      }
      if (backup) {
        // A write racing our rename belongs back at the original name, not in a hidden temp file.
        const info = await lstat(join(base, backup))
        if (!info.isFile() || info.nlink !== 1 || !(await matches(base, file.path, null, null))) { complete = false; continue }
        await linkOrCopy(join(base, backup), target)
        await unlink(join(base, backup))
      }
    } catch { complete = false }
  }
  return complete
}

/** Preflight the whole selection, then verify each displaced file before publishing its replacement. */
export async function restoreCheckpoint(root: string, files: readonly RestoreFile[], canWrite: () => boolean): Promise<CheckpointRestoreResult> {
  const batch = await preflight(root, files)
  if (!batch) return 'unavailable'
  const { base, invalid } = batch
  if (invalid.size) return 'conflict'
  const applied: Applied[] = []
  let failure: 'busy' | 'conflict' | null = null
  try {
    for (const file of files) {
      if (!canWrite()) { failure = 'busy'; break }
      if (!(await matches(base, file.path, file.after, file.afterMode))) { failure = 'conflict'; break }
      const record: Applied = { file, backup: null, published: false }
      applied.push(record)
      if (file.before === file.after && file.beforeMode === file.afterMode) continue
      if (file.after === null) {
        let parent = base
        for (const part of file.path.split('/').slice(0, -1)) {
          parent = join(parent, part)
          await mkdir(parent).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error })
          if (!(await lstat(parent)).isDirectory()) throw new Error('Unsafe checkpoint parent')
        }
      } else {
        const backup = file.path.replace(/[^/]+$/, `.pi-checkpoint-${randomUUID()}.bak`)
        await rename(join(base, file.path), join(base, backup))
        record.backup = backup
        if (!(await matches(base, backup, file.after, file.afterMode))) { failure = 'conflict'; break }
      }
      await publish(base, record)
      if (!(await matches(base, file.path, file.before, file.beforeMode))) { failure = 'conflict'; break }
    }
    if (failure) return await undo(base, applied) ? failure : 'failed'
    for (const { file, backup } of applied) {
      if (backup && !(await matches(base, backup, file.after, file.afterMode))) return await undo(base, applied) ? 'conflict' : 'failed'
    }
  } catch {
    await undo(base, applied)
    return 'failed'
  }
  // Commit point: once a backup has been deleted, undoing other replacements could lose data.
  let cleaned = true
  for (const { backup } of applied) {
    if (backup) await removeOwned(join(base, backup)).catch(() => { cleaned = false })
  }
  return cleaned ? 'restored' : 'failed'
}
