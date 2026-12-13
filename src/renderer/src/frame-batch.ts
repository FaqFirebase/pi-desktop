/** Runs a callback before the next paint. A hidden or minimized window paints none. */
export interface FrameScheduler {
  request(callback: () => void): number
  cancel(handle: number): void
}

export const animationFrames: FrameScheduler = {
  request: (callback) => requestAnimationFrame(callback),
  cancel: (handle) => cancelAnimationFrame(handle),
}

export interface FrameBatch<T> {
  push(item: T): void
  /** Drops the held items. */
  dispose(): void
}

/**
 * Hands items to `handle` in arrival order, holding the `held` ones until the
 * next frame. A streamed answer arrives as one event per few tokens, and each
 * one re-rendered the whole answer (Markdown, code highlighting); held, a
 * frame's events reach the store together and React renders once. Any other
 * item hands over the held ones first, so the order never changes. A window
 * that paints nothing keeps holding them until it paints or another item comes.
 */
export function createFrameBatch<T>(
  handle: (item: T) => void,
  held: (item: T) => boolean,
  frames: FrameScheduler = animationFrames,
): FrameBatch<T> {
  let pending: T[] = []
  let frame: number | null = null
  const release = (): void => {
    if (frame !== null) frames.cancel(frame)
    frame = null
    const items = pending
    pending = []
    for (const item of items) handle(item)
  }
  return {
    push(item) {
      if (!held(item)) {
        release()
        handle(item)
        return
      }
      pending.push(item)
      if (frame === null) frame = frames.request(release)
    },
    dispose() {
      if (frame !== null) frames.cancel(frame)
      frame = null
      pending = []
    },
  }
}
