import assert from 'node:assert/strict'
import { test } from 'node:test'
import { commitNameInput } from './session-name-input'

test('a changed name is saved', () => {
  assert.equal(commitNameInput('server', 'Terminal 2', false), 'server')
  assert.equal(commitNameInput('  server  ', 'Terminal 2', false), 'server')
})

test('an unchanged name is nothing to save', () => {
  assert.equal(commitNameInput('Terminal 2', 'Terminal 2', false), null)
  assert.equal(commitNameInput(' Terminal 2 ', 'Terminal 2', false), null)
})

test('Escape cancels, whatever the field holds', () => {
  assert.equal(commitNameInput('server', 'Terminal 2', true), null)
  assert.equal(commitNameInput('', 'Terminal 2', true), null)
  assert.equal(commitNameInput('server', 'Terminal 2', true, true), null)
})

test('an emptied field is nothing to save for a required name', () => {
  assert.equal(commitNameInput('   ', 'Terminal 2', false), null)
})

test('an emptied field clears an optional name', () => {
  assert.equal(commitNameInput('   ', 'server', false, true), '')
})

test('a cancelled edit never clears an optional name', () => {
  // The regression: a tab renamed "server" that is opened for rename and then
  // cancelled (or confirmed unchanged) must keep its name.
  assert.equal(commitNameInput('server', 'server', true, true), null)
  assert.equal(commitNameInput('server', 'server', false, true), null)
})