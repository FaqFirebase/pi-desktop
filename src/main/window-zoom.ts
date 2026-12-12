import type { Input, WebContents } from 'electron'

// Electron's native Zoom In accelerator requires the '+' character. On many
// keyboards the same physical key produces '=' without Shift. SSH has no menu.
export function windowZoomAction(input: Input, platform: string): 'in' | 'out' | 'reset' | null {
  if (input.type !== 'keyDown' || input.isComposing || input.alt) return null
  if (input.control !== (platform !== 'darwin') || input.meta !== (platform === 'darwin')) return null
  if (input.code === 'Equal' || input.code === 'NumpadAdd' || input.key === '+' || input.key === '=') return 'in'
  if (input.shift) return null
  if (input.code === 'Minus' || input.code === 'NumpadSubtract' || input.key === '-') return 'out'
  if (input.code === 'Digit0' || input.key === '0') return 'reset'
  return null
}

export function registerWindowZoom(contents: WebContents): void {
  contents.on('before-input-event', (event, input) => {
    const action = windowZoomAction(input, process.platform)
    if (!action) return
    // Consume the accelerator as well, so a window with a menu steps only once.
    event.preventDefault()
    const level = action === 'reset' ? 0 : contents.getZoomLevel() + (action === 'in' ? 0.5 : -0.5)
    contents.setZoomLevel(level)
  })
}
