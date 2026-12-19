import type { Literal, Node, Parent } from 'unist'

// GFM autolink literals need a scheme (`http://`) or a `www.` prefix, so the
// local services a reply mentions as `localhost:3000`, `127.0.0.1:18080/v1` or
// `ai-pc.local:18080/v1` stay plain text. This links those, as `http://` URLs.
//
// Only loopback addresses and link-local host names (`*.local`, `*.lan`,
// `*.home`, `*.internal`) with a port qualify. A bare `web:8080` stays text:
// it reads as a `key: value` pair as often as it reads as a URL, and a wrong
// link opens a browser on a guess.

// `::1` needs its brackets to tell the port apart from an IPv6 colon.
const HOST = '(?:localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[::1\\]'
  + '|[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\\.[A-Za-z0-9-]+)*\\.(?:local|lan|home|internal|localhost))'
const PATH = '(?:/[^\\s<>"\'`\\])}]*)?'
const HOST_PORT_RE = new RegExp(`${HOST}:\\d{1,5}${PATH}`, 'g')

// A sentence-ending dot must not become part of the address.
const TRAILING_PUNCTUATION_RE = /[.,;:!?]+$/

/** Remark transformer: turns `localhost:3000`-style addresses in text into links. */
export function remarkAutolinkHostPorts() {
  return (tree: Node): void => {
    linkNodeChildren(tree)
  }
}

function linkNodeChildren(node: Node): void {
  const children = (node as Partial<Parent>).children
  if (!children) return
  // Backwards: a text node can be replaced by a link plus text nodes.
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = children[index]
    if (child.type === 'text') {
      const parts = linkifyText(String((child as Literal).value))
      if (parts) children.splice(index, 1, ...parts)
    } else if (
      child.type !== 'link'
      && child.type !== 'inlineCode'
      && child.type !== 'code'
      && child.type !== 'html'
    ) {
      linkNodeChildren(child)
    }
  }
}

/** Text nodes with a link per address found, or null when the text has none. */
function linkifyText(value: string): Node[] | null {
  const parts: Node[] = []
  let plainStart = 0
  HOST_PORT_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = HOST_PORT_RE.exec(value)) !== null) {
    const hostPort = match[0].replace(TRAILING_PUNCTUATION_RE, '')
    const start = match.index
    const end = start + hostPort.length
    // A scheme took this address already (a link node keeps its own text, this
    // guards a bare text run that still carries `http://localhost:3000`).
    if (value.slice(Math.max(0, start - 3), start) === '://') continue
    if (end <= plainStart) continue
    if (start > plainStart) parts.push({ type: 'text', value: value.slice(plainStart, start) } as Node)
    parts.push({
      type: 'link',
      url: `http://${hostPort}`,
      children: [{ type: 'text', value: hostPort }],
    } as Node)
    plainStart = end
  }
  if (parts.length === 0) return null
  if (plainStart < value.length) parts.push({ type: 'text', value: value.slice(plainStart) } as Node)
  return parts
}
