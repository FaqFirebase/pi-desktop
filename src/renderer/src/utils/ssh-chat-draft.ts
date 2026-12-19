import type { ComposerAttachment, ComposerDraft } from '../store'

type WorkspaceIdentity = { id: string; path: string }

/**
 * The durable key of one composer's draft. A saved session is its session file: that key is
 * exactly the one the SSH recovery has always used, so drafts stored by older builds stay
 * readable. An unsaved session or a new task has no file yet, so the surface that owns the
 * composer stands in (`main`, `quick`, `split:<slot>`) — concurrent new drafts in different
 * panes never share a slot, while a saved session's draft still follows it between panes.
 * Host and workspace isolate every scope; a missing workspace is the no-project scope.
 */
export function chatDraftKey(host: string | null | undefined, workspace: WorkspaceIdentity | null | undefined, sessionPath: string | null | undefined, surface = 'main'): string {
  const prefix = host ? 'ssh-chat:v1:' : 'chat-draft:v1:'
  const workspaceId = workspace?.id ?? ''
  const workspacePath = workspace?.path ?? ''
  return sessionPath
    ? `${prefix}${JSON.stringify([host ?? null, workspaceId, workspacePath, sessionPath])}`
    : `${prefix}${JSON.stringify([host ?? null, workspaceId, workspacePath, null, surface])}`
}

// Keep inline attachments available during this window's lifetime, including when a session
// moves between main and a split. A quota or access error must not replace the live draft.
const live = new Map<string, ComposerDraft>()

const UNCONFIRMED_SUFFIX = ':send-unconfirmed'
const DRAFT_KEY_PREFIXES = ['ssh-chat:v1:', 'chat-draft:v1:'] as const

function draftKeyParts(key: string): unknown[] | null {
  const base = key.endsWith(UNCONFIRMED_SUFFIX) ? key.slice(0, -UNCONFIRMED_SUFFIX.length) : key
  const prefix = DRAFT_KEY_PREFIXES.find((item) => base.startsWith(item))
  if (!prefix) return null
  try {
    const parts: unknown = JSON.parse(base.slice(prefix.length))
    return Array.isArray(parts) ? parts : null
  } catch { return null }
}

type DraftStorage = Pick<Storage, 'length' | 'key' | 'removeItem'>

/**
 * Best-effort sweep of every stored draft whose key matches — by workspace or by session
 * file — including its unconfirmed-send mark and this window's live copy. Deleting a
 * session or removing a workspace must not leave a draft behind to resurrect.
 */
export function clearChatDraftsWhere(matches: (parts: unknown[]) => boolean, storage?: DraftStorage): void {
  // Live copies first: a quota failure can leave a draft only in this window's memory.
  const matched = new Set<string>()
  for (const key of live.keys()) {
    const parts = draftKeyParts(key)
    if (parts && matches(parts)) matched.add(key)
  }
  try {
    const target = storage ?? window.localStorage
    for (let index = 0; index < target.length; index += 1) {
      const key = target.key(index)
      if (!key) continue
      const base = key.endsWith(UNCONFIRMED_SUFFIX) ? key.slice(0, -UNCONFIRMED_SUFFIX.length) : key
      const parts = draftKeyParts(base)
      if (parts && matches(parts)) matched.add(base)
    }
    for (const base of matched) {
      try {
        target.removeItem(base)
        target.removeItem(`${base}${UNCONFIRMED_SUFFIX}`)
      } catch { /* one unreadable entry never blocks the rest */ }
    }
  } catch { /* no storage to sweep (tests, restricted webview) */ }
  for (const base of matched) live.delete(base)
}

export function clearChatDraftsForWorkspace(workspaceId: string, storage?: DraftStorage): void {
  clearChatDraftsWhere((parts) => parts[1] === workspaceId, storage)
}

export function clearChatDraftsForSession(sessionPath: string, storage?: DraftStorage): void {
  clearChatDraftsWhere((parts) => parts[3] === sessionPath, storage)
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
  return `${key}${UNCONFIRMED_SUFFIX}`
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

const EMPTY_DRAFT: ComposerDraft = { text: '', attachments: [] }

function sameDraft(a: ComposerDraft, b: ComposerDraft): boolean {
  return a.text === b.text && a.attachments.length === b.attachments.length
    && a.attachments.every((item, i) => item === b.attachments[i])
}

function writeSessionDraft(key: string, draft: ComposerDraft, onError: () => void): void {
  if (draft.text || draft.attachments.length) live.set(key, draft)
  else live.delete(key)
  try { saveSshChatDraft(key, draft) } catch { onError() }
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
  /**
   * Move a draft from the key of an unsaved scope to the key its session just acquired:
   * the target's saved draft wins when one exists, else the source draft is saved under
   * the target. The source key and its unconfirmed-send mark are retired either way, so
   * the moved text can never resurface as a fresh new-task draft.
   */
  migrate(fromKey: string, toKey: string, onError: () => void): ComposerDraft | null
  /** Drop a draft outright (sent, deleted, migrated away), live copy included. */
  clear(key: string, onError: () => void): void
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
  const migrate = (fromKey: string, toKey: string, onError: () => void): ComposerDraft | null => {
    if (fromKey === toKey) return load(toKey, onError)
    let failed = false
    const fail = (): void => { failed = true }
    const saved = load(toKey, fail)
    const source = load(fromKey, fail)
    const unconfirmed = isSendUnconfirmed(fromKey)
    let result: ComposerDraft | null = null
    if (saved) result = saved
    else if (source && (source.text || source.attachments.length)) {
      result = source
      seen.set(toKey, source)
      writeSessionDraft(toKey, source, fail)
    }
    // Never delete the only durable copy when storage is full or unreadable.
    if (!failed && !saved && unconfirmed && result) markSendUnconfirmed(toKey, true, fail)
    if (!failed) writeSessionDraft(fromKey, EMPTY_DRAFT, fail)
    seen.set(toKey, result ?? EMPTY_DRAFT)
    if (failed) onError()
    return result
  }
  const clear = (key: string, onError: () => void): void => {
    seen.set(key, EMPTY_DRAFT)
    writeSessionDraft(key, EMPTY_DRAFT, onError)
  }
  return { load, adopt, migrate, clear, save }
}
