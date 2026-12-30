import { before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { SPLIT_PANE_SLOTS, type SplitPaneSlot } from '../../shared/split-pane'

type AppStore = typeof import('./store')['useAppStore']
let useAppStore: AppStore
// slots main asked to release
let released: SplitPaneSlot[] = []

before(async () => {
  const splitPanes = Object.fromEntries(SPLIT_PANE_SLOTS.map((slot) => [slot, {
    newDraft: async () => { released.push(slot) },
  }]))
  ;(globalThis as unknown as { window: unknown }).window = {
    piDesktop: { session: { getStats: async () => null }, splitPanes },
  }
  ;({ useAppStore } = await import('./store'))
})

beforeEach(() => {
  released = []
  useAppStore.setState({ splitPanes: [], splitOrder: ['main'], mainSplitWeight: 1, currentView: 'settings', sessionRuntimes: {} })
})

const slots = (): SplitPaneSlot[] => useAppStore.getState().splitPanes.map((pane) => pane.slot)

test('panes take the free slots in order, show the chat, and refuse a fourth', () => {
  const { openSplitPane } = useAppStore.getState()
  assert.equal(openSplitPane(), true)
  assert.equal(useAppStore.getState().currentView, 'chat')
  assert.equal(openSplitPane({ runtimeId: 'r2' }), true)
  assert.equal(openSplitPane(), true)
  assert.deepEqual(slots(), [1, 2, 3])
  assert.deepEqual(useAppStore.getState().splitPanes[1].target, { runtimeId: 'r2' })
  assert.equal(openSplitPane(), false)
  assert.deepEqual(slots(), [1, 2, 3])
})

test('closing a pane releases its session and frees its slot for the next pane', () => {
  const { openSplitPane, closeSplitPane } = useAppStore.getState()
  openSplitPane()
  openSplitPane()
  closeSplitPane(1)
  assert.deepEqual(slots(), [2])
  assert.deepEqual(released, [1])
  openSplitPane()
  assert.deepEqual(slots(), [2, 1])
})

test('closing the last pane resets the main column width', () => {
  const { openSplitPane, closeSplitPane, resizeSplitColumns } = useAppStore.getState()
  openSplitPane()
  resizeSplitColumns('main', 1, 0.25)
  assert.equal(useAppStore.getState().mainSplitWeight, 0.5)
  closeSplitPane(1)
  assert.equal(useAppStore.getState().mainSplitWeight, 1)
})

test('a drag moves width between the two columns only and keeps their total', () => {
  const { openSplitPane, resizeSplitColumns } = useAppStore.getState()
  openSplitPane()
  openSplitPane()
  resizeSplitColumns(1, 2, 0.75)
  const [first, second] = useAppStore.getState().splitPanes
  assert.equal(first.weight, 1.5)
  assert.equal(second.weight, 0.5)
  assert.equal(useAppStore.getState().mainSplitWeight, 1)
  resizeSplitColumns('main', 1, 0.5)
  assert.equal(useAppStore.getState().mainSplitWeight, 1.25)
  assert.equal(useAppStore.getState().splitPanes[0].weight, 1.25)
  assert.equal(useAppStore.getState().splitPanes[1].weight, 0.5)
})

test('a pane reports its runtime; a repeat report changes nothing', () => {
  const { openSplitPane, setSplitPaneRuntime } = useAppStore.getState()
  openSplitPane()
  setSplitPaneRuntime(1, 'r1')
  const panes = useAppStore.getState().splitPanes
  assert.equal(panes[0].runtimeId, 'r1')
  setSplitPaneRuntime(1, 'r1')
  assert.equal(useAppStore.getState().splitPanes, panes)
})

test('dropping a tab binds its runtime once; subsequent moves keep mounted panes intact', () => {
  const runtime = { runtimeId: 'A', workspaceId: 'W', active: false, sessionPath: '/a', sessionId: 'a', status: 'running' as const, pid: 10, error: null, activity: 'working' as const }
  useAppStore.setState({ sessionRuntimes: { A: runtime } })
  const { placeSplitColumn, setSplitPaneRuntime, openSplitPane } = useAppStore.getState()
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
  const { openSplitPane, placeSplitColumn, resizeSplitColumns, closeSplitPane } = useAppStore.getState()
  SPLIT_PANE_SLOTS.forEach(() => openSplitPane())
  assert.equal(openSplitPane(), false)
  placeSplitColumn(2, 'main', 'swap')
  assert.deepEqual(useAppStore.getState().splitOrder, [2, 1, 'main', 3])
  resizeSplitColumns(1, 'main', 0.25)
  assert.equal(useAppStore.getState().mainSplitWeight, 1.5)
  resizeSplitColumns('main', 3, 0.5)
  assert.equal(useAppStore.getState().mainSplitWeight, 1.25)
  assert.deepEqual(useAppStore.getState().splitPanes.map((pane) => pane.weight), [0.5, 1, 1.25])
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
