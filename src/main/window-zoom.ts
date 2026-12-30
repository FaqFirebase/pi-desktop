// Zoom keys of the app windows (main window and Quick Chat). The View menu's
// Zoom In role listens only for '+', so Ctrl+= and the keypad + did nothing on
// most keyboards. The Browser pane guest has its own handler.

import type { WebContents } from 'electron'
import { nextZoomLevel, pageZoomKeyAction } from '../shared/page-zoom'
import { KEY_DOWN_INPUT_TYPE, shortcutKeyEvent } from './shortcut-input'

export function watchWindowZoomKeys(contents: WebContents): void {
  contents.on('before-input-event', (event, input) => {
    if (input.type !== KEY_DOWN_INPUT_TYPE) return
    const action = pageZoomKeyAction(shortcutKeyEvent(input), process.platform)
    if (!action) return
    // Also keeps the menu's zoom accelerators off this key press, so one press
    // is one step. A held key does not act again.
    event.preventDefault()
    if (!input.isAutoRepeat) contents.setZoomLevel(nextZoomLevel(contents.getZoomLevel(), action))
  })
}
