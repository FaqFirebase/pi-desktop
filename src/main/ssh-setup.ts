import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isSshHost, type SshHelperState, type SshInspection, type SshProblem } from '../shared/ssh'
import { sshCommandArgs, SSH_PATH } from './ssh-client'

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

// Only fixed commands cross the shell boundary. Do not send config, keys or project data.
const CHECK = SSH_PATH + `
[ "$(uname -s)" = Linux ] && command -v flock >/dev/null && command -v node >/dev/null || exit 70
node -e '
  if (Number(process.versions.node.split(".")[0]) < 22) process.exit(70)
  const fs = require("node:fs"), home = require("node:os").homedir()
  const folders = fs.readdirSync(home, {withFileTypes:true})
    .filter(f => f.isDirectory() && !f.name.startsWith("."))
    .map(f => f.name).sort((a,b) => a.localeCompare(b)).slice(0, 500)
  const dir = home + "/.local/share/pi-desktop-ssh"
  let helper = null
  if (fs.existsSync(dir + "/server.cjs")) {
    try { helper = fs.readFileSync(dir + "/build-id", "utf8").trim() } catch { helper = "" }
  }
  console.log(JSON.stringify({home, folders, helper}))
'`

// An existing helper is replaced only while the session lock is free: a running helper holds
// it, so no open remote window loses its server. Exit 73 is that lock's busy code.
const INSTALL = SSH_PATH + `
set -eu
umask 077
command -v npm >/dev/null && command -v tar >/dev/null || exit 70
base="$HOME/.local/share"
mkdir -p "$base"
dest="$base/pi-desktop-ssh"
if [ -e "$dest" ] || [ -L "$dest" ]; then
  [ -d "$dest" ] && [ ! -L "$dest" ] && [ -f "$dest/server.cjs" ] || exit 71
fi
old=
stage=$(mktemp -d "$base/.pi-desktop-ssh.XXXXXXXX")
trap 'rm -rf -- "$stage" \${old:+"$old"}' EXIT
cd "$stage"
tar xzf -
npm ci --omit=dev --no-audit --no-fund --fetch-retries=1 >/dev/null
node -e 'require("node-pty")'
if [ -e "$dest" ]; then
  exec 9>>"$dest/.session.lock"
  flock -n 9 || exit 73
  old=$(mktemp -d "$base/.pi-desktop-ssh-old.XXXXXXXX")
  mv -T -- "$dest" "$old/helper"
fi
mv -Tn -- "$stage" "$dest"
[ ! -e "$stage" ] || exit 71`

export function sshProblem(stderr: string, code: number | string | null | undefined, installing: boolean): SshProblem {
  if (code === 70) return 'runtime'
  if (code === 73) return 'busy'
  if (/host key verification failed|remote host identification has changed/i.test(stderr)) return 'trust'
  if (/permission denied|authentication failed/i.test(stderr) && code === 255) return 'auth'
  if (code === 255 || code === 'ENOENT') return 'network'
  return installing ? 'setup' : 'failed'
}

async function runSetup(host: string, archive?: Buffer): Promise<{ problem: SshProblem } | { output: string }> {
  const args = sshCommandArgs(host, archive ? INSTALL : CHECK)
  const done = Promise.withResolvers<{ problem: SshProblem } | { output: string }>()
  const child = execFile('ssh', args, {
    windowsHide: true, timeout: archive ? 180000 : 20000, maxBuffer: 512 * 1024,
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
  const [result, local] = await Promise.all([runSetup(host), readFile(join(appRoot, 'out/ssh/build-id'), 'utf8')])
  if ('problem' in result) return { ok: false, problem: result.problem }
  try {
    const { home, folders, helper } = JSON.parse(result.output.trim().split('\n').at(-1)!)
    if (typeof home === 'string' && home.startsWith('/') && (helper === null || typeof helper === 'string') &&
        Array.isArray(folders) && folders.length <= 500 && folders.every(name => typeof name === 'string' && !/[\0\r\n/]/.test(name))) {
      return { ok: true, home, folders, helper: sshHelperState(helper, local.trim()) }
    }
  } catch { /* A login banner without a probe result is not a successful check. */ }
  return { ok: false, problem: 'failed' }
}

/** Installs the bundled helper, or replaces one from another build. */
export async function installSshHelper(host: string, appRoot: string): Promise<SshProblem | null> {
  const archive = await readFile(join(appRoot, 'out/ssh/helper.tar.gz'))
  const result = await runSetup(host, archive)
  return 'problem' in result ? result.problem : null
}
