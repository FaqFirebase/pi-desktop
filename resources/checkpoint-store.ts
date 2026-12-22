import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { lstat, mkdir, open, readdir, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { checkpointPathAllowed, MAX_CHECKPOINT_FILE_BYTES } from './checkpoint-path'

export const CHECKPOINT_DIR_ENV = 'PI_DESKTOP_CHECKPOINT_DIR'
export const CHECKPOINT_RUNTIME_ENV = 'PI_DESKTOP_CHECKPOINT_RUNTIME'
export const CHECKPOINT_ROOT_ENV = 'PI_DESKTOP_CHECKPOINT_ROOT'
export const MAX_TURN_FILES = 32
export const MAX_TURN_BYTES = 4 * 1024 * 1024
const MAX_SAVED_TURNS = 20
const MAX_STORED_BYTES = 32 * 1024 * 1024
const MAX_RECORD_BYTES = 8 * 1024 * 1024
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
const ENABLED = 'enabled'
const RECORD = /^(\d{13})-([a-f0-9]{64})-([a-f0-9]{64})\.json$/

export interface StoredFile {
  path: string
  before: string | null
  after: string | null
  beforeMode: number | null
  afterMode: number | null
}

export interface StoredTurn {
  files: StoredFile[]
  partial: boolean
  userEntryId: string | null
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function checkpointDirectory(base: string, workspaceId: string): string {
  return join(base, digest(workspaceId))
}

/** A conversation follows the session file across restarts; file-less runs stay ephemeral. */
export function checkpointSession(sessionPath: string | null | undefined, runtimeId: string): string {
  if (!sessionPath) return digest(`runtime:${runtimeId}`)
  const path = resolve(sessionPath)
  return digest(process.platform === 'win32' ? path.toLowerCase() : path)
}

async function directoryExists(dir: string): Promise<boolean> {
  const info = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!info) return false
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Invalid checkpoint directory')
  return true
}

export async function checkpointsEnabled(dir: string): Promise<boolean> {
  if (!(await directoryExists(dir))) return false
  const flag = await lstat(join(dir, ENABLED)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  return flag?.isFile() === true && flag.nlink === 1
}

export async function setCheckpointsEnabled(dir: string, enabled: boolean): Promise<void> {
  if (enabled === await checkpointsEnabled(dir)) return
  if (!enabled) return unlink(join(dir, ENABLED))
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await writeFile(join(dir, ENABLED), '', { mode: 0o600, flag: 'wx' })
}

/** The workspace budget includes every session, not just the one on screen. */
export async function checkpointRecords(dir: string, now = Date.now()): Promise<string[]> {
  if (!(await directoryExists(dir))) return []
  const names = (await readdir(dir)).filter(name => RECORD.test(name)).sort().reverse()
  const kept: string[] = []
  let bytes = 0
  for (const name of names) {
    const path = join(dir, name)
    const stat = await lstat(path).catch(() => null)
    if (!stat?.isFile() || stat.nlink !== 1) continue
    if (kept.length >= MAX_SAVED_TURNS || now - Number(name.slice(0, 13)) > MAX_AGE_MS ||
        stat.size > MAX_RECORD_BYTES || bytes + stat.size > MAX_STORED_BYTES) {
      await unlink(path).catch(() => undefined)
      continue
    }
    bytes += stat.size
    kept.push(name)
  }
  return kept
}

export async function storeCheckpoint(dir: string, session: string, turn: StoredTurn): Promise<void> {
  // OMP may shut down without awaiting agent_end. Publish the bounded record
  // before the first await, in the agent process, never in Electron's main loop.
  if (!/^[a-f0-9]{64}$/.test(session) || !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return
  const flag = lstatSync(join(dir, ENABLED), { throwIfNoEntry: false })
  if (!flag?.isFile() || flag.nlink !== 1) return
  const body = JSON.stringify(turn)
  if (Buffer.byteLength(body) > MAX_RECORD_BYTES) throw new Error('Checkpoint too large')
  const file = `${Date.now()}-${session}-${digest(body)}.json`
  const temp = join(dir, `${randomUUID()}.tmp`)
  try {
    writeFileSync(temp, body, { flag: 'wx', mode: 0o600 })
    renameSync(temp, join(dir, file))
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
  await checkpointRecords(dir)
}

function validImage(text: unknown, mode: unknown): boolean {
  if (text === null) return mode === null
  return typeof text === 'string' && !text.includes('\0') && Buffer.byteLength(text) <= MAX_CHECKPOINT_FILE_BYTES &&
    typeof mode === 'number' && Number.isInteger(mode) && mode >= 0 && mode <= 0o777
}

function validFile(value: unknown): value is StoredFile {
  if (!value || typeof value !== 'object' || !('path' in value) || typeof value.path !== 'string' || !checkpointPathAllowed(value.path)) return false
  return 'before' in value && 'after' in value && 'beforeMode' in value && 'afterMode' in value &&
    validImage(value.before, value.beforeMode) && validImage(value.after, value.afterMode) &&
    (value.before !== value.after || value.beforeMode !== value.afterMode)
}

export function belongsToSession(id: string, session: string): boolean {
  return RECORD.exec(id)?.[2] === session
}

/** Never trust a renderer path or the JSON on disk. The id pins the exact previewed contents. */
export async function loadCheckpoint(dir: string, session: string, id: string): Promise<StoredTurn | null> {
  if (!belongsToSession(id, session) || !(await directoryExists(dir))) return null
  const path = join(dir, id)
  const info = await lstat(path).catch(() => null)
  if (!info?.isFile() || info.nlink !== 1 || info.size > MAX_RECORD_BYTES) return null
  const file = await open(path, 'r')
  try {
    const stat = await file.stat()
    if (stat.dev !== info.dev || stat.ino !== info.ino || stat.size !== info.size) return null
    const body = await file.readFile('utf8')
    if (digest(body) !== RECORD.exec(id)?.[3]) return null
    const data: unknown = JSON.parse(body)
    if (!data || typeof data !== 'object' || !('files' in data) || !Array.isArray(data.files) || data.files.length > MAX_TURN_FILES ||
        !data.files.every(validFile) || !('partial' in data) || typeof data.partial !== 'boolean' ||
        !('userEntryId' in data) || !(data.userEntryId === null || (typeof data.userEntryId === 'string' && data.userEntryId.length <= 256))) return null
    const files: StoredFile[] = data.files
    if (new Set(files.map(item => process.platform === 'win32' ? item.path.toLowerCase() : item.path)).size !== files.length) return null
    return { files, partial: data.partial, userEntryId: data.userEntryId }
  } finally { await file.close() }
}
