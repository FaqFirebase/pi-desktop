import { readFile, stat } from 'fs/promises'
import { basename } from 'path'
import type { AttachmentReadResult } from '../shared/ipc-contracts'
import { MAX_ATTACHMENT_BYTES, assertAttachmentSize, imageMimeTypeForFileName, tryDecodeTextAttachment } from '../shared/attachment-rules'

/**
 * Reads a user-selected attachment by absolute path (chosen via the native
 * open dialog, so it may live outside the workspace). Images become a
 * Pi-ready base64 payload; UTF-8 text files are inlined; binary or oversized
 * non-image files return `kind: 'file'` so the agent can inspect them by path.
 */
export async function readAttachment(filePath: string): Promise<AttachmentReadResult> {
  const fileStat = await stat(filePath)
  const name = basename(filePath)
  const mimeType = imageMimeTypeForFileName(name)
  if (mimeType) {
    assertAttachmentSize(fileStat.size)
    const bytes = await readFile(filePath)
    return {
      kind: 'image',
      name,
      image: { type: 'image', mimeType, data: bytes.toString('base64') },
    }
  }
  if (fileStat.isFile() && fileStat.size > MAX_ATTACHMENT_BYTES) {
    return { kind: 'file', name }
  }
  const content = tryDecodeTextAttachment(await readFile(filePath))
  return content !== null ? { kind: 'text', name, content } : { kind: 'file', name }
}
