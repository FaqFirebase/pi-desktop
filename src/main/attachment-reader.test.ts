import assert from 'node:assert/strict'
import { test } from 'node:test'
import { writeFile } from 'fs/promises'
import { join } from 'path'
import { readAttachment } from './attachment-reader'
import { makeTempDir } from '../shared/temp-dir.test-helper'

// ─── readAttachment ─────────────────────────────────────────────────────────

test('readAttachment returns base64 image payload for an image file', async () => {
  const dir = makeTempDir('pi-attach-img-')
  const file = join(dir, 'pixel.png')
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  await writeFile(file, bytes)

  const result = await readAttachment(file)
  assert.equal(result.kind, 'image')
  if (result.kind !== 'image') return
  assert.equal(result.name, 'pixel.png')
  assert.equal(result.image.type, 'image')
  assert.equal(result.image.mimeType, 'image/png')
  assert.equal(result.image.data, bytes.toString('base64'))
})

test('readAttachment returns UTF-8 text for a non-image file', async () => {
  const dir = makeTempDir('pi-attach-txt-')
  const file = join(dir, 'notes.md')
  await writeFile(file, '# Hello\nworld')

  const result = await readAttachment(file)
  assert.equal(result.kind, 'text')
  if (result.kind !== 'text') return
  assert.equal(result.name, 'notes.md')
  assert.equal(result.content, '# Hello\nworld')
})

test('readAttachment returns file-by-path for binary non-image files (e.g. pdf, xlsx)', async () => {
  const dir = makeTempDir('pi-attach-bin-')
  const pdfFile = join(dir, 'document.pdf')
  await writeFile(pdfFile, '%PDF-1.7\n')
  assert.deepEqual(await readAttachment(pdfFile), { kind: 'file', name: 'document.pdf' })

  const xlsxFile = join(dir, 'sheet.xlsx')
  await writeFile(xlsxFile, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]))
  assert.deepEqual(await readAttachment(xlsxFile), { kind: 'file', name: 'sheet.xlsx' })
})

test('readAttachment rejects a missing path or directory', async () => {
  await assert.rejects(() => readAttachment('/no/such/file-xyz.png'))
  const dir = makeTempDir('pi-attach-dir-')
  await assert.rejects(() => readAttachment(dir))
})
