import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { Readable, type Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { isSshTarget, normalizeSshHost, SSH_COPY_TEXT } from '../shared/ssh'
import { SSH_CHECK_COMMAND, SSH_INSTALL_COMMAND, sshAliases, sshHelperState, sshProblem } from './ssh-setup'
import { IPC_CHANNELS as C, type Workspace } from '../shared/ipc-contracts'
import {
  frameSender, isHeartbeat, MAX_FRAME, readFrames, remoteCalls, remoteEvents, SSH_HEARTBEAT, SSH_HEARTBEAT_INTERVAL_MS,
  SSH_SILENCE_TIMEOUT_MS, watchSilence,
} from './ssh-wire'
import {
  posixShellCommand, sshArgs, SshClient, SSH_COMMAND, SSH_EXIT_BUSY, SSH_EXIT_RUNTIME, SSH_HELPER_DIR, SSH_HELPER_ENTRY,
} from './ssh-client'

const posixOnly = process.platform === 'win32'
const FILE_POLL_MS = 20
const FILE_POLL_ATTEMPTS = 250

// a login shell parses the command; a stub `sh` prints the script it would run
function innerScript(command: string): string {
  return execFileSync('sh', ['-c', `sh() { printf '%s' "$2"; }; ${command}`], { encoding: 'utf8' })
}

test('the host picker lists literal aliases, not connection details or wildcard rules', () => {
  const names = sshAliases(`
    Host * !internal
    HostName real.example.test
    Host test-server test-lan # comment
      User dev
    host = "test-linux" TEST-LAN
    Host *.test test-?
    Match host other
  `)
  assert.deepEqual(names, ['test-lan', 'test-linux', 'test-server'])
  assert.equal(normalizeSshHost(' ssh test-server '), 'test-server')
  assert.equal(normalizeSshHost('SSH.EXE dev@my-server'), 'dev@my-server')
  assert.equal(normalizeSshHost('ssh-host'), 'ssh-host')
  assert.throws(() => sshArgs({ host: normalizeSshHost('ssh my-server uptime'), folder: '/' }))
})

test('the setup dialog distinguishes trust, authentication, network and runtime failures', () => {
  assert.equal(sshProblem('Host key verification failed.', 255, false), 'trust')
  assert.equal(sshProblem('Permission denied (publickey).', 255, false), 'auth')
  assert.equal(sshProblem('Could not resolve hostname', 255, false), 'network')
  assert.equal(sshProblem('', SSH_EXIT_RUNTIME, false), 'runtime')
  assert.equal(sshProblem('Permission denied', 1, true), 'setup')
  // A remote window holds the helper's session lock, so an update must wait for it to close.
  assert.equal(sshProblem('', SSH_EXIT_BUSY, true), 'busy')
})

test('a helper from another build, or from before build ids, must be updated before connecting', () => {
  assert.equal(sshHelperState(null, 'abc'), 'missing')
  assert.equal(sshHelperState('abc', 'abc'), 'current')
  assert.equal(sshHelperState('old', 'abc'), 'outdated')
  assert.equal(sshHelperState('', 'abc'), 'outdated')
})

test('SSH passes the host as one argument and never a workspace path to the shell', () => {
  const target = { host: 'dev@server-1', folder: '/home/dev/project with $ and quotes\'' }
  assert.deepEqual(sshArgs(target), sshArgs({ ...target, folder: '/srv/other' }))
  assert.ok(sshArgs(target).includes('StrictHostKeyChecking=yes'))
  for (const host of ['-oProxyCommand=x', 'host;echo', 'user@-x', 'a b', '', 'a\nb']) {
    assert.throws(() => sshArgs({ ...target, host }))
  }
  for (const folder of ['relative', '', '/tmp\0x']) assert.equal(isSshTarget({ ...target, folder }), false)
})

test('SSH frames preserve split UTF-8, reject truncation and cannot turn a server event into a local call', async () => {
  const buf = Buffer.from('{"value":"á"}\n{"id":2}\n')
  const result: unknown[] = []
  await readFrames(Readable.from([buf.subarray(0, 11), buf.subarray(11)]), value => result.push(value))
  assert.deepEqual(result, [{ value: 'á' }, { id: 2 }])
  await assert.rejects(readFrames(Readable.from(['{"id":1}']), () => assert.fail()), /Incomplete/)
  assert.equal(remoteEvents.has(C.FILE_WRITE), false)
  assert.equal(remoteCalls.has(C.EVENT_PI), false)
  assert.equal(remoteCalls.has('ssh:connect'), false)
  assert.equal(remoteCalls.has(SSH_COPY_TEXT), false)
  assert.equal(remoteEvents.has(SSH_COPY_TEXT), false)
})

test('remote scripts run in sh whatever the login shell, with quotes kept', { skip: posixOnly }, () => {
  const script = `printf '%s' "$HOME" \${x:+y}; a'b | c && d`
  assert.equal(innerScript(posixShellCommand(script)), script)
  assert.throws(() => posixShellCommand('a\nb'), /one line/)
  assert.throws(() => posixShellCommand('a\\b'), /one line/)
  for (const command of [SSH_COMMAND, SSH_CHECK_COMMAND, SSH_INSTALL_COMMAND]) {
    assert.match(command, /^sh -c '/)
    assert.equal(spawnSync('sh', ['-n', '-c', innerScript(command)]).status, 0, command)
  }
  assert.equal(sshArgs({ host: 'dev@server-1' }).at(-1), SSH_COMMAND)
  assert.ok(innerScript(SSH_COMMAND).includes(`flock -n -E ${SSH_EXIT_BUSY} `))
})

test('the server check lists home folders and reads the helper build id', { skip: process.platform !== 'linux' }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'pi-ssh-check-'))
  try {
    await mkdir(join(home, 'project'))
    await mkdir(join(home, SSH_HELPER_DIR), { recursive: true })
    await writeFile(join(home, SSH_HELPER_DIR, SSH_HELPER_ENTRY), '')
    await writeFile(join(home, SSH_HELPER_DIR, 'build-id'), 'abc\n')
    const output = execFileSync('sh', ['-c', SSH_CHECK_COMMAND], { encoding: 'utf8', env: { ...process.env, HOME: home } })
    assert.deepEqual(JSON.parse(output.trim().split('\n').at(-1)!), { home, folders: ['project'], helper: 'abc' })
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('a frame over the limit throws; a full buffer reports a backlog once and drops later frames', () => {
  const written: string[] = []
  let writableLength = 0
  const stream = { get writableLength() { return writableLength }, write: (line: string) => written.push(line) } as unknown as Writable
  let backlogs = 0
  const send = frameSender(stream, () => backlogs++)
  send({ id: 1 })
  assert.deepEqual(written, ['{"id":1}\n'])
  assert.throws(() => send({ data: 'x'.repeat(MAX_FRAME) }), /limit/)
  writableLength = Number.MAX_SAFE_INTEGER
  send({ id: 2 })
  writableLength = 0
  send({ id: 3 })
  assert.equal(backlogs, 1)
  assert.equal(written.length, 1)
})

test('the helper stops only after a silence of several heartbeat intervals', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let stops = 0
  const frameReceived = watchSilence(SSH_SILENCE_TIMEOUT_MS, () => stops++)
  assert.ok(SSH_SILENCE_TIMEOUT_MS > SSH_HEARTBEAT_INTERVAL_MS)
  t.mock.timers.tick(SSH_SILENCE_TIMEOUT_MS - 1)
  frameReceived()
  t.mock.timers.tick(SSH_SILENCE_TIMEOUT_MS - 1)
  assert.equal(stops, 0)
  t.mock.timers.tick(1)
  assert.equal(stops, 1)
  assert.equal(isHeartbeat({ ...SSH_HEARTBEAT }), true)
  assert.equal(isHeartbeat({ id: 1 }), false)
})

test('the client sends a heartbeat each interval until it closes', { skip: posixOnly }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-ssh-client-'))
  const frames = join(dir, 'frames')
  const path = process.env.PATH
  try {
    // a stand-in for ssh that records what the helper would read
    await writeFile(join(dir, 'ssh'), `#!/bin/sh\nexec cat > '${frames}'\n`)
    await chmod(join(dir, 'ssh'), 0o755)
    process.env.PATH = dir + delimiter + path
    t.mock.timers.enable({ apis: ['setInterval'] })
    let disconnects = 0
    const client = new SshClient({ host: 'test-server' }, () => {}, () => disconnects++)
    t.mock.timers.tick(SSH_HEARTBEAT_INTERVAL_MS)
    t.mock.timers.tick(SSH_HEARTBEAT_INTERVAL_MS)
    client.close()
    t.mock.timers.tick(SSH_HEARTBEAT_INTERVAL_MS)
    assert.equal(disconnects, 1)
    const heartbeat = JSON.stringify(SSH_HEARTBEAT) + '\n'
    let received = ''
    for (let attempt = 0; attempt < FILE_POLL_ATTEMPTS && received !== heartbeat.repeat(2); attempt++) {
      await delay(FILE_POLL_MS)
      received = await readFile(frames, 'utf8').catch(() => '')
    }
    assert.equal(received, heartbeat.repeat(2))
  } finally {
    process.env.PATH = path
    await rm(dir, { recursive: true, force: true })
  }
})

const host = process.env.PI_DESKTOP_TEST_SSH_HOST
const folder = process.env.PI_DESKTOP_TEST_SSH_FOLDER
// Explicit opt-in only: starts a real PTY and agent, never sends a model prompt.
test('SSH helper opens a server workspace, runs a PTY and starts the remote agent', { skip: !host || !folder, timeout: 60000 }, async () => {
  const target = { host: host!, folder: folder! }
  const terminal = Promise.withResolvers<void>()
  let output = ''
  const client = new SshClient(target, (channel, data) => {
    if (channel !== C.EVENT_TERMINAL_DATA) return
    if (!data || typeof data !== 'object' || !('data' in data) || typeof data.data !== 'string') return
    output += data.data
    if (output.includes(`REMOTE:${folder}:Linux`)) terminal.resolve()
  }, () => terminal.resolve())
  try {
    await client.start(target.folder)
    const workspace = await client.call(C.WORKSPACE_GET_ACTIVE, []) as Workspace
    assert.equal(workspace.path, folder)
    assert.ok(Array.isArray(await client.call(C.FILE_LIST_DIR, [''])))
    await client.call(C.TERMINAL_START, [workspace.id, undefined])
    await client.call(C.TERMINAL_INPUT, [workspace.id, 'printf "REMOTE:%s:%s\\n" "$PWD" "$(uname -s)"\r'])
    await terminal.promise
    assert.ok(output.includes(`REMOTE:${folder}:Linux`))
    await client.call(C.TERMINAL_STOP, [workspace.id])
    const status = await client.call(C.WORKSPACE_START_PI, [workspace.id, undefined]) as { status: string; pid: number }
    assert.equal(status.status, 'running')
    assert.ok(status.pid > 0)
    await client.call(C.WORKSPACE_STOP_PI, [workspace.id])
  } finally { client.close() }
  await assert.rejects(client.call(C.FILE_LIST_DIR, ['']), /disconnected/)
})
