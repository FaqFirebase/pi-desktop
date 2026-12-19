import type { ComposerAttachment, ComposerDraft } from '../store'

type WorkspaceIdentity = { id: string; path: string }
export function sshChatDraftKey(host: string | null | undefined, workspace: WorkspaceIdentity | null | undefined, sessionPath: string | null | undefined): string | null {
  return host && workspace?.id && workspace.path && sessionPath
    ? `ssh-chat:v1:${JSON.stringify([host, workspace.id, workspace.path, sessionPath])}` : null
}

// Only references are durable. Never stringify image bytes or inlined file bodies on a keystroke,
// and never turn a browser File's display name into a made-up path on the remote host.
export function saveSshChatDraft(key: string, draft: ComposerDraft, storage: Pick<Storage, 'setItem' | 'removeItem'> = window.localStorage): void {
  const attachments = draft.attachments.filter((item) => item.kind === 'file').map(({ name, path, stageId }) => ({
    kind: 'file', name, path, ...(stageId === undefined ? {} : { stageId }),
  }))
  if (draft.text || attachments.length) storage.setItem(key, JSON.stringify({ text: draft.text, attachments }))
  else storage.removeItem(key)
}

function isFileRef(value: unknown): value is Extract<ComposerAttachment, { kind: 'file' }> {
  return !!value && typeof value === 'object' && 'kind' in value && value.kind === 'file'
    && 'name' in value && typeof value.name === 'string' && 'path' in value && typeof value.path === 'string'
    && (!('stageId' in value) || typeof value.stageId === 'string')
}

export function readSshChatDraft(key: string, storage: Pick<Storage, 'getItem'> = window.localStorage): ComposerDraft | null {
  const raw = storage.getItem(key)
  if (raw === null) return null
  const draft: unknown = JSON.parse(raw)
  if (!draft || typeof draft !== 'object' || !('text' in draft) || typeof draft.text !== 'string'
    || !('attachments' in draft) || !Array.isArray(draft.attachments) || !draft.attachments.every(isFileRef)) {
    throw new Error('Invalid SSH chat draft')
  }
  return { text: draft.text, attachments: draft.attachments }
}

// Keep inline attachments available during this window's lifetime, including when a session
// moves between main and a split. A quota or access error must not replace the live draft.
const live = new Map<string, ComposerDraft>()
export function loadSessionDraft(key: string, onError: () => void): ComposerDraft | null {
  const held = live.get(key)
  if (held) return held
  try { return readSshChatDraft(key) } catch { onError(); return null }
}

export function saveSessionDraft(key: string, draft: ComposerDraft, onError: () => void): void {
  if (draft.text || draft.attachments.length) live.set(key, draft)
  else live.delete(key)
  try { saveSshChatDraft(key, draft) } catch { live.set(key, draft); onError() }
}
