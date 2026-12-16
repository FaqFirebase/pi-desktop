import { MAX_ATTACHMENT_BYTES, assertAttachmentSize, decodeTextAttachment, imageMimeTypeForFileName, tryDecodeTextAttachment } from '../../../shared/attachment-rules'
import type { AttachmentReadResult, StagedAttachmentResult } from '../../../shared/ipc-contracts'
import type { FileDragTransfer } from '../../../shared/folder-drop'
import { readFileAsBase64 } from './file-base64'

/**
 * Snapshot during drop: DataTransfer is no longer readable after an await.
 * Only confirmed files are claimed. A folder, or an item whose kind the drag
 * source leaves unknown, stays with the workspace folder-drop handler.
 */
export function droppedAttachmentFiles(transfer: FileDragTransfer): File[] {
  return Array.from(transfer.items ?? []).flatMap((item) => {
    if (item.kind !== 'file' || !item.webkitGetAsEntry?.()?.isFile) return []
    const file = item.getAsFile()
    return file ? [file] : []
  })
}

export type StageDroppedFile = (name: string, dataBase64: string) => Promise<StagedAttachmentResult>

export interface DroppedAttachmentOptions {
  diskPath?: string
  stageFile?: StageDroppedFile
}

/**
 * Read only the browser-granted File, never authorize an arbitrary disk path.
 * Same rules as the dialog path (main's readAttachment): images become base64
 * blocks, UTF-8 text files are inlined, and binary or oversized non-image
 * files with a real disk path are attached by path. When a binary file has no
 * host disk path (e.g. dropped into an SSH window), `stageFile` uploads its
 * bytes to the target host so the agent can inspect it by path.
 */
export async function readDroppedAttachment(
  file: File,
  options?: string | DroppedAttachmentOptions,
): Promise<AttachmentReadResult> {
  const { diskPath, stageFile } = typeof options === 'string' ? { diskPath: options } : (options ?? {})
  const mimeType = imageMimeTypeForFileName(file.name)
  if (mimeType) {
    assertAttachmentSize(file.size)
    return { kind: 'image', name: file.name, image: { type: 'image', mimeType, data: await readFileAsBase64(file) } }
  }
  const hasDiskPath = Boolean(diskPath)
  if (file.size > MAX_ATTACHMENT_BYTES) {
    if (hasDiskPath) return { kind: 'file', name: file.name }
    assertAttachmentSize(file.size)
  }
  const bytes = new Uint8Array(await file.arrayBuffer())
  const content = tryDecodeTextAttachment(bytes)
  if (content !== null) {
    return { kind: 'text', name: file.name, content }
  }
  if (hasDiskPath) {
    return { kind: 'file', name: file.name }
  }
  if (stageFile) {
    const staged = await stageFile(file.name, await readFileAsBase64(file))
    return { kind: 'file', ...staged }
  }
  return { kind: 'text', name: file.name, content: decodeTextAttachment(bytes) }
}
