import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildContextMentionAttachment,
  filterContextMentions,
  listMentionCandidates,
  MAX_CONTEXT_MENTION_BYTES,
  truncateContextText,
} from './context-mentions'

describe('filterContextMentions', () => {
  it('offers no context mention for a bare @', () => {
    assert.deepEqual(filterContextMentions(''), [])
    assert.deepEqual(filterContextMentions('  '), [])
  })

  it('matches case-insensitively by kind prefix only', () => {
    assert.deepEqual(filterContextMentions('DIF').map((item) => item.kind), ['diff'])
    assert.deepEqual(filterContextMentions('term').map((item) => item.kind), ['terminal'])
    assert.deepEqual(filterContextMentions('staged').map((item) => item.kind), ['staged'])
    assert.deepEqual(filterContextMentions('d').map((item) => item.kind), ['diff'])
    assert.deepEqual(filterContextMentions('ed'), [])
    assert.deepEqual(filterContextMentions('src/index.ts'), [])
  })
})

describe('listMentionCandidates', () => {
  it('shows no rows until the file search of the mention answers', () => {
    assert.deepEqual(listMentionCandidates('d', null, true), [])
  })

  it('lists context mentions before file results once files arrive', () => {
    const rows = listMentionCandidates('d', ['docs/a.md'], true)
    assert.deepEqual(rows.map((row) => row.kind === 'context' ? row.option.token : row.file), ['@diff', 'docs/a.md'])
  })

  it('leaves context mentions out when the composer cannot read them', () => {
    assert.deepEqual(listMentionCandidates('d', ['docs/a.md'], false), [{ kind: 'file', file: 'docs/a.md' }])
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
  it('caps the text at the prompt size limit with a truncation note', () => {
    const att = buildContextMentionAttachment('diff', 'x'.repeat(MAX_CONTEXT_MENTION_BYTES * 2), 1)
    assert.ok(att?.kind === 'text')
    assert.ok(new TextEncoder().encode(att.content).length <= MAX_CONTEXT_MENTION_BYTES)
    assert.ok(att.content.endsWith('prompt size limit]'))
  })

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
