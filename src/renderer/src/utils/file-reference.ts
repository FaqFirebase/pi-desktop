// Image extensions the viewer can render. png/jpg/jpeg/gif/webp/avif/bmp/ico
// arrive as base64 from readAttachment; svg comes back as text and is rendered
// from its markup.
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'svg'])

// Extensions that make a bare relative name (`settings.json`) read as a
// filename. Kept as an allowlist (rather than "anything with a dot") so
// abbreviations like `e.g` and version strings like `1.2.3` don't masquerade as
// clickable files. A name that carries a separator, and any rooted path, may
// also carry an extension off this list: see hasPathExtension.
const FILE_EXTENSIONS = new Set([
  'txt', 'md', 'mdx', 'rst', 'log', 'csv', 'tsv',
  'json', 'jsonc', 'json5', 'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'env', 'properties',
  'xml', 'svg', 'html', 'htm', 'css', 'scss', 'less', 'vue', 'svelte',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'json5',
  'py', 'pyi', 'rb', 'php', 'go', 'rs', 'java', 'kt', 'kts', 'scala', 'swift', 'dart',
  'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'cs', 'm', 'mm',
  'lua', 'pl', 'pm', 'r', 'jl', 'ex', 'exs', 'erl', 'clj', 'cljs', 'edn', 'hs', 'ml', 'fs',
  'sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd',
  'sql', 'graphql', 'gql', 'proto', 'tcl', 'gradle', 'groovy',
  'lock', 'gitignore', 'dockerignore', 'editorconfig',
  'pdf', 'zip', 'mp4',
  ...IMAGE_EXTENSIONS,
])

// Function calls, quoted strings, comparisons, globs, etc. (a lone `:` is
// allowed so Windows drive letters like `C:\…` still qualify).
const NON_PATH_CHARACTERS_RE = /[()"'`=<>|*?{}[\];,!@#$%^&~]/
const RELATIVE_FILE_PATH_RE = /^[A-Za-z0-9_.\-/\\]+\.([A-Za-z0-9]+)$/
// An absolute path may hold single spaces inside folder and file names
// (`/home/me/My Project/a.ts`), but no space next to a separator, so a
// command with arguments (`/usr/bin/node -e x.js`) is not read as one path.
const ABSOLUTE_FILE_PATH_RE = /^(?:[A-Za-z]:)?[/\\](?:[A-Za-z0-9_.\-/\\]| (?=[A-Za-z0-9_.]))+\.([A-Za-z0-9]+)$/
const SPACE_NEXT_TO_SEPARATOR_RE = /[/\\] | [/\\-]/
// A relative name with a separator (`models/car.rpf`) is a path, not a word.
const RELATIVE_PATH_SEPARATOR_RE = /[\\/]/
const BACKSLASH_RE = /\\/g
const LEADING_CURRENT_DIR_RE = /^\.\//
const POSIX_SEPARATOR = '/'
// An extension off the allowlist (`rpf`, `EXE`): a letter, then letters or
// digits, all in one case. Version tails (`22.04`, `python3.11`) and words
// (`v1.Deployment`) fail it.
const UNLISTED_EXTENSION_RE = /^(?:[a-z][a-z0-9]*|[A-Z][A-Z0-9]*)$/
// A version before the dot (`v1.deployment`) is not a file stem.
const VERSION_STEM_RE = /^v?\d+$/i
// A first segment that reads as a web host (`github.com/foo/bar.js`).
const HOST_SEGMENT_RE = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:com|org|net|io|dev|ai|co|edu|gov)$/i

/**
 * On explicit right-click we can verify a less obvious filename on disk.
 * Do not make identifiers like `object.property` clickable while streaming.
 */
export function isFileMenuCandidate(text: string): boolean {
  const name = text.trim()
  if (!name || /[\r\n]/.test(name) || name.includes('://')) return false
  const path = toForwardSlashes(name)
  if (path.split('/').includes('..') || path.endsWith('/')) return false
  if (!/^(?:[a-z]:\/)?[\p{L}\p{M}\p{N} _./()+@#-]+$/iu.test(path)) return false
  if (path.includes('/')) return true
  const dot = path.lastIndexOf('.')
  return dot > 0 && dot < path.length - 1 && !VERSION_STEM_RE.test(path.slice(0, dot))
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : ''
}

export function isImagePath(name: string): boolean {
  return IMAGE_EXTENSIONS.has(extensionOf(name))
}

// Absolute path (forward-slash normalized): Windows drive (C:/…), UNC (//…),
// or POSIX (/…).
export function isAbsolutePath(normalized: string): boolean {
  return /^(?:[A-Za-z]:\/|\/)/.test(normalized)
}

/** A path with `/` separators and no leading `./`. */
export function toForwardSlashes(path: string): string {
  return path.replace(BACKSLASH_RE, POSIX_SEPARATOR).replace(LEADING_CURRENT_DIR_RE, '')
}

/**
 * Does the last segment of a `/` path end in a file extension? One on the
 * allowlist always counts. Any other needs a stem that is not a version and an
 * extension that reads as one (UNLISTED_EXTENSION_RE), so `ubuntu/22.04`,
 * `node_modules/.bin` and `/opt/node-v20.11.0` stay text.
 */
function hasPathExtension(normalized: string): boolean {
  const name = normalized.slice(normalized.lastIndexOf(POSIX_SEPARATOR) + 1)
  const dot = name.lastIndexOf('.')
  if (dot < 0) return false
  const extension = name.slice(dot + 1)
  if (FILE_EXTENSIONS.has(extension.toLowerCase())) return true
  const stem = name.slice(0, dot)
  return stem.length > 0 && !VERSION_STEM_RE.test(stem) && UNLISTED_EXTENSION_RE.test(extension)
}

/** Search-hit order for a reference: whole path first, then a folder suffix; exact case before folded case. */
const REFERENCE_MATCHERS: ReadonlyArray<(path: string, wanted: string) => boolean> = [
  (path, wanted) => path === wanted,
  (path, wanted) => path.toLowerCase() === wanted.toLowerCase(),
  (path, wanted) => path.endsWith(POSIX_SEPARATOR + wanted),
  (path, wanted) => path.toLowerCase().endsWith(POSIX_SEPARATOR + wanted.toLowerCase()),
]

/**
 * The workspace search hit a relative reference names: its relative path is
 * the reference, or ends with `/` plus the reference. Null when none does.
 * Workspace search matches the basename as a substring, so any other hit
 * (`data.ts` for `a.ts`) is a different file.
 */
export function pickReferencedFile<Hit extends { relativePath: string }>(
  hits: readonly Hit[],
  reference: string
): Hit | null {
  const wanted = toForwardSlashes(reference.trim())
  const paths = hits.map((hit) => toForwardSlashes(hit.relativePath))
  for (const matches of REFERENCE_MATCHERS) {
    const index = paths.findIndex((path) => matches(path, wanted))
    if (index >= 0) return hits[index]
  }
  return null
}

/**
 * Heuristic: does this inline-code text read like a file reference? Rejects
 * function calls and quoted literals so keywords stay non-clickable. Only an
 * absolute path may contain spaces; a relative name with a space reads as
 * prose. Returns the forward-slash form of an absolute path, or null when it is
 * not one.
 *
 * A rooted path (`C:\dev\out\setup.exe`, `/srv/build/art.rpf`,
 * `\\nas\mesh\body.ytd`) and a relative name with a separator
 * (`models/car.rpf`) may carry an extension off the allowlist, as long as it
 * reads as one (hasPathExtension). A relative name whose first segment is a web
 * host (`github.com/a/b.js`) stays text, and so does a bare name with no known
 * extension, so `e.g` and `1.2.3` remain inert.
 */
export function parseFileReference(text: string): { absolutePath: string | null } | null {
  const trimmed = text.trim()
  if (!trimmed || NON_PATH_CHARACTERS_RE.test(trimmed) || trimmed.includes('://')) return null
  const normalized = trimmed.replace(BACKSLASH_RE, POSIX_SEPARATOR)
  if (isAbsolutePath(normalized)) {
    if (SPACE_NEXT_TO_SEPARATOR_RE.test(trimmed)) return null
    return ABSOLUTE_FILE_PATH_RE.test(trimmed) && hasPathExtension(normalized) ? { absolutePath: normalized } : null
  }
  const match = RELATIVE_FILE_PATH_RE.exec(trimmed)
  if (!match) return null
  if (!RELATIVE_PATH_SEPARATOR_RE.test(trimmed)) {
    return FILE_EXTENSIONS.has(match[1].toLowerCase()) ? { absolutePath: null } : null
  }
  const firstSegment = normalized.slice(0, normalized.indexOf(POSIX_SEPARATOR))
  if (HOST_SEGMENT_RE.test(firstSegment)) return null
  return hasPathExtension(normalized) ? { absolutePath: null } : null
}
