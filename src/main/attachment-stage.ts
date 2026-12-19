import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { getGuiDataDir } from './app-data-paths'
import { MAX_ATTACHMENT_BYTES, assertAttachmentSize } from '../shared/attachment-rules'
import type { AttachmentStorage, StagedAttachmentResult } from '../shared/ipc-contracts'

const MAX_FILE_NAME_LENGTH = 120
const MAX_EXTENSION_LENGTH = 16
const MAX_BASE64_LENGTH = Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4 + 4
const UNSAFE_FILENAME_CHARS_RE = /[<>:"/\\|?*]/g

function stripControlChars(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    out += code < 0x20 || code === 0x7f ? '_' : value[i]
  }
  return out
}

/**
 * Normalizes a user-supplied filename to a single safe basename with no path
 * separators, traversal segments, control characters, or Windows-invalid chars.
 */
export function sanitizeAttachmentFileName(rawName: string): string {
  const segment = rawName.split(/[/\\]/).filter(Boolean).pop() ?? ''
  const cleaned = stripControlChars(segment)
    .replace(UNSAFE_FILENAME_CHARS_RE, '_')
    .trim()
    .replace(/\.+$/, '')
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'attachment'
  if (cleaned.length <= MAX_FILE_NAME_LENGTH) return cleaned
  const dot = cleaned.lastIndexOf('.')
  if (dot > 0 && cleaned.length - dot <= MAX_EXTENSION_LENGTH) {
    const ext = cleaned.slice(dot)
    return `${cleaned.slice(0, MAX_FILE_NAME_LENGTH - ext.length)}${ext}`
  }
  return cleaned.slice(0, MAX_FILE_NAME_LENGTH)
}

/**
 * Stages a dropped non-text attachment (for example a `.xlsx` dragged onto an
 * SSH window where the local disk path does not exist on the remote host) into
 * an isolated directory under `baseDir` and returns its host path.
 */
export async function stageDroppedAttachment(
  name: string,
  dataBase64: string,
  baseDir = join(getGuiDataDir(), 'attachments'),
  draft = false,
): Promise<StagedAttachmentResult> {
  if (dataBase64.length > MAX_BASE64_LENGTH) {
    assertAttachmentSize(MAX_ATTACHMENT_BYTES + 1)
  }
  const bytes = Buffer.from(dataBase64, 'base64')
  assertAttachmentSize(bytes.length)
  const safeName = sanitizeAttachmentFileName(name)
  await mkdir(baseDir, { recursive: true, mode: 0o700 })
  await assertDirectory(baseDir)
  const id = randomUUID()
  const dir = join(baseDir, draft ? `draft-${id}` : id)
  await mkdir(dir, { mode: 0o700 })
  const filePath = join(dir, safeName)
  await writeFile(filePath, bytes, { mode: 0o600, flag: 'wx' })
  if (draft) receipts.set(id, { baseDir, name: safeName, identity: await identity(filePath) })
  return { name: safeName, path: join(baseDir, id, safeName), ...(draft && { stageId: id }) }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
// Only a newly staged file can be released. Losing this in-memory receipt (e.g.
// on SSH disconnect) leaves the draft publishable, never eligible for cleanup.
const receipts = new Map<string, { baseDir: string; name: string; identity: string }>()

async function assertDirectory(path: string): Promise<void> {
  if (!(await lstat(path)).isDirectory()) throw new Error('Invalid attachment directory')
}
async function identity(path: string): Promise<string> {
  const s = await lstat(path, { bigint: true })
  return s.isFile() && s.nlink === 1n && s.ino !== 0n ? `${s.dev}:${s.ino}:${s.birthtimeNs}:${s.mtimeNs}:${s.size}` : ''
}
function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException)?.code === 'ENOENT' }

export async function settleAttachment(id: unknown, action: unknown, baseDir = join(getGuiDataDir(), 'attachments')): Promise<void> {
  if (typeof id !== 'string' || !UUID.test(id) || (action !== 'keep' && action !== 'discard')) throw new Error('Invalid attachment receipt')
  const receipt = receipts.get(id)
  // Retire the release right synchronously, even when a send later fails.
  receipts.delete(id)
  await assertDirectory(baseDir)
  const draft = join(baseDir, `draft-${id}`)
  if (action === 'keep') {
    try {
      await assertDirectory(draft)
      await rename(draft, join(baseDir, id))
    } catch (error) {
      if (!missing(error)) throw error
      await assertDirectory(join(baseDir, id)) // already published (retry or queue edit)
    }
  } else if (receipt?.baseDir === baseDir && receipt.identity) {
    await assertDirectory(draft)
    if (await identity(join(draft, receipt.name)) !== receipt.identity) return
    // Claim the unpublished directory atomically against publication. Only after
    // this succeeds can a durable receipt authorize deleting this exact inode.
    await rename(draft, join(baseDir, `discard-${id}`))
    await writeFile(join(baseDir, `receipt-${id}`), JSON.stringify([receipt.name, receipt.identity]), { flag: 'wx', mode: 0o600 })
  }
}

/** Only direct regular payloads in app-shaped directories count; never traverse links. */
export async function attachmentStorage(clean = false, baseDir = join(getGuiDataDir(), 'attachments')): Promise<AttachmentStorage> {
  const result = { totalBytes: 0, discardableBytes: 0, discardableCount: 0 }
  try { await assertDirectory(baseDir) } catch (error) { if (missing(error)) return result; throw error }
  for (const entry of await readdir(baseDir, { withFileTypes: true })) {
    const id = entry.name.replace(/^(draft|discard)-/, '')
    if (!entry.isDirectory() || !UUID.test(id)) continue
    const dir = join(baseDir, entry.name)
    await assertDirectory(dir)
    const files = await readdir(dir, { withFileTypes: true })
    for (const file of files) {
      if (!file.isFile()) continue
      const path = join(dir, file.name)
      const stat = await lstat(path)
      if (!stat.isFile()) continue
      result.totalBytes += stat.size
      if (entry.name !== `discard-${id}` || files.length !== 1) continue
      const marker = join(baseDir, `receipt-${id}`)
      let record: unknown
      try {
        const info = await lstat(marker)
        if (!info.isFile() || info.size > 2048) continue
        record = JSON.parse(await readFile(marker, 'utf8'))
      } catch (error) { if (missing(error) || error instanceof SyntaxError) continue; throw error }
      if (!Array.isArray(record) || record.length !== 2 || record[0] !== file.name || !record[1] || record[1] !== await identity(path)) continue
      if (clean) {
        await unlink(path)
        await rmdir(dir) // never recursively remove unexpected contents
        await unlink(marker)
        result.totalBytes -= stat.size
      } else {
        result.discardableBytes += stat.size
        result.discardableCount++
      }
    }
  }
  return result
}
