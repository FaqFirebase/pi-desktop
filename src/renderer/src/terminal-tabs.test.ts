import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  shownSlotFor,
  tabsFor,
  withEditorTerminal,
  withNewShellTab,
  withoutEditorTerminal,
  withoutTerminalTab,
  tabNameFor,
  removesTab,
  withTabName,
  withoutWorkspaceTabs,
  type TerminalTabsState,
} from './terminal-tabs'

const empty: TerminalTabsState = { terminalTabs: {}, shownTerminalSlot: {}, terminalTabNames: {} }

test('a workspace with no tabs shows its first shell', () => {
  assert.deepEqual(tabsFor(empty, 'w'), ['shell'])
  assert.equal(shownSlotFor(empty, 'w'), 'shell')
})

test('opening a shell tab appends it and shows it', () => {
  const first = withNewShellTab(empty, 'w')
  assert.equal(first.opened, 'shell-2')
  assert.deepEqual(first.terminalTabs, { w: ['shell', 'shell-2'] })
  assert.equal(first.shownTerminalSlot.w, 'shell-2')
  const second = withNewShellTab(first, 'w')
  assert.equal(second.opened, 'shell-3')
  assert.equal(second.shownTerminalSlot.w, 'shell-3')
})

test('a closed tab number is reused, so ids stay dense', () => {
  const state: TerminalTabsState = { terminalTabs: { w: ['shell', 'shell-3'] }, shownTerminalSlot: { w: 'shell' }, terminalTabNames: {} }
  assert.equal(withNewShellTab(state, 'w').opened, 'shell-2')
})

test('closing the shown tab shows its right neighbour, else the left one', () => {
  const state: TerminalTabsState = {
    terminalTabs: { w: ['shell', 'shell-2', 'shell-3'] },
    shownTerminalSlot: { w: 'shell-2' },
    terminalTabNames: {},
  }
  const right = withoutTerminalTab(state, 'w', 'shell-2')
  assert.deepEqual(right.terminalTabs.w, ['shell', 'shell-3'])
  assert.equal(right.shownTerminalSlot.w, 'shell-3')
  const left = withoutTerminalTab({ ...state, shownTerminalSlot: { w: 'shell-3' } }, 'w', 'shell-3')
  assert.equal(left.shownTerminalSlot.w, 'shell-2')
})

test('closing a tab that is not shown keeps the shown tab', () => {
  const state: TerminalTabsState = {
    terminalTabs: { w: ['shell', 'shell-2'] },
    shownTerminalSlot: { w: 'shell' },
    terminalTabNames: {},
  }
  const next = withoutTerminalTab(state, 'w', 'shell-2')
  assert.deepEqual(next.terminalTabs.w, ['shell'])
  assert.equal(next.shownTerminalSlot.w, 'shell')
})

test('the last shell tab cannot be closed', () => {
  const state: TerminalTabsState = { terminalTabs: { w: ['shell'] }, shownTerminalSlot: { w: 'shell' }, terminalTabNames: {} }
  assert.equal(withoutTerminalTab(state, 'w', 'shell'), state)
})

test('the editor tab can be closed while a shell remains', () => {
  const state = withEditorTerminal(empty, 'w')
  assert.deepEqual(state.terminalTabs.w, ['shell', 'editor'])
  const next = withoutTerminalTab(state, 'w', 'editor')
  assert.deepEqual(next.terminalTabs.w, ['shell'])
  assert.equal(next.shownTerminalSlot.w, 'shell')
})

test('opening an editor lists it once and shows it', () => {
  const once = withEditorTerminal(empty, 'w')
  assert.deepEqual(withEditorTerminal(once, 'w'), { terminalTabs: { w: ['shell', 'editor'] }, shownTerminalSlot: { w: 'editor' }, terminalTabNames: {} })
})

test('closing the editor falls back to the last shell', () => {
  const state = withEditorTerminal(withNewShellTab(empty, 'w'), 'w')
  const next = withoutEditorTerminal(state, 'w')
  assert.deepEqual(next.terminalTabs.w, ['shell', 'shell-2'])
  assert.equal(next.shownTerminalSlot.w, 'shell-2')
})

test('closing the editor leaves another shown tab alone', () => {
  const state = withEditorTerminal(empty, 'w')
  const shownShell = { ...state, shownTerminalSlot: { w: 'shell' as const } }
  assert.equal(withoutEditorTerminal(shownShell, 'w').shownTerminalSlot.w, 'shell')
})

test('a shown tab that no longer exists falls back to the first tab', () => {
  const state: TerminalTabsState = { terminalTabs: { w: ['shell', 'shell-2'] }, shownTerminalSlot: { w: 'shell-9' }, terminalTabNames: {} }
  assert.equal(shownSlotFor(state, 'w'), 'shell')
})

test('closing a workspace forgets its tabs and shown tab only', () => {
  const state = withEditorTerminal(withNewShellTab(empty, 'a'), 'b')
  assert.deepEqual(withoutWorkspaceTabs(state, 'a'), {
    terminalTabs: { b: ['shell', 'editor'] },
    shownTerminalSlot: { b: 'editor' },
    terminalTabNames: {},
  })
})
test('a tab with no name shows its position label', () => {
  assert.equal(tabNameFor(empty, 'w', 'shell'), undefined)
})

test('naming a tab stores it, an empty name clears it', () => {
  const named = withTabName(empty, 'w', 'shell-2', '  server  ')
  assert.equal(tabNameFor(named, 'w', 'shell-2'), 'server')
  assert.equal(tabNameFor(named, 'w', 'shell'), undefined)
  const cleared = withTabName(named, 'w', 'shell-2', '   ')
  assert.equal(tabNameFor(cleared, 'w', 'shell-2'), undefined)
})

test('closing a tab drops its name', () => {
  const named = withTabName(withNewShellTab(empty, 'w'), 'w', 'shell-2', 'server')
  const closed = withoutTerminalTab(named, 'w', 'shell-2')
  assert.deepEqual(closed.terminalTabNames.w, {})
})

test('closing a tab reports that it closed, a refused close reports nothing', () => {
  const tabs = withNewShellTab(empty, 'w')
  assert.equal(removesTab(tabs, 'w', 'shell-2'), true)
  // The last shell tab stays.
  assert.equal(removesTab(empty, 'w', 'shell'), false)
  // An unknown slot changes nothing.
  assert.equal(removesTab(tabs, 'w', 'shell-9'), false)
})

test('closing the editor drops its name', () => {
  const named = withTabName(withEditorTerminal(empty, 'w'), 'w', 'editor', 'vim')
  assert.deepEqual(withoutEditorTerminal(named, 'w').terminalTabNames.w, {})
})
