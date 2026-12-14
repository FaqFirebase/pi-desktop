import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isSshHost, type SshHelperState, type SshInspection, type SshProblem } from '../shared/ssh'
import {
  posixShellCommand, sshCommandArgs, SSH_EXIT_BUSY, SSH_EXIT_INSTALL_CONFLICT, SSH_EXIT_RUNTIME,
  SSH_HELPER_DIR, SSH_HELPER_ENTRY, SSH_HELPER_NAME, SSH_HELPER_PARENT, SSH_PATH, SSH_SESSION_LOCK,
} from './ssh-client'

/** Only literal Host names go to the UI. OpenSSH handles all connection settings. */
export function sshAliases(config: string): string[] {
  const aliases = new Map<string, string>()
  for (const line of config.split(/\r?\n/)) {
    const match = /^\s*Host(?:\s*=\s*|\s+)([^#]+)/i.exec(line)
    if (!match) continue
    for (const value of match[1].trim().split(/\s+/)) {
      const name = value.replace(/^"(.+)"$/, '$1')
      if (isSshHost(name) && !aliases.has(name.toLowerCase())) aliases.set(name.toLowerCase(), name)
    }
  }
  return [...aliases.values()].sort((a, b) => a.localeCompare(b))
}

export async function localSshAliases(): Promise<string[]> {
  try {
    return sshAliases(await readFile(join(homedir(), '.ssh', 'config'), 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw new Error('Cannot list SSH aliases', { cause: error })
  }
}

const MAX_REMOTE_FOLDERS = 500
const MIN_REMOTE_NODE_MAJOR = 22
// OpenSSH exits with this code for its own errors, such as a failed connection
const SSH_CLIENT_ERROR_EXIT = 255
const CHECK_TIMEOUT_MS = 20_000
const INSTALL_TIMEOUT_MS = 180_000
const MAX_SETUP_OUTPUT_BYTES = 512 * 1024
const LOCAL_HELPER_DIR = 'out/ssh'

// Only fixed commands cross the shell boundary. Do not send config, keys or project data.
export const SSH_CHECK_COMMAND = posixShellCommand(SSH_PATH + [
  `[ "$(uname -s)" = Linux ] && command -v flock >/dev/null && command -v node >/dev/null || exit ${SSH_EXIT_RUNTIME}`,
  `node -e '${[
    `if (Number(process.versions.node.split(".")[0]) < ${MIN_REMOTE_NODE_MAJOR}) process.exit(${SSH_EXIT_RUNTIME})`,
    'const fs = require("node:fs"), home = require("node:os").homedir()',
    'const folders = fs.readdirSync(home, {withFileTypes:true}).filter(f => f.isDirectory() && !f.name.startsWith("."))' +
      `.map(f => f.name).sort((a,b) => a.localeCompare(b)).slice(0, ${MAX_REMOTE_FOLDERS})`,
    `const dir = home + "/${SSH_HELPER_DIR}"`,
    'let helper = null',
    `if (fs.existsSync(dir + "/${SSH_HELPER_ENTRY}")) { try { helper = fs.readFileSync(dir + "/build-id", "utf8").trim() } catch { helper = "" } }`,
    'console.log(JSON.stringify({home, folders, helper}))',
  ].join('; ')}'`,
].join('; '))

// An existing helper is replaced only while the session lock is free: a running helper holds
// it, so no open remote window loses its server.
export const SSH_INSTALL_COMMAND = posixShellCommand(SSH_PATH + [
  'set -eu',
  'umask 077',
  `command -v npm >/dev/null && command -v tar >/dev/null || exit ${SSH_EXIT_RUNTIME}`,
  `base="$HOME/${SSH_HELPER_PARENT}"`,
  'mkdir -p "$base"',
  `dest="$base/${SSH_HELPER_NAME}"`,
  'if [ -e "$dest" ] || [ -L "$dest" ]; then ' +
    `[ -d "$dest" ] && [ ! -L "$dest" ] && [ -f "$dest/${SSH_HELPER_ENTRY}" ] || exit ${SSH_EXIT_INSTALL_CONFLICT}; fi`,
  'old=',
  `stage=$(mktemp -d "$base/.${SSH_HELPER_NAME}.XXXXXXXX")`,
  'trap \'rm -rf -- "$stage" ${old:+"$old"}\' EXIT',
  'cd "$stage"',
  'tar xzf -',
  'npm ci --omit=dev --no-audit --no-fund --fetch-retries=1 >/dev/null',
  'node -e \'require("node-pty")\'',
  `if [ -e "$dest" ]; then exec 9>>"$dest/${SSH_SESSION_LOCK}"; flock -n 9 || exit ${SSH_EXIT_BUSY}; ` +
    `old=$(mktemp -d "$base/.${SSH_HELPER_NAME}-old.XXXXXXXX"); mv -T -- "$dest" "$old/helper"; fi`,
  'mv -Tn -- "$stage" "$dest"',
  `[ ! -e "$stage" ] || exit ${SSH_EXIT_INSTALL_CONFLICT}`,
].join('; '))

export function sshProblem(stderr: string, code: number | string | null | undefined, installing: boolean): SshProblem {
  if (code === SSH_EXIT_RUNTIME) return 'runtime'
  if (code === SSH_EXIT_BUSY) return 'busy'
  if (/host key verification failed|remote host identification has changed/i.test(stderr)) return 'trust'
  if (/permission denied|authentication failed/i.test(stderr) && code === SSH_CLIENT_ERROR_EXIT) return 'auth'
  if (code === SSH_CLIENT_ERROR_EXIT || code === 'ENOENT') return 'network'
  return installing ? 'setup' : 'failed'
}

async function runSetup(host: string, archive?: Buffer): Promise<{ problem: SshProblem } | { output: string }> {
  const args = sshCommandArgs(host, archive ? SSH_INSTALL_COMMAND : SSH_CHECK_COMMAND)
  const done = Promise.withResolvers<{ problem: SshProblem } | { output: string }>()
  const child = execFile('ssh', args, {
    windowsHide: true, timeout: archive ? INSTALL_TIMEOUT_MS : CHECK_TIMEOUT_MS, maxBuffer: MAX_SETUP_OUTPUT_BYTES,
  }, (error, stdout, stderr) => {
    // Never forward raw SSH diagnostics to the renderer.
    if (error) done.resolve({ problem: sshProblem(stderr, error.code, !!archive) })
    else done.resolve({ output: stdout })
  })
  child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
    // SSH may reject the host before consuming stdin. The exit code identifies why.
    if (error.code !== 'EPIPE') done.reject(error)
  })
  child.stdin?.end(archive)
  return done.promise
}

/** A helper without a build id predates build ids, so it is outdated too. */
export function sshHelperState(remote: string | null, local: string): SshHelperState {
  if (remote === null) return 'missing'
  return remote === local ? 'current' : 'outdated'
}

export async function inspectSsh(host: string, appRoot: string): Promise<SshInspection> {
  const [result, local] = await Promise.all([runSetup(host), readFile(join(appRoot, LOCAL_HELPER_DIR, 'build-id'), 'utf8')])
  if ('problem' in result) return { ok: false, problem: result.problem }
  try {
    const { home, folders, helper } = JSON.parse(result.output.trim().split('\n').at(-1)!)
    if (typeof home === 'string' && home.startsWith('/') && (helper === null || typeof helper === 'string') &&
        Array.isArray(folders) && folders.length <= MAX_REMOTE_FOLDERS && folders.every(name => typeof name === 'string' && !/[\0\r\n/]/.test(name))) {
      return { ok: true, home, folders, helper: sshHelperState(helper, local.trim()) }
    }
  } catch { /* A login banner without a probe result is not a successful check. */ }
  return { ok: false, problem: 'failed' }
}

/** Installs the bundled helper, or replaces one from another build. */
export async function installSshHelper(host: string, appRoot: string): Promise<SshProblem | null> {
  const archive = await readFile(join(appRoot, LOCAL_HELPER_DIR, 'helper.tar.gz'))
  const result = await runSetup(host, archive)
  return 'problem' in result ? result.problem : null
}
