import assert from 'node:assert/strict'
import { beforeEach, test, type TestContext } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { DEFAULT_SETTINGS } from '../../../shared/default-settings'
import { t } from '../../../shared/i18n'
import type { ModelInfo, PiExtensionUiRequest, PiResponseEvent, PiRpcEvent, PromptImage, UserThemeRecord } from '../../../shared/ipc-contracts'
import type { QuickChatApi, QuickChatBinding, QuickChatContext, QuickChatSnapshot, QuickChatUpdate } from '../../../shared/quick-chat'
import { THEME_SCHEMA_V1 } from '../../../shared/theme/theme-file'
import { QuickChatController } from './controller'
import type { FrameScheduler } from '../frame-batch'
import { targetOptions } from './presentation'
import { chatDraftKey, clearChatDraftsWhere, readSshChatDraft } from '../utils/ssh-chat-draft'

// Every harness reuses the same session paths, so a previous test's in-window
// draft copy must not leak into the next test's composer.
beforeEach(() => { clearChatDraftsWhere(() => true) })

/** A fake `window.localStorage` backed by a Map the test can inspect and prefill. */
function draftStorage(ctx: TestContext): { rows: Map<string, string>; storage: Storage } {
  const rows = new Map<string, string>()
  const storage = {
    getItem: (k: string) => rows.get(k) ?? null,
    setItem: (k: string, v: string) => rows.set(k, v),
    removeItem: (k: string) => rows.delete(k),
    key: (index: number) => [...rows.keys()][index] ?? null,
    get length() { return rows.size },
  } as unknown as Storage
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: storage } })
  ctx.after(() => { if (original) Object.defineProperty(globalThis, 'window', original); else Reflect.deleteProperty(globalThis, 'window') })
  return { rows, storage }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } {
  // The renderer's ES2022 library target does not expose Promise.withResolvers.
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
function binding(id: string, version = 1): QuickChatBinding {
  return { version, runtime: { runtimeId: id, workspaceId: `workspace-${id}`, sessionPath: `/sessions/${id}.jsonl`, sessionId: id, status: 'running', pid: 12, error: null, activity: null, active: id === 'B' } }
}
function snapshot(target: QuickChatBinding, patch: Partial<QuickChatSnapshot> = {}): QuickChatSnapshot {
  return { binding: target, messages: [], streaming: null, request: null, model: null, thinkingLevel: null, fastModeEnabled: null, fastModeActive: null, permissionMode: null, ...patch }
}
function message(text: string, id: string, role = 'assistant'): Record<string, unknown> {
  return { id, role, content: [{ type: 'text', text }], timestamp: 1730000000000 }
}
function model(provider: string, id: string, efforts?: string[]): ModelInfo {
  return { provider, id, name: id, api: 'test', baseUrl: '', reasoning: true, input: ['text'], contextWindow: 1000, maxTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, thinking: efforts ? { efforts } : undefined }
}
/** Types into the composer the way the app does: through saveDraft, keeping attachments. */
function typeDraft(controller: QuickChatController, text: string): void {
  controller.saveDraft({ text, attachments: controller.getState().attachments })
}
/** Frames that come only when the test paints one. */
type ManualFrames = FrameScheduler & { paint: () => void }
function manualFrames(): ManualFrames {
  let next = 1
  const callbacks = new Map<number, () => void>()
  return {
    request: (callback) => { callbacks.set(next, callback); return next++ },
    cancel: (handle) => { callbacks.delete(handle) },
    paint: () => {
      const due = [...callbacks.values()]
      callbacks.clear()
      for (const callback of due) callback()
    },
  }
}
/** `emit` and `event` paint a frame after each update; `deliver` leaves the painting to the test. */
function harness(initial: QuickChatBinding | null = binding('A'), sshHost?: string, surface?: string): {
  api: QuickChatApi; controller: QuickChatController; context: QuickChatContext
  emit: (update: QuickChatUpdate) => void; event: (event: PiRpcEvent, target?: QuickChatBinding) => void
  deliver: (event: PiRpcEvent) => void; frames: ManualFrames
  submissions: Array<{ version: number; text: string; mode: 'prompt' | 'steer'; images?: PromptImage[]; model?: { provider: string; modelId: string }; thinkingLevel?: string }>
  answers: Array<{ version: number; id: string; response: Record<string, unknown> }>
  creations: string[]; stops: number[]
  modelCalls: Array<{ provider: string; modelId: string; version: number }>
  thinkingCalls: Array<{ level: string; version: number }>
  fastModeCalls: Array<{ enabled: boolean; version: number }>
  picks: () => number
  hides: () => number
} {
  const context: QuickChatContext = {
    binding: initial, runtimes: [initial?.runtime ?? binding('A').runtime, binding('B', 2).runtime],
    workspaces: ['A', 'B'].map((id) => ({ id: `workspace-${id}`, name: id, path: `/cwd/${id}`, createdAt: 0, lastActiveAt: 0, color: '' })),
    defaultWorkspaceId: 'workspace-A', runtimeUpdatedAt: {},
    sessions: [], settings: { ...DEFAULT_SETTINGS }, i18nEnvironment: { systemLanguages: ['en'], pseudoLanguageEnabled: false }, themes: [],
  }
  let listener: ((update: QuickChatUpdate) => void) | null = null
  let hides = 0
  let current = initial
  let version = initial?.version ?? 0
  const creations: string[] = []
  const stops: number[] = []
  let picks = 0
  const submissions: Array<{ version: number; text: string; mode: 'prompt' | 'steer'; images?: PromptImage[]; model?: { provider: string; modelId: string }; thinkingLevel?: string }> = []
  const answers: Array<{ version: number; id: string; response: Record<string, unknown> }> = []
  const modelCalls: Array<{ provider: string; modelId: string; version: number }> = []
  const thinkingCalls: Array<{ level: string; version: number }> = []
  const fastModeCalls: Array<{ enabled: boolean; version: number }> = []
  const frames = manualFrames()
  const api: QuickChatApi = {
    getContext: async () => context,
    selectTarget: async (target) => {
      current = binding('runtimeId' in target ? target.runtimeId : 'saved', ++version)
      listener?.({ type: 'binding', binding: current })
      return current
    },
    createSession: async (workspaceId) => {
      creations.push(workspaceId)
      current = binding(`created-${creations.length}`, ++version)
      current.runtime.workspaceId = workspaceId
      listener?.({ type: 'binding', binding: current })
      return current
    },
    newDraft: async () => { current = null; version++; listener?.({ type: 'binding', binding: null }) },
    pickWorkspace: async () => { picks++; return null },
    stop: async (bindingVersion) => { stops.push(bindingVersion) },
    getSnapshot: async () => snapshot(current!),
    submitText: async (input) => { submissions.push(input); return { type: 'response', id: `prompt-${submissions.length}`, command: input.mode, success: true } },
    respond: async (input) => { answers.push(input) },
    pickAttachment: async () => ({ attachments: [], errors: [] }),
    listModels: async () => [],
    listCommands: async () => [],
    searchFiles: async () => [],
    voiceStatus: async () => { throw new Error('voice is not used by the controller') },
    voiceTranscribe: async () => { throw new Error('voice is not used by the controller') },
    openSettings: async () => {},
    setRuntimeModel: async (input) => { modelCalls.push({ provider: input.provider, modelId: input.modelId, version: input.version }); return { type: 'response', command: 'set_model', success: true } },
    setRuntimeThinking: async (input) => { thinkingCalls.push({ level: input.level, version: input.version }); return { type: 'response', command: 'set_thinking_level', success: true } },
    setRuntimeFastMode: async (input) => { fastModeCalls.push({ enabled: input.enabled, version: input.version }); return { type: 'response', command: 'set_fast_mode', success: true } },
    hide: async () => { hides++ }, openInMain: async () => {},
    onUpdate: (callback) => { listener = callback; return () => { listener = null } },
    reportRendererError: async () => undefined,
  }
  const deliver = (event: PiRpcEvent, target = current!): void => {
    listener?.({ type: 'event', event, version: target.version, runtimeId: target.runtime.runtimeId })
  }
  return { api, controller: new QuickChatController(api, frames, sshHost, surface), context, submissions, answers, creations, stops, hides: () => hides, modelCalls, thinkingCalls, fastModeCalls, picks: () => picks,
    emit: (update) => { listener?.(update); frames.paint() },
    event: (event, target) => { deliver(event, target); frames.paint() },
    deliver, frames,
  }
}

test('SSH pane restores by session path, not runtime; refusal retains the local copy, acceptance removes it', async (ctx) => {
  const rows = new Map<string, string>()
  const storage = { getItem: (k: string) => rows.get(k) ?? null, setItem: (k: string, v: string) => rows.set(k, v), removeItem: (k: string) => rows.delete(k) }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: storage } })
  ctx.after(() => { if (original) Object.defineProperty(globalThis, 'window', original); else Reflect.deleteProperty(globalThis, 'window') })
  const target = binding('A')
  const first = harness(target, 'user@host')
  const key = chatDraftKey('user@host', first.context.workspaces[0], target.runtime.sessionPath)
  const draft = { text: '/command not sent', attachments: [{ kind: 'file' as const, name: 'archive', path: '/remote/file', stageId: 'stage' }] }
  rows.set(key, JSON.stringify(draft))
  first.controller.start()
  await flush()
  assert.deepEqual(first.controller.readDraft(), draft)
  assert.equal(first.submissions.length, 0)
  first.api.submitText = async () => ({ type: 'response', command: 'prompt', success: false, error: 'denied' })
  assert.equal(await first.controller.submit(), false)
  assert.deepEqual(readSshChatDraft(key), draft)
  await first.controller.newTask()
  typeDraft(first.controller, 'only in this new task')
  // The new task's draft is durable under its own key; the saved session's is untouched.
  const newKey = chatDraftKey('user@host', first.context.workspaces[0], null, 'quick')
  assert.deepEqual(readSshChatDraft(key), draft)
  assert.deepEqual(readSshChatDraft(newKey), { text: 'only in this new task', attachments: [] })
  assert.equal(rows.size, 2)
  first.controller.dispose()
  const second = harness({ ...target, runtime: { ...target.runtime, runtimeId: 'replacement' } }, 'user@host')
  second.controller.start()
  await flush()
  assert.deepEqual(second.controller.readDraft(), draft)
  assert.equal(second.submissions.length, 0)
  assert.equal(await second.controller.submit(), true)
  assert.equal(rows.has(key), false)
  assert.deepEqual(readSshChatDraft(newKey), { text: 'only in this new task', attachments: [] })
  second.controller.dispose()
})

test('SSH pane marks a draft whose send failed without an answer as possibly sent, across a reopen', async (ctx) => {
  const rows = new Map<string, string>()
  const storage = { getItem: (k: string) => rows.get(k) ?? null, setItem: (k: string, v: string) => rows.set(k, v), removeItem: (k: string) => rows.delete(k) }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: storage } })
  ctx.after(() => { if (original) Object.defineProperty(globalThis, 'window', original); else Reflect.deleteProperty(globalThis, 'window') })
  const target = binding('A')
  const first = harness(target, 'user@host')
  first.controller.start()
  await flush()
  typeDraft(first.controller, 'run the migration')
  first.api.submitText = async () => { throw new Error('SSH link closed') }
  assert.equal(await first.controller.submit(), false)
  assert.equal(first.controller.getState().sendUnconfirmed, true)
  first.controller.dispose()
  const reopened = harness(target, 'user@host')
  reopened.controller.start()
  await flush()
  assert.equal(reopened.controller.readDraft().text, 'run the migration')
  assert.equal(reopened.controller.getState().sendUnconfirmed, true)
  typeDraft(reopened.controller, '')
  assert.equal(reopened.controller.getState().sendUnconfirmed, false)
  assert.equal(rows.size, 0)
  reopened.controller.dispose()
})

test('local pane restores a saved session draft across a reopen without sending it; refusal keeps it, acceptance clears it', async (ctx) => {
  const { rows } = draftStorage(ctx)
  const target = binding('A')
  const first = harness(target)
  const key = chatDraftKey(undefined, first.context.workspaces[0], target.runtime.sessionPath)
  first.controller.start()
  await flush()
  typeDraft(first.controller, 'local unsent draft')
  first.api.submitText = async () => ({ type: 'response', command: 'prompt', success: false, error: 'denied' })
  assert.equal(await first.controller.submit(), false)
  assert.equal(first.controller.readDraft().text, 'local unsent draft')
  assert.deepEqual(readSshChatDraft(key), { text: 'local unsent draft', attachments: [] })
  first.controller.dispose()

  const reopened = harness(target)
  reopened.controller.start()
  await flush()
  assert.equal(reopened.controller.readDraft().text, 'local unsent draft')
  assert.equal(reopened.submissions.length, 0, 'recovery fills the composer, it never replays the draft')
  assert.equal(await reopened.controller.submit(), true)
  assert.equal(rows.has(key), false)
  assert.equal(reopened.controller.readDraft().text, '')
  reopened.controller.dispose()
})

test('a local new-task draft survives a reopen and is cleared, not migrated, when its first send lands', async (ctx) => {
  const { rows } = draftStorage(ctx)
  const first = harness(null)
  const newKey = chatDraftKey(undefined, first.context.workspaces[0], null, 'quick')
  first.controller.start()
  await flush()
  typeDraft(first.controller, 'draft for a fresh task')
  assert.deepEqual(readSshChatDraft(newKey), { text: 'draft for a fresh task', attachments: [] })
  first.controller.dispose()

  const reopened = harness(null)
  reopened.controller.start()
  await flush()
  assert.equal(reopened.controller.readDraft().text, 'draft for a fresh task')
  assert.equal(reopened.submissions.length, 0)
  assert.equal(await reopened.controller.submit(), true)
  assert.equal(reopened.submissions.at(-1)?.text, 'draft for a fresh task')
  const createdKey = chatDraftKey(undefined, reopened.context.workspaces[0], reopened.controller.getState().binding?.runtime.sessionPath)
  assert.equal(rows.has(newKey), false, 'the sent text is not left behind as a new-task draft')
  assert.equal(rows.has(createdKey), false, 'nor parked under the created session')
  reopened.controller.dispose()
})

test('an unsaved runtime keeps its draft under its surface key and migrates it when the session path appears', async (ctx) => {
  const { rows } = draftStorage(ctx)
  const unsaved = binding('A')
  unsaved.runtime.sessionPath = null
  const surface = 'split:1'
  const h = harness(unsaved, undefined, surface)
  const newKey = chatDraftKey(undefined, h.context.workspaces[0], null, surface)
  const savedKey = chatDraftKey(undefined, h.context.workspaces[0], '/sessions/A.jsonl', surface)
  h.controller.start()
  await flush()
  typeDraft(h.controller, 'typed before the path existed')
  assert.deepEqual(readSshChatDraft(newKey), { text: 'typed before the path existed', attachments: [] })
  h.emit({ type: 'binding', binding: { ...unsaved, version: 2, runtime: { ...unsaved.runtime, sessionPath: '/sessions/A.jsonl' } } })
  await flush()
  assert.equal(h.controller.readDraft().text, 'typed before the path existed')
  assert.equal(rows.has(newKey), false, 'the unsaved copy retires on migration')
  assert.deepEqual(readSshChatDraft(savedKey), { text: 'typed before the path existed', attachments: [] })
  assert.equal(h.submissions.length, 0)
  h.controller.dispose()
})

test('two panes drafting new tasks in one project keep separate drafts across a reopen', async (ctx) => {
  draftStorage(ctx)
  const first = harness(null, undefined, 'split:1')
  const second = harness(null, undefined, 'split:2')
  first.controller.start()
  second.controller.start()
  await flush()
  typeDraft(first.controller, 'pane one only')
  typeDraft(second.controller, 'pane two only')
  first.controller.dispose()
  second.controller.dispose()

  const reopenedFirst = harness(null, undefined, 'split:1')
  const reopenedSecond = harness(null, undefined, 'split:2')
  reopenedFirst.controller.start()
  reopenedSecond.controller.start()
  await flush()
  assert.equal(reopenedFirst.controller.readDraft().text, 'pane one only')
  assert.equal(reopenedSecond.controller.readDraft().text, 'pane two only')
  reopenedFirst.controller.dispose()
  reopenedSecond.controller.dispose()
})

test('popup stays bound while main changes active session, filters events, and isolates drafts', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  typeDraft(h.controller, 'A draft')
  h.context.runtimes[0].active = false
  h.context.runtimes[1].active = true
  await h.controller.refreshContext()
  assert.equal(h.controller.getState().binding?.runtime.runtimeId, 'A')
  h.event({ type: 'message_end', message: message('wrong B', 'wrong') }, binding('B', 2))
  assert.equal(h.controller.getState().messages.length, 0)
  await h.controller.select({ runtimeId: 'B' })
  await flush()
  typeDraft(h.controller, 'B draft')
  await h.controller.select({ runtimeId: 'A' })
  await flush()
  assert.equal(h.controller.getState().draft, 'A draft')
  await h.controller.hide()
  assert.equal(h.controller.getState().draft, 'A draft')
  assert.equal(h.hides(), 1)
  h.controller.dispose()
})

test('a stale context response cannot replace a binding update received during startup', async () => {
  const h = harness()
  const pending = deferred<QuickChatContext>()
  h.api.getContext = () => pending.promise
  h.api.getSnapshot = async () => snapshot(binding('B', 2))
  h.controller.start()
  h.emit({ type: 'binding', binding: binding('B', 2) })
  pending.resolve(h.context)
  await flush()
  assert.equal(h.controller.getState().binding?.runtime.runtimeId, 'B')
  h.controller.dispose()
})

test('switching bindings discards a delayed snapshot and its approval', async () => {
  const h = harness()
  const pending = deferred<QuickChatSnapshot>()
  h.api.getSnapshot = (version) => version === 1 ? pending.promise : Promise.resolve(snapshot(binding('B', 2)))
  h.controller.start()
  await flush()
  await h.controller.select({ runtimeId: 'B' })
  pending.resolve(snapshot(binding('A'), { messages: [message('old A', 'a')], request: { type: 'extension_ui_request', method: 'confirm', id: 'old' } }))
  await flush()
  assert.equal(h.controller.getState().messages.length, 0)
  assert.equal(h.controller.getState().request, null)
  assert.equal(h.controller.getState().binding?.runtime.runtimeId, 'B')
  h.controller.dispose()
})

test('offset deltas recover missing prefixes and snapshot overlap never duplicates text or thinking', async () => {
  const h = harness()
  const pending = deferred<QuickChatSnapshot>()
  h.api.getSnapshot = () => pending.promise
  h.controller.start()
  await flush()
  h.event({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: ' world', offset: 5 } })
  h.event({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'ing', offset: 5 } })
  pending.resolve(snapshot(binding('A'), { streaming: { content: 'Hello world', thinking: 'Thinking' } }))
  await flush()
  assert.equal(h.controller.getState().content, 'Hello world')
  assert.equal(h.controller.getState().thinking, 'Thinking')
  h.event({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '!', offset: 11 } })
  assert.equal(h.controller.getState().content, 'Hello world!')
  h.controller.dispose()
})

test('streamed text waits for a frame, and any other event applies it first', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  h.deliver({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Hel', offset: 0 } })
  h.deliver({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'lo', offset: 3 } })
  assert.equal(h.controller.getState().content, '')
  h.frames.paint()
  assert.equal(h.controller.getState().content, 'Hello')

  h.deliver({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: ' there', offset: 5 } })
  h.deliver({ type: 'tool_execution_start', toolCallId: 'read-1', toolName: 'read', args: { path: 'a.ts' } })
  assert.equal(h.controller.getState().content, 'Hello there')
  assert.equal(h.controller.getState().tools.get('read-1')?.name, 'read')
  h.controller.dispose()
})

test('a snapshot for one assistant message cannot fill a later message', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  const pending = deferred<QuickChatSnapshot>()
  h.api.getSnapshot = () => pending.promise
  const loading = h.controller.reloadSnapshot()
  h.event({ type: 'message_end', message: message('old answer', 'old') })
  h.event({ type: 'agent_start' })
  h.event({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'New', offset: 0 } })
  pending.resolve(snapshot(binding('A'), { streaming: { content: 'old answer long enough to overwrite', thinking: 'old reasoning' } }))
  await loading
  assert.equal(h.controller.getState().content, 'New')
  assert.equal(h.controller.getState().thinking, '')
  assert.equal(h.controller.getState().busy, true)
  h.controller.dispose()
})

test('live messages survive an older history snapshot, then agent end backfills final history once', async () => {
  const h = harness()
  const pending = deferred<QuickChatSnapshot>()
  let reads = 0
  const final = message('final answer', 'final')
  h.api.getSnapshot = async () => {
    reads++
    return reads === 1 ? pending.promise : snapshot(binding('A'), { messages: [message('ask', 'user', 'user'), final] })
  }
  h.controller.start()
  await flush()
  h.event({ type: 'message_start', message: message('ask', 'user', 'user') })
  h.event({ type: 'message_end', message: final })
  h.event({ type: 'agent_end', messages: [final] })
  pending.resolve(snapshot(binding('A')))
  await flush()
  assert.deepEqual(h.controller.getState().messages.map((item) => item.content), ['ask', 'final answer'])
  assert.equal(h.controller.getState().busy, false)
  assert.equal(reads, 2)
  h.controller.dispose()
})

test('failed sends keep text; accepted sends do not clear a later draft revision', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  typeDraft(h.controller, 'keep me')
  h.api.submitText = async () => ({ type: 'response', command: 'prompt', success: false, error: 'engine refused' })
  assert.equal(await h.controller.submit(), false)
  assert.equal(h.controller.getState().draft, 'keep me')
  assert.equal(h.controller.getState().error, 'engine refused')
  const pending = deferred<PiResponseEvent | null>()
  h.api.submitText = () => pending.promise
  const submitting = h.controller.submit()
  typeDraft(h.controller, 'changed')
  typeDraft(h.controller, 'keep me')
  pending.resolve({ type: 'response', command: 'prompt', success: true })
  assert.equal(await submitting, true)
  assert.equal(h.controller.getState().draft, 'keep me')
  h.controller.dispose()
})

test('a send main refuses shows the message main wrote, without the IPC prefix', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  typeDraft(h.controller, '.')
  h.api.submitText = async () => {
    throw new Error("Error invoking remote method 'quick-chat:submit': Error: Nothing to continue yet: this session has no messages.")
  }
  assert.equal(await h.controller.submit(), false)
  assert.equal(h.controller.getState().error, 'Nothing to continue yet: this session has no messages.')
  h.controller.dispose()
})

test('a dot as a new task is refused before any session is made for it', async () => {
  const h = harness(null)
  h.controller.start()
  await flush()
  assert.equal(h.controller.getState().mode, 'new')
  typeDraft(h.controller, '.')
  assert.equal(await h.controller.submit(), false)
  assert.deepEqual(h.creations, [])
  assert.deepEqual(h.submissions, [])
  assert.equal(h.controller.getState().error, 'Nothing to continue yet: this session has no messages.')
  h.controller.dispose()
})

test('only the sent session draft clears if the target changes while submission is in flight', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  typeDraft(h.controller, 'send A')
  const pending = deferred<PiResponseEvent | null>()
  h.api.submitText = () => pending.promise
  const submitting = h.controller.submit()
  await h.controller.select({ runtimeId: 'B' })
  await flush()
  typeDraft(h.controller, 'keep B')
  pending.resolve({ type: 'response', command: 'prompt', success: true })
  await submitting
  assert.equal(h.controller.getState().draft, 'keep B')
  await h.controller.select({ runtimeId: 'A' })
  await flush()
  assert.equal(h.controller.getState().draft, '')
  h.controller.dispose()
})

test('send intent is explicit prompt while idle, steer while busy, and duplicate submissions are blocked', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  typeDraft(h.controller, 'idle')
  await h.controller.submit()
  await flush()
  assert.equal(h.submissions[0].mode, 'prompt')
  h.event({ type: 'agent_start' })
  typeDraft(h.controller, 'steer now')
  const pending = deferred<PiResponseEvent | null>()
  h.api.submitText = (input) => { h.submissions.push(input); return pending.promise }
  const submitting = h.controller.submit()
  await h.controller.submit()
  assert.equal(h.submissions.length, 2)
  assert.equal(h.submissions[1].mode, 'steer')
  pending.resolve({ type: 'response', command: 'steer', success: true })
  await submitting
  h.controller.dispose()
})

test('hiding approval sends no answer; explicit cancel responds once and owner revocation wins over a stale snapshot', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  const request: PiExtensionUiRequest = { type: 'extension_ui_request', method: 'confirm', id: 'approval' }
  h.emit({ type: 'approval', version: 1, request })
  await h.controller.hide()
  assert.equal(h.answers.length, 0)
  assert.equal(h.controller.getState().request?.id, 'approval')
  const pending = deferred<QuickChatSnapshot>()
  h.api.getSnapshot = () => pending.promise
  const loading = h.controller.reloadSnapshot()
  h.emit({ type: 'approval', version: 1, request: null })
  pending.resolve(snapshot(binding('A'), { request }))
  await loading
  assert.equal(h.controller.getState().request, null)
  h.emit({ type: 'approval', version: 1, request })
  const answering = deferred<void>()
  h.api.respond = (answer) => { h.answers.push(answer); return answering.promise }
  const cancelled = h.controller.cancelRequest()
  await h.controller.cancelRequest()
  assert.equal(h.answers.length, 1)
  assert.deepEqual(h.answers[0].response, { confirmed: false })
  answering.resolve()
  await cancelled
  assert.equal(h.controller.getState().request, null)
  h.controller.dispose()
})

test('raw blocking events cannot acquire approval ownership and response failures remain actionable', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  const request: PiExtensionUiRequest = { type: 'extension_ui_request', method: 'input', id: 'input' }
  h.event(request)
  assert.equal(h.controller.getState().request, null)
  h.emit({ type: 'approval', version: 1, request })
  h.api.respond = async () => { throw new Error('request ownership changed') }
  assert.equal(await h.controller.answer({ value: 'answer' }), false)
  assert.equal(h.controller.getState().error, 'request ownership changed')
  assert.equal(h.controller.getState().request?.id, 'input')
  assert.equal(await h.controller.cancelRequest(), false)
  assert.equal(h.controller.getState().request?.id, 'input')
  h.controller.dispose()
})

test('history uses stopped markers and recovers in-progress tool summaries', async () => {
  const h = harness()
  const target = binding('A')
  target.runtime.activity = 'working'
  h.api.getSnapshot = async () => snapshot(target, { messages: [{ ...message('partial', 'stopped'), stopReason: 'aborted' }, { ...message('', 'tool'), content: [{ type: 'toolCall', id: 'call', name: 'read', arguments: {} }] }] })
  h.controller.start()
  await flush()
  assert.equal(h.controller.getState().messages[0].stopped, true)
  assert.equal(h.controller.getState().messages[1].toolCalls?.[0].isExecuting, true)
  h.event({ type: 'tool_execution_end', toolCallId: 'call', toolName: 'read', result: { content: [], details: {} }, isError: false })
  assert.equal(h.controller.getState().messages[1].toolCalls?.[0].isExecuting, false)
  h.controller.dispose()
})

test('target list reuses live sessions and maps saved sessions to their own cwd, excluding unrelated files', () => {
  const h = harness()
  h.context.sessions = [
    { path: '/sessions/A.jsonl', name: 'Live A', preview: null, sessionId: 'A', projectPath: '/cwd/A', projectName: 'A', lastModified: 1, messageCount: 2 },
    { path: '/saved/B.jsonl', name: 'Saved B', preview: null, sessionId: 'saved', projectPath: '/cwd/B/', projectName: 'B', lastModified: 1, messageCount: 2 },
    { path: '/foreign.jsonl', name: 'Foreign', preview: null, sessionId: 'foreign', projectPath: '/not-open', projectName: 'foreign', lastModified: 1, messageCount: 2 },
  ]
  const options = targetOptions(h.context)
  assert.equal(options.find((option) => option.key === 'runtime:A')?.title, 'Live A')
  assert.equal(options.filter((option) => 'runtimeId' in option.target && option.target.runtimeId === 'A').length, 1)
  assert.deepEqual(options.find((option) => option.key === 'saved:workspace-B:/saved/B.jsonl')?.target, { workspaceId: 'workspace-B', sessionPath: '/saved/B.jsonl' })
  assert.equal(options.some((option) => option.title === 'Foreign'), false)
})


test('runtime restart keeps the same draft and blocks a second send until the first settles', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  typeDraft(h.controller, 'resume session')
  const pending = deferred<PiResponseEvent | null>()
  let submissions = 0
  h.api.submitText = () => { submissions++; return pending.promise }
  const submitting = h.controller.submit()
  const restarted = binding('A', 2)
  h.api.getSnapshot = async () => snapshot(restarted)
  h.emit({ type: 'binding', binding: restarted })
  await flush()
  assert.equal(h.controller.getState().draft, 'resume session')
  assert.equal(h.controller.getState().sending, true)
  await h.controller.submit()
  assert.equal(submissions, 1)
  pending.resolve({ type: 'response', command: 'prompt', success: true })
  await submitting
  assert.equal(h.controller.getState().draft, '')
  assert.equal(h.controller.getState().sending, false)
  h.controller.dispose()
})

test('a newly saved session migrates only its own pending draft, never an identical other-session draft', async () => {
  const initial = binding('A')
  initial.runtime.sessionPath = null
  const h = harness(initial)
  h.controller.start()
  await flush()
  typeDraft(h.controller, 'identical text')
  const pending = deferred<PiResponseEvent | null>()
  h.api.submitText = () => pending.promise
  const submitting = h.controller.submit()
  h.emit({ type: 'binding', binding: binding('A') })
  await h.controller.select({ runtimeId: 'B' })
  await flush()
  typeDraft(h.controller, 'identical text')
  pending.resolve({ type: 'response', command: 'prompt', success: true })
  await submitting
  assert.equal(h.controller.getState().draft, 'identical text')
  await h.controller.select({ runtimeId: 'A' })
  await flush()
  assert.equal(h.controller.getState().draft, '')
  h.controller.dispose()
})

test('selection errors and binding invalidation preserve drafts without silently selecting another session', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  typeDraft(h.controller, 'keep this')
  h.api.selectTarget = async () => { throw new Error('cannot resume saved session') }
  await h.controller.select({ workspaceId: 'workspace-B', sessionPath: '/saved/B' })
  assert.equal(h.controller.getState().binding?.runtime.runtimeId, 'A')
  assert.equal(h.controller.getState().draft, 'keep this')
  assert.equal(h.controller.getState().error, 'cannot resume saved session')
  h.emit({ type: 'binding', binding: null })
  assert.equal(h.controller.getState().binding, null)
  assert.equal(h.controller.getState().draft, 'keep this')
  assert.ok(h.controller.getState().error)
  await h.controller.submit()
  assert.equal(h.submissions.length, 0)
  h.controller.dispose()
})

test('input, editor and select requests send explicit values and a true cancel, never an implicit hide answer', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  for (const method of ['input', 'editor', 'select'] as const) {
    h.emit({ type: 'approval', version: 1, request: { type: 'extension_ui_request', method, id: method } })
    await h.controller.hide()
    assert.equal(h.controller.getState().request?.id, method)
    await h.controller.answer({ value: `answer ${method}` })
    assert.deepEqual(h.answers.at(-1)?.response, { value: `answer ${method}` })
    h.emit({ type: 'approval', version: 1, request: { type: 'extension_ui_request', method, id: `${method}-cancel` } })
    await h.controller.cancelRequest()
    // A cancel is a first-class answer, never an empty value: a select would
    // reject { value: '' } as a non-option, and an input would submit it.
    assert.deepEqual(h.answers.at(-1)?.response, { cancelled: true })
  }
  assert.equal(h.answers.length, 6)
  h.controller.dispose()
})

test('a deferred engine refusal restores only the accepted draft revision, not later user edits', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  typeDraft(h.controller, 'OMP admitted but later refused')
  await h.controller.submit()
  await flush()
  assert.equal(h.controller.getState().draft, '')
  h.event({ type: 'prompt_result', id: 'prompt-1', agentInvoked: false, status: 'error', error: { message: 'missing model' } })
  assert.equal(h.controller.getState().draft, 'OMP admitted but later refused')
  assert.equal(h.controller.getState().error, 'missing model')
  typeDraft(h.controller, 'try another message')
  await h.controller.submit()
  await flush()
  typeDraft(h.controller, 'new unsent draft')
  h.event({ type: 'prompt_result', id: 'prompt-2', agentInvoked: false, status: 'error', error: { message: 'expired login' } })
  assert.equal(h.controller.getState().draft, 'new unsent draft')
  assert.equal(h.controller.getState().busy, false)
  h.controller.dispose()
})

test('an engine refusal arriving before the submit response cannot clear failed text', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  typeDraft(h.controller, 'do not lose this')
  const pending = deferred<PiResponseEvent | null>()
  h.api.submitText = () => pending.promise
  const submitting = h.controller.submit()
  h.event({ type: 'prompt_result', id: 'refused-prompt', agentInvoked: false, status: 'error', error: { message: 'engine rejected after admission' } })
  pending.resolve({ type: 'response', id: 'refused-prompt', command: 'prompt', success: true })
  assert.equal(await submitting, false)
  assert.equal(h.controller.getState().draft, 'do not lose this')
  assert.equal(h.controller.getState().error, 'engine rejected after admission')
  h.controller.dispose()
})

test('history cannot replace a same-id message committed after the snapshot request began', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  const pending = deferred<QuickChatSnapshot>()
  h.api.getSnapshot = () => pending.promise
  const loading = h.controller.reloadSnapshot()
  h.event({ type: 'message_end', message: message('new final answer', 'same-id') })
  pending.resolve(snapshot(binding('A'), { messages: [message('older partial answer', 'same-id')] }))
  await loading
  assert.equal(h.controller.getState().messages[0].content, 'new final answer')
  assert.equal(h.controller.getState().messages.length, 1)
  h.controller.dispose()
})

test('another prompt result cannot restore a steer draft or erase a running answer', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  h.event({ type: 'agent_start' })
  const running = binding('A')
  running.runtime.activity = 'working'
  h.api.getSnapshot = async () => snapshot(running, { streaming: { content: 'still working', thinking: '' } })
  h.event({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'still working', offset: 0 } })
  typeDraft(h.controller, 'steer the running task')
  await h.controller.submit()
  h.event({ type: 'prompt_result', id: 'main-window-command', agentInvoked: false, status: 'error', error: { message: 'unrelated refusal' } })
  assert.equal(h.controller.getState().draft, '')
  assert.equal(h.controller.getState().content, 'still working')
  assert.equal(h.controller.getState().busy, true)
  h.controller.dispose()
})

test('only the matching prompt outcome can refuse an unacknowledged submission', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  const pending = deferred<PiResponseEvent | null>()
  h.api.submitText = () => pending.promise
  typeDraft(h.controller, 'popup prompt')
  const sending = h.controller.submit()
  h.event({ type: 'prompt_result', id: 'another-request', agentInvoked: false, status: 'error', error: { message: 'not this prompt' } })
  pending.resolve({ type: 'response', id: 'popup-request', command: 'prompt', success: true })
  await sending
  assert.equal(h.controller.getState().draft, '')
  assert.equal(h.controller.getState().error, null)
  h.controller.dispose()
})

test('distinct engine message ids survive identical text and timestamps across history refresh', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  h.event({ type: 'message_end', message: message('same answer', 'first') })
  h.event({ type: 'message_end', message: message('same answer', 'second') })
  assert.deepEqual(h.controller.getState().messages.map((item) => item.id), ['first', 'second'])
  h.api.getSnapshot = async () => snapshot(binding('A'), { messages: [message('same answer', 'first'), message('same answer', 'second')] })
  await h.controller.reloadSnapshot()
  assert.deepEqual(h.controller.getState().messages.map((item) => item.id), ['first', 'second'])
  h.controller.dispose()
})

test('history reconciliation consumes fallback messages by occurrence, not by a signature set', async () => {
  const h = harness()
  const raw = { role: 'assistant', content: [{ type: 'text', text: 'repeat' }], timestamp: 1730000000000 }
  h.api.getSnapshot = async () => snapshot(binding('A'), { messages: [raw, { ...raw }] })
  h.controller.start()
  await flush()
  await h.controller.reloadSnapshot()
  assert.deepEqual(h.controller.getState().messages.map((item) => item.content), ['repeat', 'repeat'])
  h.controller.dispose()
})

test('separate id-less live messages are retained, and terminal batches do not add duplicate copies', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  const raw = { role: 'assistant', content: [{ type: 'text', text: 'repeat' }], timestamp: 1730000000000 }
  h.event({ type: 'message_end', message: raw })
  h.event({ type: 'message_end', message: { ...raw } })
  assert.deepEqual(h.controller.getState().messages.map((item) => item.content), ['repeat', 'repeat'])
  h.api.getSnapshot = async () => snapshot(binding('A'), { messages: [raw, { ...raw }] })
  h.event({ type: 'agent_end', messages: [raw, { ...raw }] })
  await flush()
  assert.deepEqual(h.controller.getState().messages.map((item) => item.content), ['repeat', 'repeat'])
  h.controller.dispose()
})

test('a tool message backfilled before its live commit is displayed only once', async () => {
  const h = harness()
  const raw = {
    role: 'assistant', timestamp: 1730000000000,
    content: [{ type: 'toolCall', id: 'unique-call', name: 'write', arguments: { path: 'a.txt', content: 'x' } }],
  }
  const target = binding('A')
  target.runtime.activity = 'working'
  h.api.getSnapshot = async () => snapshot(target, { messages: [raw] })
  h.controller.start()
  await flush()
  h.event({ type: 'message_end', message: raw })
  assert.equal(h.controller.getState().messages.length, 1)
  h.event({ type: 'message_end', message: { ...raw, content: [{ ...raw.content[0], id: 'another-call' }] } })
  assert.equal(h.controller.getState().messages.length, 2, 'distinct tool calls must remain distinct')
  h.controller.dispose()
})

test('fresh popup starts a new task in main\'s current project without adopting its session or allocating one', async () => {
  const h = harness(null)
  h.controller.start()
  await flush()
  assert.equal(h.controller.getState().mode, 'new')
  assert.equal(h.controller.getState().workspaceId, 'workspace-A', 'the model list and file search have a project at once')
  assert.equal(h.controller.getState().binding, null)
  assert.equal(h.picks(), 0, 'opening the popup must not ask for a directory')
  typeDraft(h.controller, 'a quick task')
  await h.controller.newTask()
  await h.controller.hide()
  h.emit({ type: 'visibility', visible: true })
  await flush()
  assert.equal(h.controller.getState().draft, 'a quick task')
  assert.equal(h.controller.getState().binding, null)
  assert.deepEqual(h.creations, [])
  assert.deepEqual(h.submissions, [])
  h.controller.setNoProject()
  await h.controller.retry()
  h.emit({ type: 'visibility', visible: true })
  await flush()
  assert.equal(h.controller.getState().workspaceId, null, 'a later context load never overrides the user\'s own choice')
})

test('unassigned send requires an explicit folder, then new-task drafts stay project-local', async () => {
  const h = harness(null)
  h.context.defaultWorkspaceId = null
  h.controller.start()
  await flush()
  typeDraft(h.controller, 'capture before choosing a project')
  assert.equal(await h.controller.submit(), false)
  assert.equal(h.picks(), 1)
  assert.equal(h.controller.getState().draft, 'capture before choosing a project')
  assert.equal(h.controller.getScopeKey(), 'new:')
  assert.deepEqual(h.creations, [])
  assert.deepEqual(h.submissions, [])
  h.api.pickWorkspace = async () => h.context.workspaces[0]
  assert.equal(await h.controller.submit(), true)
  assert.deepEqual(h.creations, ['workspace-A'])
  assert.equal(h.controller.getState().workspaceId, 'workspace-A')
  assert.equal(h.controller.getState().binding?.runtime.runtimeId, 'created-1')
  assert.equal(h.controller.getState().draft, '')
  assert.deepEqual(h.controller.getState().history, ['capture before choosing a project'])
  assert.equal(h.context.runtimes.find((runtime) => runtime.active)?.runtimeId, 'B')
  await h.controller.newTask()
  assert.equal(h.controller.getState().workspaceId, 'workspace-A')
  h.controller.setWorkspace('workspace-A')
  assert.equal(h.controller.getState().draft, '')
  typeDraft(h.controller, 'task for A')
  h.controller.setWorkspace('workspace-B')
  assert.equal(h.controller.getState().draft, '')
  typeDraft(h.controller, 'task for B')
  h.controller.setWorkspace('workspace-A')
  assert.equal(h.controller.getState().draft, 'task for A')
  h.controller.setWorkspace('workspace-B')
  assert.equal(h.controller.getState().draft, 'task for B')
  h.controller.setNoProject()
  assert.equal(h.controller.getState().draft, 'task for B', 'returning to no project carries the current folder draft into its bucket')
  assert.equal(h.controller.getState().workspaceId, null)
  h.controller.setWorkspace('workspace-B')
  assert.equal(h.controller.getState().draft, 'task for B', 'switching back to B restores its own draft')
  h.controller.setNoProject()
  typeDraft(h.controller, 'unassigned idea')
  h.controller.setWorkspace('workspace-B')
  assert.equal(h.controller.getState().draft, 'unassigned idea', 'an unassigned draft follows the next chosen project')
  h.controller.setNoProject()
  assert.equal(h.controller.getState().draft, 'unassigned idea', 'the unassigned draft carries back when returning to no project')
  h.controller.dispose()
})

test('first submission creates exactly one session and preserves typing during creation', async () => {
  const h = harness(null)
  const pending = deferred<QuickChatBinding>()
  const created = binding('new-task', 5)
  created.runtime.workspaceId = 'workspace-A'
  h.api.createSession = (workspaceId) => { h.creations.push(workspaceId); return pending.promise }
  h.api.getSnapshot = async () => snapshot(created)
  h.controller.start()
  await flush()
  h.controller.setWorkspace('workspace-A')
  typeDraft(h.controller, 'first task')
  const sending = h.controller.submit()
  await h.controller.submit()
  typeDraft(h.controller, 'next unsent text')
  h.controller.setWorkspace('workspace-B')
  await h.controller.newTask()
  assert.equal(h.controller.getState().workspaceId, 'workspace-A')
  h.emit({ type: 'binding', binding: created })
  pending.resolve(created)
  await sending
  assert.deepEqual(h.creations, ['workspace-A'])
  assert.deepEqual(h.submissions, [{ version: 5, text: 'first task', mode: 'prompt' }])
  assert.equal(h.controller.getState().binding?.runtime.runtimeId, 'new-task')
  assert.equal(h.controller.getState().draft, 'next unsent text')
  assert.equal(h.controller.getState().mode, 'session')
  assert.equal(h.context.runtimes.find((runtime) => runtime.active)?.runtimeId, 'B')
})

test('a failed initial send retries the same created session without losing text', async () => {
  const h = harness(null)
  let attempts = 0
  h.api.submitText = async (input) => {
    h.submissions.push(input)
    if (++attempts === 1) throw new Error('provider unavailable')
    return { type: 'response', id: 'retry', command: 'prompt', success: true }
  }
  h.controller.start()
  await flush()
  h.controller.setWorkspace('workspace-A')
  typeDraft(h.controller, 'keep this task')
  await h.controller.submit()
  await flush()
  const runtimeId = h.controller.getState().binding?.runtime.runtimeId
  assert.equal(h.controller.getState().draft, 'keep this task')
  assert.equal(h.controller.getState().error, 'provider unavailable')
  await h.controller.submit()
  assert.equal(h.creations.length, 1)
  assert.equal(h.controller.getState().binding?.runtime.runtimeId, runtimeId)
  assert.equal(h.controller.getState().draft, '')
  assert.equal(h.submissions.length, 2)
})

test('new-task navigation does not stop or answer the old task and preserves its draft for continuation', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  typeDraft(h.controller, 'a follow-up for A')
  h.event({ type: 'agent_start' })
  h.emit({ type: 'approval', version: 1, request: { type: 'extension_ui_request', id: 'pending-A', method: 'confirm' } })
  await h.controller.newTask()
  assert.equal(h.controller.getState().mode, 'new')
  assert.equal(h.controller.getState().binding, null)
  assert.equal(h.controller.getState().draft, '')
  assert.deepEqual(h.answers, [])
  assert.deepEqual(h.stops, [])
  typeDraft(h.controller, 'independent task')
  await h.controller.select({ runtimeId: 'A' })
  await flush()
  assert.equal(h.controller.getState().draft, 'a follow-up for A')
  await h.controller.newTask()
  assert.equal(h.controller.getState().draft, 'independent task')
})

test('reopening preserves the current session so the user can see responses and active tasks', async () => {
  const h = harness(null)
  h.controller.start()
  await flush()
  h.controller.setWorkspace('workspace-A')
  typeDraft(h.controller, 'finish this')
  await h.controller.submit()
  await flush()
  const completed = h.controller.getState().binding!
  completed.runtime.activity = 'completed'
  h.emit({ type: 'binding', binding: completed })
  h.emit({ type: 'visibility', visible: false })
  h.emit({ type: 'visibility', visible: true })
  await flush()
  assert.equal(h.controller.getState().mode, 'session')
  assert.equal(h.controller.getState().binding?.runtime.runtimeId, completed.runtime.runtimeId)
  assert.equal(h.creations.length, 1)
})

test('reopening keeps unsent follow-ups and pending approvals, and Stop never implicitly answers them', async () => {
  const h = harness(null)
  h.controller.start()
  await flush()
  h.controller.setWorkspace('workspace-A')
  typeDraft(h.controller, 'start this')
  await h.controller.submit()
  await flush()
  const target = h.controller.getState().binding!
  target.runtime.activity = 'needs-approval'
  const request: PiExtensionUiRequest = { type: 'extension_ui_request', id: 'approval', method: 'confirm' }
  h.api.getSnapshot = async () => snapshot(target, { request })
  h.emit({ type: 'binding', binding: target })
  h.emit({ type: 'approval', version: target.version, request })
  typeDraft(h.controller, 'follow-up not yet sent')
  h.emit({ type: 'visibility', visible: true })
  await flush()
  assert.equal(h.controller.getState().binding?.runtime.runtimeId, target.runtime.runtimeId)
  assert.equal(h.controller.getState().draft, 'follow-up not yet sent')
  assert.equal(h.controller.getState().request?.id, 'approval')
  await h.controller.hide()
  assert.deepEqual(h.stops, [])
  await h.controller.stop()
  assert.deepEqual(h.stops, [target.version])
  assert.deepEqual(h.answers, [])
  assert.equal(h.controller.getState().draft, 'follow-up not yet sent')
})

test('Enter during Stop preserves the draft without starting or steering another turn', async () => {
  const h = harness()
  const target = binding('A')
  target.runtime.activity = 'working'
  h.api.getSnapshot = async () => snapshot(target, { streaming: { content: 'running', thinking: '' } })
  h.controller.start()
  await flush()
  const pending = deferred<void>()
  h.api.stop = () => pending.promise
  const stopping = h.controller.stop()
  typeDraft(h.controller, 'send only after stopping')
  await h.controller.submit()
  assert.deepEqual(h.submissions, [])
  assert.equal(h.controller.getState().draft, 'send only after stopping')
  pending.resolve()
  await stopping
  assert.deepEqual(h.submissions, [])
})

test('startup binding revisions do not lose a matching refusal received before admission returns', async () => {
  const h = harness()
  const pending = deferred<PiResponseEvent | null>()
  h.api.submitText = () => pending.promise
  const started = binding('A', 2)
  h.api.getSnapshot = async () => snapshot(started)
  h.controller.start()
  await flush()
  typeDraft(h.controller, 'keep the startup task')
  const sending = h.controller.submit()
  h.emit({ type: 'binding', binding: started })
  h.event({ type: 'prompt_result', id: 'startup-refusal', agentInvoked: false, status: 'error', error: { message: 'missing credentials' } }, started)
  pending.resolve({ type: 'response', id: 'startup-refusal', command: 'prompt', success: true })
  await sending
  assert.equal(h.controller.getState().draft, 'keep the startup task')
  assert.equal(h.controller.getState().error, 'missing credentials')
  h.controller.dispose()
})

test('canceling the project picker keeps unassigned text and choosing a folder attaches it without creating a task', async () => {
  const h = harness(null)
  h.context.defaultWorkspaceId = null
  h.context.workspaces = []
  h.controller.start()
  await flush()
  typeDraft(h.controller, 'an idea captured before a folder exists')
  await h.controller.pickWorkspace()
  assert.equal(h.controller.getState().workspaceId, null)
  assert.equal(h.controller.getState().draft, 'an idea captured before a folder exists')
  const workspace = { id: 'new-project', name: 'Project', path: '/project', createdAt: 0, lastActiveAt: 0, color: '' }
  h.api.pickWorkspace = async () => {
    h.context.workspaces.push(workspace)
    return workspace
  }
  await h.controller.pickWorkspace()
  assert.equal(h.controller.getState().workspaceId, 'new-project')
  assert.equal(h.controller.getState().draft, 'an idea captured before a folder exists')
  assert.equal(h.controller.getState().binding, null)
  assert.deepEqual(h.creations, [])
  h.controller.dispose()
})

test('a removed draft project requires explicit folder selection rather than silently re-targeting', async () => {
  const h = harness(null)
  h.controller.start()
  await flush()
  typeDraft(h.controller, 'task for a removed project')
  h.context.workspaces = h.context.workspaces.filter((workspace) => workspace.id !== 'workspace-A')
  await h.controller.refreshContext()
  assert.equal(h.controller.getState().workspaceId, null)
  assert.equal(h.controller.getState().draft, 'task for a removed project')
  assert.equal(await h.controller.submit(), false)
  assert.deepEqual(h.creations, [])
  assert.equal(h.controller.getState().workspaceId, null)
  h.controller.dispose()
})

test('a new-task model choice creates no runtime and rides the first send', async () => {
  const h = harness(null)
  h.controller.start()
  await flush()
  h.controller.setWorkspace('workspace-A')
  typeDraft(h.controller, 'first task')
  const chosen = await h.controller.setModelChoice(model('deepseek', 'deepseek-v4-flash'))
  assert.equal(chosen, true)
  assert.equal(h.controller.getState().preparedModel?.modelId, 'deepseek-v4-flash')
  assert.equal(h.controller.getState().model, null)
  assert.deepEqual(h.modelCalls, [], 'a pending choice must not touch a runtime that does not exist')
  await h.controller.submit()
  assert.equal(h.creations.length, 1)
  assert.deepEqual(h.submissions, [{
    version: h.controller.getState().binding!.version, text: 'first task', mode: 'prompt', model: { provider: 'deepseek', modelId: 'deepseek-v4-flash' },
  }])
  // The engine accepted the send with the config: it is no longer pending.
  assert.equal(h.controller.getState().preparedModel, null)
  h.controller.dispose()
})

test('a model choice stays pending when main turns the send into a steer', async () => {
  const h = harness()
  const stopped = binding('A')
  stopped.runtime.status = 'stopped'
  stopped.runtime.activity = 'completed'
  h.api.getSnapshot = async () => snapshot(stopped)
  h.controller.start()
  await flush()
  typeDraft(h.controller, 'add this')
  await h.controller.setModelChoice(model('deepseek', 'deepseek-v4-flash'))
  // A turn started from the main window before this send arrived.
  h.api.submitText = async (input) => { h.submissions.push(input); return { type: 'response', command: 'steer', success: true } }
  assert.equal(await h.controller.submit(), true)
  assert.equal(h.controller.getState().preparedModel?.modelId, 'deepseek-v4-flash', 'the choice waits for the next prompt')
  h.controller.dispose()
})

test('a no-project send into a project with its own draft clears the text it sent, not the project draft', async () => {
  const h = harness(null)
  h.controller.start()
  await flush()
  h.controller.setWorkspace('workspace-A')
  typeDraft(h.controller, 'project draft')
  // Leaving through B keeps A's draft in A; the no-project draft is separate.
  h.controller.setWorkspace('workspace-B')
  h.controller.setNoProject()
  typeDraft(h.controller, 'sent from no project')
  h.api.pickWorkspace = async () => h.context.workspaces.find((workspace) => workspace.id === 'workspace-A')!
  assert.equal(await h.controller.submit(), true)
  assert.equal(h.submissions.at(-1)?.text, 'sent from no project')
  assert.equal(h.controller.getState().draft, 'project draft', 'the project keeps its own draft')
  await h.controller.newTask()
  h.controller.setNoProject()
  assert.equal(h.controller.getState().draft, '', 'the sent text cannot be sent twice')
  h.controller.dispose()
})

test('per-project draft model isolation survives project switches and hide/reshow', async () => {
  const h = harness(null)
  h.controller.start()
  await flush()
  h.controller.setWorkspace('workspace-A')
  await h.controller.setModelChoice(model('provider-a', 'model-a'))
  typeDraft(h.controller, 'task for A')
  h.controller.setWorkspace('workspace-B')
  assert.equal(h.controller.getState().preparedModel, null, 'B starts without A choice')
  assert.equal(h.controller.getState().draft, '')
  await h.controller.setModelChoice(model('provider-b', 'model-b'))
  h.controller.setWorkspace('workspace-A')
  assert.equal(h.controller.getState().preparedModel?.provider, 'provider-a')
  assert.equal(h.controller.getState().draft, 'task for A')
  h.controller.setWorkspace('workspace-B')
  assert.equal(h.controller.getState().preparedModel?.provider, 'provider-b')
  h.controller.dispose()
})

test('a stopped session keeps its model choice pending and applies it on the next send', async () => {
  const h = harness()
  const stopped = binding('A')
  stopped.runtime.status = 'stopped'
  stopped.runtime.activity = 'completed'
  h.api.getSnapshot = async () => snapshot(stopped)
  h.controller.start()
  await flush()
  typeDraft(h.controller, 'resume this')
  const chosen = await h.controller.setModelChoice(model('deepseek', 'deepseek-v4-flash'))
  assert.equal(chosen, true)
  assert.deepEqual(h.modelCalls, [], 'a stopped runtime never receives a live switch')
  assert.equal(h.controller.getState().preparedModel?.modelId, 'deepseek-v4-flash')
  await h.controller.submit()
  assert.deepEqual(h.submissions, [{
    version: h.controller.getState().binding!.version, text: 'resume this', mode: 'prompt', model: { provider: 'deepseek', modelId: 'deepseek-v4-flash' },
  }])
  assert.equal(h.controller.getState().preparedModel, null)
  h.controller.dispose()
})

test('an idle running session switches its model live; a busy one stores it pending instead', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  const chosen = await h.controller.setModelChoice(model('deepseek', 'deepseek-v4-flash'))
  assert.equal(chosen, true)
  assert.deepEqual(h.modelCalls, [{ provider: 'deepseek', modelId: 'deepseek-v4-flash', version: 1 }])
  assert.equal(h.controller.getState().preparedModel, null)
  // Busy: no live switch, choice is pending on the draft and sent with the steer.
  h.event({ type: 'agent_start' })
  const busy = await h.controller.setModelChoice(model('anthropic', 'claude-sonnet-4'))
  assert.equal(busy, true)
  assert.equal(h.modelCalls.length, 1, 'a busy runtime must not receive set_model')
  assert.equal(h.controller.getState().preparedModel?.provider, 'anthropic')
  typeDraft(h.controller, 'steer now')
  await h.controller.submit()
  assert.equal(h.submissions[0].mode, 'steer')
  assert.equal(h.submissions[0].model?.provider, 'anthropic')
  h.controller.dispose()
})

test('a live switch that fails keeps the pending choice and surfaces the engine error', async () => {
  const h = harness()
  h.api.setRuntimeModel = async () => { throw new Error('model not found') }
  h.controller.start()
  await flush()
  const chosen = await h.controller.setModelChoice(model('deepseek', 'nope'))
  assert.equal(chosen, false)
  assert.equal(h.controller.getState().error, 'model not found')
  assert.equal(h.controller.getState().preparedModel, null)
  assert.equal(h.controller.getState().switching, false)
  h.controller.dispose()
})

test('model/thinking choices are refused while a request waits for an answer', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  const request: PiExtensionUiRequest = { type: 'extension_ui_request', id: 'hold', method: 'confirm' }
  h.api.getSnapshot = async () => snapshot(h.controller.getState().binding!, { request })
  h.emit({ type: 'approval', version: 1, request })
  await flush()
  assert.equal(h.controller.getState().request?.id, 'hold')
  const chosen = await h.controller.setModelChoice(model('deepseek', 'deepseek-v4-flash'))
  assert.equal(chosen, false)
  const thinking = await h.controller.setThinkingChoice('high')
  assert.equal(thinking, false)
  const fastMode = await h.controller.setFastModeChoice(true)
  assert.equal(fastMode, false)
  assert.equal(h.controller.getState().preparedModel, null)
  assert.deepEqual(h.modelCalls, [])
  assert.deepEqual(h.thinkingCalls, [])
  assert.deepEqual(h.fastModeCalls, [])
  h.controller.dispose()
})

test('a thinking choice on an idle running session switches live and is not kept pending', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  const chosen = await h.controller.setThinkingChoice('high')
  assert.equal(chosen, true)
  assert.deepEqual(h.thinkingCalls, [{ level: 'high', version: 1 }])
  assert.equal(h.controller.getState().preparedThinkingLevel, null)
  h.controller.dispose()
})

test('fast mode applies live, refreshes engine state, and preserves an unsupported-model error', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  h.api.getSnapshot = async () => snapshot(h.controller.getState().binding!, { fastModeEnabled: true, fastModeActive: true })
  assert.equal(await h.controller.setFastModeChoice(true), true)
  assert.deepEqual(h.fastModeCalls, [{ enabled: true, version: 1 }])
  assert.equal(h.controller.getState().fastModeEnabled, true)
  assert.equal(h.controller.getState().fastModeActive, true)
  h.api.setRuntimeFastMode = async () => { throw new Error('Fast mode is unavailable for the current model.') }
  assert.equal(await h.controller.setFastModeChoice(false), false)
  assert.equal(h.controller.getState().error, 'Fast mode is unavailable for the current model.')
  assert.equal(h.controller.getState().fastModeEnabled, true)
  assert.equal(h.controller.getState().switching, false)
  h.controller.dispose()
})

test('a binding event during the first send does not leave the applied model pending', async () => {
  const h = harness(null)
  h.controller.start()
  await flush()
  h.controller.setWorkspace('workspace-A')
  typeDraft(h.controller, 'first task')
  await h.controller.setModelChoice(model('deepseek', 'deepseek-v4-flash'))
  // The engine starts the runtime mid-send and its status-change events
  // re-bind with a fresh version — exactly what the real app does. The
  // harness's createSession emits the first created runtime at version 1.
  const started = binding('created-1', 2)
  started.runtime.workspaceId = 'workspace-A'
  const withSessionPath = binding('created-1', 3)
  withSessionPath.runtime.workspaceId = 'workspace-A'
  withSessionPath.runtime.sessionPath = '/sessions/created-1.jsonl'
  const pending = deferred<PiResponseEvent | null>()
  h.api.submitText = (input) => {
    h.submissions.push(input)
    // The runtime reports starting/running while the prompt is in flight.
    h.emit({ type: 'binding', binding: started })
    h.emit({ type: 'binding', binding: withSessionPath })
    return pending.promise
  }
  h.api.getSnapshot = async () => snapshot(withSessionPath, { model: { provider: 'deepseek', id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' } as unknown as ModelInfo })
  const sending = h.controller.submit()
  pending.resolve({ type: 'response', id: 'prompt-1', command: 'prompt', success: true })
  await sending
  assert.deepEqual(h.submissions, [{
    version: 3, text: 'first task', mode: 'prompt', model: { provider: 'deepseek', modelId: 'deepseek-v4-flash' },
  }])
  // The applied config must not linger as pending, even though the binding
  // changed while the prompt was in flight.
  assert.equal(h.controller.getState().preparedModel, null)
  assert.equal(h.controller.getState().model?.name, 'DeepSeek V4 Flash')
  h.controller.dispose()
})

test('a runtime-state update refreshes only the bound session after a main-window model switch', async () => {
  const h = harness()
  const switched = snapshot(binding('A'), { model: { provider: 'deepseek', id: 'flash', name: 'Flash' } as unknown as ModelInfo })
  let reads = 0
  h.api.getSnapshot = async () => { reads++; return switched }
  h.controller.start()
  await flush()
  assert.equal(h.controller.getState().model?.name, 'Flash')
  const readsAfterStart = reads
  // A switch on some other runtime must not touch this view.
  h.emit({ type: 'runtime-state', runtimeId: 'elsewhere' })
  await flush()
  assert.equal(reads, readsAfterStart, 'a foreign runtime switch triggers no reload')
  // A switch on the bound runtime refreshes its state.
  const after = snapshot(binding('A'), { model: { provider: 'deepseek', id: 'pro', name: 'Pro' } as unknown as ModelInfo })
  h.api.getSnapshot = async () => { reads++; return after }
  h.emit({ type: 'runtime-state', runtimeId: 'A' })
  await flush()
  assert.ok(reads > readsAfterStart, 'the bound runtime re-read its snapshot')
  assert.equal(h.controller.getState().model?.name, 'Pro', 'the label follows the main-window switch')
  h.controller.dispose()
})

for (const mode of ['new', 'stopped'] as const) {
  test(`${mode} draft model changes keep compatible efforts and clear incompatible ones without losing text`, async () => {
    const initial = mode === 'new' ? null : binding('A')
    if (initial) initial.runtime.status = 'stopped'
    const h = harness(initial)
    h.controller.start()
    try {
      await flush()
      if (mode === 'new') h.controller.setWorkspace('workspace-A')
      typeDraft(h.controller, 'keep this task')
      await h.controller.setThinkingChoice('max')
      await h.controller.setModelChoice(model('provider', 'wide', ['low', 'max']))
      assert.equal(h.controller.getState().preparedThinkingLevel, 'max')
      await h.controller.setModelChoice(model('provider', 'narrow', ['low']))
      assert.equal(h.controller.getState().preparedThinkingLevel, null)
      assert.equal(h.controller.getState().draft, 'keep this task')
      await h.controller.submit()
      assert.deepEqual(h.submissions[0].model, { provider: 'provider', modelId: 'narrow' })
      assert.equal(h.submissions[0].thinkingLevel, undefined)
    } finally {
      h.controller.dispose()
    }
  })
}

test('controller stages attachments, composes prompt with text files inlined and images sent as blocks', async () => {
  const h = harness(binding('A'))
  h.controller.start()
  try {
    await flush()
    h.controller.saveDraft({ text: 'Check these', attachments: [
      { kind: 'text', name: 'config.json', path: 'config.json', content: '{"key":"value"}' },
      { kind: 'image', name: 'screenshot.png', path: 'screenshot.png', image: { type: 'image', mimeType: 'image/png', data: 'BASE64IMG' } },
    ] })
    assert.equal(h.controller.getState().attachments.length, 2)
    await h.controller.submit()
    assert.equal(h.submissions.length, 1)
    assert.ok(h.submissions[0].text.includes('Check these'))
    assert.ok(h.submissions[0].text.includes('config.json'))
    assert.ok(h.submissions[0].text.includes('{"key":"value"}'))
    assert.deepEqual(h.submissions[0].images, [{ type: 'image', mimeType: 'image/png', data: 'BASE64IMG' }])
    assert.equal(h.controller.getState().draft, '')
    assert.equal(h.controller.getState().attachments.length, 0)
  } finally {
    h.controller.dispose()
  }
})

test('a pending model switch cannot lock the next session or apply its result there', async () => {
  const h = harness()
  const pending = deferred<PiResponseEvent | null>()
  h.api.setRuntimeModel = () => pending.promise
  h.controller.start()
  try {
    await flush()
    const changing = h.controller.setModelChoice(model('provider', 'chosen'))
    await h.controller.select({ runtimeId: 'B' })
    pending.resolve({ type: 'response', command: 'set_model', success: true })
    await changing
    assert.equal(h.controller.getState().switching, false)
    assert.equal(h.controller.getState().preparedModel, null)
    assert.equal(await h.controller.setThinkingChoice('high'), true)
    assert.equal(h.thinkingCalls[0].version, h.controller.getState().binding?.version)
  } finally {
    h.controller.dispose()
  }
})

test('send acknowledgement removes only the attachments captured by that send', async () => {
  const h = harness()
  const pending = deferred<PiResponseEvent | null>()
  h.api.submitText = () => pending.promise
  h.controller.start()
  try {
    await flush()
    h.controller.saveDraft({ text: 'send these files', attachments: [{ kind: 'text', name: 'first.txt', path: 'first.txt', content: 'first' }] })
    const sending = h.controller.submit()
    h.controller.saveDraft({ ...h.controller.readDraft(), attachments: [...h.controller.readDraft().attachments, { kind: 'text', name: 'next.txt', path: 'next.txt', content: 'next' }] })
    pending.resolve({ type: 'response', id: 'prompt-1', command: 'prompt', success: true })
    await sending
    assert.equal(h.controller.getState().draft, '')
    assert.deepEqual(h.controller.getState().attachments.map((item) => item.name), ['next.txt'])
    h.event({
      type: 'prompt_result', id: 'prompt-1', agentInvoked: false,
      status: 'error', error: { message: 'The request was not accepted' },
    })
    assert.equal(h.controller.getState().draft, 'send these files')
    assert.deepEqual(h.controller.getState().attachments.map((item) => item.name), ['first.txt', 'next.txt'])
  } finally {
    h.controller.dispose()
  }
})

test('a replacement attachment with the same path survives an earlier send', async () => {
  const h = harness()
  const pending = deferred<PiResponseEvent | null>()
  h.api.submitText = () => pending.promise
  h.controller.start()
  try {
    await flush()
    h.controller.saveDraft({ text: 'original', attachments: [{ kind: 'text', name: 'file.txt', path: 'file.txt', content: 'old' }] })
    const sending = h.controller.submit()
    h.controller.saveDraft({ text: 'original', attachments: [{ kind: 'text', name: 'file.txt', path: 'file.txt', content: 'new' }] })
    pending.resolve({ type: 'response', command: 'prompt', success: true })
    await sending
    assert.deepEqual(h.controller.getState().attachments, [
      { kind: 'text', name: 'file.txt', path: 'file.txt', content: 'new' },
    ])
  } finally {
    h.controller.dispose()
  }
})

test('stream activity cannot hide the confirmed model and thinking level from a snapshot', async () => {
  const h = harness()
  h.controller.start()
  try {
    await flush()
    const pending = deferred<QuickChatSnapshot>()
    h.api.getSnapshot = () => pending.promise
    const loading = h.controller.reloadSnapshot()
    h.event({ type: 'agent_start' })
    h.event({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: 'Live answer', offset: 0 },
    })
    pending.resolve(snapshot(binding('A'), {
      model: model('provider', 'actual-model'), thinkingLevel: 'max', permissionMode: 'ask-edits',
    }))
    await loading
    assert.equal(h.controller.getState().model?.id, 'actual-model')
    assert.equal(h.controller.getState().thinkingLevel, 'max')
    assert.equal(h.controller.getState().permissionMode, 'ask-edits')
    assert.equal(h.controller.getState().busy, true)
    assert.equal(h.controller.getState().content, 'Live answer')
  } finally {
    h.controller.dispose()
  }
})

test('a stale draft owner is ignored and visible/history/notify updates stay scoped', async () => {
  const h = harness(null)
  h.context.defaultWorkspaceId = null
  h.controller.start()
  await flush()
  typeDraft(h.controller, 'current draft')
  const staleKey = h.controller.getScopeKey()
  h.controller.setWorkspace('workspace-B')
  const freshKey = h.controller.getScopeKey()
  assert.equal(staleKey, 'new:')
  assert.equal(freshKey, 'new:workspace-B')
  h.controller.saveDraft({ text: 'stale write', attachments: [] }, staleKey)
  assert.equal(h.controller.getState().draft, 'current draft', 'an obsolete owner cannot clobber the live draft')
  h.controller.saveDraft({ text: 'fresh write', attachments: [] })
  assert.equal(h.controller.getState().draft, 'fresh write')
  h.controller.recordPrompt('prompt one')
  h.controller.setWorkspace('workspace-A')
  assert.deepEqual(h.controller.getState().history, [], 'history stays per draft scope')
  h.controller.recordPrompt('prompt two')
  assert.deepEqual(h.controller.getState().history, ['prompt two'])
  h.controller.setWorkspace('workspace-B')
  assert.deepEqual(h.controller.getState().history, ['prompt one'], 'B retains the prompt recorded in B')
  h.controller.setNoProject()
  assert.deepEqual(h.controller.getState().history, [], 'the unassigned scope has not recorded any prompt')
  h.controller.recordPrompt('unassigned prompt')
  h.controller.setWorkspace('workspace-A')
  assert.deepEqual(h.controller.getState().history, ['prompt two'], 'A keeps its own recall history')
  h.controller.setNoProject()
  assert.deepEqual(h.controller.getState().history, ['unassigned prompt'], 'the unassigned scope keeps its own history')
  const notify: PiExtensionUiRequest = { type: 'extension_ui_request', method: 'notify', id: 'notify-1', message: 'done' }
  h.emit({ type: 'visibility', visible: false })
  assert.equal(h.controller.getState().visible, false)
  h.controller.setWorkspace('workspace-B')
  h.event(notify, binding('B', 2))
  assert.equal(h.controller.getState().notify, null, 'another runtime notify never lands here')
  await h.controller.select({ runtimeId: 'A' })
  h.event(notify)
  assert.equal(h.controller.getState().notify, notify)
  assert.equal(h.controller.getState().request, null, 'a notify never becomes blocking ownership')
  h.controller.dismissNotify()
  assert.equal(h.controller.getState().notify, null)
  h.emit({ type: 'visibility', visible: true })
  assert.equal(h.controller.getState().visible, true)
  h.controller.dispose()
})

test('a provider error shows once as a notice, as in the main chat, and keeps its place on reload', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  const failed = { id: 'a1', role: 'assistant', stopReason: 'error', errorMessage: '403 subscription required', content: [], timestamp: 1730000000000 }
  h.event({ type: 'message_start', message: message('first', 'u1', 'user') })
  h.event({ type: 'message_end', message: failed })
  h.event({ type: 'turn_end', message: failed, toolResults: [] })
  const notices = (): string[] => h.controller.getState().messages.filter((item) => item.role === 'system').map((item) => item.content)
  assert.deepEqual(notices(), [t('store.messages.error', { detail: '403 subscription required' })], 'turn_end adds no second copy')
  h.api.getSnapshot = async () => snapshot(binding('A'), { messages: [message('first', 'u1', 'user'), failed, message('second', 'u2', 'user'), message('answer', 'a2')] })
  await h.controller.retry()
  const ids = h.controller.getState().messages.map((item) => item.role === 'system' ? 'notice' : item.content)
  assert.equal(ids.filter((id) => id === 'notice').length, 1)
  assert.ok(ids.indexOf('notice') < ids.indexOf('second'), 'the notice stays before the later turn')
  assert.equal(h.controller.getState().error, null)
  h.controller.dispose()
})

test('compaction and retry notices land in the transcript instead of the status line', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  h.event({ type: 'compaction_start', reason: 'threshold' })
  h.event({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 0, errorMessage: 'overloaded' })
  assert.equal(h.controller.getState().status, '')
  assert.deepEqual(h.controller.getState().messages.map((item) => item.content), [
    t('store.messages.compactingContext', { reason: 'threshold' }),
    t('store.messages.retrying', { attempt: 1, maxAttempts: 3, detail: 'overloaded' }),
  ])
  h.event({ type: 'agent_start' })
  h.event({ type: 'auto_retry_end', success: false, attempt: 3, finalError: 'overloaded' })
  assert.equal(h.controller.getState().busy, false)
  h.controller.dispose()
})

test('a notice toast survives a restart of the same runtime and clears on a session switch', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  const notify: PiExtensionUiRequest = { type: 'extension_ui_request', method: 'notify', id: 'notify-1', message: 'extension loaded', notifyType: 'warning' }
  h.event(notify)
  h.emit({ type: 'binding', binding: { ...binding('A', 2), runtime: { ...binding('A').runtime, status: 'starting' } } })
  assert.equal(h.controller.getState().notify, notify, 'a process restart does not cut the toast short')
  const dismiss = h.controller.dismissNotify
  dismiss()
  assert.equal(h.controller.getState().notify, null, 'the dismiss handler works detached, so it can keep one identity')
  h.event(notify, binding('A', 2))
  await h.controller.select({ runtimeId: 'B' })
  assert.equal(h.controller.getState().notify, null, 'another session never shows the old toast')
  h.controller.dispose()
})

test('a restart of the same runtime keeps the transcript until the new snapshot arrives', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  h.event({ type: 'message_start', message: message('earlier question', 'u1', 'user') })
  assert.deepEqual(h.controller.getState().messages.map((item) => item.content), ['earlier question'])
  const reloaded = deferred<QuickChatSnapshot | null>()
  h.api.getSnapshot = () => reloaded.promise
  const restarted = { ...binding('A', 2), runtime: { ...binding('A').runtime, status: 'starting' as const } }
  h.emit({ type: 'binding', binding: restarted })
  await flush()
  assert.deepEqual(h.controller.getState().messages.map((item) => item.content), ['earlier question'], 'no blank transcript while the engine starts')
  reloaded.resolve(snapshot(restarted, { messages: [message('earlier question', 'u1', 'user'), message('engine answer', 'a1')] }))
  await flush()
  assert.deepEqual(h.controller.getState().messages.map((item) => item.content), ['earlier question', 'engine answer'], 'the snapshot replaces the kept copy without a duplicate')
  h.controller.dispose()
})

test('a snapshot overtaken by a binding change answers null and changes nothing', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  h.event({ type: 'message_start', message: message('kept', 'u1', 'user') })
  h.api.getSnapshot = async () => null
  await h.controller.retry()
  assert.equal(h.controller.getState().error, null)
  assert.deepEqual(h.controller.getState().messages.map((item) => item.content), ['kept'])
  h.controller.dispose()
})

test('a theme edit in main reaches the open popup without a context reload', async () => {
  const h = harness()
  h.controller.start()
  await flush()
  let contextReads = 0
  const getContext = h.api.getContext
  h.api.getContext = () => { contextReads++; return getContext() }
  const edited: UserThemeRecord = {
    id: 'mine',
    file: {
      $schema: THEME_SCHEMA_V1, name: 'Mine', kind: 'dark',
      seeds: { app: '#101010', surface: '#202020', text: '#eeeeee', accent: '#ff6600', success: '#33cc66', warning: '#ffcc00', error: '#ff4444' },
    },
  }
  h.emit({ type: 'themes', themes: [edited] })
  assert.deepEqual(h.controller.getState().context?.themes, [edited])
  assert.equal(contextReads, 0)
  h.controller.dispose()
})
