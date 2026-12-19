import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  diffLineReviewTarget,
  diffReviewAnchorKey,
  formatDiffReviewPrompt,
  partitionReviewComments,
  type DiffReviewComment,
} from './diff-review'

describe('diffLineReviewTarget', () => {
  it('returns null for hunk and header rows', () => {
    assert.equal(diffLineReviewTarget('working', 'src/a.ts', { type: 'hunk', content: '@@ -1,2 +1,2 @@' }), null)
    assert.equal(diffLineReviewTarget('working', 'src/a.ts', { type: 'header', content: '--- a/src/a.ts' }), null)
  })

  it('maps removed lines to old side and added/context lines to new side', () => {
    assert.deepEqual(
      diffLineReviewTarget('working', 'src/a.ts', { type: 'remove', content: 'old()', oldLine: 12 }),
      { mode: 'working', filePath: 'src/a.ts', side: 'old', lineNumber: 12, lineContent: 'old()' },
    )
    assert.deepEqual(
      diffLineReviewTarget('staged', 'src/a.ts', { type: 'add', content: 'new()', newLine: 14 }),
      { mode: 'staged', filePath: 'src/a.ts', side: 'new', lineNumber: 14, lineContent: 'new()' },
    )
    assert.deepEqual(
      diffLineReviewTarget('working', 'src/a.ts', { type: 'context', content: 'keep()', oldLine: 15, newLine: 16 }),
      { mode: 'working', filePath: 'src/a.ts', side: 'new', lineNumber: 16, lineContent: 'keep()' },
    )
  })
})

describe('diffReviewAnchorKey', () => {
  it('distinguishes old/new sides and working/staged modes for the same line', () => {
    assert.notEqual(
      diffReviewAnchorKey('working', 'src/a.ts', 'old', 10),
      diffReviewAnchorKey('working', 'src/a.ts', 'new', 10),
    )
    assert.notEqual(
      diffReviewAnchorKey('working', 'src/a.ts', 'new', 10),
      diffReviewAnchorKey('staged', 'src/a.ts', 'new', 10),
    )
  })
})

describe('partitionReviewComments', () => {
  it('anchors matching lines, marks modified lines stale, and ignores the other mode', () => {
    const files = [{
      label: 'src/a.ts',
      hunks: [[
        { type: 'add' as const, content: 'const ok = 1', newLine: 5 },
        { type: 'add' as const, content: 'const shifted = 2', newLine: 6 },
      ]],
    }]
    const comments: DiffReviewComment[] = [
      { id: '1', mode: 'working', filePath: 'src/a.ts', side: 'new', lineNumber: 5, lineContent: 'const ok = 1', body: 'nice' },
      { id: '2', mode: 'working', filePath: 'src/a.ts', side: 'new', lineNumber: 6, lineContent: 'const oldText = 2', body: 'stale' },
      { id: '3', mode: 'staged', filePath: 'src/a.ts', side: 'new', lineNumber: 5, lineContent: 'const ok = 1', body: 'staged only' },
    ]
    const result = partitionReviewComments(comments, files, 'working')
    const key5 = diffReviewAnchorKey('working', 'src/a.ts', 'new', 5)
    assert.deepEqual(result.anchoredByKey.get(key5)?.map((c) => c.id), ['1'])
    assert.deepEqual(result.staleInMode.map((c) => c.id), ['2'])
  })
})

describe('formatDiffReviewPrompt', () => {
  it('returns empty string when there are no non-empty comments', () => {
    assert.equal(formatDiffReviewPrompt([]), '')
    assert.equal(formatDiffReviewPrompt([{
      id: '1', mode: 'working', filePath: 'a.ts', side: 'new', lineNumber: 1, lineContent: 'x', body: '   ',
    }]), '')
  })

  it('groups by file, sorts by line number, and handles backticks safely', () => {
    const comments: DiffReviewComment[] = [
      {
        id: '1',
        mode: 'working',
        filePath: 'src/app.ts',
        side: 'new',
        lineNumber: 42,
        lineContent: '  const msg = `hello ${name}`',
        body: 'Extract this template into a helper.',
      },
      {
        id: '2',
        mode: 'working',
        filePath: 'src/app.ts',
        side: 'old',
        lineNumber: 10,
        lineContent: '  cleanup()',
        body: 'Keep this cleanup call.\nIt prevents a leak.',
      },
      {
        id: '3',
        mode: 'staged',
        filePath: 'src/utils.ts',
        side: 'new',
        lineNumber: 5,
        lineContent: '',
        body: 'Add a null check here.',
      },
    ]

    const formatted = formatDiffReviewPrompt(comments)
    assert.equal(formatted, [
      'Please address these diff review comments:',
      '',
      'File: `src/app.ts`',
      '- removed line 10 (`cleanup()`):',
      '  Keep this cleanup call.',
      '  It prevents a leak.',
      '- line 42 (``` const msg = `hello ${name}` ```):',
      '  Extract this template into a helper.',
      '',
      'File: `src/utils.ts`',
      '- line 5:',
      '  Add a null check here.',
    ].join('\n'))
  })
})
