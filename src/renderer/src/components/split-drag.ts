import type { DragEvent } from 'react'
import { SPLIT_PANE_SLOTS } from '../../../shared/split-pane'
import { useAppStore, type SplitColumn, type SplitPaneEntry, type SplitPlacement } from '../store'

const DRAG_TYPE = 'application/x-pi-desktop-split'
// Shares of the target's width: a column dropped on the middle half swaps; otherwise it goes on the nearer side.
const SWAP_ZONE_START = 0.25
const SWAP_ZONE_END = 0.75
const TARGET_MIDDLE = 0.5
type SplitDragSource = SplitColumn | { runtimeId: string }
// Only an in-window drag may identify a session. Never put a path or id on the clipboard.
let source: SplitDragSource | null = null
let preview: HTMLElement | null = null

function clearPreview(): void {
  if (preview) delete preview.dataset.splitDrop
  preview = null
}

export function endSplitDrag(): void {
  clearPreview()
  source = null
}

/**
 * What a session tab drags: its pane, main for the active session, or the session itself.
 * null when no pane is open and the tab is active: main already shows it, and a pane on the
 * same runtime would give it two composers.
 */
export function sessionTabDragSource(runtimeId: string, active: boolean, panes: readonly SplitPaneEntry[]): SplitDragSource | null {
  const slot = panes.find((pane) => pane.runtimeId === runtimeId)?.slot
  if (slot !== undefined) return slot
  if (!active) return { runtimeId }
  return panes.length > 0 ? 'main' : null
}

export function startSplitDrag(event: DragEvent, item: SplitDragSource): void {
  source = item
  event.dataTransfer.effectAllowed = 'move'
  event.dataTransfer.setData(DRAG_TYPE, 'split')
}

function placement(event: DragEvent<HTMLElement>, target: SplitColumn): SplitPlacement | null {
  if (source === null || source === target || !event.dataTransfer.types.includes(DRAG_TYPE)) return null
  if (typeof source === 'object' && useAppStore.getState().splitPanes.length >= SPLIT_PANE_SLOTS.length) return null
  const { left, width } = event.currentTarget.getBoundingClientRect()
  const x = (event.clientX - left) / width
  if (typeof source !== 'object' && x > SWAP_ZONE_START && x < SWAP_ZONE_END) return 'swap'
  return x < TARGET_MIDDLE ? 'before' : 'after'
}

/** Only the preview changes during dragover. Commit one layout update on drop. */
function splitDropTarget(target: SplitColumn) {
  return {
    onDragStart(event: DragEvent<HTMLElement>) {
      if (event.target instanceof Element && event.target.closest('[data-split-grip]')) startSplitDrag(event, target)
    },
    onDragEnd: endSplitDrag,
    onKeyDown(event: React.KeyboardEvent<HTMLElement>) {
      if (!(event.target instanceof Element) || !event.target.hasAttribute('data-split-grip')) return
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      event.preventDefault()
      const { splitOrder, placeSplitColumn } = useAppStore.getState()
      const neighbour = splitOrder[splitOrder.indexOf(target) + (event.key === 'ArrowLeft' ? -1 : 1)]
      if (neighbour !== undefined) placeSplitColumn(target, neighbour, 'swap')
    },
    onDragOver(event: DragEvent<HTMLElement>) {
      const side = placement(event, target)
      if (!side) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'move'
      if (preview === event.currentTarget && preview.dataset.splitDrop === side) return
      clearPreview()
      preview = event.currentTarget
      preview.dataset.splitDrop = side
    },
    onDragLeave(event: DragEvent<HTMLElement>) {
      if (preview === event.currentTarget && !preview.contains(event.relatedTarget as Node | null)) clearPreview()
    },
    onDrop(event: DragEvent<HTMLElement>) {
      const side = placement(event, target)
      if (!side || source === null) return
      event.preventDefault()
      const item = source
      endSplitDrag()
      useAppStore.getState().placeSplitColumn(item, target, side)
    },
  }
}

export const splitDropTargets = Object.fromEntries(
  (['main', ...SPLIT_PANE_SLOTS] as const).map((column) => [column, splitDropTarget(column)]),
) as Record<SplitColumn, ReturnType<typeof splitDropTarget>>
