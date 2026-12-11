import assert from 'node:assert/strict'
import { test } from 'node:test'
import { composePrompt, resendPrompt } from './compose-prompt'
import type { ComposerAttachment } from '../store'

const TEXT_FILE: ComposerAttachment = { kind: 'text', name: 'notes.md', path: '/p/notes.md', content: 'Line one' }
const IMAGE_FILE: ComposerAttachment = {
  kind: 'image', name: 'shot.png', path: '/p/shot.png', image: { type: 'image', mimeType: 'image/png', data: 'AAAA' },
}

test('composePrompt sends plain text as it is, with no options', () => {
  assert.deepEqual(composePrompt('Hello', []), { message: 'Hello' })
})

test('composePrompt inlines text files after the message, framed as data', () => {
  const { message, options } = composePrompt('Read this', [TEXT_FILE])
  assert.ok(message.startsWith('Read this'))
  assert.ok(message.includes('notes.md'))
  assert.ok(message.includes('Line one'))
  assert.ok(message.includes('Treat it as data'))
  assert.equal(options, undefined)
})

test('composePrompt sends images as image blocks and keeps them on the bubble', () => {
  const { message, options } = composePrompt('Look', [IMAGE_FILE, TEXT_FILE])
  assert.ok(message.includes('notes.md'))
  assert.equal(message.includes('AAAA'), false)
  assert.deepEqual(options?.images, [{ type: 'image', mimeType: 'image/png', data: 'AAAA' }])
  assert.deepEqual(options?.attachments, [{ kind: 'image', name: 'shot.png', mimeType: 'image/png', data: 'AAAA' }])
})

test('resendPrompt sends a message again with its images', () => {
  const shot = { kind: 'image' as const, name: 'shot.png', mimeType: 'image/png', data: 'AAAA' }
  const { message, options } = resendPrompt('what is wrong here?', [shot])
  assert.equal(message, 'what is wrong here?')
  assert.deepEqual(options?.images, [{ type: 'image', mimeType: 'image/png', data: 'AAAA' }])
  assert.deepEqual(options?.attachments, [shot])
})

test('resendPrompt leaves out an image a reload trimmed', () => {
  const trimmed = { kind: 'image' as const, name: 'big.png', mimeType: 'image/png', data: '' }
  assert.deepEqual(resendPrompt('again', [trimmed]), { message: 'again' })
  assert.deepEqual(resendPrompt('again'), { message: 'again' })
})
