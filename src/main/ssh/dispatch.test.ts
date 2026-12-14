import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SSH_PROTOCOL } from '../../shared/ssh'
import { IPC_CHANNELS } from '../../shared/ipc-contracts'
import { SSH_FOCUS, SSH_INIT } from '../ssh-wire'
import { createSshDispatcher } from './dispatch'
import { sendToClient, stopOnClientBacklog } from './host'

const FOLDER = '/srv/project'

function harness() {
  const replies: Record<string, unknown>[] = []
  const started: (string | null)[] = []
  const invoked: { method: string; args: unknown[] }[] = []
  const focus: boolean[] = []
  const dispatch = createSshDispatcher({
    start: async folder => { started.push(folder) },
    setFocused: value => focus.push(value),
    invoke: (method, args) => {
      invoked.push({ method, args })
      return 'done'
    },
    reply: frame => replies.push(frame),
  })
  return { dispatch, replies, started, invoked, focus }
}

test('the first request must be init with this protocol, as request 1', async () => {
  for (const frame of [
    { id: 1, method: IPC_CHANNELS.FILE_LIST_DIR, args: [''] },
    { id: 2, method: SSH_INIT, args: [SSH_PROTOCOL, FOLDER] },
    { id: 1, method: SSH_INIT, args: [SSH_PROTOCOL - 1, FOLDER] },
    { id: 1, method: SSH_INIT, args: [SSH_PROTOCOL, 7] },
  ]) {
    const { dispatch, replies, started, invoked } = harness()
    await dispatch(frame)
    assert.deepEqual(replies, [{ id: frame.id, error: 'Incompatible SSH helper' }])
    assert.deepEqual(started, [])
    assert.deepEqual(invoked, [])
  }
  const { dispatch, replies, started } = harness()
  await dispatch({ id: 1, method: SSH_INIT, args: [SSH_PROTOCOL, null] })
  assert.deepEqual(started, [null])
  assert.deepEqual(replies, [{ id: 1, result: SSH_PROTOCOL }])
})

test('a frame that is not a request stops the helper instead of getting a reply', async () => {
  const { dispatch, replies } = harness()
  for (const frame of [{}, { id: 1.5, method: SSH_INIT, args: [] }, { id: 1, method: SSH_INIT }]) {
    await assert.rejects(dispatch(frame), /Invalid SSH request/)
  }
  assert.deepEqual(replies, [])
})

test('after init, calls restore omitted arguments, focus is local and desktop actions are refused', async () => {
  const { dispatch, replies, invoked, focus } = harness()
  await dispatch({ id: 1, method: SSH_INIT, args: [SSH_PROTOCOL, FOLDER] })
  await dispatch({ id: 2, method: IPC_CHANNELS.FILE_LIST_DIR, args: [null, 'a', null, null], omitted: [0, 2, -1, 9, 1.5, '3'] })
  assert.deepEqual(invoked, [{ method: IPC_CHANNELS.FILE_LIST_DIR, args: [undefined, 'a', undefined, null] }])
  await dispatch({ id: 3, method: SSH_FOCUS, args: [true] })
  assert.deepEqual(focus, [true])
  await dispatch({ id: 4, method: IPC_CHANNELS.SETTINGS_OPEN_QUICK_CHAT, args: [] })
  await dispatch({ id: 5, method: 'ssh:connect', args: [] })
  assert.equal(invoked.length, 1)
  assert.deepEqual(replies.slice(1, 3), [{ id: 2, result: 'done' }, { id: 3, result: undefined }])
  assert.match(String(replies[3].error), /unavailable over SSH/)
  assert.match(String(replies[4].error), /unavailable over SSH/)
})

test('event output the client no longer reads stops the helper once', t => {
  let stops = 0
  stopOnClientBacklog(() => stops++)
  const write = t.mock.method(process.stdout, 'write')
  Object.defineProperty(process.stdout, 'writableLength', { value: Number.MAX_SAFE_INTEGER, configurable: true })
  try {
    sendToClient({ event: IPC_CHANNELS.EVENT_PI, data: null })
    sendToClient({ event: IPC_CHANNELS.EVENT_PI, data: null })
  } finally {
    delete (process.stdout as { writableLength?: number }).writableLength
  }
  assert.equal(stops, 1)
  assert.equal(write.mock.callCount(), 0)
})
