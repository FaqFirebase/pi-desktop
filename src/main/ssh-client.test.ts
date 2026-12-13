import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { isSshTarget, normalizeSshHost } from '../shared/ssh'
import { sshAliases, sshHelperState, sshProblem } from './ssh-setup'
import { IPC_CHANNELS as C, type Workspace } from '../shared/ipc-contracts'
import { readFrames, remoteCalls, remoteEvents } from './ssh-wire'
import { sshArgs, SshClient } from './ssh-client'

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
  assert.equal(sshProblem('', 70, false), 'runtime')
  assert.equal(sshProblem('Permission denied', 1, true), 'setup')
  // A remote window holds the helper's session lock, so an update must wait for it to close.
  assert.equal(sshProblem('', 73, true), 'busy')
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
