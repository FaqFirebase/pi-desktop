import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  addDiffReviewComment,
  clearDiffReviewComments,
  diffLineReviewTarget,
  diffReviewAnchorKey,
  diffReviewComments,
  formatDiffReviewPrompt,
  partitionReviewComments,
  removeDiffReviewComment,
  subscribeDiffReviewComments,
  type DiffReviewComment,
  type DiffReviewTarget,
} from './diff-review'

describe('diffLineReviewTarget', () => {
  it('returns null for hunk and header rows', () => {
    assert.equal(diffLineReviewTarget('working', 'src/a.ts', { type: 'hunk', content: '@@ -1,2 +1,2 @@' }), null)
    assert.equal(diffLineReviewTarget('working', 'src/a.ts', { type: 'header', content: '--- a/src/a.ts' }), null)
  })

  it('maps removed lines to old side and added/context lines to new side', () => {
    assert.deepEqual(
      diffLineReviewTarget('working', 'src/a.ts', { type: 'remove', content: 'old()', oldLine: 12 }),
      { mode: 'working', filePath: 'src/a.ts', linePath: 'src/a.ts', side: 'old', lineNumber: 12, lineContent: 'old()' },
    )
    assert.deepEqual(
      diffLineReviewTarget('staged', 'src/a.ts', { type: 'add', content: 'new()', newLine: 14 }),
      { mode: 'staged', filePath: 'src/a.ts', linePath: 'src/a.ts', side: 'new', lineNumber: 14, lineContent: 'new()' },
    )
    assert.deepEqual(
      diffLineReviewTarget('working', 'src/a.ts', { type: 'context', content: 'keep()', oldLine: 15, newLine: 16 }),
      { mode: 'working', filePath: 'src/a.ts', linePath: 'src/a.ts', side: 'new', lineNumber: 16, lineContent: 'keep()' },
    )
  })

  it('counts a removed line of a renamed file in the old path', () => {
    assert.equal(
      diffLineReviewTarget('working', 'src/new.ts', { type: 'remove', content: 'x', oldLine: 3 }, 'src/old.ts')?.linePath,
      'src/old.ts',
    )
    assert.equal(
      diffLineReviewTarget('working', 'src/new.ts', { type: 'add', content: 'x', newLine: 3 }, 'src/old.ts')?.linePath,
      'src/new.ts',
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
      { id: '1', mode: 'working', filePath: 'src/a.ts', linePath: 'src/a.ts', side: 'new', lineNumber: 5, lineContent: 'const ok = 1', body: 'nice' },
      { id: '2', mode: 'working', filePath: 'src/a.ts', linePath: 'src/a.ts', side: 'new', lineNumber: 6, lineContent: 'const oldText = 2', body: 'stale' },
      { id: '3', mode: 'staged', filePath: 'src/a.ts', linePath: 'src/a.ts', side: 'new', lineNumber: 5, lineContent: 'const ok = 1', body: 'staged only' },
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
      id: '1', mode: 'working', filePath: 'a.ts', linePath: 'a.ts', side: 'new', lineNumber: 1, lineContent: 'x', body: '   ',
    }]), '')
  })

  it('groups by file, sorts by line number, and handles backticks safely', () => {
    const comments: DiffReviewComment[] = [
      {
        id: '1',
        mode: 'working',
        filePath: 'src/app.ts',
        linePath: 'src/app.ts',
        side: 'new',
        lineNumber: 42,
        lineContent: '  const msg = `hello ${name}`',
        body: 'Extract this template into a helper.',
      },
      {
        id: '2',
        mode: 'working',
        filePath: 'src/app.ts',
        linePath: 'src/app.ts',
        side: 'old',
        lineNumber: 10,
        lineContent: '  cleanup()',
        body: 'Keep this cleanup call.\nIt prevents a leak.',
      },
      {
        id: '3',
        mode: 'staged',
        filePath: 'src/utils.ts',
        linePath: 'src/utils.ts',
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
      'File: `src/app.ts` (unstaged changes)',
      '- removed line 10 (`cleanup()`):',
      '  Keep this cleanup call.',
      '  It prevents a leak.',
      '- line 42 (``` const msg = `hello ${name}` ```):',
      '  Extract this template into a helper.',
      '',
      'File: `src/utils.ts` (staged changes)',
      '- line 5:',
      '  Add a null check here.',
    ].join('\n'))
  })

  it('keeps the comments of each diff mode apart and names old paths of renamed files', () => {
    const base = { body: 'note', lineContent: '' }
    const comments: DiffReviewComment[] = [
      { ...base, id: '1', mode: 'staged', filePath: 'src/a.ts', linePath: 'src/a.ts', side: 'new', lineNumber: 2 },
      { ...base, id: '2', mode: 'working', filePath: 'src/a.ts', linePath: 'src/a.ts', side: 'new', lineNumber: 1 },
      { ...base, id: '3', mode: 'working', filePath: 'src/new.ts', linePath: 'src/old.ts', side: 'old', lineNumber: 4 },
    ]
    assert.equal(formatDiffReviewPrompt(comments), [
      'Please address these diff review comments:',
      '',
      'File: `src/a.ts` (staged changes)',
      '- line 2:',
      '  note',
      '',
      'File: `src/a.ts` (unstaged changes)',
      '- line 1:',
      '  note',
      '',
      'File: `src/new.ts` (unstaged changes)',
      '- removed line 4 of `src/old.ts`:',
      '  note',
    ].join('\n'))
  })

  it('orders comments on one line the same whatever the input order', () => {
    const base = { mode: 'working' as const, filePath: 'a.ts', linePath: 'a.ts', lineNumber: 7, lineContent: '' }
    const comments: DiffReviewComment[] = [
      { ...base, id: '1', side: 'new', body: 'new first' },
      { ...base, id: '2', side: 'old', body: 'old' },
      { ...base, id: '3', side: 'new', body: 'new second' },
    ]
    const expected = formatDiffReviewPrompt(comments)
    assert.equal(formatDiffReviewPrompt([comments[1], comments[0], comments[2]]), expected)
    assert.ok(expected.indexOf('old') < expected.indexOf('new first'))
    assert.ok(expected.indexOf('new first') < expected.indexOf('new second'))
  })
})

describe('diff review comment store', () => {
  const target: DiffReviewTarget = {
    mode: 'working', filePath: 'a.ts', linePath: 'a.ts', side: 'new', lineNumber: 1, lineContent: 'x',
  }

  it('keeps comments per workspace until they are removed or cleared', () => {
    let notified = 0
    const unsubscribe = subscribeDiffReviewComments(() => { notified += 1 })
    addDiffReviewComment('ws-a', target, '  first  ')
    addDiffReviewComment('ws-a', target, '   ')
    addDiffReviewComment('ws-b', target, 'other workspace')
    assert.deepEqual(diffReviewComments('ws-a').map((comment) => comment.body), ['first'])
    assert.deepEqual(diffReviewComments('ws-b').map((comment) => comment.body), ['other workspace'])
    assert.equal(notified, 2)

    const snapshot = diffReviewComments('ws-a')
    assert.equal(diffReviewComments('ws-a'), snapshot, 'an unchanged store returns the same array')

    removeDiffReviewComment('ws-a', snapshot[0].id)
    assert.deepEqual(diffReviewComments('ws-a'), [])
    clearDiffReviewComments('ws-b')
    assert.deepEqual(diffReviewComments('ws-b'), [])
    assert.deepEqual(diffReviewComments(undefined), [])
    unsubscribe()
  })
})
