// Electron key input (before-input-event) in the shape the shared shortcut
// matchers read.

import type { Input } from 'electron'
import type { ShortcutKeyEvent } from '../shared/keyboard-shortcuts'

export const KEY_DOWN_INPUT_TYPE = 'keyDown'

export function shortcutKeyEvent(input: Input): ShortcutKeyEvent {
  return {
    key: input.key,
    code: input.code,
    ctrlKey: input.control,
    metaKey: input.meta,
    altKey: input.alt,
    shiftKey: input.shift,
    isComposing: input.isComposing,
  }
}
