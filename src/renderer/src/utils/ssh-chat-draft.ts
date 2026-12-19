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
  else {
    storage.removeItem(key)
    storage.removeItem(unconfirmedSendKey(key))
  }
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

// A send that failed after it may have reached the agent (for example, the SSH link
// dropped before the answer). Kept until the draft is sent or emptied, so a recovered
// draft is not presented as unsent.
function unconfirmedSendKey(key: string): string {
  return `${key}:send-unconfirmed`
}

export function markSendUnconfirmed(key: string, unconfirmed: boolean, onError: () => void, storage?: Pick<Storage, 'setItem' | 'removeItem'>): void {
  try {
    const target = storage ?? window.localStorage
    if (unconfirmed) target.setItem(unconfirmedSendKey(key), '1')
    else target.removeItem(unconfirmedSendKey(key))
  } catch { onError() }
}

export function isSendUnconfirmed(key: string, storage?: Pick<Storage, 'getItem'>): boolean {
  try { return (storage ?? window.localStorage).getItem(unconfirmedSendKey(key)) !== null } catch { return false }
}

// Keep inline attachments available during this window's lifetime, including when a session
// moves between main and a split. A quota or access error must not replace the live draft.
const live = new Map<string, ComposerDraft>()
const EMPTY_DRAFT: ComposerDraft = { text: '', attachments: [] }

function sameDraft(a: ComposerDraft, b: ComposerDraft): boolean {
  return a.text === b.text && a.attachments.length === b.attachments.length
    && a.attachments.every((item, i) => item === b.attachments[i])
}

function writeSessionDraft(key: string, draft: ComposerDraft, onError: () => void): void {
  if (draft.text || draft.attachments.length) live.set(key, draft)
  else live.delete(key)
  try { saveSshChatDraft(key, draft) } catch { live.set(key, draft); onError() }
}

/**
 * One composer's view of the session drafts. Main and every split pane own one. The same
 * session can be open in two of them: the latest edit wins, and a composer that saves the
 * draft it last loaded or saved (on unmount, for example) never replaces a newer edit.
 */
export interface SessionDraftWriter {
  load(key: string, onError: () => void): ComposerDraft | null
  /** A chat that just got its session path keeps its saved draft, else takes what was typed before. */
  adopt(key: string, pending: ComposerDraft | null, onError: () => void): ComposerDraft | null
  save(key: string, draft: ComposerDraft, onError: () => void): void
}

export function createSessionDraftWriter(): SessionDraftWriter {
  const seen = new Map<string, ComposerDraft>()
  const load = (key: string, onError: () => void): ComposerDraft | null => {
    let draft = live.get(key) ?? null
    let failed = false
    if (!draft) {
      try { draft = readSshChatDraft(key) } catch { failed = true }
    }
    // Unchanged composer text is never an edit, even when the record could not be read.
    seen.set(key, draft ?? EMPTY_DRAFT)
    if (failed) onError()
    return draft
  }
  const save = (key: string, draft: ComposerDraft, onError: () => void): void => {
    const last = seen.get(key)
    if (last && sameDraft(last, draft)) return
    seen.set(key, draft)
    writeSessionDraft(key, draft, onError)
  }
  const adopt = (key: string, pending: ComposerDraft | null, onError: () => void): ComposerDraft | null => {
    let failed = false
    const saved = load(key, () => { failed = true; onError() })
    if (saved || !pending || (!pending.text && !pending.attachments.length)) return saved
    if (!failed) save(key, pending, onError)
    return pending
  }
  return { load, adopt, save }
}
