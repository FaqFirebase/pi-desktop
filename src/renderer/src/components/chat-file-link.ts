import { sidePanelHidesPreview, useAppStore, type PreviewTarget } from '../store'
import { workspaceRelativePath } from '../utils/workspace-path'
import { isAbsolutePath, isImagePath, parseFileReference } from '../utils/file-reference'

/** An absolute path relative to the active workspace root; null outside it or with no workspace. */
function activeWorkspaceRelativePath(absolutePath: string): string | null {
  const root = useAppStore.getState().activeWorkspace?.path
  return root ? workspaceRelativePath(root, absolutePath) : null
}

/**
 * Where inline-code text that reads as a file reference points.
 * `workspace`: a relative name (resolved by workspace search) or an absolute
 * path inside the active workspace; such a reference opens in the preview.
 * `outside`: an absolute path outside it. Null: not a file reference.
 */
export function chatFileReferenceScope(text: string): 'workspace' | 'outside' | null {
  const reference = parseFileReference(text)
  if (!reference) return null
  const { absolutePath } = reference
  return absolutePath !== null && activeWorkspaceRelativePath(absolutePath) === null ? 'outside' : 'workspace'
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
 * What a click on a chat file link did. `unresolved` means the text looked
 * like a project file but nothing matched it; the caller then treats the click
 * like it would on any other inline code.
 */
export type ChatFileOpenOutcome = 'opened' | 'declined' | 'unresolved'

/**
 * Open the file referenced by inline-code text. Images open in the image viewer
 * pane; other files open in the code editor. Returns the outcome instead of
 * staying silent: a click that matched nothing must not look like a click that
 * opened a file.
 */
export async function openFileFromChat(text: string): Promise<ChatFileOpenOutcome> {
  const target = await resolveChatFileTarget(text)
  if (!target) return 'unresolved'
  return (await openFilePreview(target)) ? 'opened' : 'declined'
}
