import assert from 'node:assert/strict'
import { test } from 'node:test'
import { history, summarize, WORKLOAD } from './four-chat-workload'
import { parseChatMessages } from '../chat-session-state'

test('each fixed pane history parses including tool calls, results and fenced answers', () => {
  const ids = new Set<string>()
  for (let pane = 0; pane < WORKLOAD.panes; pane++) {
    const raw = history(pane)
    assert.deepEqual(raw, history(pane))
    const parsed = parseChatMessages(raw)
    assert.equal(parsed.length, WORKLOAD.turns * 4)
    assert.equal(parsed[1].toolCalls?.[0].name, 'read')
    assert.equal(parsed[2].toolCallId, parsed[1].toolCalls?.[0].id)
    assert.match(parsed[3].content, /```ts/)
    raw.forEach(m => ids.add(m.id))
  }
  assert.equal(ids.size, WORKLOAD.turns * 4 * WORKLOAD.panes)
})

test('summaries use nearest-rank percentiles in milliseconds', () => {
  const values = Array.from({ length: 20 }, (_, i) => 20 - i)
  assert.deepEqual(summarize(values), { count: 20, unit: 'ms', p50: 10, p95: 19, max: 20 })
  assert.throws(() => summarize([]))
  assert.throws(() => summarize([NaN]))
})
