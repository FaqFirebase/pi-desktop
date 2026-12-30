import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isUtf8 } from 'node:buffer'
import { isPathWithin } from './path-within'

export const MAX_CHECKPOINT_FILE_BYTES = 512 * 1024
const PRIVATE_NAME = /^(?:\.git|\.hg|\.svn|\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.npmrc|\.netrc|\.pypirc|\.docker|\.env(?:\..*)?|auth(?:[-.].*)?|credentials?(?:\..*)?|secrets?(?:\..*)?|tokens?(?:\..*)?|id_(?:rsa|dsa|ed25519|ecdsa)(?:\..*)?|.*\.(?:key|pem|p12|pfx|kdbx))$/i
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

/** Only portable, unambiguous paths. Apply the same rules on capture, preview and restore. */
export function checkpointPathAllowed(path: string): boolean {
  if (!path || path.length > 4096 || /[\\:*?"<>|\p{Cc}]/u.test(path)) return false
  return path.split('/').every(part => part && !/[. ]$/.test(part) && !PRIVATE_NAME.test(part) && !WINDOWS_DEVICE.test(part))
}

export function relativeCheckpointPath(root: string, path: string): string | null {
  const target = resolve(root, path)
  if (!isPathWithin(root, target)) return null
  const normalized = relative(root, target).split(sep).join('/')
  return checkpointPathAllowed(normalized) ? normalized : null
}

export interface CheckpointImage { text: string | null; mode: number | null }

/** Missing files have a distinct image from empty files. Unsafe paths never count as missing. */
export async function readCheckpointFile(root: string, path: string): Promise<CheckpointImage> {
  if (!isAbsolute(root) || !checkpointPathAllowed(path)) throw new Error('Invalid checkpoint path')
  const base = await realpath(root)
  const target = join(base, path)
  let current = base
  for (const part of path.split('/')) {
    current = join(current, part)
    const entry = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (!entry) return { text: null, mode: null }
    if (entry.isSymbolicLink() || (current !== target && !entry.isDirectory())) throw new Error('Unsafe checkpoint path')
    if (current !== target) continue
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > MAX_CHECKPOINT_FILE_BYTES || (entry.mode & 0o7000)) {
      throw new Error('Unsupported checkpoint file')
    }
    const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino || stat.nlink !== 1 || stat.size !== entry.size ||
          stat.mode !== entry.mode || !isPathWithin(base, await realpath(target))) throw new Error('Checkpoint file changed')
      const bytes = Buffer.allocUnsafe(stat.size)
      let offset = 0
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
        if (!bytesRead) throw new Error('Short checkpoint read')
        offset += bytesRead
      }
      const end = await handle.stat()
      if (end.size !== stat.size || end.ctimeMs !== stat.ctimeMs || bytes.includes(0) || !isUtf8(bytes)) throw new Error('Unstable or binary checkpoint file')
      return { text: bytes.toString('utf8'), mode: stat.mode & 0o777 }
    } finally { await handle.close() }
  }
  throw new Error('Empty checkpoint path')
}
