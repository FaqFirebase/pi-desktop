import type { Readable, Writable } from 'node:stream'
import { IPC_CHANNELS } from '../shared/ipc-contracts'
import { SPLIT_PANE_CALL_CHANNELS, SPLIT_PANE_UPDATE } from '../shared/split-pane'

export const MAX_FRAME = 64 * 1024 * 1024
const MAX_BUFFERED_FRAMES = 2
const channels = [...Object.values(IPC_CHANNELS), ...SPLIT_PANE_CALL_CHANNELS, SPLIT_PANE_UPDATE]
export const remoteEvents = new Set<string>(channels.filter(name => name.startsWith('event:')))
export const remoteCalls = new Set<string>(channels.filter(name => !remoteEvents.has(name) && name !== IPC_CHANNELS.UI_EDITOR_DIRTY_SET))

// requests the helper handles itself, not through the IPC handlers
export const SSH_INIT = 'init'
export const SSH_FOCUS = 'focus'

/** sshd does not notice a client that is gone, so the client sends these frames to show that it is alive. */
export const SSH_HEARTBEAT = { heartbeat: true } as const
export const SSH_HEARTBEAT_INTERVAL_MS = 15_000
const MISSED_HEARTBEATS_BEFORE_STOP = 4
export const SSH_SILENCE_TIMEOUT_MS = SSH_HEARTBEAT_INTERVAL_MS * MISSED_HEARTBEATS_BEFORE_STOP

export function isHeartbeat(frame: Record<string, unknown>): boolean {
  return frame.heartbeat === SSH_HEARTBEAT.heartbeat
}

/** Runs `onSilent` once when no frame arrives for `timeoutMs`. Call the result for each frame received. */
export function watchSilence(timeoutMs: number, onSilent: () => void): () => void {
  let timer = setTimeout(onSilent, timeoutMs)
  return () => {
    clearTimeout(timer)
    timer = setTimeout(onSilent, timeoutMs)
  }
}

/**
 * A frame over the limit throws, like a bad request. A full output buffer means the peer
 * stopped reading: `onBacklog` runs once, and the sender drops all later frames.
 */
export function frameSender(stream: Writable, onBacklog: () => void): (data: unknown) => void {
  let backlogged = false
  return data => {
    if (backlogged) return
    const line = JSON.stringify(data) + '\n'
    const size = Buffer.byteLength(line)
    if (size > MAX_FRAME) throw new Error('SSH message limit exceeded')
    if (stream.writableLength + size > MAX_BUFFERED_FRAMES * MAX_FRAME) {
      backlogged = true
      onBacklog()
      return
    }
    stream.write(line)
  }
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
