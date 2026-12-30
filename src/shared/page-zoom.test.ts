import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_KEYBOARD_SHORTCUTS, type ShortcutKeyEvent } from './keyboard-shortcuts'
import {
  PAGE_ZOOM_KEY_BINDINGS,
  PAGE_ZOOM_MAX_LEVEL,
  PAGE_ZOOM_MIN_LEVEL,
  PAGE_ZOOM_STEP,
  nextZoomLevel,
  pageZoomKeyAction,
} from './page-zoom'

const press = (code: string, key: string, extra: Partial<ShortcutKeyEvent> = {}): ShortcutKeyEvent =>
  ({ key, code, ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, ...extra })

test('zoom in answers Mod with the = key, with or without Shift', () => {
  assert.equal(pageZoomKeyAction(press('Equal', '='), 'win32'), 'zoomIn')
  assert.equal(pageZoomKeyAction(press('Equal', '+', { shiftKey: true }), 'win32'), 'zoomIn')
  assert.equal(pageZoomKeyAction(press('Equal', '=', { ctrlKey: false, metaKey: true }), 'darwin'), 'zoomIn')
})

test('the keypad + and - keys zoom like the main keys', () => {
  assert.equal(pageZoomKeyAction(press('NumpadAdd', '+'), 'win32'), 'zoomIn')
  assert.equal(pageZoomKeyAction(press('NumpadSubtract', '-'), 'linux'), 'zoomOut')
})

test('a layout with + or - on another physical key still zooms', () => {
  // German: + is unshifted on the BracketRight key, - is on the Slash key.
  assert.equal(pageZoomKeyAction(press('BracketRight', '+'), 'win32'), 'zoomIn')
  assert.equal(pageZoomKeyAction(press('Slash', '-'), 'win32'), 'zoomOut')
})

test('zoom out and reset keep their keys', () => {
  assert.equal(pageZoomKeyAction(press('Minus', '-'), 'linux'), 'zoomOut')
  assert.equal(pageZoomKeyAction(press('Digit0', '0'), 'linux'), 'zoomReset')
})

test('other keys and modifier sets do not zoom', () => {
  assert.equal(pageZoomKeyAction(press('Equal', '=', { ctrlKey: false }), 'linux'), null)
  assert.equal(pageZoomKeyAction(press('Equal', '=', { altKey: true }), 'linux'), null)
  assert.equal(pageZoomKeyAction(press('Minus', '_', { shiftKey: true }), 'linux'), null)
  assert.equal(pageZoomKeyAction(press('Equal', '=', { isComposing: true }), 'linux'), null)
  assert.equal(pageZoomKeyAction(press('KeyR', 'r'), 'linux'), null)
  // Ctrl stands for Cmd only outside macOS.
  assert.equal(pageZoomKeyAction(press('Equal', '='), 'darwin'), null)
})

test('no zoom key equals a default app shortcut', () => {
  for (const { binding } of PAGE_ZOOM_KEY_BINDINGS) {
    for (const app of Object.values(DEFAULT_KEYBOARD_SHORTCUTS)) assert.notEqual(app, binding)
  }
})

test('nextZoomLevel steps and stays in bounds', () => {
  assert.equal(nextZoomLevel(0, 'zoomIn'), PAGE_ZOOM_STEP)
  assert.equal(nextZoomLevel(0, 'zoomOut'), -PAGE_ZOOM_STEP)
  assert.equal(nextZoomLevel(PAGE_ZOOM_MAX_LEVEL, 'zoomIn'), PAGE_ZOOM_MAX_LEVEL)
  assert.equal(nextZoomLevel(PAGE_ZOOM_MIN_LEVEL, 'zoomOut'), PAGE_ZOOM_MIN_LEVEL)
  assert.equal(nextZoomLevel(2.5, 'zoomReset'), 0)
})
