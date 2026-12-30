import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { isSshHost, isSshTarget, SSH_PROTOCOL, type SshTarget } from '../shared/ssh'
import { frameSender, readFrames, remoteEvents, SSH_HEARTBEAT, SSH_HEARTBEAT_INTERVAL_MS, SSH_INIT } from './ssh-wire'

// exit codes of the remote scripts, also read by the client
export const SSH_EXIT_RUNTIME = 70
export const SSH_EXIT_INSTALL_CONFLICT = 71
export const SSH_EXIT_BUSY = 73
export const SSH_BUSY_ERROR = 'busy'

// helper location, relative to the remote $HOME
export const SSH_HELPER_PARENT = '.local/share'
export const SSH_HELPER_NAME = 'pi-desktop-ssh'
export const SSH_HELPER_DIR = `${SSH_HELPER_PARENT}/${SSH_HELPER_NAME}`
export const SSH_HELPER_ENTRY = 'server.cjs'
export const SSH_SESSION_LOCK = '.session.lock'

const STARTUP_TIMEOUT_MS = 30_000
const KILL_DELAY_MS = 5_000
const MAX_PENDING_REQUESTS = 1024

/**
 * sshd runs the command in the account's login shell, which may be fish or csh. Only a
 * single-quoted word parses the same in all of them, and only without newlines or backslashes.
 */
export function posixShellCommand(script: string): string {
  if (/[\n\\]/.test(script)) throw new Error('Remote scripts must be one line without backslashes')
  return `sh -c '${script.replaceAll("'", "'\\''")}'`
}

// No shell interpolation of user input. The folder travels only inside the protocol.
export const SSH_PATH = 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"; '
export const SSH_COMMAND = posixShellCommand(
  SSH_PATH + `cd "$HOME/${SSH_HELPER_DIR}" && exec flock -n -E ${SSH_EXIT_BUSY} -F ${SSH_SESSION_LOCK} node ${SSH_HELPER_ENTRY}`,
)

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
  private readonly send: (data: unknown) => void
  private readonly heartbeat: NodeJS.Timeout

  constructor(target: SshTarget, onEvent: (channel: string, data: unknown) => void, private readonly onDisconnect: () => void) {
    const child = this.child = spawn('ssh', sshArgs(target), { windowsHide: true, shell: false })
    this.send = frameSender(child.stdin, () => this.close(new Error('SSH output backlog')))
    this.heartbeat = setInterval(() => this.send(SSH_HEARTBEAT), SSH_HEARTBEAT_INTERVAL_MS)
    // Neither login banners nor diagnostics should reach the renderer or app logs.
    child.stderr.resume()
    child.once('error', error => this.close(error))
    child.stdin.once('error', error => this.close(error))
    child.once('close', code => this.close(new Error(code === SSH_EXIT_BUSY ? SSH_BUSY_ERROR : `SSH exited (${code})`)))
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
    const timeout = setTimeout(() => this.close(new Error('SSH startup timed out')), STARTUP_TIMEOUT_MS)
    try {
      if (await this.call(SSH_INIT, [SSH_PROTOCOL, folder ?? null]) !== SSH_PROTOCOL) throw new Error('Incompatible SSH helper')
    } catch (error) {
      this.close()
      throw error
    } finally { clearTimeout(timeout) }
  }

  async call(method: string, args: unknown[]): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure)
    if (this.pending.size >= MAX_PENDING_REQUESTS) return Promise.reject(new Error('Too many pending SSH requests'))
    const id = ++this.sequence
    const omitted = args.flatMap((value, index) => value === undefined ? [index] : [])
    const request = Promise.withResolvers<unknown>()
    // registered first, so a backlog close while sending rejects this request too
    this.pending.set(id, request)
    try {
      this.send({ id, method, args, omitted })
    } catch (error) {
      this.pending.delete(id)
      throw error
    }
    return request.promise
  }

  close(reason = new Error('SSH disconnected')): void {
    if (this.failure) return
    this.failure = reason
    clearInterval(this.heartbeat)
    for (const request of this.pending.values()) request.reject(reason)
    this.pending.clear()
    this.child.stdin.end()
    if (this.child.exitCode === null) {
      const kill = setTimeout(() => this.child.kill(), KILL_DELAY_MS)
      kill.unref()
      this.child.once('exit', () => clearTimeout(kill))
    }
    this.onDisconnect()
  }
}
