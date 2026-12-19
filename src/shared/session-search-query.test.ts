import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MIN_SESSION_SEARCH_QUERY_LENGTH, sessionSearchQuery } from './session-search-query'

test('a session search query is trimmed and must reach the minimum length', () => {
  assert.equal(sessionSearchQuery('  wallet  '), 'wallet')
  assert.equal(sessionSearchQuery(' a '), null)
  assert.equal(sessionSearchQuery('   '), null)
  assert.equal(sessionSearchQuery('x'.repeat(MIN_SESSION_SEARCH_QUERY_LENGTH)), 'x'.repeat(MIN_SESSION_SEARCH_QUERY_LENGTH))
})
