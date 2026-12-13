/// <reference lib="es2024.promise" />
export const SSH_CONNECT = 'ssh:connect'
export const SSH_ALIASES = 'ssh:aliases'
export const SSH_INSPECT = 'ssh:inspect'
export const SSH_INSTALL = 'ssh:install'

export type SshProblem = 'auth' | 'trust' | 'network' | 'runtime' | 'setup' | 'busy' | 'folder' | 'failed'
/** `outdated`: the server's helper is from another build than this client's, so its channels may not match. */
export type SshHelperState = 'missing' | 'outdated' | 'current'
export type SshInspection =
  | { ok: false; problem: SshProblem }
  | { ok: true; home: string; folders: string[]; helper: SshHelperState }

export function normalizeSshHost(input: string): string {
  return input.trim().replace(/^ssh(?:\.exe)?\s+/i, '').trim()
}

export function isSshHost(host: unknown): host is string {
  return typeof host === 'string' && host.length <= 255 &&
    /^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(host)
}
export const SSH_DISCONNECTED = 'ssh:disconnected'
export const SSH_PROTOCOL = 1
export const SSH_ARGUMENT = '--pi-ssh='

export interface SshTarget {
  host: string
  folder: string
}

/** A server the connect list offers, with the folder last opened there (null: none yet). */
export interface SshServer {
  host: string
  folder: string | null
}

/**
 * Servers to offer: hosts connected before, newest first, each with its latest
 * folder; then the SSH config's other hosts. A host appears once, compared
 * without case as OpenSSH does.
 */
export function sshServers(recent: SshTarget[], aliases: string[]): SshServer[] {
  const servers: SshServer[] = []
  const seen = new Set<string>()
  const add = (host: string, folder: string | null): void => {
    const key = host.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    servers.push({ host, folder })
  }
  for (const target of recent) add(target.host, target.folder)
  for (const alias of aliases) add(alias, null)
  return servers
}

/** Port, identity and jump hosts belong in OpenSSH config, never in the command line field. */
export function isSshTarget(value: unknown): value is SshTarget {
  if (!value || typeof value !== 'object') return false
  const { host, folder } = value as Partial<SshTarget>
  return isSshHost(host) && typeof folder === 'string' && folder.startsWith('/') &&
    folder.length <= 4096 && !/[\0\r\n]/.test(folder)
}
