/** A `message_update` as Pi and OMP send it, before the trim. */
interface RawMessageUpdate {
  type: 'message_update'
  message?: unknown
  assistantMessageEvent?: {
    type?: unknown
    contentIndex?: unknown
    partial?: { content?: unknown } | null
    toolCall?: unknown
  } | null
}

/**
 * Pi and OMP send each `message_update` with the whole message streamed so
 * far, twice: as `message` and as `assistantMessageEvent.partial`. Views build
 * the live answer from the deltas, so those copies only made every event as
 * large as the answer: over a long answer the IPC traffic, and the garbage it
 * leaves in the renderer, grew with the square of its length. Drop both as the
 * event arrives. A toolcall event keeps the tool call it names in `toolCall`:
 * id and name while the arguments stream as deltas, the whole call at
 * `toolcall_end`. Every other event passes through unchanged.
 */
export function trimMessageUpdate(event: unknown): unknown {
  if (typeof event !== 'object' || event === null || !('type' in event) || event.type !== 'message_update') return event
  // Checked above: a parsed engine event of this type; every field read below is checked.
  const update: RawMessageUpdate = event as RawMessageUpdate
  delete update.message
  const delta = update.assistantMessageEvent
  if (typeof delta !== 'object' || delta === null) return event
  if (typeof delta.type === 'string' && delta.type.startsWith('toolcall_') && delta.toolCall === undefined) {
    const content = delta.partial?.content
    const call: unknown = Array.isArray(content) && typeof delta.contentIndex === 'number' ? content[delta.contentIndex] : undefined
    if (typeof call === 'object' && call !== null) {
      delta.toolCall = delta.type === 'toolcall_end'
        ? call
        : { id: 'id' in call ? call.id : undefined, name: 'name' in call ? call.name : undefined }
    }
  }
  delete delta.partial
  return event
}
