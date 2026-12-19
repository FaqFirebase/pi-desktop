import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SplitPaneEntry } from '../store'
import { sessionTabDragSource } from './split-drag'

const pane = (slot: SplitPaneEntry['slot'], runtimeId: string | null): SplitPaneEntry =>
  ({ slot, target: null, focus: false, runtimeId, weight: 1 })

test('a session tab drags its pane, main for the active session, or the session itself', () => {
  const panes = [pane(1, 'A'), pane(2, null)]
  assert.equal(sessionTabDragSource('A', false, panes), 1)
  assert.equal(sessionTabDragSource('M', true, panes), 'main')
  assert.deepEqual(sessionTabDragSource('B', false, panes), { runtimeId: 'B' })
  assert.deepEqual(sessionTabDragSource('B', false, []), { runtimeId: 'B' })
})

test('the active tab cannot drag while no pane is open, so main never shares its runtime with a pane', () => {
  assert.equal(sessionTabDragSource('M', true, []), null)
})
