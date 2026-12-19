import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildContextMentionAttachment,
  filterContextMentions,
  truncateContextText,
} from './context-mentions'

describe('filterContextMentions', () => {
  it('returns all built-in context mentions for an empty query', () => {
    assert.deepEqual(filterContextMentions('').map((item) => item.kind), ['diff', 'staged', 'terminal'])
  })

  it('filters case-insensitively by kind substring', () => {
    assert.deepEqual(filterContextMentions('DIF').map((item) => item.kind), ['diff'])
    assert.deepEqual(filterContextMentions('term').map((item) => item.kind), ['terminal'])
    assert.deepEqual(filterContextMentions('staged').map((item) => item.kind), ['staged'])
    assert.deepEqual(filterContextMentions('src/index.ts'), [])
  })
})

describe('truncateContextText', () => {
  it('returns content unchanged when within byte budget', () => {
    assert.equal(truncateContextText('hello', 100, 'head'), 'hello')
  })

  it('keeps the head for diffs and the tail for terminal output', () => {
    const text = 'START-' + 'x'.repeat(200) + '-END'
    const head = truncateContextText(text, 120, 'head')
    assert.ok(head.startsWith('START-'))
    assert.ok(head.includes('truncated'))
    assert.ok(new TextEncoder().encode(head).length <= 120)

    const tail = truncateContextText(text, 120, 'tail')
    assert.ok(tail.endsWith('-END'))
    assert.ok(tail.includes('truncated'))
    assert.ok(new TextEncoder().encode(tail).length <= 120)
  })
})

describe('buildContextMentionAttachment', () => {
  it('returns null for empty or whitespace content', () => {
    assert.equal(buildContextMentionAttachment('diff', '   \n\t  ', 1), null)
  })

  it('builds a text attachment with unique path and expected name', () => {
    const att = buildContextMentionAttachment('terminal', 'Error: fail\n  at a.ts:1  ', 42)
    assert.deepEqual(att, {
      kind: 'text',
      name: 'terminal-output.txt',
      path: 'context-mention://terminal/42',
      content: 'Error: fail\n  at a.ts:1',
    })
  })
})
