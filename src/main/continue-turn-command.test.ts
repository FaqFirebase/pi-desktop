import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AgentEngineKind, PiResponseEvent } from '../shared/ipc-contracts'
import { PI_CONTINUE_PROMPT } from '../shared/continue-turn'
import { sendContinue } from './continue-turn-command'

/** The commands a continue sends to an engine in the given state. */
async function continueCommands(engine: AgentEngineKind, state: Record<string, unknown>): Promise<string[]> {
  const sent: Record<string, unknown>[] = []
  await sendContinue({
    getEngineKind: () => engine,
    sendCommand: async (command): Promise<PiResponseEvent> => {
      sent.push(command)
      return { type: 'response', command: String(command.type), success: true, data: command.type === 'get_state' ? state : undefined }
    },
  })
  return sent.map((command) => command.type === 'prompt' ? `prompt:${String(command.message)}` : String(command.type))
}

test('OMP resumes, also a running turn, which its resume stops itself', async () => {
  assert.deepEqual(await continueCommands('omp', { messageCount: 4, isStreaming: false }), ['get_state', 'resume'])
  assert.deepEqual(await continueCommands('omp', { messageCount: 4, isStreaming: true }), ['get_state', 'resume'])
})

test('Pi gets the continue prompt, after a stop when a turn runs', async () => {
  assert.deepEqual(await continueCommands('pi', { messageCount: 4, isStreaming: false }), ['get_state', `prompt:${PI_CONTINUE_PROMPT}`])
  assert.deepEqual(await continueCommands('pi', { messageCount: 4, isStreaming: true }), ['get_state', 'abort', `prompt:${PI_CONTINUE_PROMPT}`])
})

test('a session with no messages has nothing to continue on either engine', async () => {
  for (const engine of ['pi', 'omp'] as const) {
    await assert.rejects(continueCommands(engine, { messageCount: 0, isStreaming: false }), /Nothing to continue/)
  }
})
