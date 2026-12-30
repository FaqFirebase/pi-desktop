import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createFrameBatch, type FrameScheduler } from './frame-batch'

function manualFrames(): FrameScheduler & { paint(): void; requested(): number } {
  let next = 1
  const callbacks = new Map<number, () => void>()
  let requested = 0
  return {
    request(callback) { requested++; callbacks.set(next, callback); return next++ },
    cancel(handle) { callbacks.delete(handle) },
    paint() {
      const due = [...callbacks.values()]
      callbacks.clear()
      for (const callback of due) callback()
    },
    requested: () => requested,
  }
}

const isDelta = (item: string): boolean => item.startsWith('delta')

test('held items wait for the next frame and arrive together, in order', () => {
  const frames = manualFrames()
  const seen: string[] = []
  const batch = createFrameBatch((item: string) => seen.push(item), isDelta, frames)
  batch.push('delta 1')
  batch.push('delta 2')
  batch.push('delta 3')
  assert.deepEqual(seen, [])
  assert.equal(frames.requested(), 1)
  frames.paint()
  assert.deepEqual(seen, ['delta 1', 'delta 2', 'delta 3'])
})

test('an item that is not held first hands over the held ones', () => {
  const frames = manualFrames()
  const seen: string[] = []
  const batch = createFrameBatch((item: string) => seen.push(item), isDelta, frames)
  batch.push('delta 1')
  batch.push('end')
  assert.deepEqual(seen, ['delta 1', 'end'])
  frames.paint()
  assert.deepEqual(seen, ['delta 1', 'end'])
  batch.push('delta 2')
  frames.paint()
  assert.deepEqual(seen, ['delta 1', 'end', 'delta 2'])
})

test('dispose drops what is held', () => {
  const frames = manualFrames()
  const seen: string[] = []
  const batch = createFrameBatch((item: string) => seen.push(item), isDelta, frames)
  batch.push('delta 1')
  batch.dispose()
  frames.paint()
  assert.deepEqual(seen, [])
})
