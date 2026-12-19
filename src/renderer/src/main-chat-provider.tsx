import { useMemo, useState, type ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useAppStore, EMPTY_COMPOSER_DRAFT, type ComposerAttachment, type ComposerDraft } from './store'
import { ChatSessionContext, type ChatSessionBindings } from './chat-session-context'
import { isChatVisible, useCommandCatalog } from './hooks'
import { DEFAULT_SETTINGS } from '../../shared/default-settings'
import { t } from '../../shared/i18n'
import { attachmentDialogOptions } from '../../shared/attachment-dialog'
import { composePrompt } from './utils/compose-prompt'
import { readAttachmentBatch, type AttachmentBatch } from './utils/attachment-batch'
import type { ContextMentionKind } from './utils/context-mentions'
import { readWorkspaceTerminalContext } from './utils/terminal-context'
import { TurnActivityLine } from './components/turn-activity-line'
import { SubagentProgress } from './components/subagent-progress'
import { createSessionDraftWriter, isSendUnconfirmed, markSendUnconfirmed, sshChatDraftKey } from './utils/ssh-chat-draft'

function mainDraftKey(s: ReturnType<typeof useAppStore.getState>, host: string | undefined): string | null {
  const runtime = s.activeSessionRuntimeId && s.sessionRuntimes[s.activeSessionRuntimeId]
  return sshChatDraftKey(host, s.activeWorkspace, runtime && runtime.workspaceId === s.activeWorkspace?.id ? runtime.sessionPath : null)
}

const mainVoice: ChatSessionBindings['voice'] = {
  loadStatus: () => window.piDesktop.voice.status(),
  transcribeOnServer: (audio) => window.piDesktop.voice.transcribe(audio),
  openSettings: () => useAppStore.getState().setCurrentView('settings'),
  globalShortcuts: true,
}

export function MainChatProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const host = window.piDesktop.ssh?.host ?? undefined
  const [failedKey, setFailedKey] = useState<string | null>(null)
  const [draftVersion, refreshDraft] = useState(0)
  const [drafts] = useState(createSessionDraftWriter)
  const state = useAppStore(useShallow((s) => ({
    recoveryKey: mainDraftKey(s, host),
    workspaceId: s.activeWorkspace?.id ?? '', runtimeId: s.activeSessionRuntimeId,
    visible: isChatVisible(s), settings: s.settings, settingsDraft: s.settingsDraft,
    engine: s.piEngine, status: s.piStatus, session: s.sessionState,
    loading: s.sessionLoading, streaming: s.isStreaming,
    focusRequested: s.composerFocusRequested, pendingInsert: s.pendingInsert,
    history: s.promptHistory, historyBlocked: s.commandPaletteOpen,
    modelPickerOpen: s.modelPickerOpen, request: s.extensionUiRequest, notify: s.extensionNotify,
    queues: s.sendQueues, heldQueues: s.heldSendQueues,
  })))
  const { builtins, allCommands } = useCommandCatalog()
  const recoveryKey = state.recoveryKey
  const scopeKey = host ? recoveryKey ?? JSON.stringify([host, state.workspaceId, state.runtimeId]) : state.workspaceId
  const workspaceId = state.workspaceId
  const [sendCheck, setSendCheck] = useState<{ key: string | null; unconfirmed: boolean }>({ key: null, unconfirmed: false })
  if (sendCheck.key !== recoveryKey) setSendCheck({ key: recoveryKey, unconfirmed: !!recoveryKey && isSendUnconfirmed(recoveryKey) })
  const transientKey = host ? JSON.stringify([host, workspaceId, state.runtimeId]) : workspaceId
  const temporary = useMemo(() => ({ key: transientKey, draft: EMPTY_COMPOSER_DRAFT }), [transientKey])
  const owner = useMemo(() => {
    const onError = (): void => setFailedKey(scopeKey)
    const readDraft = (): ComposerDraft => {
      if (!host) return useAppStore.getState().composerDrafts[workspaceId] ?? EMPTY_COMPOSER_DRAFT
      if (!recoveryKey) return temporary.draft
      const pending = temporary.draft
      temporary.draft = EMPTY_COMPOSER_DRAFT
      return drafts.adopt(recoveryKey, pending, onError) ?? EMPTY_COMPOSER_DRAFT
    }
    const saveDraft = (draft: ComposerDraft): void => {
      if (!host) useAppStore.getState().saveComposerDraft(workspaceId, draft)
      else if (recoveryKey) {
        drafts.save(recoveryKey, draft, onError)
        // An emptied draft drops its unconfirmed-send mark with it.
        if (!draft.text && !draft.attachments.length) setSendCheck((check) => check.unconfirmed ? { key: recoveryKey, unconfirmed: false } : check)
      } else temporary.draft = draft
    }
    return {
      readDraft, saveDraft,
      submit: async (text: string, attachments: ComposerAttachment[], intent: 'send' | 'send-now'): Promise<boolean> => {
        const current = useAppStore.getState()
        if ((current.activeWorkspace?.id ?? '') !== workspaceId || (host && mainDraftKey(current, host) !== recoveryKey)) return false
        // A queued message belongs to the chat it was typed in. Without a
        // chat bound yet there is nothing to queue on, so it goes out now.
        const chatId = current.activeSessionRuntimeId
        if (intent === 'send' && current.isStreaming && chatId !== null) {
          current.queuePrompt(chatId, text, attachments)
        } else {
          const prompt = composePrompt(text, attachments)
          const onRefused = (): void => {
            const remaining = readDraft()
            if (!remaining.text && !remaining.attachments.length) {
              saveDraft({ text, attachments })
              if (mainDraftKey(useAppStore.getState(), host) === recoveryKey) refreshDraft((v) => v + 1)
            }
          }
          // Marked before the send: the link can drop after the agent got it but before the answer.
          if (recoveryKey) markSendUnconfirmed(recoveryKey, true, onError)
          const accepted = await current.sendPrompt(prompt.message, prompt.options, host ? onRefused : undefined)
          if (recoveryKey) {
            // A failed send may still have reached the agent: only an accepted one clears the mark.
            if (accepted) markSendUnconfirmed(recoveryKey, false, onError)
            setSendCheck({ key: recoveryKey, unconfirmed: !accepted })
          }
          if (host && !accepted) return false
        }
        return true
      },
      pickAttachments: async (): Promise<AttachmentBatch> => {
        const paths = await window.piDesktop.system.openAttachmentDialog(attachmentDialogOptions())
        const batch = await readAttachmentBatch(paths.map((path) => ({
          label: path, path, read: () => window.piDesktop.files.readAttachment(path),
        })), () => (useAppStore.getState().activeWorkspace?.id ?? '') === workspaceId)
        return batch ?? { attachments: [], errors: [] }
      },
    }
  }, [host, scopeKey, recoveryKey, workspaceId, temporary, drafts])
  const bindings = useMemo<ChatSessionBindings>(() => {
    const settings = { ...DEFAULT_SETTINGS, ...state.settings, ...state.settingsDraft }
    const actions = useAppStore.getState()
    const chatId = state.runtimeId
    return {
      engine: state.engine ?? 'pi', settings, permissionMode: settings.permissionMode,
      setPermissionMode: actions.setPermissionMode,
      models: {
        scopeKey: state.runtimeId ?? state.workspaceId, status: state.status,
        model: state.session?.model ?? null, thinkingLevel: state.session?.thinkingLevel ?? null,
        fastModeEnabled: state.session?.fastModeEnabled ?? null,
        fastModeActive: state.session?.fastModeActive ?? null,
        pendingModel: null, pendingThinkingLevel: null, useDefaults: true, locked: false,
        open: state.modelPickerOpen,
        setOpen: (open) => useAppStore.setState({ modelPickerOpen: open }),
        list: actions.listModels,
        select: async (model) => {
          if (!(await useAppStore.getState().setModel(model.provider, model.id))) {
            throw new Error(t('store.messages.unknownError'))
          }
        },
        selectThinking: async (level) => {
          if (!(await useAppStore.getState().setThinkingLevel(level))) {
            throw new Error(t('store.messages.unknownError'))
          }
        },
        selectFastMode: actions.setFastMode,
        cycle: actions.cycleModel,
      },
      approval: {
        request: state.request, notify: state.notify, answering: false,
        respond: actions.respondExtensionUi, cancel: actions.dismissExtensionUi,
        dismissNotify: actions.dismissExtensionNotify,
      },
      composer: {
        scopeKey, recoveryFailed: failedKey === scopeKey, sendUnconfirmed: sendCheck.unconfirmed, draftVersion, active: state.visible, loading: state.loading,
        streaming: state.streaming, sending: false, focusRequested: state.focusRequested,
        requestFocus: () => useAppStore.setState({ composerFocusRequested: true }),
        clearFocusRequest: () => useAppStore.setState({ composerFocusRequested: false }),
        pendingInsert: state.pendingInsert, clearPendingInsert: actions.clearPendingInsert,
        ...owner,
        history: state.history, historyBlocked: state.historyBlocked, recordPrompt: actions.recordPrompt,
        stop: actions.abort, escape: 'abort',
        searchFiles: (query) => window.piDesktop.files.search(query),
        readContextMention: async (kind: ContextMentionKind): Promise<string> => {
          if (kind === 'diff') return window.piDesktop.files.getDiff()
          if (kind === 'staged') return window.piDesktop.files.getStagedDiff()
          return readWorkspaceTerminalContext(state.workspaceId)
        },
        stageDroppedAttachment: (name, dataBase64) => window.piDesktop.files.stageDroppedAttachment(name, dataBase64),
        settleAttachment: window.piDesktop.files.settleAttachment,
        // dropped-file copies only pile up where the drop has no host path
        ...(host ? { attachmentStorage: window.piDesktop.files.attachmentStorage, cleanAttachmentStorage: window.piDesktop.files.cleanAttachmentStorage } : {}),
        getPathForFile: (file) => window.piDesktop.system.getPathForFile(file),
        commands: allCommands, guiCommands: builtins,
        queue: chatId === null ? undefined : {
          prompts: state.queues[chatId] ?? [], hold: state.heldQueues[chatId],
          remove: (id) => useAppStore.getState().removeQueuedPrompt(chatId, id),
          sendNow: (id) => useAppStore.getState().sendQueuedPromptNow(chatId, id),
        },
        openNotes: () => useAppStore.getState().setNotePickerOpen(true),
        searchWorkspace: actions.toggleFileSearch,
        runCouncil: settings.council.enabled ? actions.runCouncil : undefined,
        adornment: <>
          <TurnActivityLine onStop={actions.abort} />
          <div className="pointer-events-auto absolute bottom-full left-[5%] right-[5%] z-20 mb-0">
            <SubagentProgress />
          </div>
        </>,
      },
      voice: mainVoice,
    }
  }, [state, owner, builtins, allCommands, failedKey, scopeKey, draftVersion, sendCheck.unconfirmed])
  return <ChatSessionContext.Provider value={bindings}>{children}</ChatSessionContext.Provider>
}
