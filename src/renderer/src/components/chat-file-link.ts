import { sidePanelHidesPreview, useAppStore, type PreviewTarget } from '../store'
import { workspaceRelativePath } from '../utils/workspace-path'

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

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : ''
}

export function isImagePath(name: string): boolean {
  return IMAGE_EXTENSIONS.has(extensionOf(name))
}

// Absolute path (forward-slash normalized): Windows drive (C:/…), UNC (//…),
// or POSIX (/…).
function isAbsolutePath(normalized: string): boolean {
  return /^(?:[A-Za-z]:\/|\/)/.test(normalized)
}

/** An absolute path relative to the active workspace root; null outside it or with no workspace. */
function activeWorkspaceRelativePath(absolutePath: string): string | null {
  const root = useAppStore.getState().activeWorkspace?.path
  return root ? workspaceRelativePath(root, absolutePath) : null
}

/**
 * Heuristic: does this inline-code text read like a file reference (relative or
 * absolute)? Requires path-safe characters ending in a known extension, and
 * rejects function calls / quoted literals so keywords stay non-clickable.
 * `workspace`: a relative name (resolved by workspace search) or an absolute
 * path inside the active workspace; such a reference opens in the preview.
 * `outside`: an absolute path outside it. Null: not a file reference.
 */
export function chatFileReferenceScope(text: string): 'workspace' | 'outside' | null {
  const t = text.trim()
  if (!t || /\s/.test(t)) return null
  // Reject function calls, quoted strings, comparisons, globs, etc. (a lone `:`
  // is allowed so Windows drive letters like `C:\…` still qualify).
  if (/[()"'`=<>|*?{}[\];,!@#$%^&~]/.test(t)) return null
  if (t.includes('://')) return null // URLs
  const match = /^(?:[A-Za-z]:)?[A-Za-z0-9_.\-/\\]+\.([A-Za-z0-9]+)$/.exec(t)
  if (!match) return null
  if (!FILE_EXTENSIONS.has(match[1].toLowerCase())) return null
  const normalized = t.replace(/\\/g, '/')
  return isAbsolutePath(normalized) && activeWorkspaceRelativePath(normalized) === null ? 'outside' : 'workspace'
}

/**
 * Show a file in the chat view's preview pane (images in the image viewer,
 * other files in the code editor). A side panel that takes the whole slot
 * (the diff or the Tasks panel) makes way, and the full-page diff view returns
 * to chat. Resolves false when a dirty editor declines the change.
 */
export async function openFilePreview(file: Omit<PreviewTarget, 'kind'>): Promise<boolean> {
  const opened = await useAppStore.getState().setPreviewTarget({
    kind: isImagePath(file.name) ? 'image' : 'code',
    ...file,
  })
  if (!opened) return false
  // Re-read the state: such a panel may have opened during the confirm.
  const current = useAppStore.getState()
  if (sidePanelHidesPreview(current.chatSidePanel)) await current.setChatSidePanel(null)
  if (current.currentView !== 'chat') current.setCurrentView('chat')
  return true
}

function normalize(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()
}

/**
 * The file inline-code text refers to. Absolute paths count only inside the
 * active workspace (the code editor reads paths there; the HTML preview loads
 * via file:// so it works regardless), with the basename as relativePath so
 * the header stays readable and language/preview detection still works.
 * Relative names are resolved by searching the workspace on basename. Null
 * when nothing resolves.
 */
export async function resolveChatFileTarget(text: string): Promise<Omit<PreviewTarget, 'kind'> | null> {
  const original = text.trim()
  const raw = original.replace(/\\/g, '/').replace(/^\.\//, '')
  const base = raw.split('/').pop() ?? raw
  if (!base) return null

  try {
    if (isAbsolutePath(raw)) {
      return activeWorkspaceRelativePath(raw) === null ? null : { name: base, path: original, relativePath: base }
    }

    const results = await window.piDesktop.files.search(base)
    const wanted = normalize(raw)
    const match =
      results.find((r) => normalize(r.relativePath) === wanted) ??
      results.find((r) => normalize(r.relativePath).endsWith('/' + wanted)) ??
      results.find((r) => r.name.toLowerCase() === base.toLowerCase()) ??
      results[0]
    return match ? { name: match.name, path: match.path, relativePath: match.relativePath } : null
  } catch {
    // File service unavailable or no active workspace.
    return null
  }
}

/**
 * Full path of the file inline-code text refers to: an absolute path as
 * written (inside the workspace or not), a relative name as workspace search
 * resolves it. Null when nothing resolves.
 */
export async function resolveChatFileAbsolutePath(text: string): Promise<string | null> {
  const original = text.trim()
  if (isAbsolutePath(original.replace(/\\/g, '/'))) return original
  return (await resolveChatFileTarget(original))?.path ?? null
}

/**
 * Path of the referenced file relative to the active workspace root, with `/`
 * separators. Null when it lies outside the workspace or nothing resolves.
 */
export async function resolveChatFileRelativePath(text: string): Promise<string | null> {
  const original = text.trim()
  const normalized = original.replace(/\\/g, '/')
  if (isAbsolutePath(normalized)) return activeWorkspaceRelativePath(normalized)
  return (await resolveChatFileTarget(original))?.relativePath ?? null
}

/**
 * Open the file referenced by inline-code text. Images open in the image viewer
 * pane; other files open in the code editor. No-op if nothing resolves.
 */
export async function openFileFromChat(text: string): Promise<void> {
  const target = await resolveChatFileTarget(text)
  if (target) await openFilePreview(target)
}
