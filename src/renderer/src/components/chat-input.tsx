import { useRef, useCallback, useState, useEffect, useLayoutEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { clsx } from 'clsx'
import { type ComposerAttachment } from '../store'
import { useChatSession } from '../chat-session-context'
import { DEFAULT_AGENT_ENGINE_LABEL, agentEngineLabel } from '../../../shared/agent-engine-label'
import { useChatKeyboard } from '../hooks'
import { messageColumnClass } from '../utils/chat-width'
import { ComposerPermissionMenu } from './composer-permission-menu'
import { CommandResults } from './command-results'
import { ModelSelector } from './model-selector'
import { VoiceMicButton } from './voice-mic-button'
import { AttachmentStorageControl } from './attachment-storage-control'
import { useVoiceDictation } from '../voice/use-voice-dictation'
import { applyInterim } from '../../../shared/voice-composer'
import { ThinkingLevelSelector } from './thinking-level-selector'
import { CornerDownLeft, Square, Paperclip, X, File as FileIcon, FileText, StickyNote, Users, Search, AlertCircle, GitCompare, Terminal as TerminalIcon } from 'lucide-react'
import {
  SUPPORTED_IMAGE_EXTENSIONS,
  type FileSearchResult,
} from '../../../shared/ipc-contracts'
import type { QueuedPrompt } from '../send-queue'
import { SendQueueList } from './send-queue-list'
import { isPointerMovement } from '../utils/pointer-movement'
import { rankFileResults } from '../utils/rank-file-results'
import {
  filterCommands,
  groupCommands,
  guiCommandFor,
  invocationToken,
  isSlashCommandToken,
  type PiCommand,
} from '../../../shared/pi-command'
import { isImeComposing } from '../utils/ime-composing'
import { NO_RECALLED_PROMPT, composerDraftText, composerInsertEdit, consumeSubmittedDraft } from './composer-draft'
import { isFileDrag } from '../../../shared/folder-drop'
import { droppedAttachmentFiles, readDroppedAttachment } from '../utils/dropped-attachments'
import { readAttachmentBatch, type AttachmentSource } from '../utils/attachment-batch'
import { readFileAsBase64 } from '../utils/file-base64'
import type { Translate } from '../../../shared/i18n'
import { formatIpcError } from '../utils/ipc-error'
import {
  buildContextMentionAttachment,
  filterContextMentions,
  type ContextMentionKind,
  type ContextMentionOption,
} from '../utils/context-mentions'

const MAX_INPUT_HEIGHT = 160
const MIN_INPUT_HEIGHT = 40

// Max @-mention file suggestions shown at once.
const MAX_MENTION_RESULTS = 10

// An in-progress @-file mention: the caret sits just after `@<query>` and no
// whitespace separates them. `start` is the index of the `@`.
interface MentionState {
  start: number
  query: string
}

type MentionCandidate =
  | { kind: 'context'; option: ContextMentionOption }
  | { kind: 'file'; file: FileSearchResult }

function contextMentionDescription(kind: ContextMentionKind, t: Translate): string {
  switch (kind) {
    case 'diff': return t('chat.mentionPopup.context.diff')
    case 'staged': return t('chat.mentionPopup.context.staged')
    case 'terminal': return t('chat.mentionPopup.context.terminal')
  }
}

function contextMentionEmptyError(kind: ContextMentionKind, t: Translate): string {
  switch (kind) {
    case 'diff': return t('chat.mentionPopup.empty.diff')
    case 'staged': return t('chat.mentionPopup.empty.staged')
    case 'terminal': return t('chat.mentionPopup.empty.terminal')
  }
}

// Detect an @-file mention immediately left of the caret: an `@` at the start of
// the input or after whitespace, followed by a run with no spaces or further `@`.
// Returns null when the caret isn't in such a token (or there's a selection).
function detectMention(ta: HTMLTextAreaElement): MentionState | null {
  if (ta.selectionStart !== ta.selectionEnd) return null
  const pos = ta.selectionStart
  const before = ta.value.slice(0, pos)
  const m = before.match(/(?:^|\s)@([^\s@]*)$/)
  if (!m) return null
  const query = m[1]
  return { start: pos - query.length - 1, query }
}

// Composer state that belongs to one scope. `current` turns false when that
// scope's composer is torn down, so its late async work cannot touch another.
interface ComposerOwner {
  scopeKey: string
  current: boolean
  pendingReads: number
  submitting: boolean
}

interface ChatInputProps {
  /** The chat pane around the composer; file drops anywhere on it attach. */
  dropZoneRef: React.RefObject<HTMLElement | null>
}

export function ChatInput({ dropZoneRef }: ChatInputProps): React.JSX.Element {
  const { t } = useTranslation()
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const session = useChatSession()
  const { composer, voice } = session
  const { scopeKey, focusRequested: composerFocusRequested, loading: sessionLoading,
    active, streaming: isStreaming, pendingInsert, clearPendingInsert, recordPrompt,
    searchFiles, readContextMention, submit: submitDraft, stop, pickAttachments, clearFocusRequest, getPathForFile, stageDroppedAttachment, settleAttachment } = composer
  const composerColumn = messageColumnClass(session.settings.chatWidth)
  const engineLabel = agentEngineLabel(session.engine) ?? DEFAULT_AGENT_ENGINE_LABEL
  const bindingsRef = useRef(composer)
  bindingsRef.current = composer
  const ownerRef = useRef<ComposerOwner | null>(null)
  if (ownerRef.current?.scopeKey !== scopeKey) {
    ownerRef.current = { scopeKey, current: true, pendingReads: 0, submitting: false }
  }
  const owner = ownerRef.current
  const ownsComposer = useCallback(
    (): boolean => owner.current && bindingsRef.current.scopeKey === owner.scopeKey,
    [owner]
  )
  const textRevision = useRef(0)

  // Prompt-history recall (shell-style ↑/↓). `historyIndex` is NO_RECALLED_PROMPT
  // while editing a fresh draft; while navigating it points into
  // composer.history and `draft` holds the text that was in the box before
  // recall started (restored on ↓ past the newest entry).
  const historyIndex = useRef(NO_RECALLED_PROMPT)
  const draft = useRef('')

  // Inline slash-command popup: suggestions overlay the composer while the
  // draft is a bare `/token`. Unlike the Ctrl+K modal, the textarea keeps
  // focus the whole time and the draft never leaves it, so selecting a
  // command and typing its arguments can't fight a modal for focus.
  const builtins = composer.guiCommands
  const allCommands = composer.commands
  const [slashToken, setSlashToken] = useState<string | null>(null)
  const [slashIndex, setSlashIndex] = useState(0)

  const resizeTextarea = useCallback((ta: HTMLTextAreaElement): void => {
    ta.style.height = 'auto'
    ta.style.height = `${Math.min(Math.max(ta.scrollHeight, MIN_INPUT_HEIGHT), MAX_INPUT_HEIGHT)}px`
  }, [])

  const [attachments, setAttachments] = useState<ComposerAttachment[]>([])
  const attachmentsRef = useRef(attachments)
  const saveDraft = useCallback(() => {
    const ta = textareaRef.current
    if (!ta || !ownsComposer()) return
    bindingsRef.current.saveDraft({
      text: composerDraftText(ta.value, historyIndex.current, draft.current),
      attachments: attachmentsRef.current,
    })
  }, [ownsComposer])
  // Any edit ends prompt-history recall; the box is a fresh draft again.
  const markDraftEdited = useCallback(() => {
    textRevision.current += 1
    historyIndex.current = NO_RECALLED_PROMPT
    saveDraft()
  }, [saveDraft])
  const updateAttachments = useCallback((next: ComposerAttachment[]) => {
    attachmentsRef.current = next
    setAttachments(next)
    saveDraft()
  }, [saveDraft])
  const [attachError, setAttachError] = useState<string | null>(null)
  const [isDraggingAttachment, setIsDraggingAttachment] = useState(false)
  const attachmentDragDepth = useRef(0)
  const [isReadingAttachments, setIsReadingAttachments] = useState(false)

  // Keep the snapshot synchronous: hides and target switches can precede a render.
  const addAttachment = useCallback((next: ComposerAttachment) => {
    const previous = attachmentsRef.current
    if (!previous.some((attachment) => attachment.path === next.path)) {
      updateAttachments([...previous, next])
    }
  }, [updateAttachments])
  // Apply a note inserted from the panel or picker: drop the text at the
  // cursor, refocus, resize, stage any attachments, then clear so the same
  // note can be inserted again. A Browser pane pick has no text: it only
  // stages attachments and leaves the typed text, selection and focus alone.
  // Only consume when Chat is the active surface (avoids applying while on Settings/etc.).
  useEffect(() => {
    if (!pendingInsert) return
    if (!active) return
    const ta = textareaRef.current
    if (!ta) return

    // `replace` replaces the whole composer (used by the slash palette, which
    // fires only when the entire input is a "/..." query).
    const edit = composerInsertEdit(
      ta.value,
      ta.selectionStart ?? ta.value.length,
      ta.selectionEnd ?? ta.value.length,
      pendingInsert
    )
    if (edit) {
      ta.value = edit.value
      ta.focus()
      ta.setSelectionRange(edit.caret, edit.caret)
      resizeTextarea(ta)
      markDraftEdited()
    }
    for (const attachment of pendingInsert.attachments ?? []) addAttachment(attachment)
    clearPendingInsert?.()
  }, [pendingInsert, active, clearPendingInsert, resizeTextarea, markDraftEdited, addAttachment])

  // Live voice dictation writes a running transcript into the composer. The
  // textarea is uncontrolled, so track the insertion point (anchor) and the
  // length of the interim text, and rewrite that region as speech arrives.
  const voiceAnchor = useRef(0)
  const voiceInterimLen = useRef(0)
  const voiceHandlers = useMemo(
    () => ({
      onStart: () => {
        const ta = textareaRef.current
        voiceAnchor.current = ta?.selectionStart ?? ta?.value.length ?? 0
        voiceInterimLen.current = 0
      },
      onInterim: (text: string) => {
        const ta = textareaRef.current
        if (!ta) return
        const r = applyInterim(ta.value, voiceAnchor.current, voiceInterimLen.current, text)
        ta.value = r.value
        voiceInterimLen.current = r.interimLength
        ta.focus()
        ta.setSelectionRange(r.caret, r.caret)
        resizeTextarea(ta)
        markDraftEdited()
      },
      onFinal: (text: string) => {
        const ta = textareaRef.current
        if (!ta) return
        const r = applyInterim(ta.value, voiceAnchor.current, voiceInterimLen.current, text)
        ta.value = r.value
        voiceInterimLen.current = 0
        ta.focus()
        ta.setSelectionRange(r.caret, r.caret)
        resizeTextarea(ta)
        markDraftEdited()
      },
    }),
    [resizeTextarea, markDraftEdited]
  )
  const dictation = useVoiceDictation(voiceHandlers, {
    active, loadStatus: voice.loadStatus, transcribeOnServer: voice.transcribeOnServer,
  })
  const { cancel: cancelDictation } = dictation

  // Clear the composer and collapse it back to the idle height. The textarea is
  // uncontrolled and auto-grows in onInput, so clearing the value alone leaves it
  // at its expanded height until the next keystroke. A running dictation stops
  // here too, or its late text would come back into the cleared composer.
  const resetComposer = useCallback(() => {
    const ta = textareaRef.current
    if (!ta) return
    cancelDictation()
    ta.value = ''
    ta.style.height = `${MIN_INPUT_HEIGHT}px`
    setSlashToken(null)
    draft.current = ''
    markDraftEdited()
  }, [cancelDictation, markDraftEdited])

  // @-file mention autocomplete. `mention` is the token being typed (null when
  // inactive); `mentionResults` are the workspace files matching it and
  // `mentionIndex` is the highlighted row. The textarea keeps focus throughout —
  // the popup is an inline overlay, not a modal — so its keys are handled in the
  // textarea's own onKeyDown.
  const [mention, setMention] = useState<MentionState | null>(null)
  const [mentionResults, setMentionResults] = useState<FileSearchResult[]>([])
  const [mentionIndex, setMentionIndex] = useState(0)

  useLayoutEffect(() => {
    const ta = textareaRef.current
    if (!ta) return
    owner.current = true
    const draftOwner = bindingsRef.current
    const saved = draftOwner.readDraft()
    ta.value = saved.text
    resizeTextarea(ta)
    attachmentsRef.current = saved.attachments
    setAttachments(saved.attachments)
    setAttachError(null)
    historyIndex.current = NO_RECALLED_PROMPT
    draft.current = ''
    setSlashToken(null)
    setMention(null)
    setMentionResults([])
    setIsReadingAttachments(false)
    const saveOwnerDraft = draftOwner.saveDraft

    // Capture this owner's callback, not the newly selected target's binding.
    return () => {
      owner.current = false
      cancelDictation()
      saveOwnerDraft({
        text: composerDraftText(ta.value, historyIndex.current, draft.current),
        attachments: attachmentsRef.current,
      })
    }
  }, [scopeKey, owner, resizeTextarea, cancelDictation])

  const restoredDraft = useRef(composer.draftVersion)
  useLayoutEffect(() => {
    if (restoredDraft.current === composer.draftVersion) return
    restoredDraft.current = composer.draftVersion
    const ta = textareaRef.current
    if (!ta || !ownsComposer()) return
    const saved = composer.readDraft()
    ta.value = saved.text
    attachmentsRef.current = saved.attachments
    setAttachments(saved.attachments)
    historyIndex.current = NO_RECALLED_PROMPT
    draft.current = ''
    textRevision.current += 1
    resizeTextarea(ta)
  }, [composer, ownsComposer, resizeTextarea])

  // Search the workspace for the active mention query (debounced). An empty
  // query yields no results, so the popup stays hidden until the user types.
  useEffect(() => {
    if (!mention) {
      setMentionResults([])
      return
    }
    const query = mention.query
    if (!query.trim()) {
      setMentionResults([])
      return
    }
    let cancelled = false
    const timer = setTimeout(async () => {
      try {
        const results = await searchFiles(query)
        if (!cancelled && ownsComposer()) {
          setMentionResults(rankFileResults(results, query).slice(0, MAX_MENTION_RESULTS))
        }
      } catch {
        if (!cancelled && ownsComposer()) setMentionResults([])
      }
    }, 120)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [mention, ownsComposer, searchFiles])

  const mentionCandidates = useMemo<MentionCandidate[]>(() => {
    if (!mention) return []
    const contextItems: MentionCandidate[] = readContextMention
      ? filterContextMentions(mention.query).map((option) => ({ kind: 'context', option }))
      : []
    const fileItems: MentionCandidate[] = mentionResults.map((file) => ({ kind: 'file', file }))
    return [...contextItems, ...fileItems]
  }, [mention, mentionResults, readContextMention])

  // Keep the highlight in range as results change.
  useEffect(() => {
    setMentionIndex(0)
  }, [mentionCandidates])

  // Replace the `@<query>` token: file mentions insert `@<relativePath> ` so
  // the agent reads the file with its own tools; built-in context mentions
  // (`@diff`, `@staged`, `@terminal`) remove the token and attach live context.
  const selectMention = useCallback(
    (candidate: MentionCandidate) => {
      const ta = textareaRef.current
      if (!ta || !mention) return
      const pos = ta.selectionStart
      if (candidate.kind === 'file') {
        const token = `@${candidate.file.relativePath} `
        ta.value = ta.value.slice(0, mention.start) + token + ta.value.slice(pos)
        const caret = mention.start + token.length
        ta.setSelectionRange(caret, caret)
        resizeTextarea(ta)
        ta.focus()
        setMention(null)
        setMentionResults([])
        markDraftEdited()
        return
      }

      ta.value = ta.value.slice(0, mention.start) + ta.value.slice(pos)
      ta.setSelectionRange(mention.start, mention.start)
      resizeTextarea(ta)
      ta.focus()
      setMention(null)
      setMentionResults([])
      markDraftEdited()

      if (!readContextMention) return
      const kind = candidate.option.kind
      owner.pendingReads += 1
      setIsReadingAttachments(true)
      setAttachError(null)
      void readContextMention(kind)
        .then((raw) => {
          if (!ownsComposer()) return
          const attachment = buildContextMentionAttachment(kind, raw, Date.now())
          if (!attachment) {
            setAttachError(contextMentionEmptyError(kind, t))
            return
          }
          addAttachment(attachment)
        })
        .catch((err) => {
          if (ownsComposer()) setAttachError(formatIpcError(err))
        })
        .finally(() => {
          owner.pendingReads = Math.max(0, owner.pendingReads - 1)
          if (ownsComposer() && owner.pendingReads === 0) setIsReadingAttachments(false)
        })
    },
    [mention, resizeTextarea, markDraftEdited, readContextMention, owner, ownsComposer, addAttachment, t]
  )

  const mentionOpen = mention !== null && mentionCandidates.length > 0

  // Commands matching the current slash token, grouped for display. The popup
  // renders only while there are matches; `/` alone lists everything.
  const slashResults = useMemo(
    () =>
      slashToken === null
        ? { grouped: [], flat: [] }
        : groupCommands(filterCommands(allCommands, slashToken), t),
    [slashToken, allCommands, t]
  )
  const slashOpen = slashResults.flat.length > 0

  // New matches, new highlight — keep the first row selected.
  useEffect(() => {
    setSlashIndex(0)
  }, [slashResults])

  // Replace the draft (always just the bare `/token`) with the chosen
  // command's invocation token, caret after the trailing space so argument
  // typing continues in place — or run a builtin's GUI action directly.
  const selectSlashCommand = useCallback(
    (cmd: PiCommand) => {
      setSlashToken(null)
      const ta = textareaRef.current
      if (!ta) return
      const guiCommand = guiCommandFor(cmd, builtins)
      if (guiCommand) {
        guiCommand.run()
        resetComposer()
        return
      }
      const token = invocationToken(cmd.name, cmd.source)
      ta.value = token
      ta.setSelectionRange(token.length, token.length)
      resizeTextarea(ta)
      ta.focus()
      markDraftEdited()
    },
    [builtins, resetComposer, resizeTextarea, markDraftEdited]
  )

  // Submit raw text once. The host owns prompt composition and queue/steer policy.
  // Only an accepted result may consume the captured draft; later edits survive.
  const submit = useCallback(async (message: string, intent: 'send' | 'send-now') => {
    if (owner.pendingReads > 0 || owner.submitting || !owner.current) return
    const ta = textareaRef.current
    if (!ta || (!message.trim() && attachmentsRef.current.length === 0)) return
    cancelDictation()
    const captured = {
      scopeKey,
      text: ta.value,
      revision: textRevision.current,
      attachments: attachmentsRef.current,
    }
    owner.submitting = true
    try {
      // Publish before even queueing: queues and conversation history carry the final path.
      for (const attachment of captured.attachments) {
        if (attachment.kind !== 'file' || !attachment.stageId) continue
        if (!settleAttachment) throw new Error(t('chat.attach.attachFailed'))
        await settleAttachment(attachment.stageId, 'keep')
      }
      if (!ownsComposer()) return
      const consumed = await submitDraft(message, captured.attachments, intent)
      if (!consumed || !ownsComposer()) return
      recordPrompt(message)
      const remaining = consumeSubmittedDraft(captured, {
        scopeKey: bindingsRef.current.scopeKey,
        text: ta.value,
        revision: textRevision.current,
        attachments: attachmentsRef.current,
      })
      if (remaining.text !== ta.value) resetComposer()
      updateAttachments(remaining.attachments)
    } catch (error) {
      if (owner.current) {
        setAttachError(error instanceof Error ? error.message : String(error))
        saveDraft()
      }
    } finally {
      owner.submitting = false
    }
  }, [owner, ownsComposer, submitDraft, scopeKey, cancelDictation, recordPrompt, resetComposer, updateAttachments, saveDraft, settleAttachment, t])
  const handleSend = useCallback((message: string) => { void submit(message, 'send') }, [submit])
  const handleSendNow = useCallback((message: string) => { void submit(message, 'send-now') }, [submit])

  // Put a queued message back in the composer to change it. Text already in
  // the box stays after it, and files merge, so nothing typed is lost.
  const editQueuedPrompt = useCallback(
    (prompt: QueuedPrompt) => {
      const ta = textareaRef.current
      if (!ta) return
      composer.queue?.remove(prompt.id)
      ta.value = ta.value.trim() ? `${prompt.text}\n${ta.value}` : prompt.text
      resizeTextarea(ta)
      ta.focus()
      ta.setSelectionRange(prompt.text.length, prompt.text.length)
      for (const attachment of prompt.attachments) addAttachment(attachment)
      markDraftEdited()
    },
    [composer.queue, resizeTextarea, addAttachment, markDraftEdited]
  )

  const handleAbort = useCallback(() => {
    void stop()
  }, [stop])

  // Drop a recalled prompt into the box: set value, regrow height, caret to end.
  const applyHistory = useCallback(
    (text: string) => {
      const ta = textareaRef.current
      if (!ta) return
      ta.value = text
      resizeTextarea(ta)
      ta.setSelectionRange(text.length, text.length)
      textRevision.current += 1
      saveDraft()
    },
    [resizeTextarea, saveDraft]
  )

  // A late read can stage files only in the owner that began the batch.
  const stageAttachmentBatch = useCallback(async (sources: AttachmentSource[]): Promise<void> => {
    owner.pendingReads += 1
    setIsReadingAttachments(true)
    try {
      const batch = await readAttachmentBatch(sources, ownsComposer)
      if (!batch) return
      for (const attachment of batch.attachments) addAttachment(attachment)
      if (batch.errors.length) setAttachError(batch.errors.join('\n'))
      textareaRef.current?.focus()
    } finally {
      owner.pendingReads -= 1
      if (ownsComposer()) setIsReadingAttachments(owner.pendingReads > 0)
    }
  }, [addAttachment, owner, ownsComposer])

  const handleAttachFile = useCallback(async () => {
    setAttachError(null)
    owner.pendingReads += 1
    setIsReadingAttachments(true)
    try {
      const picked = await pickAttachments()
      if (!ownsComposer()) return
      for (const attachment of picked.attachments) addAttachment(attachment)
      if (picked.errors.length) setAttachError(picked.errors.join('\n'))
    } catch (err) {
      if (owner.current) setAttachError(err instanceof Error ? err.message : t('chat.attach.attachFailed'))
    } finally {
      owner.pendingReads -= 1
      if (owner.current) setIsReadingAttachments(owner.pendingReads > 0)
    }
  }, [pickAttachments, addAttachment, owner, ownsComposer, t])

  const attachImageFile = useCallback(async (file: File): Promise<void> => {
    const mime = file.type.toLowerCase()
    if (!mime.startsWith('image/')) {
      setAttachError(t('chat.attach.onlyImagesPasted'))
      return
    }
    // Browsers send image/jpeg; our allow-list includes both "jpeg" and "jpg".
    const subtype = mime.slice('image/'.length)
    const allowed = new Set(SUPPORTED_IMAGE_EXTENSIONS.map((e) => e.toLowerCase()))
    if (!allowed.has(subtype)) {
      setAttachError(t('chat.attach.unsupportedImageType', { mimeType: mime || t('chat.attach.unknownMimeType') }))
      return
    }

    setAttachError(null)
    owner.pendingReads += 1
    setIsReadingAttachments(true)
    try {
      const data = await readFileAsBase64(file)
      if (!ownsComposer()) return
      const ext = subtype === 'jpeg' ? 'jpg' : subtype
      const name = file.name && file.name !== 'image.png' ? file.name : `pasted-image.${ext}`
      const path = `clipboard://${name}-${file.size}-${file.lastModified}`
      const next: ComposerAttachment = {
        kind: 'image',
        name,
        path,
        image: {
          type: 'image',
          mimeType: mime === 'image/jpg' ? 'image/jpeg' : mime,
          data,
        },
      }
      addAttachment(next)
    } catch (err) {
      if (owner.current) setAttachError(err instanceof Error ? err.message : t('chat.attach.pasteFailed'))
    } finally {
      owner.pendingReads -= 1
      if (owner.current) setIsReadingAttachments(owner.pendingReads > 0)
    }
  }, [addAttachment, owner, ownsComposer, t])

  // A stopped agent stays typable: the first send lazy-starts Pi/OMP.
  // Only transient/error states block input.
  const isDisabled = !active || composer.loading || session.models.status === 'starting' || session.models.status === 'error'

  useLayoutEffect(() => {
    const textarea = textareaRef.current
    const requestFocus = bindingsRef.current.requestFocus
    return () => {
      // Late history hydration can replace an already-focused composer.
      // Hand focus to its replacement, but never reclaim it after the user left.
      if (textarea && document.activeElement === textarea) {
        requestFocus()
      }
    }
  }, [scopeKey])

  useEffect(() => {
    if (!composerFocusRequested || isDisabled || sessionLoading || !active) return
    // History hydration swaps the loading composer for the empty-chat composer.
    // Keep the request pending until the mounted, enabled input actually takes focus.
    const frame = requestAnimationFrame(() => {
      const textarea = textareaRef.current
      if (!textarea) return
      // A sibling's picker may already have focus before this composer mounts,
      // so the focusin listener below would never see the user's choice.
      if (document.activeElement?.closest(':popover-open')) {
        clearFocusRequest()
        return
      }
      textarea.focus()
      if (document.activeElement === textarea) {
        clearFocusRequest()
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [composerFocusRequested, isDisabled, sessionLoading, active, clearFocusRequest])

  useEffect(() => {
    if (!composerFocusRequested) return
    // The user focused something else (the code editor, a dialog) while the
    // request waited: they chose where to type, so the composer must not steal it.
    const dropRequestOnOtherFocus = (event: FocusEvent): void => {
      if (event.target !== textareaRef.current) {
        clearFocusRequest()
      }
    }
    document.addEventListener('focusin', dropRequestOnOtherFocus)
    return () => document.removeEventListener('focusin', dropRequestOnOtherFocus)
  }, [composerFocusRequested, clearFocusRequest])

  const handlePaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      if (isDisabled) return
      const dt = e.clipboardData
      if (!dt) return

      const imageFiles: File[] = []
      for (const item of Array.from(dt.items ?? [])) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const file = item.getAsFile()
          if (file) imageFiles.push(file)
        }
      }
      if (imageFiles.length === 0) {
        for (const file of Array.from(dt.files ?? [])) {
          if (file.type.startsWith('image/')) imageFiles.push(file)
        }
      }
      if (imageFiles.length === 0) return

      e.preventDefault()
      void Promise.all(imageFiles.map((f) => attachImageFile(f)))
    },
    [attachImageFile, isDisabled]
  )

  const handleDrop = useCallback((event: DragEvent) => {
    attachmentDragDepth.current = 0
    setIsDraggingAttachment(false)
    const transfer = event.dataTransfer
    if (!transfer || !isFileDrag(transfer)) return
    const files = droppedAttachmentFiles(transfer)
    // A folder-only drop still bubbles to the workspace opener.
    if (files.length === 0) return
    event.preventDefault()
    if (isDisabled) return
    setAttachError(null)
    void stageAttachmentBatch(files.map((file) => {
      const diskPath = getPathForFile?.(file) || ''
      return {
        label: file.name,
        path: diskPath || `drop://${file.name}-${file.size}-${file.lastModified}`,
        read: () => readDroppedAttachment(file, { diskPath, stageFile: stageDroppedAttachment }),
      }
    }))
  }, [isDisabled, stageAttachmentBatch, getPathForFile, stageDroppedAttachment])

  // The whole chat pane takes file drops, not only the composer box. Claiming
  // a file drag here also hides the window's folder-drop overlay; a drop with
  // no plain file is left unclaimed and still opens as a workspace.
  useEffect(() => {
    const zone = dropZoneRef.current
    if (!zone) return
    const onDragEnter = (event: DragEvent): void => {
      if (!isFileDrag(event.dataTransfer)) return
      event.preventDefault()
      attachmentDragDepth.current += 1
      if (!isDisabled) setIsDraggingAttachment(true)
    }
    const onDragOver = (event: DragEvent): void => {
      const transfer = event.dataTransfer
      if (!transfer || !isFileDrag(transfer)) return
      event.preventDefault()
      transfer.dropEffect = isDisabled ? 'none' : 'copy'
    }
    const onDragLeave = (): void => {
      attachmentDragDepth.current = Math.max(0, attachmentDragDepth.current - 1)
      if (attachmentDragDepth.current === 0) setIsDraggingAttachment(false)
    }
    zone.addEventListener('dragenter', onDragEnter)
    zone.addEventListener('dragover', onDragOver)
    zone.addEventListener('dragleave', onDragLeave)
    zone.addEventListener('drop', handleDrop)
    return () => {
      zone.removeEventListener('dragenter', onDragEnter)
      zone.removeEventListener('dragover', onDragOver)
      zone.removeEventListener('dragleave', onDragLeave)
      zone.removeEventListener('drop', handleDrop)
    }
  }, [dropZoneRef, handleDrop, isDisabled])

  const removeAttachment = useCallback((index: number) => {
    if (owner.submitting) return
    const removed = attachmentsRef.current[index]
    updateAttachments(attachmentsRef.current.filter((_, i) => i !== index))
    if (removed?.kind === 'file' && removed.stageId) {
      void settleAttachment?.(removed.stageId, 'discard').catch(error => {
        if (ownsComposer()) setAttachError(error instanceof Error ? error.message : String(error))
      })
    }
  }, [owner, ownsComposer, settleAttachment, updateAttachments])

  useChatKeyboard(handleSend, handleSendNow, textareaRef, {
    active,
    streaming: isStreaming,
    escape: composer.escape,
    onEscape: composer.escape === 'hide' ? () => { void composer.hide?.() } : handleAbort,
    scope: dropZoneRef,
  })

  return (
    <div className={clsx('pointer-events-none mx-auto w-full px-4', composerColumn)}>
      <div
        className={clsx(
          'pointer-events-auto relative flex flex-col rounded-2xl border bg-surface/95 shadow-lg shadow-black/25 backdrop-blur-sm transition-colors',
          isDraggingAttachment ? 'border-accent' : 'border-border-strong focus-within:border-border-strong-hover'
        )}
      >
        {isDraggingAttachment && (
          <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-accent bg-surface/95 text-sm text-primary" role="status">
            <Paperclip size={18} />
            {t('chat.attach.dropHint')}
          </div>
        )}
        {composer.recoveryFailed && <div role="alert" className="m-2 text-xs text-error">{t('chat.draftRecoveryFailed')}</div>}
        {attachError && (
          <div role="alert" className="m-2 flex items-start gap-2 rounded-lg border border-error/30 bg-error/10 p-2 text-xs text-error">
            <AlertCircle size={16} className="mt-0.5 shrink-0" />
            <span className="max-h-32 min-w-0 flex-1 overflow-y-auto whitespace-pre-wrap break-words leading-relaxed">{attachError}</span>
            <button
              type="button"
              onClick={() => setAttachError(null)}
              aria-label={t('common.close')}
              className="shrink-0 rounded p-0.5 text-error transition-colors hover:bg-error/15"
            >
              <X size={14} />
            </button>
          </div>
        )}
        {isReadingAttachments && <div className="px-3 pt-2 text-xs text-muted" role="status">{t('chat.attach.reading')}</div>}
        {composer.adornment}
        {composer.queue && (
          <SendQueueList
            prompts={composer.queue.prompts}
            hold={composer.queue.hold}
            onSendNow={(prompt) => void composer.queue?.sendNow(prompt.id)}
            onEdit={editQueuedPrompt}
            onRemove={(prompt) => composer.queue?.remove(prompt.id)}
          />
        )}

        {slashOpen && (
          <div className="absolute bottom-full left-0 right-0 z-20 mb-2 overflow-hidden rounded-xl border border-border-strong bg-surface shadow-2xl">
            <div className="max-h-80 overflow-y-auto py-1">
              <CommandResults
                grouped={slashResults.grouped}
                flat={slashResults.flat}
                activeIndex={slashIndex}
                onSelect={selectSlashCommand}
                onHover={setSlashIndex}
              />
            </div>
            <div className="border-t border-border px-3 py-1 text-[10px] text-faint">
              {t('chat.commandPopup.selectHint')}
            </div>
          </div>
        )}

        {mentionOpen && (
          <div className="absolute bottom-full left-0 right-0 z-20 mb-2 overflow-hidden rounded-xl border border-border-strong bg-surface shadow-2xl">
            <div className="max-h-80 overflow-y-auto py-1">
              {mentionCandidates.map((candidate, i) => (
                <button
                  key={candidate.kind === 'context' ? `context:${candidate.option.kind}` : candidate.file.path}
                  // preventDefault on mousedown so clicking a row doesn't blur the
                  // textarea (which would close the popup before onClick fires).
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => selectMention(candidate)}
                  onMouseMove={(e) => { if (isPointerMovement(e)) setMentionIndex(i) }}
                  className={`flex w-full items-center gap-2.5 px-3 py-1.5 text-left transition-colors ${
                    i === mentionIndex ? 'bg-card' : 'hover:bg-surface-hover/50'
                  }`}
                >
                  {candidate.kind === 'context' ? (
                    <>
                      {candidate.option.kind === 'terminal'
                        ? <TerminalIcon size={13} className="shrink-0 text-accent-fg" />
                        : <GitCompare size={13} className="shrink-0 text-accent-fg" />}
                      <span className="truncate text-sm font-medium text-primary">{candidate.option.token}</span>
                      <span className="ml-auto truncate pl-3 text-xs text-faint">
                        {contextMentionDescription(candidate.option.kind, t)}
                      </span>
                    </>
                  ) : (
                    <>
                      <FileText size={13} className="shrink-0 text-dim" />
                      <span className="truncate text-sm text-primary">{candidate.file.name}</span>
                      <span className="ml-auto truncate pl-3 text-xs text-faint">
                        {candidate.file.relativePath}
                      </span>
                    </>
                  )}
                </button>
              ))}
            </div>
            <div className="border-t border-border px-3 py-1 text-[10px] text-faint">
              {t('chat.mentionPopup.insertHint')}
            </div>
          </div>
        )}

        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-2 p-2">
            {attachments.map((att, i) => (
              <div
                key={att.path}
                className={clsx(
                  'relative flex h-16 min-w-0 max-w-full shrink-0 items-center overflow-hidden rounded-lg border border-border-strong bg-card text-xs text-secondary',
                  att.kind === 'image' ? 'w-16' : 'w-28 flex-col justify-center gap-1 p-2'
                )}
              >
                {att.kind === 'image' ? (
                  <img
                    src={`data:${att.image.mimeType};base64,${att.image.data}`}
                    alt={att.name}
                    className="h-full w-full object-cover"
                  />
                ) : att.kind === 'file' ? (
                  <FileIcon size={22} className="shrink-0 text-dim" />
                ) : (
                  <FileText size={22} className="shrink-0 text-dim" />
                )}
                {att.kind !== 'image' && (
                  <span className="w-full truncate text-center" title={att.kind === 'file' ? att.path : att.name}>{att.name}</span>
                )}
                <button
                  type="button"
                  onClick={() => removeAttachment(i)}
                  aria-label={`${t('common.remove')}: ${att.name}`}
                  className="absolute right-1 top-1 rounded bg-surface p-0.5 text-secondary shadow-sm hover:bg-surface-hover hover:text-primary"
                >
                  <X size={10} />
                </button>
              </div>
            ))}
          </div>
        )}

        <textarea
          ref={textareaRef}
          dir="auto"
          placeholder={
            isDisabled
              ? t('chat.composer.placeholderNotRunning', { agent: engineLabel })
              : isStreaming && composer.queue
                ? t('chat.composer.placeholderQueue')
                : t('chat.composer.placeholderIdle', { agent: engineLabel })
          }
          disabled={isDisabled}
          rows={1}
          style={{ minHeight: MIN_INPUT_HEIGHT }}
          className="font-chat max-h-40 min-h-[40px] w-full resize-none bg-transparent px-3 pt-2.5 pb-1 text-sm leading-relaxed text-primary placeholder:text-faint outline-none disabled:opacity-50"
          onPaste={handlePaste}
          onInput={(e) => {
            const target = e.currentTarget
            resizeTextarea(target)
            // Offer command suggestions only while the draft is a bare
            // `/token` — once whitespace appears the user is typing arguments
            // after a chosen command, not searching for one (issue #50).
            setSlashToken(isSlashCommandToken(target.value) ? target.value : null)
            // Detect / refine an @-file mention at the caret.
            setMention(detectMention(target))
            markDraftEdited()
          }}
          onBlur={() => {
            setMention(null)
            setSlashToken(null)
          }}
          onKeyDown={(e) => {
            if (isImeComposing(e.nativeEvent)) return
            if (e.key === 'Enter' && !e.shiftKey && owner.pendingReads > 0) {
              e.preventDefault()
              e.stopPropagation()
              return
            }
            if (e.ctrlKey && e.key === 'p') {
              e.preventDefault()
              void session.models.cycle()
            }
            // Ctrl+Shift+F (file search) is handled at the window level in
            // ChatPanel so it works regardless of composer focus.
            // @-mention popup navigation takes precedence over history recall so
            // the arrows drive the popup while it's open, then recall runs after.
            // stopPropagation on Enter/Tab/Esc keeps the window-level send/abort
            // handler (useChatKeyboard) from firing.
            if (mentionOpen) {
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                setMentionIndex((i) => Math.min(i + 1, mentionCandidates.length - 1))
                return
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault()
                setMentionIndex((i) => Math.max(i - 1, 0))
                return
              }
              if (e.key === 'Enter' || e.key === 'Tab') {
                e.preventDefault()
                e.stopPropagation()
                const selected = mentionCandidates[mentionIndex]
                if (selected) selectMention(selected)
                return
              }
              if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                setMention(null)
                return
              }
            }
            // Slash-command popup navigation, same contract as the mention
            // popup above. The two are never open together: a slash token
            // contains no whitespace, so it cannot also hold a mention (`@`
            // only starts one at the beginning of the input or after a space).
            if (slashOpen) {
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                setSlashIndex((i) => Math.min(i + 1, slashResults.flat.length - 1))
                return
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault()
                setSlashIndex((i) => Math.max(i - 1, 0))
                return
              }
              if (e.key === 'Enter' || e.key === 'Tab') {
                e.preventDefault()
                e.stopPropagation()
                selectSlashCommand(slashResults.flat[slashIndex])
                return
              }
              if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                setSlashToken(null)
                return
              }
            }
            // ↑/↓: shell-style prompt-history recall. Only kicks in at the text
            // edge (↑ on the first line, ↓ on the last) with no selection and no
            // modifiers, so ordinary multi-line cursor movement is untouched.
            // Skipped while the Ctrl+K palette is open: it owns the arrows for
            // the frame between opening and its input taking focus.
            if (
              (e.key === 'ArrowUp' || e.key === 'ArrowDown') &&
              !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey &&
              !composer.historyBlocked
            ) {
              const ta = e.currentTarget
              if (ta.selectionStart !== ta.selectionEnd) return
              const history = composer.history
              if (e.key === 'ArrowUp') {
                const onFirstLine = ta.value.slice(0, ta.selectionStart).indexOf('\n') === -1
                if (!onFirstLine || history.length === 0) return
                e.preventDefault()
                if (historyIndex.current === NO_RECALLED_PROMPT) {
                  draft.current = ta.value
                  historyIndex.current = history.length - 1
                } else if (historyIndex.current > 0) {
                  historyIndex.current -= 1
                }
                applyHistory(history[historyIndex.current])
              } else {
                const onLastLine = ta.value.slice(ta.selectionEnd).indexOf('\n') === -1
                if (!onLastLine || historyIndex.current === NO_RECALLED_PROMPT) return
                e.preventDefault()
                if (historyIndex.current < history.length - 1) {
                  historyIndex.current += 1
                  applyHistory(history[historyIndex.current])
                } else {
                  historyIndex.current = NO_RECALLED_PROMPT
                  applyHistory(draft.current)
                }
              }
            }
          }}
        />

        <div className="@container/composer font-chat flex flex-wrap items-center gap-1 px-2 pb-2 pt-0">
          <ComposerPermissionMenu />
          <button
            onClick={handleAttachFile}
            disabled={isDisabled}
            className="hover:bg-highlight-strong flex items-center justify-center rounded-md p-1.5 text-dim hover:text-secondary transition-colors disabled:opacity-50"
            title={t('common.attachFile')}
            aria-label={t('common.attachFile')}
          >
            <Paperclip size={15} />
          </button>
          <VoiceMicButton dictation={dictation} disabled={isDisabled} openSettings={voice.openSettings} globalShortcuts={voice.globalShortcuts ?? false} />
          {composer.attachmentStorage && composer.cleanAttachmentStorage && (
            <AttachmentStorageControl key={scopeKey} inspect={composer.attachmentStorage} clean={composer.cleanAttachmentStorage} />
          )}
          {composer.openNotes && <button
            onClick={composer.openNotes}
            className="hover:bg-highlight-strong flex items-center justify-center rounded-md p-1.5 text-dim hover:text-secondary transition-colors"
            title={t('chat.insertNote.titleWithShortcut')}
            aria-label={t('chat.insertNote.ariaLabel')}
          >
            <StickyNote size={15} />
          </button>}
          {composer.searchWorkspace && <button
            onClick={composer.searchWorkspace}
            className="hover:bg-highlight-strong flex items-center justify-center rounded-md p-1.5 text-dim hover:text-secondary transition-colors"
            title={t('chat.searchWorkspace.titleWithShortcut')}
            aria-label={t('chat.searchWorkspace.ariaLabel')}
          >
            <Search size={15} />
          </button>}
          {composer.runCouncil && (
            <button
              type="button"
              onClick={() => {
                const value = textareaRef.current?.value.trim()
                if (value) {
                  recordPrompt(value)
                  historyIndex.current = NO_RECALLED_PROMPT
                  draft.current = ''
                  void composer.runCouncil?.(value)
                  resetComposer()
                }
              }}
              disabled={isDisabled || isStreaming}
              className="hover:bg-highlight-strong flex items-center justify-center rounded-md p-1.5 text-dim hover:text-secondary transition-colors disabled:opacity-50"
              title={isDisabled ? t('chat.council.startEngineFirst') : t('chat.council.planWithCouncil')}
              aria-label={t('chat.council.planWithCouncil')}
            >
              <Users size={15} />
            </button>
          )}

          <div className="ml-auto flex max-w-full shrink-0 items-center gap-1">
            {!isDisabled && (
              <div className="flex min-w-0 items-center rounded-lg border border-border-strong bg-card">
                <ModelSelector compact className="min-w-0" />
                <div className="h-3.5 w-px bg-border" aria-hidden="true" />
                <ThinkingLevelSelector className="shrink-0" />
              </div>
            )}

            {isStreaming ? (
              <button
                onClick={handleAbort}
                className="hover:bg-highlight-strong flex items-center justify-center rounded-lg p-1.5 text-dim hover:text-secondary transition-colors"
                title={composer.escape === 'hide' ? t('chat.stopButton.title') : t('chat.stopButton.titleWithShortcut')}
                aria-label={t('chat.stopButton.ariaLabel')}
              >
                <Square size={16} />
              </button>
            ) : (
              <button
                onClick={() => {
                  handleSend(textareaRef.current?.value ?? '')
                }}
                disabled={isDisabled || isReadingAttachments}
                className="hover:bg-highlight-strong flex items-center justify-center rounded-lg p-1.5 text-dim hover:text-secondary transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                title={t('chat.sendButton.titleWithShortcut')}
                aria-label={t('chat.sendButton.ariaLabel')}
              >
                <CornerDownLeft size={16} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
