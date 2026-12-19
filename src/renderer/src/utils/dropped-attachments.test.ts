import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import { MAX_ATTACHMENT_BYTES } from '../../../shared/attachment-rules'
import { droppedAttachmentFiles, readDroppedAttachment } from './dropped-attachments'

// Node has no FileReader; this stand-in yields the data URL the renderer's reads.
class DataUrlFileReader {
  result: string | null = null
  error: Error | null = null
  onload: (() => void) | null = null
  onerror: (() => void) | null = null

  readAsDataURL(blob: File): void {
    void blob.arrayBuffer().then((buffer) => {
      this.result = `data:${blob.type};base64,${Buffer.from(buffer).toString('base64')}`
      this.onload?.()
    })
  }
}

before(() => {
  ;(globalThis as unknown as { FileReader: unknown }).FileReader = DataUrlFileReader
})

const file = new File(['hello'], 'notes.txt', { type: 'text/plain' })
const FILE_ENTRY = { isDirectory: false, isFile: true }
const FOLDER_ENTRY = { isDirectory: true, isFile: false }

test('drop snapshots multiple files in order, excluding folders and string items', () => {
  const image = new File(['image'], 'photo.png')
  assert.deepEqual(droppedAttachmentFiles({
    types: ['Files'],
    items: [
      { kind: 'file', getAsFile: () => file, webkitGetAsEntry: () => FILE_ENTRY },
      { kind: 'file', getAsFile: () => new File([], 'folder'), webkitGetAsEntry: () => FOLDER_ENTRY },
      { kind: 'string', getAsFile: () => null },
      { kind: 'file', getAsFile: () => image, webkitGetAsEntry: () => FILE_ENTRY },
    ],
  }), [file, image])
})

test('items of unknown kind stay with the folder-drop handler', () => {
  assert.deepEqual(droppedAttachmentFiles({
    types: ['Files'],
    items: [
      { kind: 'file', getAsFile: () => new File([], 'maybe-folder'), webkitGetAsEntry: () => null },
      { kind: 'file', getAsFile: () => new File([], 'no-entry-api') },
    ],
  }), [])
  assert.deepEqual(droppedAttachmentFiles({ types: ['Files'] }), [])
})

test('documents and code are read directly from the granted File', async () => {
  assert.deepEqual(await readDroppedAttachment(file), { kind: 'text', name: 'notes.txt', content: 'hello' })
  assert.deepEqual(await readDroppedAttachment(new File(['¡Hola! 日本語'], 'code.ts')), {
    kind: 'text', name: 'code.ts', content: '¡Hola! 日本語',
  })
  assert.equal((await readDroppedAttachment(new File([], 'empty.txt'))).kind, 'text')
  assert.equal((await readDroppedAttachment(new File(['<svg/>'], 'drawing.svg', { type: 'image/svg+xml' }))).kind, 'text')
})

test('binary files without a disk path are rejected instead of inlined as garbage text', async () => {
  const INVALID_UTF8_BYTES = new Uint8Array([255, 254])
  for (const binary of [
    new File([INVALID_UTF8_BYTES], 'binary.dat'),
    new File(['%PDF-1.7\n'], 'document.pdf'),
    new File(['PK\x03\x04\0'], 'document.docx'),
  ]) {
    await assert.rejects(readDroppedAttachment(binary), /not a text file/i)
  }
})

test('binary files with a disk path become file-by-path attachments', async () => {
  const INVALID_UTF8_BYTES = new Uint8Array([255, 254])
  for (const [binary, name] of [
    [new File([INVALID_UTF8_BYTES], 'binary.dat'), 'binary.dat'],
    [new File(['%PDF-1.7\n'], 'document.pdf'), 'document.pdf'],
    [new File(['PK\x03\x04\0'], 'document.docx'), 'document.docx'],
    [new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])], 'sheet.xlsx'), 'sheet.xlsx'],
  ] as const) {
    assert.deepEqual(await readDroppedAttachment(binary, `C:\\files\\${name}`), { kind: 'file', name })
  }
})

test('image extensions become base64 blocks by name, as in the dialog path', async () => {
  const bytes = new Uint8Array([137, 80, 78, 71, 0, 255])
  assert.deepEqual(await readDroppedAttachment(new File([bytes], 'PHOTO.PNG')), {
    kind: 'image', name: 'PHOTO.PNG',
    image: { type: 'image', mimeType: 'image/png', data: Buffer.from(bytes).toString('base64') },
  })
})

test('oversized attachments without a disk path and oversized images are rejected before reading', async () => {
  await assert.rejects(readDroppedAttachment({
    name: 'huge.txt',
    size: MAX_ATTACHMENT_BYTES + 1,
    arrayBuffer: () => { throw new Error('must not read') },
  } as unknown as File), /too large/i)

  await assert.rejects(readDroppedAttachment({
    name: 'huge.png',
    size: MAX_ATTACHMENT_BYTES + 1,
    arrayBuffer: () => { throw new Error('must not read') },
  } as unknown as File, 'C:\\files\\huge.png'), /too large/i)
})

test('oversized non-image attachments with a disk path become file-by-path without reading', async () => {
  assert.deepEqual(await readDroppedAttachment({
    name: 'huge.xlsx',
    size: MAX_ATTACHMENT_BYTES + 1,
    arrayBuffer: () => { throw new Error('must not read') },
  } as unknown as File, 'C:\\files\\huge.xlsx'), { kind: 'file', name: 'huge.xlsx' })
})

test('binary files without a disk path stage onto the target host when stageFile is provided', async () => {
  const xlsxBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])
  const calls: Array<{ name: string; dataBase64: string }> = []
  const result = await readDroppedAttachment(new File([xlsxBytes], 'UNOS.xlsx'), {
    diskPath: '',
    stageFile: async (name, dataBase64) => {
      calls.push({ name, dataBase64 })
      return { name, path: `/root/.config/pi-desktop-ssh/attachments/id/${name}`, stageId: 'id' }
    },
  })
  assert.deepEqual(calls, [{ name: 'UNOS.xlsx', dataBase64: Buffer.from(xlsxBytes).toString('base64') }])
  assert.deepEqual(result, {
    kind: 'file',
    name: 'UNOS.xlsx',
    path: '/root/.config/pi-desktop-ssh/attachments/id/UNOS.xlsx',
    stageId: 'id',
  })
})

test('oversized non-image files without a disk path reject before reading or staging', async () => {
  let staged = false
  await assert.rejects(readDroppedAttachment({
    name: 'huge.xlsx',
    size: MAX_ATTACHMENT_BYTES + 1,
    arrayBuffer: () => { throw new Error('must not read') },
  } as unknown as File, {
    diskPath: '',
    stageFile: async () => {
      staged = true
      return { name: 'huge.xlsx', path: '/tmp/huge.xlsx', stageId: 'id' }
    },
  }), /too large/i)
  assert.equal(staged, false)
})
