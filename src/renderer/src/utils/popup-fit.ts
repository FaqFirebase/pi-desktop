// Room kept between a popup and the edge of the area that cuts it off.
export const POPUP_EDGE_GAP_PX = 8

/** The nearest ancestor that cuts off content past its edges, or null when only the window does. */
export function clippingAncestor(element: Element): Element | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    if (getComputedStyle(node).overflowX !== 'visible') return node
  }
  return null
}

/**
 * The largest size a popup can have while it keeps its bottom-right corner
 * where it is now and stays inside the area that would cut it off. For a
 * popup that opens up and to the left of its button.
 */
export function roomAboveAndLeft(popup: Element): { width: number; height: number } {
  const clip = clippingAncestor(popup)
  const clipEdge = clip ? clip.getBoundingClientRect() : { left: 0, top: 0 }
  const box = popup.getBoundingClientRect()
  return {
    width: Math.max(0, box.right - clipEdge.left - POPUP_EDGE_GAP_PX),
    height: Math.max(0, box.bottom - clipEdge.top - POPUP_EDGE_GAP_PX),
  }
}
