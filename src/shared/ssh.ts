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
/** 2: `init` takes the folder or null; null keeps the server's own projects as they were. */
export const SSH_PROTOCOL = 2
export const SSH_ARGUMENT = '--pi-ssh='

/** Without a folder, the server reopens the projects it had open last time. */
export interface SshTarget {
  host: string
  folder?: string
}

/** Hosts compared without case, as OpenSSH does; the first spelling stays. */
export function uniqueSshHosts(hosts: readonly unknown[]): string[] {
  const seen = new Set<string>()
  return hosts.filter((host): host is string => {
    if (!isSshHost(host) || seen.has(host.toLowerCase())) return false
    seen.add(host.toLowerCase())
    return true
  })
}

/**
 * The servers Home and the sidebar offer: the ones the user chose to show, or,
 * until they choose some, the ones connected before, newest first.
 */
export function shownSshHosts(chosen: readonly string[], recent: readonly SshTarget[]): string[] {
  return uniqueSshHosts(chosen.length > 0 ? chosen : recent.map((target) => target.host))
}

/** Port, identity and jump hosts belong in OpenSSH config, never in the command line field. */
export function isSshTarget(value: unknown): value is SshTarget {
  if (!value || typeof value !== 'object') return false
  const { host, folder } = value as Partial<SshTarget>
  return isSshHost(host) && (folder === undefined || (typeof folder === 'string' && folder.startsWith('/') &&
    folder.length <= 4096 && !/[\0\r\n]/.test(folder)))
}
