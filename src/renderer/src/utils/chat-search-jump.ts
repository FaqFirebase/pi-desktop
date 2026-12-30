import type { SessionListItem, SessionRuntimeInfo } from '../../../shared/ipc-contracts'
import { sessionSearchQuery } from '../../../shared/session-search-query'
import { pathsEqual } from '../../../shared/path-compare'

/**
 * A request to open a session at its first hit for a Sessions content-search
 * query. Created by the guarded session open (`openSessionItem`) once its
 * workspace switch has been confirmed, and consumed by the chat panel when
 * that session is on screen with its history settled. `nonce` distinguishes
 * repeat clicks on the same session/query so each one re-applies.
 */
export interface ChatSearchJumpRequest {
  /** The actual Sessions search query (trimmed), already validated. */
  query: string
  sessionPath: string
  sessionId: string
  nonce: number
}

/**
 * The jump request for opening `session` at `rawQuery`'s first hit, or null
 * when the query cannot have produced a content match (blank/too short) or
 * the session has no file to identify the loaded chat by.
 */
export function createChatSearchJumpRequest(
  session: Pick<SessionListItem, 'path' | 'sessionId'>,
  rawQuery: string,
  nonce: number
): ChatSearchJumpRequest | null {
  const query = sessionSearchQuery(rawQuery)
  if (query === null || !session.path) return null
  return { query, sessionPath: session.path, sessionId: session.sessionId, nonce }
}

/** The session file the active chat shows: its runtime's path, else the engine-reported file. */
export function activeChatSessionPath(state: {
  activeSessionRuntimeId: string | null
  sessionRuntimes: Record<string, Pick<SessionRuntimeInfo, 'sessionPath'>>
  sessionState: { sessionFile: string | null } | null
}): string | null {
  const runtimeId = state.activeSessionRuntimeId
  return (
    (runtimeId ? state.sessionRuntimes[runtimeId]?.sessionPath : undefined) ??
    state.sessionState?.sessionFile ??
    null
  )
}

export type ChatSearchJumpDecision = 'wait' | 'apply' | 'drop'

/**
 * What the chat panel should do with a pending jump, given the chat it shows.
 *
 * - `wait` while the chat is off screen (the guarded open is still in flight
 *   behind the Sessions view) or a history load is in flight (for the target
 *   session, or for a session that superseded it and has not settled yet).
 * - `apply` once the target session is on screen and settled: its messages
 *   are in the DOM, so the find bar can highlight and scroll to the first hit.
 * - `drop` once a different session (or no session, after a failed load) is
 *   settled on screen: the jump's session was superseded or never arrived,
 *   and applying it later would search the wrong conversation.
 */
export function chatSearchJumpDecision(input: {
  request: ChatSearchJumpRequest
  currentSessionPath: string | null
  chatVisible: boolean
  sessionLoading: boolean
}): ChatSearchJumpDecision {
  if (!input.chatVisible || input.sessionLoading) return 'wait'
  if (!input.currentSessionPath) return 'drop'
  return pathsEqual(input.currentSessionPath, input.request.sessionPath) ? 'apply' : 'drop'
}
