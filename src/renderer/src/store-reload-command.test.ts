import { before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import type { PiStatus, Workspace } from '../../shared/ipc-contracts'
import { t } from '../../shared/i18n'

const WORKSPACE_ONE: Workspace = { id: 'ws-1', name: 'One', path: '/tmp/one', createdAt: 1, lastActiveAt: 1, color: '#000' }
const WORKSPACE_TWO: Workspace = { id: 'ws-2', name: 'Two', path: '/tmp/two', createdAt: 2, lastActiveAt: 2, color: '#111' }

const calls: string[] = []
let startResult: () => Promise<PiStatus> = async () => ({ status: 'running', pid: 10, error: null, engine: 'pi' })
let restartResult: () => Promise<PiStatus> = async () => ({ status: 'running', pid: 20, error: null, engine: 'pi' })

const piDesktopStub = {
  pi: {
    start: async () => {
      calls.push('pi.start')
      return startResult()
    },
    restart: async () => {
      calls.push('pi.restart')
      return restartResult()
    },
    getStatus: async () => ({ status: 'stopped' as const, pid: null, error: null }),
  },
  commands: {
    prompt: async (message: string) => {
      calls.push(`prompt:${message}`)
      return { type: 'response', command: 'prompt', success: true }
    },
    steer: async (message: string) => {
      calls.push(`steer:${message}`)
      return { type: 'response', command: 'steer', success: true }
    },
  },
  session: {
    getState: async () => ({ success: true, data: { isStreaming: false } }),
    getStats: async () => ({ success: true, data: null }),
    list: async () => [],
  },
  permissionRules: {
    workspaceStatus: async () => ({ hasFile: false, hasAllowRules: false, trusted: false }),
  },
}

type AppStore = typeof import('./store')['useAppStore']
let useAppStore: AppStore

before(async () => {
  ;(globalThis as unknown as { window: unknown }).window = { piDesktop: piDesktopStub }
  ;({ useAppStore } = await import('./store'))
})

beforeEach(() => {
  calls.length = 0
  startResult = async () => ({ status: 'running', pid: 10, error: null, engine: 'pi' })
  restartResult = async () => ({ status: 'running', pid: 20, error: null, engine: 'pi' })
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
    activeSessionRuntimeId: 'rt-1',
    messages: [],
    isStreaming: false,
    piStatus: 'running',
    piPid: 1,
    piError: null,
    piEngine: 'pi',
    commands: [],
  })
})

test('reloadPi restarts a running session and posts a confirmation notice', async () => {
  await useAppStore.getState().reloadPi()

  assert.deepEqual(calls, ['pi.restart'])
  assert.equal(useAppStore.getState().piPid, 20)
  assert.deepEqual(
    useAppStore.getState().messages.map((m) => ({ role: m.role, content: m.content })),
    [{ role: 'system', content: t('store.messages.reloaded', { agent: 'Pi' }) }]
  )
})

test('reloadPi starts a stopped or errored session instead of failing on a missing manager', async () => {
  useAppStore.setState({ piStatus: 'stopped', piPid: null })

  await useAppStore.getState().reloadPi()

  assert.deepEqual(calls, ['pi.start'])
  assert.equal(useAppStore.getState().piStatus, 'running')
  assert.equal(useAppStore.getState().messages.at(-1)?.content, t('store.messages.reloaded', { agent: 'Pi' }))
})

test('reloadPi refuses to interrupt a turn in progress', async () => {
  useAppStore.setState({ isStreaming: true })

  await useAppStore.getState().reloadPi()

  assert.deepEqual(calls, [])
  assert.deepEqual(
    useAppStore.getState().messages.map((m) => ({ role: m.role, content: m.content })),
    [{ role: 'system', content: t('store.messages.reloadWhileStreaming', { agent: 'Pi' }) }]
  )
})

test('reloadPi tells the user it cannot reload while the agent is starting', async () => {
  useAppStore.setState({ piStatus: 'starting' })

  await useAppStore.getState().reloadPi()

  assert.deepEqual(calls, [])
  assert.deepEqual(
    useAppStore.getState().messages.map((m) => ({ role: m.role, content: m.content })),
    [{ role: 'system', content: t('store.messages.reloadWhileStarting', { agent: 'Pi' }) }]
  )
})

test('reloadPi coalesces concurrent reloads on the same scope', async () => {
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  restartResult = async () => {
    await gate
    return { status: 'running', pid: 22, error: null, engine: 'pi' }
  }

  const first = useAppStore.getState().reloadPi()
  const second = useAppStore.getState().reloadPi()
  release()
  await Promise.all([first, second])

  assert.deepEqual(calls, ['pi.restart'])
  assert.equal(useAppStore.getState().messages.length, 1)
})

test('reloadPi reports a restart failure in chat', async () => {
  restartResult = async () => {
    throw new Error('boom')
  }

  await useAppStore.getState().reloadPi()

  assert.equal(useAppStore.getState().piStatus, 'error')
  assert.deepEqual(
    useAppStore.getState().messages.map((m) => ({ role: m.role, content: m.content })),
    [{ role: 'system', content: t('store.messages.error', { detail: 'boom' }) }]
  )
})

test('reloadPi drops its notice when the user switched workspaces during the restart', async () => {
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  restartResult = async () => {
    await gate
    return { status: 'running', pid: 30, error: null, engine: 'pi' }
  }

  const reloading = useAppStore.getState().reloadPi()
  useAppStore.setState({ activeWorkspace: WORKSPACE_TWO, activeSessionRuntimeId: 'rt-2', messages: [] })
  release()
  await reloading

  assert.deepEqual(useAppStore.getState().messages, [])
})

test('sending /reload runs reloadPi instead of prompting the agent', async () => {
  await useAppStore.getState().sendPrompt('  /Reload  ')

  assert.deepEqual(calls, ['pi.restart'])
  assert.equal(useAppStore.getState().messages.some((m) => m.role === 'user'), false)
  assert.equal(useAppStore.getState().messages.at(-1)?.content, t('store.messages.reloaded', { agent: 'Pi' }))
})

test('reloadPi without a workspace still runs once and reports the start failure', async () => {
  useAppStore.setState({ activeWorkspace: null, activeSessionRuntimeId: null, piStatus: 'stopped', piPid: null })
  startResult = async () => ({ status: 'error', pid: null, error: 'no workspace', engine: 'pi' })

  await Promise.all([useAppStore.getState().reloadPi(), useAppStore.getState().reloadPi()])

  assert.deepEqual(calls, ['pi.start'])
  assert.equal(useAppStore.getState().messages.at(-1)?.content, t('store.messages.error', { detail: 'no workspace' }))
})

test('sending /reload with an image attachment is treated as a normal prompt', async () => {
  await useAppStore.getState().sendPrompt('/reload', {
    images: [{ type: 'image', data: 'abc', mimeType: 'image/png' }],
  })

  assert.deepEqual(calls, ['prompt:/reload'])
})
