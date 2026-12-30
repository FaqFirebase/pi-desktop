// Page zoom keys and steps, shared by the app windows (main/window-zoom.ts)
// and the Browser pane. Electron's Zoom In menu role listens only for the '+'
// character, which most keyboards give only with Shift, so main catches these
// keys itself before the menu sees them.

import { matchesShortcut, type ShortcutKeyEvent } from './keyboard-shortcuts'

export type PageZoomAction = 'zoomIn' | 'zoomOut' | 'zoomReset'

/** Fixed zoom keys. They are reserved, so no app shortcut can take them. */
export const PAGE_ZOOM_KEY_BINDINGS: readonly { binding: string; action: PageZoomAction }[] = [
  { binding: 'Mod+Equal', action: 'zoomIn' },
  { binding: 'Mod+Shift+Equal', action: 'zoomIn' },
  { binding: 'Mod+Minus', action: 'zoomOut' },
  { binding: 'Mod+0', action: 'zoomReset' },
]

// The keypad keys, and layouts that put '+' or '-' on another physical key,
// count as the main = and - keys.
const ZOOM_KEYPAD_CODES: Record<string, string> = { NumpadAdd: 'Equal', NumpadSubtract: 'Minus' }
const ZOOM_KEY_CHARACTERS: Record<string, string> = { '+': 'Equal', '=': 'Equal', '-': 'Minus' }

export const PAGE_ZOOM_STEP = 0.5
export const PAGE_ZOOM_MIN_LEVEL = -4
export const PAGE_ZOOM_MAX_LEVEL = 4
const PAGE_ZOOM_DEFAULT_LEVEL = 0

/** The zoom action a key press asks for, or null when it is not a zoom key. */
export function pageZoomKeyAction(event: ShortcutKeyEvent, platform: string): PageZoomAction | null {
  const code = ZOOM_KEYPAD_CODES[event.code ?? ''] ?? ZOOM_KEY_CHARACTERS[event.key] ?? event.code
  const zoomKey = { ...event, code }
  return PAGE_ZOOM_KEY_BINDINGS.find(({ binding }) => matchesShortcut(zoomKey, binding, platform))?.action ?? null
}

/** The page zoom level after a zoom key, kept between the bounds. */
export function nextZoomLevel(current: number, action: PageZoomAction): number {
  if (action === 'zoomReset') return PAGE_ZOOM_DEFAULT_LEVEL
  const next = current + (action === 'zoomIn' ? PAGE_ZOOM_STEP : -PAGE_ZOOM_STEP)
  return Math.min(PAGE_ZOOM_MAX_LEVEL, Math.max(PAGE_ZOOM_MIN_LEVEL, next))
}
