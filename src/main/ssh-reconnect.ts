import type { WebContents } from 'electron'
import { SSH_RECONNECT, type SshProblem } from '../shared/ssh'
import { assertTrustedSender } from './ipc/validation'

/** The only route in: this window's own main frame, reconnecting the host pinned when it opened. No target is read from the renderer. */
export function registerSshReconnect(contents: WebContents, session: { reconnect(): Promise<SshProblem | 'cancelled' | null> }): void {
  contents.ipc.handle(SSH_RECONNECT, async event => {
    assertTrustedSender(event)
    if (event.senderFrame !== contents.mainFrame) throw new Error('Invalid SSH reconnect request')
    return session.reconnect()
  })
}

/** One SSH link: a helper process to start, call and close. `SshClient` is this link. */
export interface SshLink {
  start(folder?: string): Promise<void>
  close(reason?: Error): void
  call(method: string, args: unknown[]): Promise<unknown>
}

export interface SshReconnectDeps<L extends SshLink> {
  /** A fresh link to the same pinned host. The renderer never chooses the host. */
  makeClient(): L
  allowReload(): Promise<boolean>
  problem(error: unknown): SshProblem
  /** Point the renderer at the new link (reload its page). Runs inside the single flight. */
  activate(): Promise<void>
  /** A new link took over, before `activate` runs. */
  ready(): void
  /** The live link died, or a reconnect failed after taking over: tell the renderer. */
  lost(): void
}

/**
 * The live link of one SSH window, and its user-triggered reconnect.
 *
 * Reconnecting starts a candidate with no folder, so the helper reopens the
 * projects and active folder it persisted last time, swaps it in only after its
 * `init` succeeds, then reloads the renderer onto it. Nothing is replayed: the
 * dead link already rejected its pending requests, and the candidate receives
 * only its own `init`. Concurrent clicks share one flight; a reconnect asked
 * for while the link is healthy is refused without touching either link.
 */
export class SshReconnectSession<L extends SshLink> {
  private current: L
  private down = false
  private closed = false
  private flight: Promise<SshProblem | 'cancelled' | null> | null = null
  private connecting: L | null = null

  constructor(current: L, private readonly deps: SshReconnectDeps<L>) {
    this.current = current
  }

  get client(): L {
    return this.current
  }

  get disconnected(): boolean {
    return this.down
  }

  /** Wire as every client's disconnect callback. Only the live client's death counts. */
  linkLost(client: L): void {
    if (client === this.connecting) this.connecting = null
    if (this.closed || client !== this.current) return
    this.down = true
    this.deps.lost()
  }

  close(): void {
    this.closed = true
    this.connecting?.close()
    this.connecting = null
    this.current.close()
  }

  reconnect(): Promise<SshProblem | 'cancelled' | null> {
    if (this.closed) return Promise.resolve('failed')
    if (this.flight) return this.flight
    if (!this.down) return Promise.resolve('failed')
    this.flight = this.attempt().finally(() => { this.flight = null })
    return this.flight
  }

  private async attempt(): Promise<SshProblem | 'cancelled' | null> {
    let candidate: L | undefined
    try {
      candidate = this.deps.makeClient()
      this.connecting = candidate
      await candidate.start()
      if (this.connecting !== candidate) return 'failed'
      // Check at handover, not before the SSH handshake: edits can arrive while waiting.
      if (!(await this.deps.allowReload())) {
        candidate.close()
        return 'cancelled'
      }
      if (this.connecting !== candidate) return 'failed'
    } catch (error) {
      candidate?.close()
      return this.deps.problem(error)
    } finally {
      this.connecting = null
    }
    const previous = this.current
    this.current = candidate
    this.down = false
    previous.close()
    this.deps.ready()
    try {
      await this.deps.activate()
    } catch (error) {
      candidate.close()
      if (this.closed) return 'failed'
      this.down = true
      this.deps.lost()
      return this.deps.problem(error)
    }
    if (this.closed) return 'failed'
    if (this.down) {
      // The candidate died during activation and its first notice may have been
      // lost in the navigation; say it again now that the new page is loaded.
      this.deps.lost()
      return 'failed'
    }
    return null
  }
}
