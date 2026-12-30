import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findCaseInsensitiveMatches } from './case-insensitive-matches'

const matchedText = (text: string, query: string): string[] =>
  findCaseInsensitiveMatches(text, query).map(({ start, end }) => text.slice(start, end))

test('matches ignore case and return offsets into the original text', () => {
  assert.deepEqual(findCaseInsensitiveMatches('Foo bar FOO', 'foo'), [{ start: 0, end: 3 }, { start: 8, end: 11 }])
  assert.deepEqual(matchedText('Foo bar FOO', 'FoO'), ['Foo', 'FOO'])
})

test('a character that grows when lowercased does not shift later matches', () => {
  const text = 'İzmir dosyası'
  assert.notEqual(text.toLowerCase().length, text.length)
  const matches = findCaseInsensitiveMatches(text, 'dosyası')
  assert.deepEqual(matches, [{ start: 6, end: 13 }])
  assert.ok(matches.every(({ end }) => end <= text.length))
  assert.deepEqual(matchedText(text, 'izmir'), [])
  assert.deepEqual(matchedText(text, 'İzmir'), ['İzmir'])
})

test('a match that ends inside a grown character covers the whole character', () => {
  assert.deepEqual(matchedText('xİy', 'xi'), ['xİ'])
})

test('an empty query has no matches', () => {
  assert.deepEqual(findCaseInsensitiveMatches('abc', ''), [])
})
