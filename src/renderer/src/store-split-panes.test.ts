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
  useAppStore.setState({ splitPanes: [], splitOrder: ['main'], mainSplitWeight: 1, currentView: 'settings' })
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
