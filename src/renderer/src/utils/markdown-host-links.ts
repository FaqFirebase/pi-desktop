import type { Literal, Node, Parent } from 'unist'

// GFM autolink literals need a scheme (`http://`) or a `www.` prefix, so the
// local services a reply mentions as `localhost:3000`, `127.0.0.1:18080/v1` or
// `ai-pc.local:18080/v1` stay plain text. This links those, as `http://` URLs.
//
// Only loopback addresses and local host names (`*.local`, `*.lan`, `*.home`,
// `*.internal`, and `*.localhost`, which resolves to loopback) with a port
// qualify. A bare `web:8080` stays text: it reads as a `key: value` pair as
// often as it reads as a URL, and a wrong link opens a browser on a guess.

// `::1` needs its brackets to tell the port apart from an IPv6 colon.
const HOST = '(?:localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[::1\\]'
  + '|[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\\.[A-Za-z0-9-]+)*\\.(?:local|lan|home|internal|localhost))'
// The address starts a word: not inside a longer name (`mylocalhost:3000`),
// after a scheme (`http://localhost:3000`) or after user info
// (`mongodb://admin:pw@localhost:27017`).
const ADDRESS_START = '(?<![A-Za-z0-9._@:/-])'
// The port is captured so its range can be checked; a longer digit run is no port.
const PORT = ':(\\d{1,5})(?!\\d)'
const PATH = '(?:/[^\\s<>"\'`\\])}]*)?'
const HOST_PORT_RE = new RegExp(`${ADDRESS_START}${HOST}${PORT}${PATH}`, 'g')
const PORT_GROUP = 1
const MIN_PORT = 1
const MAX_PORT = 65535
const LINK_SCHEME = 'http://'

// A sentence-ending dot must not become part of the address.
const TRAILING_PUNCTUATION_RE = /[.,;:!?]+$/

// Nodes whose text is never relinked: code, raw html, and links (a reference
// link's label too, or the output would nest one link inside another).
const SKIPPED_NODE_TYPES = new Set(['link', 'linkReference', 'inlineCode', 'code', 'html'])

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
    } else if (!SKIPPED_NODE_TYPES.has(child.type)) {
      linkNodeChildren(child)
    }
  }
}

function isValidPort(port: string): boolean {
  const value = Number(port)
  return value >= MIN_PORT && value <= MAX_PORT
}

/** Text nodes with a link per address found, or null when the text has none. */
function linkifyText(value: string): Node[] | null {
  const parts: Node[] = []
  let plainStart = 0
  HOST_PORT_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = HOST_PORT_RE.exec(value)) !== null) {
    if (!isValidPort(match[PORT_GROUP])) continue
    const hostPort = match[0].replace(TRAILING_PUNCTUATION_RE, '')
    const start = match.index
    if (start > plainStart) parts.push({ type: 'text', value: value.slice(plainStart, start) } as Node)
    parts.push({
      type: 'link',
      url: LINK_SCHEME + hostPort,
      children: [{ type: 'text', value: hostPort }],
    } as Node)
    plainStart = start + hostPort.length
  }
  if (parts.length === 0) return null
  if (plainStart < value.length) parts.push({ type: 'text', value: value.slice(plainStart) } as Node)
  return parts
}
