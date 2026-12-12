import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Input } from 'electron'
import { windowZoomAction } from './window-zoom'

const equal: Input = {
  type: 'keyDown', code: 'Equal', key: '=', control: true, meta: false, alt: false, shift: false,
  isComposing: false, isAutoRepeat: false, location: 0, modifiers: ['control'],
}

test('zoom in accepts equals, shifted plus, localized plus and keypad add', () => {
  assert.equal(windowZoomAction(equal, 'win32'), 'in')
  assert.equal(windowZoomAction({ ...equal, key: '+', shift: true }, 'win32'), 'in')
  assert.equal(windowZoomAction({ ...equal, code: 'BracketRight', key: '+' }, 'linux'), 'in')
  assert.equal(windowZoomAction({ ...equal, code: 'NumpadAdd', key: '+' }, 'win32'), 'in')
  assert.equal(windowZoomAction({ ...equal, control: false, meta: true }, 'darwin'), 'in')
})

test('zoom out and reset work on the keyboard and number pad', () => {
  for (const code of ['Minus', 'NumpadSubtract']) assert.equal(windowZoomAction({ ...equal, code, key: '-' }, 'win32'), 'out')
  for (const code of ['Digit0', 'Numpad0']) assert.equal(windowZoomAction({ ...equal, code, key: '0' }, 'win32'), 'reset')
})

test('typing, IME, extra modifiers and key releases do not change zoom', () => {
  for (const change of [{ control: false }, { alt: true }, { meta: true }, { type: 'keyUp' }, { isComposing: true },
    { key: '_', shift: true, code: 'Minus' }, { key: 'Insert', code: 'Numpad0' }]) {
    assert.equal(windowZoomAction({ ...equal, ...change }, 'win32'), null)
  }
  assert.equal(windowZoomAction(equal, 'darwin'), null)
})
