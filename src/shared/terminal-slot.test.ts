import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  isShellSlot,
  isTerminalSlot,
  isWorkspaceTerminalKey,
  nextShellSlot,
  shellSlotAt,
  shellSlotNumber,
  terminalKey,
} from './terminal-slot'

test('the first shell slot keeps the workspace id as its key', () => {
  assert.equal(terminalKey('w1', 'shell'), 'w1')
})

test('additional shells and the editor have their own keys', () => {
  assert.equal(terminalKey('w1', 'shell-2'), 'w1#shell-2')
  assert.equal(terminalKey('w1', 'editor'), 'w1#editor')
  const keys = (['shell', 'shell-2', 'shell-3', 'editor'] as const).map((slot) => terminalKey('w1', slot))
  assert.equal(new Set(keys).size, keys.length)
})

test('isTerminalSlot accepts shells and the editor only', () => {
  assert.equal(isTerminalSlot('shell'), true)
  assert.equal(isTerminalSlot('shell-2'), true)
  assert.equal(isTerminalSlot('shell-10'), true)
  assert.equal(isTerminalSlot('editor'), true)
  assert.equal(isTerminalSlot('shell-1'), false)
  assert.equal(isTerminalSlot('shell-0'), false)
  assert.equal(isTerminalSlot('shell-01'), false)
  assert.equal(isTerminalSlot('shell-'), false)
  assert.equal(isTerminalSlot('tab2'), false)
  assert.equal(isTerminalSlot('shell-1234567890'), false)
  assert.equal(isTerminalSlot(undefined), false)
  assert.equal(isTerminalSlot(2), false)
})

test('shell slots are the shell ids, not the editor', () => {
  assert.equal(isShellSlot('shell'), true)
  assert.equal(isShellSlot('shell-7'), true)
  assert.equal(isShellSlot('editor'), false)
})

test('shell slot numbers count from one', () => {
  assert.equal(shellSlotNumber('shell'), 1)
  assert.equal(shellSlotNumber('shell-2'), 2)
  assert.equal(shellSlotAt(1), 'shell')
  assert.equal(shellSlotAt(3), 'shell-3')
})

test('the next shell slot is the lowest free index', () => {
  assert.equal(nextShellSlot([]), 'shell')
  assert.equal(nextShellSlot(['shell']), 'shell-2')
  assert.equal(nextShellSlot(['shell', 'shell-3']), 'shell-2')
  assert.equal(nextShellSlot(['shell', 'shell-2', 'editor']), 'shell-3')
})

test('a workspace terminal key is the bare id or a # slot suffix', () => {
  assert.equal(isWorkspaceTerminalKey('w1', 'w1'), true)
  assert.equal(isWorkspaceTerminalKey('w1', 'w1#shell-2'), true)
  assert.equal(isWorkspaceTerminalKey('w1', 'w1#editor'), true)
  assert.equal(isWorkspaceTerminalKey('w1', 'w10'), false)
  assert.equal(isWorkspaceTerminalKey('w1', 'w10#shell-2'), false)
})