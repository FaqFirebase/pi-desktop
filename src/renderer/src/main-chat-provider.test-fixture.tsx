import { createRef } from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { I18nextProvider } from 'react-i18next'
import type { SessionRuntimeInfo, Workspace } from '../../shared/ipc-contracts'
import type { DisplayMessage } from './store'
import { i18n } from '../../shared/i18n'
import type { ChromiumProbeResult } from './components/chromium-probe.test-helper'
import { MainChatProvider } from './main-chat-provider'
import { ChatInput } from './components/chat-input'
import { useAppStore } from './store'
import { chatDraftKey, clearChatDraftsWhere } from './utils/ssh-chat-draft'

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))
async function until(predicate: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + 3000
  while (!predicate()) {
    check(performance.now() < deadline, `Timed out waiting for ${what}`)
    await tick()
  }
}

const workspaceA: Workspace = { id: 'ws-a', name: 'A', path: '/proj/a', createdAt: 0, lastActiveAt: 0, color: '#000' }
const workspaceB: Workspace = { id: 'ws-b', name: 'B', path: '/proj/b', createdAt: 0, lastActiveAt: 0, color: '#000' }

function runtime(id: string, workspaceId: string, sessionPath: string | null): SessionRuntimeInfo {
  return {
    runtimeId: id, workspaceId, sessionPath, sessionId: id, activity: null, active: true,
    status: 'running', pid: 7, error: null, engine: 'pi',
  }
}

function stubPiDesktop(): void {
  const stub = {
    ssh: { host: null },
    voice: {
      status: async () => ({
        catalog: [], installed: [], selectedModel: null, selectedPrecision: 'int8',
        device: 'auto', restartRequired: false, transcriber: 'local',
      }),
      transcribe: async () => '',
    },
    files: {
      search: async () => [],
      readAttachment: async () => { throw new Error('not used by this probe') },
      getDiff: async () => '',
      getStagedDiff: async () => '',
      stageDroppedAttachment: async () => { throw new Error('not used by this probe') },
      settleAttachment: async () => {},
    },
    system: {
      openAttachmentDialog: async () => [],
      getPathForFile: () => '',
    },
    settings: { openQuickChat: async () => {} },
  }
  Object.assign(window, { piDesktop: stub })
}

let sends = 0
let accepted = true

// A saved session has history on screen; a new one, even one Pi already named, has none.
const SAVED_HISTORY: DisplayMessage[] = [{ id: 'm1', role: 'user', content: 'earlier prompt', timestamp: 0 }]
const NO_HISTORY: DisplayMessage[] = []

function seed(
  workspaces: Workspace[], active: Workspace, runtimes: Record<string, SessionRuntimeInfo>, activeRuntimeId: string | null,
  messages: DisplayMessage[] = SAVED_HISTORY,
): void {
  sends = 0
  useAppStore.setState({
    messages,
    workspaces,
    activeWorkspace: active,
    currentView: 'chat',
    sessionRuntimes: runtimes,
    activeSessionRuntimeId: activeRuntimeId,
    sessionState: null,
    sessionLoading: false,
    isStreaming: false,
    piStatus: 'running',
    piEngine: 'pi',
    promptHistory: [],
    pendingInsert: null,
    sendQueues: {},
    heldSendQueues: {},
    // The probe records sends instead of driving a real agent.
    sendPrompt: async () => { sends += 1; return accepted },
  })
}

function mount() {
  const host = document.getElementById('root')!
  const root = createRoot(host)
  const dropZoneRef = createRef<HTMLDivElement>()
  flushSync(() => root.render(
    <I18nextProvider i18n={i18n}>
      <MainChatProvider>
        <ChatInput dropZoneRef={dropZoneRef} />
      </MainChatProvider>
    </I18nextProvider>,
  ))
  const textarea = (): HTMLTextAreaElement => {
    const element = host.querySelector('textarea')
    check(element, 'The composer must be visible')
    return element
  }
  return {
    textarea,
    type: (text: string) => {
      const element = textarea()
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(element, text)
      element.dispatchEvent(new Event('input', { bubbles: true }))
    },
    send: () => {
      const button = host.querySelector<HTMLButtonElement>(`button[aria-label="${i18n.t('chat.sendButton.ariaLabel')}"]`)
      check(button, 'The send button must be visible')
      button.click()
    },
    unmount: () => { flushSync(() => root.unmount()) },
  }
}

function storedDraft(key: string): string | null {
  const raw = localStorage.getItem(key)
  if (!raw) return null
  const value: unknown = JSON.parse(raw)
  return value && typeof value === 'object' && 'text' in value && typeof value.text === 'string' ? value.text : null
}

export async function run(): Promise<ChromiumProbeResult[]> {
  stubPiDesktop()
  await i18n.changeLanguage('en')
  const results: ChromiumProbeResult[] = []
  const scenario = async (name: string, body: () => Promise<void>): Promise<void> => {
    clearChatDraftsWhere(() => true)
    localStorage.clear()
    accepted = true
    try {
      await body()
      results.push({ name })
    } catch (error) {
      results.push({ name, error: String(error) })
    } finally {
      clearChatDraftsWhere(() => true)
      localStorage.clear()
    }
  }

  await scenario('a local saved session restores its draft without sending it', async () => {
    const key = chatDraftKey(undefined, workspaceA, '/s/restore.jsonl')
    localStorage.setItem(key, JSON.stringify({ text: 'welcome back', attachments: [] }))
    seed([workspaceA], workspaceA, { 'rt-a': runtime('rt-a', workspaceA.id, '/s/restore.jsonl') }, 'rt-a')
    const probe = mount()
    try {
      await until(() => probe.textarea().value === 'welcome back', 'the restored draft')
      await tick()
      check(sends === 0, 'recovery must never replay the draft')
      check(storedDraft(key) === 'welcome back', 'the draft stays stored until it is dealt with')
    } finally { probe.unmount() }
  })

  await scenario('an unsaved main draft migrates to its session key when the path appears', async () => {
    const newKey = chatDraftKey(undefined, workspaceA, null, 'main')
    const savedKey = chatDraftKey(undefined, workspaceA, '/s/migrated.jsonl')
    localStorage.setItem(newKey, JSON.stringify({ text: 'typed while starting', attachments: [] }))
    seed([workspaceA], workspaceA, { 'rt-a': runtime('rt-a', workspaceA.id, null) }, 'rt-a', NO_HISTORY)
    const probe = mount()
    try {
      await until(() => probe.textarea().value === 'typed while starting', 'the unsaved draft')
      flushSync(() => useAppStore.setState({
        sessionRuntimes: { 'rt-a': runtime('rt-a', workspaceA.id, '/s/migrated.jsonl') },
        messages: SAVED_HISTORY,
      }))
      await until(() => localStorage.getItem(savedKey) !== null, 'the migrated draft')
      check(probe.textarea().value === 'typed while starting', 'the text survives the key change')
      check(localStorage.getItem(newKey) === null, 'the unsaved copy retires')
      check(storedDraft(savedKey) === 'typed while starting', 'the draft lands under the session key')
      check(sends === 0, 'migration must never send')
    } finally { probe.unmount() }
  })

  await scenario('a first send acknowledged after the path appears leaves no duplicate draft', async () => {
    const path = '/s/first-send.jsonl'
    const saved = chatDraftKey(undefined, workspaceA, path)
    seed([workspaceA], workspaceA, { 'rt-a': runtime('rt-a', workspaceA.id, null) }, 'rt-a', NO_HISTORY)
    const gate = Promise.withResolvers<boolean>()
    useAppStore.setState({ sendPrompt: () => { sends++; return gate.promise } })
    const probe = mount()
    try {
      probe.type('first send')
      probe.send()
      await until(() => sends === 1, 'the first send')
      flushSync(() => useAppStore.setState({ sessionRuntimes: { 'rt-a': runtime('rt-a', workspaceA.id, path) }, messages: SAVED_HISTORY }))
      await until(() => storedDraft(saved) === 'first send', 'the pending draft to move')
      gate.resolve(true)
      await until(() => probe.textarea().value === '', 'the accepted draft to clear')
      check(localStorage.getItem(saved) === null, 'the accepted draft cannot return after restart')
    } finally { probe.unmount() }
  })

  await scenario('a refused send keeps the local draft and an accepted one clears it', async () => {
    const key = chatDraftKey(undefined, workspaceA, '/s/refused.jsonl')
    seed([workspaceA], workspaceA, { 'rt-a': runtime('rt-a', workspaceA.id, '/s/refused.jsonl') }, 'rt-a')
    const probe = mount()
    try {
      probe.type('keep me until sent')
      await until(() => storedDraft(key) === 'keep me until sent', 'the typed draft to persist')
      accepted = false
      probe.send()
      await until(() => sends === 1, 'the refused send')
      await tick()
      check(probe.textarea().value === 'keep me until sent', 'a refusal keeps the text in the box')
      check(storedDraft(key) === 'keep me until sent', 'a refusal keeps the stored draft')
      check(localStorage.getItem(`${key}:send-unconfirmed`) === null, 'an explicit refusal is not uncertain delivery')
      accepted = true
      probe.send()
      await until(() => sends === 2, 'the accepted send')
      await until(() => probe.textarea().value === '', 'the composer to clear')
      check(localStorage.getItem(key) === null, 'an accepted send clears the stored draft')
    } finally { probe.unmount() }
  })

  await scenario('switching projects swaps in that project session draft, not the other', async () => {
    const keyA = chatDraftKey(undefined, workspaceA, '/s/a.jsonl')
    const keyB = chatDraftKey(undefined, workspaceB, '/s/b.jsonl')
    localStorage.setItem(keyA, JSON.stringify({ text: 'draft in A', attachments: [] }))
    localStorage.setItem(keyB, JSON.stringify({ text: 'draft in B', attachments: [] }))
    seed([workspaceA, workspaceB], workspaceA, {
      'rt-a': runtime('rt-a', workspaceA.id, '/s/a.jsonl'),
      'rt-b': runtime('rt-b', workspaceB.id, '/s/b.jsonl'),
    }, 'rt-a')
    const probe = mount()
    try {
      await until(() => probe.textarea().value === 'draft in A', 'project A draft')
      flushSync(() => useAppStore.setState({ activeWorkspace: workspaceB, activeSessionRuntimeId: 'rt-b' }))
      await until(() => probe.textarea().value === 'draft in B', 'project B draft')
      check(storedDraft(keyA) === 'draft in A', 'switching away keeps A draft stored')
    } finally { probe.unmount() }
  })

  await scenario('a new session Pi named but never wrote keeps its draft across a restart', async () => {
    const newKey = chatDraftKey(undefined, workspaceA, null, 'main')
    seed([workspaceA], workspaceA, { 'rt-a': runtime('rt-a', workspaceA.id, '/s/never-written-1.jsonl') }, 'rt-a', NO_HISTORY)
    const first = mount()
    try {
      first.type('typed in a new session')
      await until(() => storedDraft(newKey) === 'typed in a new session', 'the unsaved draft to persist')
      check(localStorage.getItem(chatDraftKey(undefined, workspaceA, '/s/never-written-1.jsonl')) === null,
        'a file that was never written must not own the draft')
    } finally { first.unmount() }
    // After a restart Pi names a different file for the next new session.
    seed([workspaceA], workspaceA, { 'rt-b': runtime('rt-b', workspaceA.id, '/s/never-written-2.jsonl') }, 'rt-b', NO_HISTORY)
    const second = mount()
    try {
      await until(() => second.textarea().value === 'typed in a new session', 'the restored new-session draft')
      check(sends === 0, 'recovery must never send')
    } finally { second.unmount() }
  })

  await scenario('loading a saved session in the same runtime never takes the new-session draft', async () => {
    const newKey = chatDraftKey(undefined, workspaceA, null, 'main')
    const savedKey = chatDraftKey(undefined, workspaceA, '/s/saved.jsonl')
    localStorage.setItem(newKey, JSON.stringify({ text: 'new-session draft', attachments: [] }))
    localStorage.setItem(savedKey, JSON.stringify({ text: 'saved-session draft', attachments: [] }))
    seed([workspaceA], workspaceA, { 'rt-a': runtime('rt-a', workspaceA.id, '/s/fresh.jsonl') }, 'rt-a', NO_HISTORY)
    const probe = mount()
    try {
      await until(() => probe.textarea().value === 'new-session draft', 'the new-session draft')
      flushSync(() => useAppStore.setState({
        sessionRuntimes: { 'rt-a': runtime('rt-a', workspaceA.id, '/s/saved.jsonl') },
        sessionLoading: true,
      }))
      await until(() => probe.textarea().value === 'saved-session draft', 'the saved session draft')
      flushSync(() => useAppStore.setState({ sessionLoading: false, messages: SAVED_HISTORY }))
      await tick()
      check(probe.textarea().value === 'saved-session draft', 'the loaded session keeps its own draft')
      check(storedDraft(newKey) === 'new-session draft', 'the new-session draft stays for the next new session')
    } finally { probe.unmount() }
  })

  return results
}
