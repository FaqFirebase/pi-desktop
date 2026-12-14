import { SSH_PROTOCOL } from '../../shared/ssh'
import { IPC_CHANNELS } from '../../shared/ipc-contracts'
import { remoteCalls, SSH_FOCUS, SSH_INIT } from '../ssh-wire'
import { unavailable } from './host'

const INIT_REQUEST_ID = 1

export interface SshRequestHandlers {
  start(folder: string | null): Promise<void>
  setFocused(value: boolean): void
  invoke(method: string, args: unknown[]): unknown
  reply(frame: Record<string, unknown>): void
}

/** The first request must be `init`. A frame that is not a request throws; a failed request gets an error reply. */
export function createSshDispatcher(handlers: SshRequestHandlers): (frame: Record<string, unknown>) => Promise<void> {
  let started = false
  return async frame => {
    const { id, method, args } = frame
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || typeof method !== 'string' || !Array.isArray(args)) throw new Error('Invalid SSH request')
    try {
      let result: unknown
      if (!started) {
        if (id !== INIT_REQUEST_ID || method !== SSH_INIT || args[0] !== SSH_PROTOCOL || (typeof args[1] !== 'string' && args[1] !== null)) {
          throw new Error('Incompatible SSH helper')
        }
        await handlers.start(args[1])
        started = true
        result = SSH_PROTOCOL
      } else if (method === SSH_FOCUS) {
        handlers.setFocused(args[0] === true)
      } else {
        if (!remoteCalls.has(method) || method === IPC_CHANNELS.SETTINGS_OPEN_QUICK_CHAT) unavailable()
        // JSON arrays otherwise turn omitted optional arguments into explicit nulls.
        if (Array.isArray(frame.omitted)) {
          for (const i of frame.omitted) if (Number.isInteger(i) && i >= 0 && i < args.length) args[i] = undefined
        }
        result = await handlers.invoke(method, args)
      }
      handlers.reply({ id, result })
    } catch (error) {
      handlers.reply({ id, error: error instanceof Error ? error.message : String(error) })
    }
  }
}
