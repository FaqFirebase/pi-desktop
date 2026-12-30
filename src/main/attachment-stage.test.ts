import assert from 'node:assert/strict'
import { link, readFile, utimes, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { MAX_ATTACHMENT_BYTES } from '../shared/attachment-rules'
import { makeTempDir } from '../shared/temp-dir.test-helper'
import { ORPHANED_DRAFT_AGE_MS, attachmentStorage, sanitizeAttachmentFileName, settleAttachment, stageDroppedAttachment } from './attachment-stage'

test('stageDroppedAttachment writes binary bytes with the original filename in an isolated directory', async () => {
  const baseDir = makeTempDir('pi-stage-attach-')
  const xlsxBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00])
  const result = await stageDroppedAttachment('UNOS_Controle_ASOs.xlsx', xlsxBytes.toString('base64'), baseDir)

  assert.equal(result.name, 'UNOS_Controle_ASOs.xlsx')
  assert.equal(dirname(dirname(result.path)), baseDir)
  await settleAttachment(result.stageId, 'keep', baseDir)
  assert.deepEqual(await readFile(result.path), xlsxBytes)
})

test('sanitizeAttachmentFileName strips traversal and unsafe path characters', () => {
  assert.equal(sanitizeAttachmentFileName('../../evil.xlsx'), 'evil.xlsx')
  assert.equal(sanitizeAttachmentFileName('C:\\a\\b\\sheet:1?.xlsx'), 'sheet_1_.xlsx')
  assert.equal(sanitizeAttachmentFileName('..'), 'attachment')
  assert.equal(sanitizeAttachmentFileName(''), 'attachment')
  const longName = `${'a'.repeat(150)}.xlsx`
  const sanitized = sanitizeAttachmentFileName(longName)
  assert.equal(sanitized.length, 120)
  assert.equal(sanitized.endsWith('.xlsx'), true)
})

test('cleanup reclaims only explicitly discarded copies; published, draft and original files survive', async () => {
  const root = makeTempDir('attachment-storage-')
  const dir = join(root, 'attachments')
  const original = join(root, 'original.bin')
  await writeFile(original, 'original')
  const stage = (name: string) => stageDroppedAttachment(name, 'YWJj', dir)
  const sent = await stage('sent.bin')
  const draft = await stage('draft.bin')
  const removed = await stage('removed.bin')
  await settleAttachment(sent.stageId, 'keep', dir)
  await settleAttachment(sent.stageId, 'keep', dir) // queue edit / retry
  await settleAttachment(sent.stageId, 'discard', dir) // no longer eligible
  await settleAttachment(removed.stageId, 'discard', dir)
  assert.deepEqual(await attachmentStorage(false, dir), { totalBytes: 9, discardableBytes: 3, discardableCount: 1 })
  assert.deepEqual(await attachmentStorage(true, dir), { totalBytes: 6, discardableBytes: 0, discardableCount: 0 })
  await assert.rejects(settleAttachment(removed.stageId, 'keep', dir))
  await settleAttachment(draft.stageId, 'keep', dir)
  for (const file of [draft, sent]) assert.equal(await readFile(file.path, 'utf8'), 'abc')
  assert.equal(await readFile(original, 'utf8'), 'original')
})

test('a draft left by an earlier run is reclaimable only after the orphan age', async () => {
  const dir = makeTempDir('attachment-orphan-')
  const live = await stageDroppedAttachment('live.bin', 'YWJj', dir)
  const orphan = await stageDroppedAttachment('orphan.bin', 'YWJj', dir)
  const recent = await stageDroppedAttachment('recent.bin', 'YWJj', dir)
  // An earlier run's receipts are gone: settle them elsewhere to clear this process's memory.
  for (const file of [orphan, recent]) await settleAttachment(file.stageId, 'discard', makeTempDir('attachment-other-'))
  const old = new Date(Date.now() - ORPHANED_DRAFT_AGE_MS - 1)
  await utimes(join(dir, `draft-${orphan.stageId}`, orphan.name), old, old)
  await utimes(join(dir, `draft-${live.stageId}`, live.name), old, old)
  assert.deepEqual(await attachmentStorage(false, dir), { totalBytes: 9, discardableBytes: 3, discardableCount: 1 })
  assert.deepEqual(await attachmentStorage(true, dir), { totalBytes: 6, discardableBytes: 0, discardableCount: 0 })
  await assert.rejects(settleAttachment(orphan.stageId, 'keep', dir))
  for (const file of [live, recent]) {
    await settleAttachment(file.stageId, 'keep', dir)
    assert.equal(await readFile(file.path, 'utf8'), 'abc')
  }
})

test('an old draft with a second hard link is never reclaimed', async () => {
  const dir = makeTempDir('attachment-orphan-link-')
  const file = await stageDroppedAttachment('linked.bin', 'YWJj', dir)
  await settleAttachment(file.stageId, 'discard', makeTempDir('attachment-other-'))
  const payload = join(dir, `draft-${file.stageId}`, file.name)
  await link(payload, join(dir, 'outside.bin'))
  const old = new Date(Date.now() - ORPHANED_DRAFT_AGE_MS - 1)
  await utimes(payload, old, old)
  assert.deepEqual(await attachmentStorage(true, dir), { totalBytes: 3, discardableBytes: 0, discardableCount: 0 })
  assert.equal(await readFile(payload, 'utf8'), 'abc')
})

test('cleanup preserves a changed payload rather than trusting its directory or an old receipt', async () => {
  const dir = makeTempDir('attachment-replaced-')
  const file = await stageDroppedAttachment('example.bin', 'YQ==', dir)
  await settleAttachment(file.stageId, 'discard', dir)
  const path = join(dir, `discard-${file.stageId}`, file.name)
  await writeFile(path, 'changed')
  assert.deepEqual(await attachmentStorage(true, dir), { totalBytes: 7, discardableBytes: 0, discardableCount: 0 })
  assert.equal(await readFile(path, 'utf8'), 'changed')
  await assert.rejects(settleAttachment('../example.bin', 'discard', dir), /receipt/)
})

test('stageDroppedAttachment rejects payloads exceeding MAX_ATTACHMENT_BYTES', async () => {
  const baseDir = makeTempDir('pi-stage-big-')
  const oversized = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1).toString('base64')
  await assert.rejects(() => stageDroppedAttachment('huge.xlsx', oversized, baseDir), /too large/i)
  const hugeBase64 = 'A'.repeat(Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4 + 8)
  await assert.rejects(() => stageDroppedAttachment('huge2.xlsx', hugeBase64, join(baseDir, 'sub')), /too large/i)
})
