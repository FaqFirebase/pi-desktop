// A window already has a per-server Electron partition. Keep the exact target
// (including account/case) and the remote workspace identity inside it too.
export function recoveryScope(host: string | null | undefined, ws: { id: string; path: string } | null): string | null {
  return host && ws?.id && ws.path.startsWith('/')
    ? `ssh-editor:v1:${JSON.stringify([host, ws.id, ws.path])}:` : null
}

function validRelative(path: string): boolean {
  return !path.includes('\0') && path.split('/').every(part => part && part !== '.' && part !== '..')
}

export function recoveryPath(root: string, path: string): string | null {
  const prefix = root.replace(/\/+$/, '') + '/'
  const relative = path.startsWith(prefix) ? path.slice(prefix.length) : path
  return validRelative(relative) ? relative : null
}

export interface EditorCopy { text: string; base: string }

/**
 * The copy to keep on this device for an open remote file, or null. Only an unsaved
 * buffer while the SSH link is down needs one: a connected editor saves to the server,
 * and file text (perhaps secrets) must not sit in local storage without a reason.
 */
export function editorCopyToKeep(text: string | null, savedText: string | null, base: string | null, linkDown: boolean): EditorCopy | null {
  return linkDown && base && text !== null && savedText !== null && text !== savedText ? { text, base } : null
}

// No second copy of the original remote source is retained.
export async function editorFingerprint(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
}

export function storedEditorCopy(storage: Storage, key: string): EditorCopy | null {
  const raw = storage.getItem(key)
  if (raw === null) return null
  const copy: unknown = JSON.parse(raw)
  if (!copy || typeof copy !== 'object' || !('text' in copy) || typeof copy.text !== 'string'
      || !('base' in copy) || typeof copy.base !== 'string' || !/^[a-f0-9]{64}$/.test(copy.base)) {
    throw new Error('Invalid editor recovery copy')
  }
  return { text: copy.text, base: copy.base }
}

export function recoveredPaths(storage: Storage, scope: string): string[] {
  const paths: string[] = []
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i)
    if (!key?.startsWith(scope)) continue
    const path = key.slice(scope.length)
    if (validRelative(path)) paths.push(path)
  }
  return paths.sort()
}

export const EDITOR_COPY_LIST_CHANGED = 'ssh-editor-copy-list-changed'
export function persistEditorCopy(key: string, copy: EditorCopy | null): void {
  const storage = window.localStorage
  const existed = storage.getItem(key) !== null
  if (copy) storage.setItem(key, JSON.stringify(copy))
  else storage.removeItem(key)
  if (existed !== Boolean(copy)) window.dispatchEvent(new Event(EDITOR_COPY_LIST_CHANGED))
}
