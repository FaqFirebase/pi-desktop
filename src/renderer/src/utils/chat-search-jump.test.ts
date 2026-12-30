import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  activeChatSessionPath,
  chatSearchJumpDecision,
  createChatSearchJumpRequest,
  type ChatSearchJumpRequest,
} from './chat-search-jump'

const SESSION_PATH = '/tmp/session-a.jsonl'

const request: ChatSearchJumpRequest = {
  query: 'retry',
  sessionPath: SESSION_PATH,
  sessionId: 'session-a',
  nonce: 7,
}

describe('createChatSearchJumpRequest', () => {
  it('carries the trimmed actual query with the session identity and nonce', () => {
    assert.deepEqual(
      createChatSearchJumpRequest({ path: SESSION_PATH, sessionId: 'session-a' }, '  retry  ', 7),
      request
    )
  })

  it('rejects queries too short to have produced a content match', () => {
    assert.equal(createChatSearchJumpRequest({ path: SESSION_PATH, sessionId: 'a' }, 'r', 1), null)
    assert.equal(createChatSearchJumpRequest({ path: SESSION_PATH, sessionId: 'a' }, '   ', 1), null)
  })

  it('rejects a session without a file path to match the loaded chat against', () => {
    assert.equal(createChatSearchJumpRequest({ path: '', sessionId: 'a' }, 'retry', 1), null)
  })
})

describe('activeChatSessionPath', () => {
  const runtimes = {
    rt: { sessionPath: '/tmp/from-runtime.jsonl' },
    other: { sessionPath: '/tmp/other.jsonl' },
  }

  it('prefers the active runtime path over the engine-reported file', () => {
    assert.equal(
      activeChatSessionPath({
        activeSessionRuntimeId: 'rt',
        sessionRuntimes: runtimes,
        sessionState: { sessionFile: '/tmp/from-state.jsonl' },
      }),
      '/tmp/from-runtime.jsonl'
    )
  })

  it('falls back to the engine-reported file, then to null', () => {
    assert.equal(
      activeChatSessionPath({
        activeSessionRuntimeId: null,
        sessionRuntimes: runtimes,
        sessionState: { sessionFile: '/tmp/from-state.jsonl' },
      }),
      '/tmp/from-state.jsonl'
    )
    assert.equal(
      activeChatSessionPath({ activeSessionRuntimeId: 'missing', sessionRuntimes: {}, sessionState: null }),
      null
    )
  })
})

describe('chatSearchJumpDecision', () => {
  const settled = { chatVisible: true, sessionLoading: false, currentSessionPath: SESSION_PATH }

  it('applies only when the target session is on screen and settled', () => {
    assert.equal(chatSearchJumpDecision({ request, ...settled }), 'apply')
  })

  it('waits while the chat is off screen, whatever it shows', () => {
    // The guarded open is still behind the Sessions view: neither the previous
    // session nor a not-yet-bound target may consume or kill the jump.
    assert.equal(
      chatSearchJumpDecision({ request, chatVisible: false, sessionLoading: false, currentSessionPath: SESSION_PATH }),
      'wait'
    )
    assert.equal(
      chatSearchJumpDecision({ request, chatVisible: false, sessionLoading: false, currentSessionPath: '/tmp/previous.jsonl' }),
      'wait'
    )
  })

  it('waits while a history load is in flight, for any session identity', () => {
    // Target still loading (late load), a superseding session still loading,
    // and the cleared identity between switch steps must all survive.
    for (const currentSessionPath of [SESSION_PATH, '/tmp/other.jsonl', null]) {
      assert.equal(
        chatSearchJumpDecision({ request, chatVisible: true, sessionLoading: true, currentSessionPath }),
        'wait'
      )
    }
  })

  it('drops when a different session settles on screen (superseded or abandoned)', () => {
    assert.equal(
      chatSearchJumpDecision({ request, chatVisible: true, sessionLoading: false, currentSessionPath: '/tmp/other.jsonl' }),
      'drop'
    )
  })

  it('drops when no session settled (failed load) instead of searching whatever comes later', () => {
    assert.equal(
      chatSearchJumpDecision({ request, chatVisible: true, sessionLoading: false, currentSessionPath: null }),
      'drop'
    )
  })
})
