// Image extensions the viewer can render. png/jpg/jpeg/gif/webp/avif/bmp/ico
// arrive as base64 from readAttachment; svg comes back as text and is rendered
// from its markup.
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'svg'])

// Common file extensions we treat as "this inline code is a filename". Kept as an
// allowlist (rather than "anything with a dot") so abbreviations like `e.g` and
// version strings like `1.2.3` don't masquerade as clickable files.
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
  'pdf',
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

/**
 * Heuristic: does this inline-code text read like a file reference? Requires
 * path-safe characters ending in a known extension, and rejects function calls
 * and quoted literals so keywords stay non-clickable. Only an absolute path may
 * contain spaces; a relative name with a space reads as prose. Returns the
 * forward-slash form of an absolute path, or null when it is not one.
 */
export function parseFileReference(text: string): { absolutePath: string | null } | null {
  const trimmed = text.trim()
  if (!trimmed || NON_PATH_CHARACTERS_RE.test(trimmed) || trimmed.includes('://')) return null
  const normalized = trimmed.replace(/\\/g, '/')
  const absolute = isAbsolutePath(normalized)
  const match = absolute
    ? SPACE_NEXT_TO_SEPARATOR_RE.test(trimmed) ? null : ABSOLUTE_FILE_PATH_RE.exec(trimmed)
    : RELATIVE_FILE_PATH_RE.exec(trimmed)
  if (!match || !FILE_EXTENSIONS.has(match[1].toLowerCase())) return null
  return { absolutePath: absolute ? normalized : null }
}
