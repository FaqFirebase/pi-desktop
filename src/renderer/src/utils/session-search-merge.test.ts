import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { SessionListItem, SessionSearchMatch } from '../../../shared/ipc-contracts'
import {
  currentSearchMatches,
  groupSessionsByProject,
  mergeSessionSearchGroups,
  sessionSearchRequest,
  UNKNOWN_PROJECT_GROUP,
  type SessionContentSearch,
} from './session-search-merge'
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

describe('groupSessionsByProject', () => {
  it('groups by project, files an empty project as unknown, drops repeats, and puts the newest group first', () => {
    const a = makeSession({ path: '/sessions/a.jsonl', sessionId: 'a', lastModified: 100, projectPath: '/repo/alpha' })
    const b = makeSession({ path: '/sessions/b.jsonl', sessionId: 'b', lastModified: 900, projectPath: '' })
    const c = makeSession({ path: '/sessions/c.jsonl', sessionId: 'c', lastModified: 300, projectPath: '/repo/alpha' })
    const groups = groupSessionsByProject([a, b, c, a])
    assert.deepEqual(groups.map(([project]) => project), [UNKNOWN_PROJECT_GROUP, '/repo/alpha'])
    assert.deepEqual(groups[1][1].map((s) => s.sessionId), ['a', 'c'])
  })
})

describe('sessionSearchRequest', () => {
  const base = { query: '  retry  ', workspacePath: '/repo/alpha', includeArchived: false }

  it('searches all projects in the All scope and the workspace in the Current scope', () => {
    assert.deepEqual(sessionSearchRequest({ ...base, scope: 'all' }), { query: 'retry', includeArchived: false })
    assert.deepEqual(sessionSearchRequest({ ...base, scope: 'current' }), {
      query: 'retry',
      projectPath: '/repo/alpha',
      includeArchived: false,
    })
  })

  it('searches nothing for a short query or a Current scope with no workspace', () => {
    assert.equal(sessionSearchRequest({ ...base, query: 'r', scope: 'all' }), null)
    assert.equal(sessionSearchRequest({ ...base, workspacePath: undefined, scope: 'current' }), null)
  })
})

describe('currentSearchMatches', () => {
  const session = makeSession({ path: '/sessions/a.jsonl', sessionId: 'a' })
  const match: SessionSearchMatch = { session, role: 'user', snippet: 'retry', matchStart: 0, matchLength: 5, matchCount: 1 }
  const answered: SessionContentSearch = { request: { query: 'retry', includeArchived: false }, matches: [match] }

  it('gives the matches only for the request they answer', () => {
    assert.deepEqual(currentSearchMatches(answered, { query: 'retry', includeArchived: false }), [match])
    assert.equal(currentSearchMatches(answered, { query: 'retry b', includeArchived: false }), null)
    assert.equal(currentSearchMatches(answered, { query: 'retry', projectPath: '/repo/alpha', includeArchived: false }), null)
    assert.equal(currentSearchMatches(null, { query: 'retry', includeArchived: false }), null)
  })

  it('gives no matches when no search runs', () => {
    assert.deepEqual(currentSearchMatches(answered, null), [])
  })
})
