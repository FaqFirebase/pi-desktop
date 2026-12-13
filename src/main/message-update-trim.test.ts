import assert from 'node:assert/strict'
import { test } from 'node:test'
import { trimMessageUpdate } from './message-update-trim'

const answer = { role: 'assistant', content: [{ type: 'text', text: 'Hello wor' }] }

test('a text delta loses both copies of the message and keeps its delta', () => {
  const event = trimMessageUpdate({
    type: 'message_update',
    message: answer,
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'ld', partial: answer },
  })
  assert.deepEqual(event, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'ld' } })
})

test('a streaming tool call keeps its id and name, not its growing arguments', () => {
  const call = { type: 'toolCall', id: 'write-1', name: 'write', arguments: { path: 'a.ts', content: 'export const x = 1' } }
  const partial = { role: 'assistant', content: [{ type: 'text', text: 'Writing' }, call] }
  const event = trimMessageUpdate({
    type: 'message_update',
    message: partial,
    assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 1, delta: '"x = 1"', partial },
  })
  assert.deepEqual(event, {
    type: 'message_update',
    assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 1, delta: '"x = 1"', toolCall: { id: 'write-1', name: 'write' } },
  })
})

test('toolcall_end keeps the whole call, from the event or from the message', () => {
  const call = { type: 'toolCall', id: 'read-1', name: 'read', arguments: { path: 'a.ts' } }
  const partial = { role: 'assistant', content: [call] }
  const own = trimMessageUpdate({
    type: 'message_update', message: partial,
    assistantMessageEvent: { type: 'toolcall_end', contentIndex: 0, toolCall: call, partial },
  }) as { assistantMessageEvent: Record<string, unknown> }
  assert.deepEqual(own.assistantMessageEvent, { type: 'toolcall_end', contentIndex: 0, toolCall: call })
  const fromMessage = trimMessageUpdate({
    type: 'message_update', message: partial,
    assistantMessageEvent: { type: 'toolcall_end', contentIndex: 0, partial },
  }) as { assistantMessageEvent: Record<string, unknown> }
  assert.deepEqual(fromMessage.assistantMessageEvent, { type: 'toolcall_end', contentIndex: 0, toolCall: call })
})

test('other events pass through untouched', () => {
  const end = { type: 'message_end', message: answer }
  assert.equal(trimMessageUpdate(end), end)
  assert.deepEqual(end, { type: 'message_end', message: answer })
})
