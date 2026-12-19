import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { useAppStore } from './store'

const initial = useAppStore.getState()
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')

afterEach(() => {
  useAppStore.setState(initial, true)
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
  else Reflect.deleteProperty(globalThis, 'window')
})

test('dropping a tab binds its runtime once; subsequent moves keep mounted panes intact', () => {
  const runtime = { runtimeId: 'A', workspaceId: 'W', active: false, sessionPath: '/a', sessionId: 'a', status: 'running' as const, pid: 10, error: null, activity: 'working' as const }
  useAppStore.setState({ sessionRuntimes: { A: runtime } })
  const { placeSplitColumn, setSplitPaneRuntime, openSplitPane } = initial
  placeSplitColumn({ runtimeId: 'A' }, 'main', 'before')
  assert.deepEqual(useAppStore.getState().splitOrder, [1, 'main'])
  assert.deepEqual(useAppStore.getState().splitPanes[0].target, { runtimeId: 'A' })
  setSplitPaneRuntime(1, 'A')
  openSplitPane()
  const panes = useAppStore.getState().splitPanes
  placeSplitColumn({ runtimeId: 'A' }, 2, 'after')
  assert.deepEqual(useAppStore.getState().splitOrder, ['main', 2, 1])
  placeSplitColumn('main', 1, 'swap')
  assert.deepEqual(useAppStore.getState().splitOrder, [1, 2, 'main'])
  placeSplitColumn('main', 2, 'before')
  assert.deepEqual(useAppStore.getState().splitOrder, [1, 'main', 2])
  assert.equal(useAppStore.getState().splitPanes, panes)
  assert.equal(useAppStore.getState().sessionRuntimes.A, runtime)
})

test('a full row still swaps, resizes on either side of main and reuses a closed slot', () => {
  const { openSplitPane, placeSplitColumn, resizeSplitColumns, closeSplitPane } = initial
  for (let i = 0; i < 3; i++) openSplitPane()
  assert.equal(openSplitPane(), false)
  placeSplitColumn(2, 'main', 'swap')
  assert.deepEqual(useAppStore.getState().splitOrder, [2, 1, 'main', 3])
  resizeSplitColumns(1, 'main', 0.25)
  assert.equal(useAppStore.getState().mainSplitWeight, 1.5)
  resizeSplitColumns('main', 3, 0.5)
  assert.equal(useAppStore.getState().mainSplitWeight, 1.25)
  assert.deepEqual(useAppStore.getState().splitPanes.map((pane) => pane.weight), [0.5, 1, 1.25])
  const released: number[] = []
  const splitPanes = Object.fromEntries([1, 2, 3].map((slot) => [slot, { newDraft: async () => { released.push(slot) } }]))
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { piDesktop: { splitPanes } } })
  closeSplitPane(1)
  placeSplitColumn(1, 'main', 'swap')
  placeSplitColumn({ runtimeId: 'closed' }, 'main', 'after')
  assert.deepEqual(useAppStore.getState().splitOrder, [2, 'main', 3])
  openSplitPane()
  assert.deepEqual(useAppStore.getState().splitOrder, [2, 'main', 3, 1])
  assert.deepEqual(released, [1])
  for (const slot of [2, 3, 1] as const) closeSplitPane(slot)
  assert.deepEqual(useAppStore.getState().splitOrder, ['main'])
  assert.equal(useAppStore.getState().mainSplitWeight, 1)
})
