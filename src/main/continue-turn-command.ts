import type { AgentEngineKind, PiResponseEvent } from '../shared/ipc-contracts'
import { PI_CONTINUE_PROMPT } from '../shared/continue-turn'
import { t } from '../shared/i18n'

/** The get_state fields a continue reads. */
function stateFields(state: PiResponseEvent | null): { messageCount?: unknown; isStreaming?: unknown } | undefined {
  return state?.data as { messageCount?: unknown; isStreaming?: unknown } | undefined
}

/** Throws when the get_state answer shows a session with nothing to continue. */
export function assertContinuable(state: PiResponseEvent | null): void {
  if (stateFields(state)?.messageCount === 0) throw new Error(t('errors.pi.nothingToContinue'))
}

/** The part of an engine process a continue needs. */
interface ContinueTarget {
  sendCommand(command: Record<string, unknown>): Promise<PiResponseEvent | null>
  getEngineKind(): AgentEngineKind
}

/**
 * Continue the previous turn without a new user message. OMP's `resume`
 * stops a running turn itself. Pi has no resume command: a running turn is
 * stopped first (Pi answers `abort` once the agent is idle), then the hidden
 * continue prompt goes out. A session with no messages has nothing to
 * continue on either engine.
 */
export async function sendContinue(target: ContinueTarget): Promise<PiResponseEvent | null> {
  const state = await target.sendCommand({ type: 'get_state' })
  assertContinuable(state)
  if (target.getEngineKind() === 'omp') return target.sendCommand({ type: 'resume' })
  if (stateFields(state)?.isStreaming === true) await target.sendCommand({ type: 'abort' })
  return target.sendCommand({ type: 'prompt', message: PI_CONTINUE_PROMPT })
}
