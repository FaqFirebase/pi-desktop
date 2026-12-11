/**
 * Continue: the agent picks up the previous turn again without a new user
 * message. OMP has an RPC `resume` command for it (its TUI sends it for `.`
 * and `c`). Pi has none, so the GUI sends Pi this fixed prompt and hides it
 * from the chat, live and in loaded history.
 */
export const PI_CONTINUE_PROMPT = 'Continue the previous task from where it stopped. Do not repeat work that is already done.'

/** Composer texts that continue the previous turn, as in the OMP TUI. */
const CONTINUE_SHORTCUTS: readonly string[] = ['.', 'c']

/** True when the composer text is a continue shortcut. */
export function isContinueShortcut(text: string): boolean {
  return CONTINUE_SHORTCUTS.includes(text.trim())
}

/**
 * True for a user message the engine stored for a continue, which the chat
 * does not show: the Pi continue prompt, or an OMP prompt it marks synthetic
 * (its resume directive and other prompts OMP adds itself, which its TUI
 * does not show either).
 */
export function isHiddenUserMessage(message: object, text: string): boolean {
  return (message as { synthetic?: unknown }).synthetic === true || text === PI_CONTINUE_PROMPT
}

/** A chat message, as far as the continue offer needs it. */
interface TurnMessageRef {
  role: string
  stopped?: boolean
}

/**
 * True when the user stopped the latest answer. A continue adds no user
 * message, so the answer that continued a stopped one counts, not the turn.
 */
export function latestTurnStopped(messages: readonly TurnMessageRef[]): boolean {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.role === 'user') return false
    if (message.role === 'assistant') return message.stopped === true
  }
  return false
}
