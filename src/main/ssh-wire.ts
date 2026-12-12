import type { Readable, Writable } from 'node:stream'
import { IPC_CHANNELS } from '../shared/ipc-contracts'
import { SPLIT_PANE_CALL_CHANNELS, SPLIT_PANE_UPDATE } from '../shared/split-pane'

const MAX_FRAME = 64 * 1024 * 1024
const channels = [...Object.values(IPC_CHANNELS), ...SPLIT_PANE_CALL_CHANNELS, SPLIT_PANE_UPDATE]
export const remoteEvents = new Set<string>(channels.filter(name => name.startsWith('event:')))
export const remoteCalls = new Set<string>(channels.filter(name => !remoteEvents.has(name) && name !== IPC_CHANNELS.UI_EDITOR_DIRTY_SET))

export function sendFrame(stream: Writable, data: unknown): void {
  const line = JSON.stringify(data) + '\n'
  const size = Buffer.byteLength(line)
  if (size > MAX_FRAME || stream.writableLength + size > 2 * MAX_FRAME) throw new Error('SSH message limit exceeded')
  stream.write(line)
}

/** Limit the unfinished line as well as complete frames. SSH and PTY chunk boundaries are unrelated. */
export async function readFrames(stream: Readable, receive: (frame: Record<string, unknown>) => void): Promise<void> {
  let rest = ''
  stream.setEncoding('utf8')
  for await (const chunk of stream) {
    const lines = (rest + chunk).split('\n')
    rest = lines.pop()!
    if (rest.length > MAX_FRAME) throw new Error('SSH message limit exceeded')
    for (const line of lines) {
      if (Buffer.byteLength(line) > MAX_FRAME) throw new Error('SSH message limit exceeded')
      const message: unknown = JSON.parse(line)
      if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('Invalid SSH message')
      receive(message as Record<string, unknown>)
    }
  }
  if (rest) throw new Error('Incomplete SSH message')
}
