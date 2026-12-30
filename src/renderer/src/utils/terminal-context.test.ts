import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  extractTerminalContext,
  readWorkspaceTerminalContext,
  registerWorkspaceTerminalReader,
  unregisterWorkspaceTerminalReader,
  type TerminalBufferLineLike,
  type TerminalReadable,
} from './terminal-context'

function makeTerminal(rows: Array<{ text: string; wrapped?: boolean }>, selection = ''): TerminalReadable {
  const lines: TerminalBufferLineLike[] = rows.map((row) => ({
    isWrapped: Boolean(row.wrapped),
    translateToString: (trimRight?: boolean) => (trimRight ? row.text.trimEnd() : row.text),
  }))
  return {
    getSelection: () => selection,
    buffer: {
      active: {
        length: lines.length,
        getLine: (y: number) => lines[y],
      },
    },
  }
}

describe('extractTerminalContext', () => {
  it('prefers the active selection when non-empty', () => {
    const term = makeTerminal([{ text: 'other line' }], 'TypeError: boom\n  at foo.ts:12  ')
    assert.equal(extractTerminalContext(term), 'TypeError: boom\n  at foo.ts:12')
  })

  it('falls back to buffer tail when selection is whitespace only', () => {
    const term = makeTerminal([
      { text: '$ npm test' },
      { text: 'FAIL src/foo.test.ts' },
      { text: '   ' },
      { text: '' },
    ], '   \n ')
    assert.equal(extractTerminalContext(term), '$ npm test\nFAIL src/foo.test.ts')
  })

  it('joins soft-wrapped lines and respects maxLines', () => {
    const term = makeTerminal([
      { text: 'line 1' },
      { text: 'line 2 ' },
      { text: 'continued', wrapped: true },
      { text: 'line 3' },
    ])
    assert.equal(extractTerminalContext(term, 2), 'line 2 continued\nline 3')
  })

  it('returns empty string for an empty buffer', () => {
    const term = makeTerminal([{ text: '' }, { text: '   ' }])
    assert.equal(extractTerminalContext(term), '')
  })
})

describe('workspace terminal reader registry', () => {
  it('reads registered output and ignores mismatched unregisters', () => {
    const first = () => 'first output'
    const second = () => 'second output'
    registerWorkspaceTerminalReader('ws-1', first)
    assert.equal(readWorkspaceTerminalContext('ws-1'), 'first output')

    registerWorkspaceTerminalReader('ws-1', second)
    unregisterWorkspaceTerminalReader('ws-1', first)
    assert.equal(readWorkspaceTerminalContext('ws-1'), 'second output')

    unregisterWorkspaceTerminalReader('ws-1', second)
    assert.equal(readWorkspaceTerminalContext('ws-1'), '')
  })
})
