import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseAgentMessage } from './message-parsing'
import { PI_CONTINUE_PROMPT } from '../../shared/continue-turn'
import { buildPlanningPrompt } from '../../shared/planning-prompt'
import { IMPORTED_MESSAGE_API, IMPORTED_MESSAGE_MODEL, IMPORTED_MESSAGE_PROVIDER } from '../../shared/chat-import'

test('parses user image blocks into named attachments', () => {
  const parsed = parseAgentMessage({
    role: 'user',
    id: 'user-1',
    timestamp: 123,
    content: [
      { type: 'text', text: 'can you see the image?' },
      { type: 'image', mimeType: 'image/png', data: 'abc123' },
    ],
  })

  assert.equal(parsed?.role, 'user')
  assert.equal(parsed?.content, 'can you see the image?')
  assert.deepEqual(parsed?.attachments, [
    { kind: 'image', name: 'Image 1', mimeType: 'image/png', data: 'abc123' },
  ])
})

test('keeps a provided attachment name and numbers unnamed ones', () => {
  const parsed = parseAgentMessage({
    role: 'user',
    content: [
      { type: 'image', mimeType: 'image/png', data: 'a', name: 'shot.png' },
      { type: 'image', mimeType: 'image/jpeg', data: 'b' },
    ],
  })

  assert.deepEqual(parsed?.attachments, [
    { kind: 'image', name: 'shot.png', mimeType: 'image/png', data: 'a' },
    { kind: 'image', name: 'Image 2', mimeType: 'image/jpeg', data: 'b' },
  ])
})

test('user message without images has no attachments', () => {
  const parsed = parseAgentMessage({ role: 'user', content: [{ type: 'text', text: 'hi' }] })
  assert.equal(parsed?.attachments, undefined)
})

test('ignores image blocks missing mimeType or data', () => {
  const parsed = parseAgentMessage({
    role: 'user',
    content: [
      { type: 'image', mimeType: 'image/png' },
      { type: 'image', data: 'no-mime' },
    ],
  })
  assert.equal(parsed?.attachments, undefined)
})

test('parses assistant text, thinking, tool calls, and model metadata', () => {
  const parsed = parseAgentMessage({
    role: 'assistant',
    model: 'gpt-5.5',
    provider: 'openai-codex',
    content: [
      { type: 'thinking', thinking: 'hmm' },
      { type: 'text', text: 'answer' },
      { type: 'toolCall', id: 't1', name: 'bash', arguments: { cmd: 'ls' } },
    ],
  })

  assert.equal(parsed?.role, 'assistant')
  assert.equal(parsed?.content, 'answer')
  assert.equal(parsed?.thinking, 'hmm')
  assert.equal(parsed?.model, 'gpt-5.5')
  assert.equal(parsed?.provider, 'openai-codex')
  assert.deepEqual(parsed?.toolCalls, [
    { id: 't1', name: 'bash', arguments: JSON.stringify({ cmd: 'ls' }) },
  ])
})

test('parses toolResult text content', () => {
  const parsed = parseAgentMessage({ role: 'toolResult', content: [{ type: 'text', text: 'output' }] })
  assert.equal(parsed?.role, 'toolResult')
  assert.equal(parsed?.content, 'output')
})

test('parses toolResult image blocks into attachments', () => {
  const parsed = parseAgentMessage({
    role: 'toolResult',
    toolCallId: 'read-1',
    toolName: 'read',
    content: [
      { type: 'text', text: 'Read image file [image/png]' },
      { type: 'image', mimeType: 'image/png', data: 'abc123' },
    ],
  })
  assert.equal(parsed?.content, 'Read image file [image/png]')
  assert.deepEqual(parsed?.attachments, [
    { kind: 'image', name: 'Image 1', mimeType: 'image/png', data: 'abc123' },
  ])
})

test('a toolResult image trimmed on reload keeps an attachment without data', () => {
  const parsed = parseAgentMessage({
    role: 'toolResult',
    content: [{ type: 'image', mimeType: 'image/jpeg', data: '', _omitted: true }],
  })
  assert.deepEqual(parsed?.attachments, [{ kind: 'image', name: 'Image 1', mimeType: 'image/jpeg', data: '' }])
})

test('a text-only toolResult has no attachments', () => {
  assert.equal(parseAgentMessage({ role: 'toolResult', content: [{ type: 'text', text: 'output' }] })?.attachments, undefined)
})

test('a user message Pi expanded from /skill: shows as the typed command', () => {
  const parsed = parseAgentMessage({
    role: 'user',
    content: '<skill name="review" location="/skills/review/SKILL.md">\nReview the diff.\n</skill>\n\ncheck the tests',
  })
  assert.equal(parsed?.content, '/skill:review check the tests')
})

test('a planning-mode user message shows only what was typed', () => {
  const parsed = parseAgentMessage({ role: 'user', content: buildPlanningPrompt('map the build steps') })
  assert.equal(parsed?.content, 'map the build steps')
})

test('a user message that only mentions planning mode keeps its text', () => {
  const text = 'Why does it say You are in read-only planning mode.?'
  assert.equal(parseAgentMessage({ role: 'user', content: text })?.content, text)
})

test('returns null for non-objects and unknown roles', () => {
  assert.equal(parseAgentMessage(null), null)
  assert.equal(parseAgentMessage('nope'), null)
  assert.equal(parseAgentMessage({ role: 'mystery' }), null)
})

test('a reloaded answer the user stopped keeps its stopped mark', () => {
  const stopped = parseAgentMessage({ role: 'assistant', stopReason: 'aborted', content: [{ type: 'text', text: 'Half' }] })
  assert.equal(stopped?.stopped, true)
  const finished = parseAgentMessage({ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'All' }] })
  assert.equal(finished?.stopped, undefined)
})

test('imported assistant messages have no model', () => {
  const parsed = parseAgentMessage({
    role: 'assistant',
    content: [{ type: 'text', text: 'from an imported chat' }],
    api: IMPORTED_MESSAGE_API,
    provider: IMPORTED_MESSAGE_PROVIDER,
    model: IMPORTED_MESSAGE_MODEL,
  })
  assert.equal(parsed?.content, 'from an imported chat')
  assert.equal(parsed?.model, undefined)
})

test('hides the Pi continue prompt and OMP synthetic user messages', () => {
  assert.equal(parseAgentMessage({ role: 'user', content: [{ type: 'text', text: PI_CONTINUE_PROMPT }] }), null)
  assert.equal(parseAgentMessage({ role: 'user', content: 'Go on.', synthetic: true }), null)
  assert.equal(parseAgentMessage({ role: 'user', content: 'Go on.' })?.content, 'Go on.')
})
