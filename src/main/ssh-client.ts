import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { isSshHost, isSshTarget, SSH_PROTOCOL, type SshTarget } from '../shared/ssh'
import { readFrames, remoteEvents, sendFrame } from './ssh-wire'

// No shell interpolation of user input. The folder travels only inside the protocol.
export const SSH_PATH = 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"; '
export const SSH_COMMAND = SSH_PATH + 'cd "$HOME/.local/share/pi-desktop-ssh" && exec flock -n -E 73 -F .session.lock node server.cjs'

export function sshArgs(target: SshTarget): string[] {
  if (!isSshTarget(target)) throw new Error('Invalid SSH host or directory')
  return sshCommandArgs(target.host, SSH_COMMAND)
}

export function sshCommandArgs(host: string, command: string): string[] {
  if (!isSshHost(host)) throw new Error('Invalid SSH host')
  return ['-T', '-a', '-x', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ClearAllForwardings=yes',
    '-o', 'ConnectTimeout=12', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '--', host, command]
}

interface Pending {
  resolve(value: unknown): void
  reject(reason: Error): void
}

export class SshClient {
  private readonly pending = new Map<number, Pending>()
  private sequence = 0
  private failure?: Error
  private readonly child: ChildProcessWithoutNullStreams

  constructor(target: SshTarget, onEvent: (channel: string, data: unknown) => void, private readonly onDisconnect: () => void) {
    const child = this.child = spawn('ssh', sshArgs(target), { windowsHide: true, shell: false })
    // Neither login banners nor diagnostics should reach the renderer or app logs.
    child.stderr.resume()
    child.once('error', error => this.close(error))
    child.stdin.once('error', error => this.close(error))
    child.once('close', code => this.close(new Error(code === 73 ? 'busy' : `SSH exited (${code})`)))
    void readFrames(child.stdout, frame => {
      if (typeof frame.event === 'string' && remoteEvents.has(frame.event)) {
        onEvent(frame.event, frame.data)
        return
      }
      const id = frame.id
      if (typeof id !== 'number' || !this.pending.has(id)) throw new Error('Unexpected SSH response')
      const request = this.pending.get(id)!
      this.pending.delete(id)
      if (typeof frame.error === 'string') request.reject(new Error(frame.error))
      else request.resolve(frame.result)
    }).catch(() => this.close(new Error('Invalid SSH stream')))
  }

  /** Without a folder, the server keeps the projects it had open last time. */
  async start(folder?: string): Promise<void> {
    const timeout = setTimeout(() => this.close(new Error('SSH startup timed out')), 30000)
    try {
      if (await this.call('init', [SSH_PROTOCOL, folder ?? null]) !== SSH_PROTOCOL) throw new Error('Incompatible SSH helper')
    } catch (error) {
      this.close()
      throw error
    } finally { clearTimeout(timeout) }
  }

  async call(method: string, args: unknown[]): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure)
    if (this.pending.size >= 1024) return Promise.reject(new Error('Too many pending SSH requests'))
    const id = ++this.sequence
    const omitted = args.flatMap((value, index) => value === undefined ? [index] : [])
    const request = Promise.withResolvers<unknown>()
    sendFrame(this.child.stdin, { id, method, args, omitted })
    this.pending.set(id, request)
    return request.promise
  }

  close(reason = new Error('SSH disconnected')): void {
    if (this.failure) return
    this.failure = reason
    for (const request of this.pending.values()) request.reject(reason)
    this.pending.clear()
    this.child.stdin.end()
    if (this.child.exitCode === null) {
      const kill = setTimeout(() => this.child.kill(), 5000)
      kill.unref()
      this.child.once('exit', () => clearTimeout(kill))
    }
    this.onDisconnect()
  }
}
