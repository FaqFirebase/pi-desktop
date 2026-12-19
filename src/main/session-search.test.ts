import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionListItem } from '../shared/ipc-contracts'
import { PI_CONTINUE_PROMPT } from '../shared/continue-turn'
import { PLANNING_PREAMBLE_OPENING, PLANNING_PREAMBLE_SENTINEL } from '../shared/session-preview'
import {
  buildSearchSnippet,
  createLatestSearchSignals,
  extractConversationMessage,
  searchSessionFile,
  searchSessionsContent,
} from './session-search'

const SKILL_BODY = '<skill name="review" location="/skills/review/SKILL.md">\nCheck the wallet code.\n</skill>'

function userRecord(content: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: 'message', message: { role: 'user', content, ...extra } }
}

function makeSession(path: string, id: string, lastModified: number): SessionListItem {
  return {
    path,
    name: null,
    preview: null,
    sessionId: id,
    lastModified,
    messageCount: 0,
    projectPath: '/tmp/project',
    projectName: 'project',
  }
}

describe('extractConversationMessage', () => {
  it('extracts string content for user and assistant messages and skips non-text blocks', () => {
    assert.deepEqual(
      extractConversationMessage({ type: 'message', message: { role: 'user', content: '  hello world  ' } }),
      { role: 'user', text: 'hello world' }
    )
    assert.deepEqual(
      extractConversationMessage({
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'secret thought' },
            { type: 'text', text: 'Visible answer' },
            { type: 'toolCall', name: 'read', arguments: { path: 'a.ts' } },
          ],
        },
      }),
      { role: 'assistant', text: 'Visible answer' }
    )
    assert.equal(
      extractConversationMessage({ type: 'message', message: { role: 'toolResult', content: 'tool output' } }),
      null
    )
    assert.equal(extractConversationMessage({ type: 'session', id: 'abc' }), null)
  })

  it('searches user text as the chat shows it, without hidden or injected text', () => {
    assert.equal(extractConversationMessage(userRecord(PI_CONTINUE_PROMPT)), null)
    assert.equal(extractConversationMessage(userRecord('Resume the task.', { synthetic: true })), null)
    assert.deepEqual(
      extractConversationMessage(userRecord(`${PLANNING_PREAMBLE_OPENING} Plan only.\n${PLANNING_PREAMBLE_SENTINEL} fix the parser`)),
      { role: 'user', text: 'fix the parser' }
    )
    assert.deepEqual(
      extractConversationMessage(userRecord([{ type: 'text', text: `${SKILL_BODY}\n\nwallet first` }])),
      { role: 'user', text: '/skill:review wallet first' }
    )
  })
})

describe('buildSearchSnippet', () => {
  it('centers around the match, collapses whitespace, and reports exact offsets', () => {
    const text = 'prefix '.repeat(20) + 'Fix\n\tthe   WALLET_TOKEN bug in parser' + ' suffix'.repeat(20)
    const idx = text.toLowerCase().indexOf('wallet_token')
    const { snippet, matchStart, matchLength } = buildSearchSnippet(text, idx, 'wallet_token'.length)

    assert.ok(snippet.startsWith('…'))
    assert.ok(snippet.endsWith('…'))
    assert.equal(snippet.slice(matchStart, matchStart + matchLength), 'WALLET_TOKEN')
    assert.ok(!snippet.includes('\n'))
  })
})

describe('searchSessionFile & searchSessionsContent', () => {
  it('matches case-insensitively across JSONL records, counts occurrences, and ignores thinking/corrupt lines', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pi-session-search-'))
    try {
      const older = join(dir, 'older.jsonl')
      const newer = join(dir, 'newer.jsonl')
      const skipped = join(dir, 'skipped.jsonl')

      await writeFile(
        older,
        [
          JSON.stringify({ type: 'session', id: 's1', cwd: '/tmp/project' }),
          JSON.stringify({
            type: 'message',
            message: { role: 'user', content: 'How does retry backoff work in worker?' },
          }),
          '{corrupt partial json line',
          JSON.stringify({
            type: 'message',
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: 'Retry backoff doubles delay on every retry backoff attempt.' }],
            },
          }),
        ].join('\n'),
        'utf8'
      )

      await writeFile(
        newer,
        [
          JSON.stringify({ type: 'session', id: 's2', cwd: '/tmp/project' }),
          JSON.stringify({
            type: 'message',
            message: {
              role: 'assistant',
              content: [{ type: 'thinking', thinking: 'retry backoff only in thinking' }],
            },
          }),
        ].join('\n'),
        'utf8'
      )

      await writeFile(
        skipped,
        [
          JSON.stringify({ type: 'session', id: 's3', cwd: '/tmp/project' }),
          JSON.stringify({
            type: 'message',
            message: { role: 'user', content: 'Second session mentioning Retry Backoff once.' },
          }),
        ].join('\n'),
        'utf8'
      )

      const hit = await searchSessionFile(older, 'retry backoff')
      assert.ok(hit)
      assert.equal(hit.role, 'user')
      assert.equal(hit.matchCount, 3)
      assert.equal(hit.snippet.slice(hit.matchStart, hit.matchStart + hit.matchLength).toLowerCase(), 'retry backoff')

      const candidates = [
        makeSession(newer, 's2', 300),
        makeSession(skipped, 's3', 200),
        makeSession(older, 's1', 100),
      ]
      const matches = await searchSessionsContent(candidates, 'retry backoff')
      assert.equal(matches.length, 2)
      assert.equal(matches[0].session.sessionId, 's3')
      assert.equal(matches[0].matchCount, 1)
      assert.equal(matches[1].session.sessionId, 's1')
      assert.equal(matches[1].matchCount, 3)

      // Respects minimum query length and result limit
      assert.deepEqual(await searchSessionsContent(candidates, 'r'), [])
      const limited = await searchSessionsContent(candidates, 'retry backoff', { limit: 1 })
      assert.equal(limited.length, 1)
      assert.equal(limited[0].session.sessionId, 's3')

      // Preserves exact UTF-16 highlight offsets even when earlier characters change length on lowercasing ('İ')
      const unicodeFile = join(dir, 'unicode.jsonl')
      await writeFile(
        unicodeFile,
        [
          JSON.stringify({ type: 'session', id: 's4', cwd: '/tmp/project' }),
          JSON.stringify({
            type: 'message',
            message: { role: 'user', content: 'İstanbul deploy target: TARGET_NAME ready' },
          }),
        ].join('\n'),
        'utf8'
      )
      const unicodeHit = await searchSessionFile(unicodeFile, 'target_name')
      assert.ok(unicodeHit)
      assert.equal(
        unicodeHit.snippet.slice(unicodeHit.matchStart, unicodeHit.matchStart + unicodeHit.matchLength),
        'TARGET_NAME'
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('finds nothing once the search is aborted', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pi-session-search-abort-'))
    try {
      const file = join(dir, 'session.jsonl')
      await writeFile(file, [JSON.stringify({ type: 'session', id: 's1' }), JSON.stringify(userRecord('retry backoff'))].join('\n'), 'utf8')
      const candidates = [makeSession(file, 's1', 100)]
      assert.equal((await searchSessionsContent(candidates, 'retry')).length, 1)

      const controller = new AbortController()
      controller.abort()
      assert.equal(await searchSessionFile(file, 'retry', { signal: controller.signal }), null)
      assert.deepEqual(await searchSessionsContent(candidates, 'retry', { signal: controller.signal }), [])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('createLatestSearchSignals', () => {
  it('aborts the older search of the same key only', () => {
    const signals = createLatestSearchSignals<number>()
    const first = signals.begin(1)
    const other = signals.begin(2)
    const second = signals.begin(1)
    assert.equal(first.aborted, true)
    assert.equal(second.aborted, false)
    assert.equal(other.aborted, false)

    // Ending the replaced search keeps the newer one current.
    signals.end(1, first)
    const third = signals.begin(1)
    assert.equal(second.aborted, true)
    signals.end(1, third)
    assert.equal(signals.begin(1).aborted, false)
    assert.equal(third.aborted, false)
  })
})
