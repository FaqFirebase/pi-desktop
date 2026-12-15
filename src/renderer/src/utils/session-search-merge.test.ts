import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { SessionListItem, SessionSearchMatch } from '../../../shared/ipc-contracts'
import { mergeSessionSearchGroups } from './session-search-merge'
import { pathGroupKey } from '../../../shared/path-compare'

function makeSession(overrides: Partial<SessionListItem> & { path: string; sessionId: string }): SessionListItem {
  return {
    name: null,
    preview: null,
    lastModified: 1000,
    messageCount: 0,
    projectPath: '/repo/alpha',
    projectName: 'alpha',
    ...overrides,
  }
}

describe('mergeSessionSearchGroups', () => {
  it('deduplicates overlapping sessions, adds content-only sessions under their project, and sorts newest-first', () => {
    const s1 = makeSession({ path: '/sessions/a1.jsonl', sessionId: 'a1', lastModified: 200, projectPath: '/repo/alpha', projectName: 'alpha' })
    const s2 = makeSession({ path: '/sessions/a2.jsonl', sessionId: 'a2', lastModified: 500, projectPath: '/repo/alpha', projectName: 'alpha' })
    const s3 = makeSession({ path: '/sessions/b1.jsonl', sessionId: 'b1', lastModified: 800, projectPath: '/repo/beta', projectName: 'beta' })

    const matches: SessionSearchMatch[] = [
      { session: s1, role: 'user', snippet: 'hit in a1', matchStart: 0, matchLength: 3, matchCount: 2 },
      { session: s2, role: 'assistant', snippet: 'hit in a2', matchStart: 0, matchLength: 3, matchCount: 1 },
      { session: s3, role: 'user', snippet: 'hit in b1', matchStart: 0, matchLength: 3, matchCount: 4 },
    ]

    const merged = mergeSessionSearchGroups([['/repo/alpha', [s1]]], matches)
    assert.equal(merged.groups.length, 2)
    assert.equal(merged.groups[0][0], '/repo/beta')
    assert.deepEqual(merged.groups[0][1].map((s) => s.sessionId), ['b1'])
    assert.equal(merged.groups[1][0], '/repo/alpha')
    assert.deepEqual(merged.groups[1][1].map((s) => s.sessionId), ['a2', 'a1'])
    assert.equal(merged.matchByPath.get(pathGroupKey('/sessions/a1.jsonl'))?.matchCount, 2)
    assert.equal(merged.matchByPath.get(pathGroupKey('/sessions/b1.jsonl'))?.role, 'user')
  })
})
