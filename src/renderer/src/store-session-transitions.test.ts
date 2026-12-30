import { test, before, beforeEach, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import type {
  AppSettings,
  PermissionMode,
  PermissionRule,
  PiExtensionUiRequest,
  PiRpcEvent,
  SessionDeleteResult,
  SessionListItem,
  SessionRuntimeInfo,
  SessionState,
  Workspace,
} from '../../shared/ipc-contracts'
import type { PreviewTarget } from './store'
import { projectTabs } from './utils/tab-navigation'
import { t } from '../../shared/i18n'
import { chatDraftKey } from './utils/ssh-chat-draft'

/** Put a Map-backed localStorage on the window stub for one test. */
function draftStorageRows(ctx: TestContext, seed: Iterable<[string, string]>): Map<string, string> {
  const rows = new Map(seed)
  const storage = {
    getItem: (k: string) => rows.get(k) ?? null,
    setItem: (k: string, v: string) => rows.set(k, v),
    removeItem: (k: string) => rows.delete(k),
    key: (index: number) => [...rows.keys()][index] ?? null,
    get length() { return rows.size },
  }
  const win = (globalThis as unknown as { window: Record<string, unknown> }).window
  win.localStorage = storage
  ctx.after(() => { delete win.localStorage })
  return rows
}

// Each recorded call is appended to `calls`, so tests can assert both that a
// session change reached Pi and that nothing reached Pi when it was declined.
const calls: string[] = []
let switchResult: { success?: boolean; error?: string } | SessionRuntimeInfo | null = { success: true }
// What the stubbed session.activateRuntime resolves; an error message makes it
// reject, mirroring main's refusal of a stale/foreign target.
let activateRuntimeResult: SessionRuntimeInfo | null = null
let activateRuntimeError: string | null = null
// Non-null makes the stubbed workspace.setActive reject, simulating a switch
// that never commits on the main side.
let setActiveFailure: string | null = null
// Non-null makes the stubbed ui.getPendingPrompts reject, simulating a boot
// recovery that cannot reach main.
let pendingPromptsFailure: string | null = null
let pendingPromptsSnapshot: Record<string, number> = {}
// Non-null makes the stubbed workspace.getActivity reject; the activity
// snapshot is cosmetic and must never block prompt recovery.
let workspaceActivityFailure: string | null = null
let workspaceActivitySnapshot: Record<string, { state: 'working' | 'needs-approval' | 'completed' | 'failed'; since: number }> = {}
let activeWorkspaceResult: Workspace | null = null
let permissionModeRestartedRuntimeIds: string[] = []
// Non-null holds the stubbed pi.restart until the test opens the gate.
let restartGate: Promise<void> | null = null
let workspaceListResult: Workspace[] = []
// Results the stubbed files.search returns; the hook runs while the "IPC" is
// in flight so tests can interleave state changes with the await.
let fileSearchResults: Array<{
  name: string
  path: string
  relativePath: string
  matchType: string
}> = []
let fileSearchHook: (() => void) | null = null
// What the stubbed system.pathKind reports for every path.
const FOLDER_PATH_KIND = { exists: true, isDirectory: true }
let pathKindResult = FOLDER_PATH_KIND
// What the stubbed session.getState returns as data (null = no state).
let sessionStateResult: SessionState | null = null
// What the stubbed session.delete reports. `replacementSessionPath` mirrors
// the runtime main promoted while closing the deleted session's tab.
let sessionDeleteResult: SessionDeleteResult = { ok: true, method: 'trash', replacementSessionPath: null }
// The fork candidates the stubbed session.getForkMessages lists.
let forkMessagesResult: Array<{ entryId: string; text: string }> = []
// What the stubbed session.fork and session.clone report; an Error makes the call throw.
const SESSION_COMMAND_OK = { success: true }
let forkResult: { success: boolean; error?: string } | Error = SESSION_COMMAND_OK
let cloneResult: { success: boolean; error?: string } | Error = SESSION_COMMAND_OK

// Only sessionFile is read by the code under test; the cast keeps this
// fixture from churning as SessionState grows fields.
function sessionStateWith(sessionFile: string): SessionState {
  return { sessionFile } as unknown as SessionState
}

const SESSION_PATH = '/tmp/session-b.jsonl'
// The sibling session main promotes when the active one is deleted or closed.
const REPLACEMENT_SESSION_PATH = '/tmp/session-sibling.jsonl'
const FORK_ENTRY_ID = 'entry-7'

const WORKSPACE_ID = 'ws-2'

const WORKSPACE_ONE: Workspace = {
  id: 'ws-1',
  name: 'one',
  path: '/tmp/one',
  createdAt: 0,
  lastActiveAt: 0,
  color: '#000',
}

const WORKSPACE_TWO: Workspace = {
  id: WORKSPACE_ID,
  name: 'two',
  path: '/tmp/two',
  createdAt: 0,
  lastActiveAt: 0,
  color: '#000',
}

const EXTENSION_DIALOG: PiExtensionUiRequest = {
  type: 'extension_ui_request',
  id: 'req-dialog',
  method: 'confirm',
  title: 'Allow write?',
}

const EXTENSION_NOTIFY: PiExtensionUiRequest = {
  type: 'extension_ui_request',
  id: 'req-notify',
  method: 'notify',
  message: 'build finished',
}

const piDesktopStub = {
  workspace: {
    setActive: async (id: string) => {
      if (setActiveFailure) throw new Error(setActiveFailure)
      calls.push(`setActiveWorkspace:${id}`)
      const hit = workspaceListResult.find((w) => w.id === id)
      if (hit) activeWorkspaceResult = hit
      return hit ?? { id, name: 'other', path: '/tmp/other', createdAt: 0, lastActiveAt: 0, color: '#000' }
    },
    list: async () => workspaceListResult,
    getActive: async () => activeWorkspaceResult,
    getActivity: async () => {
      if (workspaceActivityFailure) throw new Error(workspaceActivityFailure)
      return workspaceActivitySnapshot
    },
    create: async (name: string, path: string) => {
      calls.push(`createWorkspace:${name}:${path}`)
      // Mirror main: existing path activates that workspace.
      const existing = workspaceListResult.find((w) => w.path === path)
      if (existing) {
        activeWorkspaceResult = existing
        return existing
      }
      // Tests that pre-set getActive for create→activate without a prior list.
      if (activeWorkspaceResult && activeWorkspaceResult.path === path) {
        return activeWorkspaceResult
      }
      const created = {
        id: `ws-new-${name}`,
        name,
        path,
        createdAt: 0,
        lastActiveAt: 0,
        color: '#000',
      }
      workspaceListResult = [...workspaceListResult, created]
      // First workspace becomes active; otherwise leave active alone.
      if (!activeWorkspaceResult) activeWorkspaceResult = created
      return created
    },
    remove: async (id: string) => {
      calls.push(`removeWorkspace:${id}`)
      return {}
    },
    changePath: async (id: string, path: string) => {
      calls.push(`changePath:${id}:${path}`)
    },
  },
  system: {
    pathKind: async (filePath: string) => {
      calls.push(`pathKind:${filePath}`)
      return pathKindResult
    },
  },
  files: {
    search: async (query: string) => {
      calls.push(`filesSearch:${query}`)
      fileSearchHook?.()
      return fileSearchResults
    },
  },
  pi: {
    start: async () => {
      calls.push('pi.start')
      return { status: 'running' as const, pid: 1, error: null }
    },
    restart: async () => {
      calls.push('pi.restart')
      if (restartGate) await restartGate
      return { status: 'running' as const, pid: 1, error: null }
    },
    applyPermissionMode: async () => {
      calls.push('pi.applyPermissionMode')
      return permissionModeRestartedRuntimeIds
    },
    getStatus: async () => {
      calls.push('pi.getStatus')
      return { status: 'running' as const, pid: 2, error: null }
    },
  },
  ui: {
    respondSelect: (id: string, _value: string) => {
      calls.push(`respondSelect:${id}`)
    },
    respondConfirm: (id: string, _confirmed: boolean) => {
      calls.push(`respondConfirm:${id}`)
    },
    respondInput: (id: string, _value: string) => {
      calls.push(`respondInput:${id}`)
    },
    respondEditor: (id: string, _value: string) => {
      calls.push(`respondEditor:${id}`)
    },
    respondCancel: (id: string) => {
      calls.push(`respondCancel:${id}`)
    },
    flushPendingPrompts: async (workspaceId: string) => {
      calls.push(`flushPendingPrompts:${workspaceId}`)
    },
    getPendingPrompts: async () => {
      if (pendingPromptsFailure) throw new Error(pendingPromptsFailure)
      return pendingPromptsSnapshot
    },
    setEditorDirty: (dirty: boolean, fileName: string | null) => {
      calls.push(`editorDirtyMirror:${dirty}:${fileName ?? ''}`)
    },
  },
  model: {
    set: async (_provider: string, _modelId: string) => ({ type: 'response', command: 'set_model', success: true }),
  },
  settings: {
    // only permissionMode is read; the cast keeps the stub stable as AppSettings grows
    save: async (patch: Partial<AppSettings>) => {
      calls.push(`saveSettings:${patch.permissionMode}`)
      return patch as AppSettings
    },
  },
  commands: {
    abort: async () => {
      calls.push('abort')
      return null
    },
    prompt: async (message: string) => {
      calls.push(`prompt:${message}`)
      return null
    },
  },
  session: {
    switch: async (path: string) => {
      calls.push(`switch:${path}`)
      return switchResult
    },
    createNew: async () => {
      calls.push('createNew')
      return { success: true }
    },
    closeRuntime: async (runtimeId: string) => {
      calls.push(`closeRuntime:${runtimeId}`)
      return { runtimeId, workspaceId: WORKSPACE_ONE.id, sessionPath: SESSION_PATH, empty: false, deleted: false }
    },
    activateRuntime: async (workspaceId: string, runtimeId: string) => {
      calls.push(`activateRuntime:${workspaceId}:${runtimeId}`)
      if (activateRuntimeError) throw new Error(activateRuntimeError)
      return activateRuntimeResult
    },
    delete: async (path: string) => {
      calls.push(`deleteSession:${path}`)
      return sessionDeleteResult
    },
    fork: async (entryId: string) => {
      calls.push(`fork:${entryId}`)
      if (forkResult instanceof Error) throw forkResult
      return forkResult
    },
    getForkMessages: async () => forkMessagesResult,
    setName: async (name: string) => {
      calls.push(`setName:${name}`)
      return { success: true }
    },
    clone: async () => {
      calls.push('clone')
      if (cloneResult instanceof Error) throw cloneResult
      return cloneResult
    },
    getMessages: async () => {
      calls.push('getMessages')
      return { success: true, data: { messages: [] } }
    },
    getState: async () => ({ success: true, data: sessionStateResult }),
    getStats: async () => ({ success: true, data: null }),
    list: async () => [],
    resumeTarget: async () => null,
  },
}

type AppStore = typeof import('./store')['useAppStore']
let useAppStore: AppStore
let countPromptsWaitingElsewhere: typeof import('./store')['countPromptsWaitingElsewhere']
let formatPromptsWaiting: typeof import('./store')['formatPromptsWaiting']
let sidePanelHidesPreview: typeof import('./store')['sidePanelHidesPreview']
let openFileFromChat: typeof import('./components/chat-file-link')['openFileFromChat']
let DIALOG_OVERLAY_Z_INDEX: number
let NOTIFY_TOAST_Z_INDEX: number
let NOTIFY_TOAST_POSITION_CLASS: string

// The store reaches for `window.piDesktop` inside its actions, so the bridge has
// to exist before the module body runs — hence the deferred import.
before(async () => {
  ;(globalThis as unknown as { window: unknown }).window = { piDesktop: piDesktopStub }
  ;({ useAppStore, countPromptsWaitingElsewhere, formatPromptsWaiting, sidePanelHidesPreview } = await import('./store'))
  ;({ openFileFromChat } = await import('./components/chat-file-link'))
  ;({ DIALOG_OVERLAY_Z_INDEX, NOTIFY_TOAST_Z_INDEX, NOTIFY_TOAST_POSITION_CLASS } = await import('./components/extension-ui-dialog'))
})

// A turn in flight: streaming flag set, partial buffers filled, and a queue
// update already applied — exactly the state a session change has to tear down.
function enterStreamingState(): void {
  useAppStore.setState({
    isStreaming: true,
    streamingContent: 'partial answer',
    streamingThinking: 'partial thinking',
    streamingToolCalls: new Map([
      ['call-1', { name: 'read', args: '{}', isExecuting: true }],
    ]),
    pendingSteering: ['steer me'],
    pendingFollowUp: ['follow up'],
    messages: [{ id: 'm1', role: 'user', content: 'hello', timestamp: 0 }],
    promptHistory: ['hello'],
  })
}

// Answers confirmation dialogs the store raises, in order. Polling keeps the
// action under test awaiting a real promise, as it does against the rendered
// dialog; a single poller answers each dialog as it appears. Arming cancels
// any previous poller — a stray from a test whose dialogs never appeared must
// not answer a later test's dialog with the wrong value.
let answerPoll: ReturnType<typeof setInterval> | null = null

function answerConfirms(values: Array<boolean | 'alternative'>): void {
  if (answerPoll !== null) clearInterval(answerPoll)
  let next = 0
  const poll = setInterval(() => {
    if (next >= values.length) {
      clearInterval(poll)
      return
    }
    if (useAppStore.getState().confirmRequest) {
      useAppStore.getState().resolveConfirm(values[next])
      next++
    }
  }, 0)
  answerPoll = poll
  // Never leave the timer running if the dialogs are not raised at all.
  setTimeout(() => clearInterval(poll), 100)
}

function answerConfirm(confirmed: boolean | 'alternative'): void {
  answerConfirms([confirmed])
}

beforeEach(() => {
  if (answerPoll !== null) {
    clearInterval(answerPoll)
    answerPoll = null
  }
  switchResult = { success: true }
  activateRuntimeResult = null
  permissionModeRestartedRuntimeIds = []
  restartGate = null
  activateRuntimeError = null
  setActiveFailure = null
  pendingPromptsSnapshot = {}
  workspaceActivityFailure = null
  workspaceActivitySnapshot = {}
  activeWorkspaceResult = null
  workspaceListResult = []
  fileSearchResults = []
  fileSearchHook = null
  pathKindResult = FOLDER_PATH_KIND
  sessionStateResult = null
  sessionDeleteResult = { ok: true, method: 'trash', replacementSessionPath: null }
  forkMessagesResult = []
  forkResult = SESSION_COMMAND_OK
  cloneResult = SESSION_COMMAND_OK
  useAppStore.setState({
    isStreaming: false,
    streamingContent: '',
    streamingThinking: '',
    streamingToolCalls: new Map(),
    pendingSteering: [],
    pendingFollowUp: [],
    messages: [],
    promptHistory: [],
    sessionState: null,
    confirmRequest: null,
    extensionUiRequest: null,
    extensionNotify: null,
    pendingPromptCounts: {},
    workspaceActivity: {},
    reattachedMidTurn: false,
    sessionLoading: false,
    sessionRuntimes: {},
    activeSessionRuntimeId: null,
    activeWorkspace: null,
    workspaces: [],
    piStatus: 'stopped',
    currentView: 'home',
    previewTarget: null,
    chatSidePanel: null,
    editorDirty: false,
    permissionRulesDrafts: { global: null, workspace: null },
    hiddenProjectTabIds: [],
    piEngine: 'pi',
    pendingChatSearchJump: null,
  })
  // AFTER the state reset: the editor-dirty mirror subscription fires on the
  // reset itself when the previous test left the flag set, and that push
  // belongs to cleanup, not to the test about to run.
  calls.length = 0
})

test('a ready new runtime hydrates while the empty session is still loading', async () => {
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE],
    activeSessionRuntimeId: 'rt-new',
    sessionLoading: true,
    sessionState: null,
    messages: [],
  })

  const runtime: SessionRuntimeInfo = {
    runtimeId: 'rt-new',
    workspaceId: WORKSPACE_ONE.id,
    sessionPath: SESSION_PATH,
    sessionId: 'session-new',
    status: 'running',
    pid: 123,
    error: null,
    activity: null,
    active: true,
  }
  useAppStore.getState().handleSessionRuntime(runtime)
  await new Promise<void>((resolve) => setImmediate(resolve))

  assert.equal(calls.includes('getMessages'), true)
  assert.equal(useAppStore.getState().sessionLoading, false)
})

test('an active runtime error ends the session loading state', () => {
  useAppStore.setState({
    activeSessionRuntimeId: 'rt-failed',
    sessionLoading: true,
  })

  useAppStore.getState().handleSessionRuntime({
    runtimeId: 'rt-failed',
    workspaceId: WORKSPACE_ONE.id,
    sessionPath: null,
    sessionId: null,
    status: 'error',
    pid: null,
    error: 'Pi failed to start',
    activity: 'failed',
    active: true,
  })

  assert.equal(useAppStore.getState().sessionLoading, false)
  assert.equal(useAppStore.getState().piError, 'Pi failed to start')
})

test('closed runtime events remove session tabs from renderer state', () => {
  useAppStore.setState({
    sessionRuntimes: {
      'rt-closed': {
        runtimeId: 'rt-closed',
        workspaceId: WORKSPACE_ONE.id,
        sessionPath: SESSION_PATH,
        sessionId: 'closed-session',
        status: 'stopped',
        pid: null,
        error: null,
        activity: null,
        active: true,
      },
    },
    activeSessionRuntimeId: 'rt-closed',
  })

  useAppStore.getState().handleSessionRuntime({
    runtimeId: 'rt-closed',
    workspaceId: WORKSPACE_ONE.id,
    sessionPath: SESSION_PATH,
    sessionId: 'closed-session',
    status: 'stopped',
    pid: null,
    error: null,
    activity: null,
    active: false,
    closed: true,
  })

  assert.equal(useAppStore.getState().sessionRuntimes['rt-closed'], undefined)
  assert.equal(useAppStore.getState().activeSessionRuntimeId, null)
})

test('clearMessages resets every per-turn streaming field', () => {
  enterStreamingState()

  useAppStore.getState().clearMessages()

  const state = useAppStore.getState()
  assert.equal(state.isStreaming, false, 'isStreaming must not survive a chat reset')
  assert.equal(state.streamingContent, '')
  assert.equal(state.streamingThinking, '')
  assert.equal(state.streamingToolCalls.size, 0)
  assert.deepEqual(state.pendingSteering, [])
  assert.deepEqual(state.pendingFollowUp, [])
  assert.deepEqual(state.messages, [])
  assert.deepEqual(state.promptHistory, [])
})

test('confirmSessionChange passes straight through when no turn is streaming', async () => {
  const proceed = await useAppStore.getState().confirmSessionChange('switch')

  assert.equal(proceed, true)
  assert.equal(useAppStore.getState().confirmRequest, null, 'an idle Pi must not raise a dialog')
})

test('confirmSessionChange labels the dialog for the action being confirmed', async () => {
  enterStreamingState()

  const pending = useAppStore.getState().confirmSessionChange('fork')
  const request = useAppStore.getState().confirmRequest
  assert.ok(request, 'a streaming turn must raise the dialog')
  assert.equal(request.confirmLabel, 'Fork anyway')
  assert.equal(request.cancelLabel, 'Keep working')
  assert.match(request.message, /Forking this session/)
  assert.equal(request.danger, true, 'discarding a running turn must not be the default action')

  useAppStore.getState().resolveConfirm(false)
  assert.equal(await pending, false)
})

test('switching sessions does not warn or stop the previous process', async () => {
  enterStreamingState()

  await useAppStore.getState().switchSession(SESSION_PATH)

  const state = useAppStore.getState()
  assert.equal(calls.includes(`switch:${SESSION_PATH}`), true)
  assert.equal(state.isStreaming, false, 'the newly selected session starts with a clean local stream')
  assert.equal(state.streamingContent, '')
  assert.deepEqual(state.pendingSteering, [])
})

test('switching sessions clears the local streaming state', async () => {
  enterStreamingState()
  await useAppStore.getState().switchSession(SESSION_PATH)

  const state = useAppStore.getState()
  assert.equal(calls[0], `switch:${SESSION_PATH}`)
  assert.equal(state.isStreaming, false, 'the abandoned turn must not leave a stuck spinner')
  assert.equal(state.streamingContent, '')
  assert.deepEqual(state.pendingSteering, [], 'the old queue counters must not carry over')
})

test('selecting a model requests composer focus after the model is applied', async () => {
  // The picker lives in the chat composer (a focus request outside chat is
  // dropped) and applies the model to a running runtime.
  useAppStore.setState({ currentView: 'chat', piStatus: 'running', composerFocusRequested: false })
  await useAppStore.getState().setModel('provider', 'model')
  assert.equal(useAppStore.getState().composerFocusRequested, true)
})

test('a failed model selection does not request composer focus', async () => {
  const original = piDesktopStub.model.set
  piDesktopStub.model.set = async () => { throw new Error('Model unavailable') }
  // The picker lives in the chat composer (a focus request outside chat is
  // dropped) and applies the model to a running runtime.
  useAppStore.setState({ currentView: 'chat', piStatus: 'running', composerFocusRequested: false })
  try {
    await useAppStore.getState().setModel('provider', 'model')
    assert.equal(useAppStore.getState().composerFocusRequested, false)
  } finally {
    piDesktopStub.model.set = original
  }
})

test('switchSession requests composer focus without warning when Pi is idle', async () => {
  useAppStore.setState({ composerFocusRequested: false })
  await useAppStore.getState().switchSession(SESSION_PATH)

  assert.equal(useAppStore.getState().composerFocusRequested, true)
  assert.equal(useAppStore.getState().confirmRequest, null)
  assert.equal(calls[0], `switch:${SESSION_PATH}`)
})

test('switchSession clears streaming state even when Pi refuses the switch', async () => {
  enterStreamingState()
  answerConfirm(true)
  switchResult = { success: false, error: 'Pi not running. Start Pi first.' }
  useAppStore.setState({ composerFocusRequested: false })

  await useAppStore.getState().switchSession(SESSION_PATH)

  const state = useAppStore.getState()
  assert.equal(state.composerFocusRequested, false, 'a refused switch must not request focus')
  assert.equal(state.isStreaming, false, 'a refused switch must still leave the composer usable')
  assert.equal(calls.includes('getMessages'), false, 'a refused switch must not reload history')
  assert.equal(
    state.messages.some((m) => m.role === 'system' && m.content.includes('Pi not running')),
    true,
    'the refusal reason must be shown to the user'
  )
})

test('createNewSession starts an independent runtime without warning', async () => {
  enterStreamingState()

  await useAppStore.getState().createNewSession()

  assert.equal(calls.includes('createNew'), true)
  assert.equal(useAppStore.getState().isStreaming, false)
})

test('createNewSession opens the new conversation in Chat and requests composer focus', async () => {
  activeWorkspaceResult = WORKSPACE_ONE
  workspaceListResult = [WORKSPACE_ONE]
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE],
    currentView: 'sessions',
    composerFocusRequested: false,
  })

  await useAppStore.getState().createNewSession()

  const state = useAppStore.getState()
  assert.equal(calls.includes('createNew'), true)
  assert.equal(state.currentView, 'chat')
  assert.equal(state.sessionLoading, false, 'an empty new session should render immediately')
  assert.equal(state.composerFocusRequested, true)
})

// ─── Exact runtime activation (secondary view "Open in Main" on a file-less tab) ──

function filelessRuntime(runtimeId: string, workspace: Workspace): SessionRuntimeInfo {
  return {
    runtimeId,
    workspaceId: workspace.id,
    sessionPath: null,
    sessionId: null,
    status: 'running',
    pid: 123,
    error: null,
    activity: null,
    active: true,
  }
}

// Controlled main-side IPC retains the dialog until the selected runtime is
// ready to replay it; the store must expose an actionable request after opening.
function approvalHandoff(t: TestContext, beforeResolution?: (runtimeId: string) => Promise<void>) {
  const responses: Array<{ id: string; response: Record<string, unknown> }> = []
  let activeRuntimeId = 'rt-other'
  t.mock.method(piDesktopStub.session, 'activateRuntime', async (workspaceId: string, runtimeId: string) => {
    assert.equal(workspaceId, WORKSPACE_ONE.id)
    assert.ok(runtimeId === 'rt-target' || runtimeId === 'rt-other')
    if (activateRuntimeError) throw new Error(activateRuntimeError)
    activeRuntimeId = runtimeId
    await beforeResolution?.(runtimeId)
    return {
      ...filelessRuntime(runtimeId, WORKSPACE_ONE),
      activity: runtimeId === 'rt-target' ? 'needs-approval' as const : null,
    }
  })
  t.mock.method(piDesktopStub.ui, 'flushPendingPrompts', async (workspaceId: string) => {
    if (workspaceId === WORKSPACE_ONE.id && activeRuntimeId === 'rt-target') {
      useAppStore.getState().handlePiEvent(EXTENSION_DIALOG)
    }
  })
  t.mock.method(piDesktopStub.ui, 'respondConfirm', (id: string, confirmed: boolean) => {
    responses.push({ id, response: { confirmed } })
  })
  activeWorkspaceResult = WORKSPACE_ONE
  workspaceListResult = [WORKSPACE_ONE]
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE],
    activeSessionRuntimeId: 'rt-other',
  })
  return { responses }
}

test('opening a file-less approval runtime in main displays an actionable request', async (t) => {
  const h = approvalHandoff(t)

  assert.equal(await useAppStore.getState().activateRuntime(WORKSPACE_ONE.id, 'rt-target'), true)

  assert.equal(useAppStore.getState().activeSessionRuntimeId, 'rt-target')
  assert.deepEqual(useAppStore.getState().extensionUiRequest, EXTENSION_DIALOG)
  useAppStore.getState().respondExtensionUi(EXTENSION_DIALOG.id, { confirmed: true })
  assert.deepEqual(h.responses, [{ id: EXTENSION_DIALOG.id, response: { confirmed: true } }])
  assert.equal(useAppStore.getState().extensionUiRequest, null)
})

for (const reason of ['dirty editor', 'streaming turn'] as const) {
  test(`a file-less approval is not displayed when main declines to leave its ${reason}`, async (t) => {
    const h = approvalHandoff(t)
    useAppStore.setState(reason === 'dirty editor'
      ? { editorDirty: true, previewTarget: { path: '/tmp/one/file.ts', name: 'file.ts', kind: 'code' } }
      : { isStreaming: true })
    const pending = useAppStore.getState().activateRuntime(WORKSPACE_ONE.id, 'rt-target')
    // Let the dirty-editor gate settle before inspecting the streaming gate.
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.ok(useAppStore.getState().confirmRequest)
    useAppStore.getState().resolveConfirm(false)

    assert.equal(await pending, false)
    assert.equal(useAppStore.getState().activeSessionRuntimeId, 'rt-other')
    assert.equal(useAppStore.getState().extensionUiRequest, null)
    useAppStore.getState().respondExtensionUi(EXTENSION_DIALOG.id, { confirmed: true })
    assert.deepEqual(h.responses, [], 'declining navigation must not expose an actionable request')
  })
}

test('a rejected file-less activation does not display its approval in main', async (t) => {
  const h = approvalHandoff(t)
  activateRuntimeError = 'Session runtime not found'

  assert.equal(await useAppStore.getState().activateRuntime(WORKSPACE_ONE.id, 'rt-target'), false)

  assert.equal(useAppStore.getState().extensionUiRequest, null)
  useAppStore.getState().respondExtensionUi(EXTENSION_DIALOG.id, { confirmed: true })
  assert.deepEqual(h.responses, [])
})

test('an obsolete file-less activation cannot replay its approval over a newer exact-runtime selection', async (t) => {
  let finishActivation!: () => void
  let activationStarted!: () => void
  const hold = new Promise<void>((resolve) => { finishActivation = resolve })
  const started = new Promise<void>((resolve) => { activationStarted = resolve })
  const h = approvalHandoff(t, async (runtimeId) => {
    if (runtimeId === 'rt-target') {
      activationStarted()
      await hold
    }
  })
  const obsolete = useAppStore.getState().activateRuntime(WORKSPACE_ONE.id, 'rt-target')
  await started
  assert.equal(await useAppStore.getState().activateRuntime(WORKSPACE_ONE.id, 'rt-other'), true)
  finishActivation()

  assert.equal(await obsolete, false)
  assert.equal(useAppStore.getState().activeSessionRuntimeId, 'rt-other')
  assert.equal(useAppStore.getState().extensionUiRequest, null)
  useAppStore.getState().respondExtensionUi(EXTENSION_DIALOG.id, { confirmed: true })
  assert.deepEqual(h.responses, [], 'a stale activation must not expose an actionable request')
})

test('activateRuntime targets the exact runtime even when another is active in the same workspace', async () => {
  activeWorkspaceResult = WORKSPACE_ONE
  workspaceListResult = [WORKSPACE_ONE]
  activateRuntimeResult = filelessRuntime('rt-target', WORKSPACE_ONE)
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE],
    activeSessionRuntimeId: 'rt-other',
    sessionRuntimes: {
      'rt-other': filelessRuntime('rt-other', WORKSPACE_ONE),
      'rt-target': filelessRuntime('rt-target', WORKSPACE_ONE),
    },
    currentView: 'sessions',
    composerFocusRequested: false,
  })

  const ok = await useAppStore.getState().activateRuntime(WORKSPACE_ONE.id, 'rt-target')

  assert.equal(ok, true)
  assert.equal(calls.includes(`activateRuntime:${WORKSPACE_ONE.id}:rt-target`), true)
  assert.equal(calls.some((c) => c.startsWith('switch:')), false, 'a file-less target cannot and must not switch by path')
  assert.equal(useAppStore.getState().activeSessionRuntimeId, 'rt-target')
  assert.equal(useAppStore.getState().currentView, 'chat')
  assert.equal(useAppStore.getState().composerFocusRequested, true)
  assert.equal(useAppStore.getState().confirmRequest, null, 'an idle runtime raises no dialog')
})

test('activateRuntime asks before discarding a dirty editor in the same workspace', async () => {
  activeWorkspaceResult = WORKSPACE_ONE
  workspaceListResult = [WORKSPACE_ONE]
  activateRuntimeResult = filelessRuntime('rt-target', WORKSPACE_ONE)
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE],
    activeSessionRuntimeId: 'rt-other',
    editorDirty: true,
    previewTarget: { path: '/tmp/one/file.ts', name: 'file.ts', kind: 'code' } as PreviewTarget,
  })

  const pending = useAppStore.getState().activateRuntime(WORKSPACE_ONE.id, 'rt-target')
  const request = useAppStore.getState().confirmRequest
  assert.ok(request, 'same-workspace activation must still ask about the dirty editor')
  useAppStore.getState().resolveConfirm(false)
  assert.equal(await pending, false)
  assert.equal(calls.some((c) => c.startsWith('activateRuntime:')), false, 'a declined switch must not reach main')
})

test('a declined exact-runtime activation keeps the retained session history load valid', async (t) => {
  // The retained session's history load is in flight while the user asks for
  // another runtime and then declines the dirty-editor confirm. Declining is
  // not navigation: the unchanged chat's load must still land and clear
  // sessionLoading instead of being discarded by a premature invalidation.
  let releaseHistory: (() => void) | null = null
  const gate = new Promise<void>((resolve) => { releaseHistory = resolve })
  t.mock.method(piDesktopStub.session, 'getMessages', async () => {
    calls.push('getMessages')
    await gate
    return { success: true, data: { messages: [] } }
  })
  activeWorkspaceResult = WORKSPACE_ONE
  workspaceListResult = [WORKSPACE_ONE]
  activateRuntimeResult = filelessRuntime('rt-target', WORKSPACE_ONE)
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE],
    activeSessionRuntimeId: 'rt-retained',
    piStatus: 'running',
    sessionLoading: true,
    editorDirty: true,
    previewTarget: { path: '/tmp/one/notes.md', name: 'notes.md', kind: 'code' },
  })

  const loading = useAppStore.getState().reloadActiveSession({ refreshList: false })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(calls.includes('getMessages'), true, 'the retained session history load is in flight')

  const pending = useAppStore.getState().activateRuntime(WORKSPACE_ONE.id, 'rt-target')
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.ok(useAppStore.getState().confirmRequest, 'the dirty editor must be confirmed first')
  useAppStore.getState().resolveConfirm(false)
  assert.equal(await pending, false)

  releaseHistory!()
  await loading
  assert.equal(useAppStore.getState().sessionLoading, false, 'the retained chat must not stay stuck loading')
  assert.equal(useAppStore.getState().activeSessionRuntimeId, 'rt-retained')
  assert.equal(calls.some((call) => call.startsWith('activateRuntime:')), false, 'the decline never reached main')
})

test('other real navigation during the activation confirm rejects the stale intent', async () => {
  // The dirty-editor confirm is pending when the user navigates elsewhere for
  // real (switchSession bumps the session-load generation). Answering the
  // stale confirm OK afterwards must not commit the activation over the
  // newer navigation.
  activeWorkspaceResult = WORKSPACE_ONE
  workspaceListResult = [WORKSPACE_ONE]
  activateRuntimeResult = filelessRuntime('rt-target', WORKSPACE_ONE)
  switchResult = {
    runtimeId: 'rt-switched',
    workspaceId: WORKSPACE_ONE.id,
    sessionPath: SESSION_PATH,
    sessionId: 'session-switched',
    status: 'running',
    pid: 7,
    error: null,
    activity: null,
    active: true,
  }
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE],
    activeSessionRuntimeId: 'rt-retained',
    piStatus: 'running',
    editorDirty: true,
    previewTarget: { path: '/tmp/one/notes.md', name: 'notes.md', kind: 'code' },
  })

  const pending = useAppStore.getState().activateRuntime(WORKSPACE_ONE.id, 'rt-target')
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.ok(useAppStore.getState().confirmRequest, 'the dirty editor confirm is pending')

  await useAppStore.getState().switchSession(SESSION_PATH)
  assert.equal(useAppStore.getState().activeSessionRuntimeId, 'rt-switched')

  useAppStore.getState().resolveConfirm(true)
  assert.equal(await pending, false, 'a stale intent must not commit after other navigation')
  assert.equal(useAppStore.getState().activeSessionRuntimeId, 'rt-switched', 'the newer navigation result stands')
  assert.equal(calls.some((call) => call.startsWith('activateRuntime:')), false, 'the stale intent never reached main')
})

test('a newer activation intent during an awaited workspace switch takes over the commit', async (t) => {
  // Cross-workspace activation awaits activateWorkspace; a second activation
  // started meanwhile must keep the first from committing after its await
  // resolves.
  let releaseFirst: (() => void) | null = null
  const firstSwitch = new Promise<void>((resolve) => { releaseFirst = resolve })
  activeWorkspaceResult = WORKSPACE_TWO
  workspaceListResult = [WORKSPACE_ONE, WORKSPACE_TWO]
  activateRuntimeResult = filelessRuntime('rt-target', WORKSPACE_TWO)
  t.mock.method(piDesktopStub.workspace, 'setActive', async () => {
    calls.push(`setActiveWorkspace:${WORKSPACE_TWO.id}`)
    await firstSwitch
    return WORKSPACE_TWO
  })
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
    activeSessionRuntimeId: 'rt-retained',
    piStatus: 'stopped',
  })

  const stale = useAppStore.getState().activateRuntime(WORKSPACE_TWO.id, 'rt-target')
  await new Promise<void>((resolve) => setImmediate(resolve))
  // While the first intent is stuck awaiting the workspace switch, a second
  // intent supersedes it.
  const fresh = useAppStore.getState().activateRuntime(WORKSPACE_TWO.id, 'rt-target')
  await new Promise<void>((resolve) => setImmediate(resolve))
  releaseFirst!()
  assert.equal(await stale, false, 'the older intent must not commit after being superseded')
  assert.equal(await fresh, true, 'the newer intent commits')
  assert.equal(useAppStore.getState().activeSessionRuntimeId, 'rt-target')
})

test('a declined cross-workspace exact activation preserves the dirty editor and current workspace', async () => {
  activeWorkspaceResult = WORKSPACE_ONE
  workspaceListResult = [WORKSPACE_ONE, WORKSPACE_TWO]
  activateRuntimeResult = filelessRuntime('rt-target', WORKSPACE_TWO)
  const preview = { path: '/tmp/one/file.ts', name: 'file.ts', kind: 'code' } as PreviewTarget
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
    activeSessionRuntimeId: 'rt-other',
    editorDirty: true,
    previewTarget: preview,
  })
  const pending = useAppStore.getState().activateRuntime(WORKSPACE_TWO.id, 'rt-target')
  assert.ok(useAppStore.getState().confirmRequest)
  useAppStore.getState().resolveConfirm(false)
  assert.equal(await pending, false)
  assert.equal(useAppStore.getState().activeWorkspace?.id, WORKSPACE_ONE.id)
  assert.equal(useAppStore.getState().activeSessionRuntimeId, 'rt-other')
  assert.equal(useAppStore.getState().editorDirty, true)
  assert.deepEqual(useAppStore.getState().previewTarget, preview)
  assert.equal(calls.some((call) => call.startsWith('setActiveWorkspace:') || call.startsWith('activateRuntime:')), false)
})

test('activateRuntime asks before abandoning a streaming turn in the same workspace', async () => {
  activeWorkspaceResult = WORKSPACE_ONE
  workspaceListResult = [WORKSPACE_ONE]
  activateRuntimeResult = filelessRuntime('rt-target', WORKSPACE_ONE)
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE],
    activeSessionRuntimeId: 'rt-other',
    isStreaming: true,
    streamingContent: 'partial',
  })

  const pending = useAppStore.getState().activateRuntime(WORKSPACE_ONE.id, 'rt-target')
  // The action awaits confirmDiscardEditorChanges first; let that microtask
  // land so the streaming dialog is the one on screen.
  await new Promise((resolve) => setTimeout(resolve, 0))
  const request = useAppStore.getState().confirmRequest
  assert.ok(request, 'a streaming turn must raise the dialog even within the same workspace')
  useAppStore.getState().resolveConfirm(false)
  assert.equal(await pending, false)
  assert.equal(calls.some((c) => c.startsWith('activateRuntime:')), false)
})

test('activateRuntime opens the workspace first when the target lives elsewhere', async () => {
  activeWorkspaceResult = WORKSPACE_ONE
  workspaceListResult = [WORKSPACE_ONE, WORKSPACE_TWO]
  activateRuntimeResult = filelessRuntime('rt-target', WORKSPACE_TWO)
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
    activeSessionRuntimeId: 'rt-one',
  })

  const ok = await useAppStore.getState().activateRuntime(WORKSPACE_TWO.id, 'rt-target')

  assert.equal(ok, true)
  assert.equal(calls.includes(`setActiveWorkspace:${WORKSPACE_TWO.id}`), true)
  assert.equal(calls.includes(`activateRuntime:${WORKSPACE_TWO.id}:rt-target`), true)
  assert.equal(useAppStore.getState().activeWorkspace?.id, WORKSPACE_TWO.id)
  assert.equal(useAppStore.getState().activeSessionRuntimeId, 'rt-target')
  assert.equal(useAppStore.getState().currentView, 'chat')
})

test('activateRuntime reports a refused stale target and never falls back', async () => {
  activeWorkspaceResult = WORKSPACE_ONE
  workspaceListResult = [WORKSPACE_ONE]
  activateRuntimeError = 'Session runtime not found'
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE],
    activeSessionRuntimeId: 'rt-other',
    currentView: 'chat',
  })

  const ok = await useAppStore.getState().activateRuntime(WORKSPACE_ONE.id, 'rt-gone')

  assert.equal(ok, false)
  // The catch path clears the loading flag; the still-active runtime's snapshot
  // (main never re-emits on a refusal, but the pointer clears only locally) —
  // the renderer never falls back to a path switch.
  assert.equal(calls.some((c) => c.startsWith('switch:')), false, 'no path fallback for a missing runtime')
  assert.equal(calls.some((c) => c.startsWith('activateRuntime:')), true)
  assert.equal(useAppStore.getState().isStreaming, false)
  assert.equal(useAppStore.getState().sessionLoading, false)
  assert.equal(
    useAppStore.getState().messages.some((m) => m.role === 'system' && /Session runtime not found/.test(m.content ?? '')),
    true,
    'the refusal reason must be shown to the user'
  )
})

test('forkFrom is gated by the same warning', async () => {
  enterStreamingState()
  answerConfirm(false)

  await useAppStore.getState().forkFrom(FORK_ENTRY_ID)

  assert.deepEqual(calls, [], 'a declined fork must not reach Pi')
  assert.equal(useAppStore.getState().isStreaming, true)
})

test('edit & resend continues from just before the edited message, then sends the edited text', async () => {
  useAppStore.setState({
    piStatus: 'running',
    messages: [
      { id: 'u1', role: 'user', content: 'first', timestamp: 0 },
      { id: 'a1', role: 'assistant', content: 'one', timestamp: 0 },
      { id: 'u2', role: 'user', content: 'second', timestamp: 0 },
      { id: 'a2', role: 'assistant', content: 'two', timestamp: 0 },
    ],
  })
  forkMessagesResult = [{ entryId: 'e1', text: 'first' }, { entryId: 'e2', text: 'second' }]

  assert.equal(await useAppStore.getState().editAndResend('u2', 'second, edited'), true)

  const forkAt = calls.indexOf('fork:e2')
  const nameAt = calls.indexOf('setName:first (edited)')
  const promptAt = calls.indexOf('prompt:second, edited')
  assert.ok(forkAt !== -1, 'the session forks at the edited message')
  assert.ok(nameAt > forkAt, 'the fork gets a title the original does not share')
  assert.ok(promptAt > nameAt, 'the edited text is sent only after the fork')
})

test('edit & resend sends nothing when the session does not hold the message', async () => {
  useAppStore.setState({
    piStatus: 'running',
    messages: [{ id: 'u1', role: 'user', content: 'not saved yet', timestamp: 0 }],
  })

  assert.equal(await useAppStore.getState().editAndResend('u1', 'edited'), false)

  assert.deepEqual(calls, [])
  const last = useAppStore.getState().messages.at(-1)
  assert.equal(last?.role, 'system')
  assert.match(last?.content ?? '', /does not contain this message/)
})

/** The newest chat message: where a failed action reports its reason. */
function lastChatMessage() {
  return useAppStore.getState().messages.at(-1)
}

test('Branch from here forks the session at that user message', async () => {
  useAppStore.setState({
    piStatus: 'running',
    messages: [
      { id: 'u1', role: 'user', content: 'first', timestamp: 0 },
      { id: 'a1', role: 'assistant', content: 'one', timestamp: 0 },
      { id: 'u2', role: 'user', content: 'second', timestamp: 0 },
    ],
  })
  forkMessagesResult = [{ entryId: 'e1', text: 'first' }, { entryId: 'e2', text: 'second' }]

  assert.equal(await useAppStore.getState().branchFromMessage('u2'), true)

  assert.equal(calls[0], 'fork:e2')
  assert.equal(calls.includes('getMessages'), true, 'the chat reloads into the fork')
  assert.equal(calls.some((c) => c.startsWith('prompt:') || c.startsWith('setName:')), false,
    'a branch only forks: it sends and renames nothing')
})

test('Branch from here reports a message the saved session does not hold', async () => {
  useAppStore.setState({
    piStatus: 'running',
    messages: [{ id: 'u1', role: 'user', content: 'not saved yet', timestamp: 0 }],
  })

  assert.equal(await useAppStore.getState().branchFromMessage('u1'), false)

  assert.deepEqual(calls, [])
  assert.equal(lastChatMessage()?.role, 'system')
  assert.match(lastChatMessage()?.content ?? '', /Could not branch the session: The saved session does not contain this message/)
})

test('a fork the agent refuses shows the reason in the chat', async () => {
  useAppStore.setState({ piStatus: 'running', messages: [] })
  forkResult = { success: false, error: 'Entry not found' }

  assert.equal(await useAppStore.getState().forkFrom(FORK_ENTRY_ID), false)

  assert.equal(calls.includes('getMessages'), false, 'a refused fork must not reload the session')
  assert.equal(lastChatMessage()?.role, 'system')
  assert.equal(lastChatMessage()?.content, 'Could not branch the session: Entry not found')
})

test('a fork that fails because no agent runs shows the reason instead of throwing', async () => {
  useAppStore.setState({ piStatus: 'stopped', messages: [] })
  forkResult = new Error("Error invoking remote method 'session:fork': Error: Pi is not running")

  assert.equal(await useAppStore.getState().forkFrom(FORK_ENTRY_ID), false)

  assert.equal(lastChatMessage()?.content, 'Could not branch the session: Pi is not running')
})

test('a clone that fails shows the reason in the chat', async () => {
  useAppStore.setState({ piStatus: 'stopped', messages: [] })
  cloneResult = new Error("Error invoking remote method 'session:clone': Error: Pi is not running")

  await useAppStore.getState().cloneBranch()

  assert.equal(calls.includes('getMessages'), false, 'a failed clone must not reload the session')
  assert.equal(lastChatMessage()?.content, 'Could not clone the session: Pi is not running')
})

test('a declined fork warning keeps the edit from being sent', async () => {
  enterStreamingState()
  forkMessagesResult = [{ entryId: 'e1', text: 'hello' }]
  answerConfirm(false)

  assert.equal(await useAppStore.getState().editAndResend('m1', 'edited'), false)

  assert.deepEqual(calls, [])
})

// Workspace switches are safe because each workspace owns a separate Pi
// process. Switching tabs must not block on, abort, or warn about the turn that
// remains active in the background.
test('activateWorkspace leaves a running Pi in the background without warning', async () => {
  enterStreamingState()

  const proceed = await useAppStore.getState().activateWorkspace(WORKSPACE_ID)

  assert.equal(proceed, true)
  assert.equal(calls[0], `setActiveWorkspace:${WORKSPACE_ID}`)
  assert.equal(useAppStore.getState().isStreaming, false)
})

test('activateWorkspace does not warn when Pi is idle', async () => {
  const proceed = await useAppStore.getState().activateWorkspace(WORKSPACE_ID)

  assert.equal(proceed, true)
  assert.equal(useAppStore.getState().confirmRequest, null)
})

test('cloneBranch is gated by the same warning', async () => {
  enterStreamingState()
  answerConfirm(false)

  await useAppStore.getState().cloneBranch()

  assert.deepEqual(calls, [], 'a declined clone must not reach Pi')
  assert.equal(useAppStore.getState().isStreaming, true)
})

// ─── Cross-workspace extension-UI prompts (queue-and-replay) ─────────────────

test('an accepted workspace switch clears the held dialog without answering it', async () => {
  useAppStore.setState({ extensionUiRequest: EXTENSION_DIALOG })

  const proceed = await useAppStore.getState().activateWorkspace(WORKSPACE_ID)

  assert.equal(proceed, true)
  assert.equal(useAppStore.getState().extensionUiRequest, null, 'the old workspace dialog must leave the screen')
  assert.equal(
    calls.some((c) => c.startsWith('respond')),
    false,
    'clearing the slot must not synthesize an answer — a false deny hard-blocks the asking tool'
  )
})

test('a workspace switch clears the old dialog without answering it', async () => {
  useAppStore.setState({ extensionUiRequest: EXTENSION_DIALOG })

  const proceed = await useAppStore.getState().activateWorkspace(WORKSPACE_ID)

  assert.equal(proceed, true)
  assert.equal(useAppStore.getState().extensionUiRequest, null)
  assert.equal(calls.includes(`flushPendingPrompts:${WORKSPACE_ID}`), true)
  assert.equal(
    calls.some((c) => c.startsWith('respond')),
    false,
    'switching tabs must not synthesize a deny for the background prompt'
  )
})

test('a successful workspace switch flushes prompts for the new workspace', async () => {
  const proceed = await useAppStore.getState().activateWorkspace(WORKSPACE_ID)

  assert.equal(proceed, true)
  assert.equal(calls.includes(`flushPendingPrompts:${WORKSPACE_ID}`), true)
})

// Design invariant: the dialog slot may only be cleared once setActive has
// committed. Clearing it earlier loses the prompt from the screen of a
// workspace the user never actually left.
test('a failed setActive keeps the dialog on screen and replays nothing', async () => {
  setActiveFailure = 'workspace backend gone'
  useAppStore.setState({ extensionUiRequest: EXTENSION_DIALOG })

  const proceed = await useAppStore.getState().activateWorkspace(WORKSPACE_ID)

  assert.equal(proceed, false, 'a switch that never committed must report failure')
  assert.equal(
    useAppStore.getState().extensionUiRequest?.id,
    EXTENSION_DIALOG.id,
    'the dialog still belongs to the workspace on screen'
  )
  assert.equal(
    calls.some((c) => c.startsWith('flushPendingPrompts')),
    false,
    'nothing may be replayed for a workspace that never became active'
  )
})

test('notify and dialog requests occupy separate slots in either order', () => {
  useAppStore.getState().handlePiEvent(EXTENSION_DIALOG)
  useAppStore.getState().handlePiEvent(EXTENSION_NOTIFY)

  let state = useAppStore.getState()
  assert.equal(state.extensionUiRequest?.id, EXTENSION_DIALOG.id, 'a toast must never clobber a blocking dialog')
  assert.equal(state.extensionNotify?.id, EXTENSION_NOTIFY.id)

  useAppStore.setState({ extensionUiRequest: null, extensionNotify: null })
  useAppStore.getState().handlePiEvent(EXTENSION_NOTIFY)
  useAppStore.getState().handlePiEvent(EXTENSION_DIALOG)

  state = useAppStore.getState()
  assert.equal(state.extensionNotify?.id, EXTENSION_NOTIFY.id, 'a dialog must never clobber a toast')
  assert.equal(state.extensionUiRequest?.id, EXTENSION_DIALOG.id)
})

test('dismissing a notify toast answers it and leaves the dialog slot alone', () => {
  useAppStore.setState({ extensionUiRequest: EXTENSION_DIALOG, extensionNotify: EXTENSION_NOTIFY })

  useAppStore.getState().dismissExtensionNotify()

  const state = useAppStore.getState()
  assert.equal(state.extensionNotify, null)
  assert.equal(state.extensionUiRequest?.id, EXTENSION_DIALOG.id)
  assert.deepEqual(
    calls,
    [`respondInput:${EXTENSION_NOTIFY.id}`],
    'toast dismissal keeps sending the empty-input response Pi ignores'
  )
})

test('pending prompt counts land in state and sum over non-active workspaces', () => {
  useAppStore.getState().handlePendingPromptCounts({ 'ws-2': 2, 'ws-9': 1 })

  assert.deepEqual(useAppStore.getState().pendingPromptCounts, { 'ws-2': 2, 'ws-9': 1 })
  assert.equal(countPromptsWaitingElsewhere({ 'ws-2': 2, 'ws-9': 1 }, 'ws-2'), 1)
  assert.equal(countPromptsWaitingElsewhere({ 'ws-2': 2, 'ws-9': 1 }, null), 3)
  assert.equal(formatPromptsWaiting(1), '1 Pi prompt waiting')
  assert.equal(formatPromptsWaiting(3), '3 Pi prompts waiting')
})

test('removing the workspace flushes prompts only when a new one is promoted', async () => {
  useAppStore.setState({ activeWorkspace: WORKSPACE_ONE, extensionUiRequest: EXTENSION_DIALOG })
  activeWorkspaceResult = WORKSPACE_TWO
  answerConfirm(true)

  await useAppStore.getState().removeWorkspace(WORKSPACE_ONE.id)

  assert.equal(
    calls.includes(`flushPendingPrompts:${WORKSPACE_ID}`),
    true,
    'the promoted workspace may hold a prompt that must surface now'
  )
  assert.equal(
    useAppStore.getState().extensionUiRequest,
    null,
    'the dialog belonged to the workspace that is gone'
  )
  assert.equal(
    calls.some((c) => c.startsWith('respond')),
    false,
    'clearing the slot must not synthesize an answer'
  )

  calls.length = 0
  useAppStore.setState({ activeWorkspace: activeWorkspaceResult, extensionUiRequest: EXTENSION_DIALOG })
  answerConfirm(true)
  await useAppStore.getState().removeWorkspace('ws-9')

  assert.equal(
    calls.some((c) => c.startsWith('flushPendingPrompts')),
    false,
    'removing a non-active workspace changes nothing on screen'
  )
  assert.equal(
    useAppStore.getState().extensionUiRequest?.id,
    EXTENSION_DIALOG.id,
    'the active workspace keeps its unanswered dialog'
  )
})

// Regression: main activates the existing workspace when a create names a path
// it already knows (and when it creates the very first workspace). The renderer
// never routed that through a workspace switch, so without adopting the change
// the newly-active workspace's held prompt stays invisible — the badge hides it
// (it counts other workspaces only) and no dialog is ever broadcast.
test('a create that main turns into an activation adopts the new workspace', async () => {
  useAppStore.setState({ activeWorkspace: WORKSPACE_ONE, extensionUiRequest: EXTENSION_DIALOG })
  activeWorkspaceResult = WORKSPACE_TWO

  await useAppStore.getState().createWorkspace(WORKSPACE_TWO.name, WORKSPACE_TWO.path)

  assert.equal(calls.includes(`createWorkspace:${WORKSPACE_TWO.name}:${WORKSPACE_TWO.path}`), true)
  assert.equal(
    useAppStore.getState().extensionUiRequest,
    null,
    'the dialog belongs to the workspace that just left the screen'
  )
  assert.equal(
    calls.some((c) => c.startsWith('respond')),
    false,
    'clearing the slot must not synthesize an answer — a false deny hard-blocks the asking tool'
  )
  assert.equal(
    calls.includes(`flushPendingPrompts:${WORKSPACE_TWO.id}`),
    true,
    'a prompt held for the workspace now on screen must be replayed'
  )
})

test('a create that leaves the active workspace alone touches neither slot nor prompts', async () => {
  useAppStore.setState({ activeWorkspace: WORKSPACE_ONE, extensionUiRequest: EXTENSION_DIALOG })
  activeWorkspaceResult = WORKSPACE_ONE
  // New path while one is already active — main does not switch away.
  workspaceListResult = [WORKSPACE_ONE]

  await useAppStore.getState().createWorkspace(WORKSPACE_TWO.name, WORKSPACE_TWO.path)

  assert.equal(useAppStore.getState().extensionUiRequest?.id, EXTENSION_DIALOG.id)
  assert.equal(
    calls.some((c) => c.startsWith('flushPendingPrompts')),
    false,
    'the workspace on screen did not change, so nothing needs replaying'
  )
})

// Regression: openFolderAsWorkspace must not treat "main activated the target on
// create" as "we were already on that workspace". Skipping activateWorkspace
// leaves the previous chat/messages on screen.
test('openFolderAsWorkspace switches when the dropped folder is an existing other workspace', async () => {
  workspaceListResult = [WORKSPACE_ONE, WORKSPACE_TWO]
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
    messages: [{ id: 'old', role: 'user', content: 'from workspace one', timestamp: 0 }],
    piStatus: 'running',
    currentView: 'home',
  })

  const ok = await useAppStore.getState().openFolderAsWorkspace(WORKSPACE_TWO.path)

  assert.equal(ok, true)
  assert.equal(
    calls.includes(`setActiveWorkspace:${WORKSPACE_TWO.id}`),
    true,
    'must route through activateWorkspace so messages and Pi status resync'
  )
  assert.deepEqual(
    useAppStore.getState().messages,
    [],
    'previous workspace chat must clear on switch'
  )
  assert.equal(useAppStore.getState().currentView, 'chat')
  assert.equal(
    useAppStore.getState().piStatus,
    'stopped',
    'an idle target shows the empty view instantly — no process is spawned'
  )
  assert.equal(
    calls.includes('pi.start'),
    false,
    'navigation must not spawn a process'
  )
})

test('activating an idle workspace shows the empty view without starting Pi', async () => {
  workspaceListResult = [WORKSPACE_ONE, WORKSPACE_TWO]
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
    messages: [{ id: 'old', role: 'user', content: 'old chat', timestamp: 0 }],
    piStatus: 'running',
  })

  const ok = await useAppStore.getState().activateWorkspace(WORKSPACE_TWO.id)

  assert.equal(ok, true)
  const state = useAppStore.getState()
  assert.equal(calls.includes('pi.start'), false, 'selection must stay process-free')
  assert.equal(state.activeWorkspace?.id, WORKSPACE_TWO.id)
  assert.deepEqual(state.messages, [])
  assert.equal(state.sessionLoading, false, 'no spinner without a process')
  assert.equal(state.sessionState, null)
  assert.equal(state.piStatus, 'stopped')
})

test('the first prompt lazy-starts an idle workspace', async () => {
  workspaceListResult = [WORKSPACE_ONE, WORKSPACE_TWO]
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
  })
  await useAppStore.getState().activateWorkspace(WORKSPACE_TWO.id)
  calls.length = 0

  await useAppStore.getState().sendPrompt('ship it')

  const startAt = calls.indexOf('pi.start')
  assert.notEqual(startAt, -1, 'the first send must spawn the agent')
  assert.equal(
    calls.findIndex((c) => c.startsWith('prompt:')),
    startAt + 1,
    'the prompt goes out only after startup completes'
  )
  assert.equal(useAppStore.getState().piStatus, 'running')
})

// Runtime snapshots as main pushes them. `active` marks the one runtime main
// resolves for the workspace — the only manager a prompt can reach.
function runtimeIn(workspace: Workspace, overrides: Partial<SessionRuntimeInfo>): SessionRuntimeInfo {
  return {
    runtimeId: 'rt',
    workspaceId: workspace.id,
    sessionPath: SESSION_PATH,
    sessionId: 'session',
    status: 'stopped',
    pid: null,
    error: null,
    activity: null,
    active: false,
    ...overrides,
  }
}

test('a stopped active runtime reports stopped even with a live sibling', async () => {
  // Two tabs in the same workspace: the one main resolves for prompts is
  // stopped, a background tab is still running. Reading "any runtime" here
  // reported running, so the first prompt skipped its lazy start and hit a
  // stopped manager.
  workspaceListResult = [WORKSPACE_ONE, WORKSPACE_TWO]
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
    sessionRuntimes: {
      'rt-active': runtimeIn(WORKSPACE_TWO, { runtimeId: 'rt-active', status: 'stopped', active: true }),
      'rt-background': runtimeIn(WORKSPACE_TWO, {
        runtimeId: 'rt-background',
        sessionPath: REPLACEMENT_SESSION_PATH,
        status: 'running',
        pid: 5,
        activity: 'working',
      }),
    },
  })

  const ok = await useAppStore.getState().activateWorkspace(WORKSPACE_TWO.id)

  assert.equal(ok, true)
  const state = useAppStore.getState()
  assert.equal(state.piStatus, 'stopped', 'a background sibling must not mask the stopped active runtime')
  assert.equal(state.sessionLoading, false, 'nothing hydrates while the active runtime is down')
  assert.equal(calls.includes('getMessages'), false)
})

test('the first prompt lazy-starts a workspace whose active runtime is stopped', async () => {
  workspaceListResult = [WORKSPACE_ONE, WORKSPACE_TWO]
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
    sessionRuntimes: {
      'rt-active': runtimeIn(WORKSPACE_TWO, { runtimeId: 'rt-active', status: 'stopped', active: true }),
      'rt-background': runtimeIn(WORKSPACE_TWO, {
        runtimeId: 'rt-background',
        sessionPath: REPLACEMENT_SESSION_PATH,
        status: 'running',
        pid: 5,
        activity: 'working',
      }),
    },
  })
  await useAppStore.getState().activateWorkspace(WORKSPACE_TWO.id)
  calls.length = 0

  await useAppStore.getState().sendPrompt('ship it')

  const startAt = calls.indexOf('pi.start')
  assert.notEqual(startAt, -1, 'the prompt must not be sent into a stopped manager')
  assert.equal(
    calls.findIndex((c) => c.startsWith('prompt:')),
    startAt + 1,
    'the prompt goes out only after startup completes'
  )
})

test('openFolderAsWorkspace skips switch when the dropped folder is already active', async () => {
  workspaceListResult = [WORKSPACE_ONE, WORKSPACE_TWO]
  activeWorkspaceResult = WORKSPACE_TWO
  useAppStore.setState({
    activeWorkspace: WORKSPACE_TWO,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
    messages: [{ id: 'keep', role: 'user', content: 'already here', timestamp: 0 }],
    piStatus: 'running',
    currentView: 'home',
  })

  const ok = await useAppStore.getState().openFolderAsWorkspace(WORKSPACE_TWO.path)

  assert.equal(ok, true)
  assert.equal(
    calls.some((c) => c.startsWith('setActiveWorkspace:')),
    false,
    're-dropping the current project must not tear down the session via switch'
  )
  assert.equal(useAppStore.getState().messages[0]?.id, 'keep')
  assert.equal(useAppStore.getState().currentView, 'chat')
})

// A dropped folder that is already registered should use the normal background-safe
// workspace switch rather than asking the user to stop the old Pi turn.
test('dropping an existing workspace switches without a streaming confirmation', async () => {
  workspaceListResult = [WORKSPACE_ONE, WORKSPACE_TWO]
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
    currentView: 'home',
  })
  enterStreamingState()

  const ok = await useAppStore.getState().openFolderAsWorkspace(WORKSPACE_TWO.path)

  assert.equal(ok, true)
  assert.equal(calls.some((c) => c.startsWith('createWorkspace:')), false)
  assert.equal(calls.includes(`setActiveWorkspace:${WORKSPACE_TWO.id}`), true)
  assert.equal(useAppStore.getState().activeWorkspace?.id, WORKSPACE_TWO.id)
  assert.equal(useAppStore.getState().messages.length, 0)
  assert.equal(useAppStore.getState().isStreaming, false)
})

test('openFolderAsWorkspace preserves surrounding whitespace in the folder path', async () => {
  // Legal POSIX folder name with a trailing space; trimming would probe a
  // different, nonexistent path.
  const SPACED_PATH = '/tmp/spaced '

  const ok = await useAppStore.getState().openFolderAsWorkspace(SPACED_PATH)

  assert.equal(ok, true)
  assert.equal(
    calls.includes(`pathKind:${SPACED_PATH}`),
    true,
    'the dropped path must reach main exactly as the OS reported it'
  )
})

// ─── Unsaved-editor guard ────────────────────────────────────────────────────
// The editor's dirty flag is mirrored into the store so every path that would
// silently destroy the edit buffer — showing another file, closing the editor,
// opening the diff pane over it, switching workspace — asks first.

const CODE_FILE: PreviewTarget = {
  kind: 'code',
  name: 'a.ts',
  path: '/tmp/one/a.ts',
  relativePath: 'a.ts',
}

const OTHER_FILE: PreviewTarget = {
  kind: 'code',
  name: 'b.ts',
  path: '/tmp/one/b.ts',
  relativePath: 'b.ts',
}

test('editorDirty transitions are mirrored to main for the quit guard', () => {
  useAppStore.setState({ previewTarget: CODE_FILE })

  useAppStore.getState().setEditorDirty(true)
  useAppStore.getState().setEditorDirty(true)
  useAppStore.getState().setEditorDirty(false)
  // Direct set() writes (how switch/discard actions clear the flag) must
  // mirror too — main's cache going stale would make quit nag forever.
  useAppStore.setState({ editorDirty: true })
  useAppStore.setState({ editorDirty: false })

  assert.deepEqual(
    calls.filter((c) => c.startsWith('editorDirtyMirror:')),
    [
      `editorDirtyMirror:true:${CODE_FILE.name}`,
      'editorDirtyMirror:false:',
      `editorDirtyMirror:true:${CODE_FILE.name}`,
      'editorDirtyMirror:false:',
    ],
    'exactly one push per transition, with the file name while dirty'
  )
})

test('setPreviewTarget applies immediately when the editor is clean', async () => {
  useAppStore.setState({ previewTarget: CODE_FILE })

  const ok = await useAppStore.getState().setPreviewTarget(OTHER_FILE)

  assert.equal(ok, true)
  assert.equal(useAppStore.getState().previewTarget?.path, OTHER_FILE.path)
})

test('a dirty editor asks before showing another file; declining keeps it', async () => {
  useAppStore.setState({ previewTarget: CODE_FILE, editorDirty: true })
  answerConfirm(false)

  const ok = await useAppStore.getState().setPreviewTarget(OTHER_FILE)

  assert.equal(ok, false)
  assert.equal(
    useAppStore.getState().previewTarget?.path,
    CODE_FILE.path,
    'declining must keep the dirty file on screen'
  )
  assert.equal(useAppStore.getState().editorDirty, true)
})

test('accepting the discard applies the new preview and clears the dirty flag', async () => {
  useAppStore.setState({ previewTarget: CODE_FILE, editorDirty: true })
  answerConfirm(true)

  const ok = await useAppStore.getState().setPreviewTarget(OTHER_FILE)

  assert.equal(ok, true)
  assert.equal(useAppStore.getState().previewTarget?.path, OTHER_FILE.path)
  assert.equal(useAppStore.getState().editorDirty, false)
})

test('re-selecting the same dirty file needs no confirmation and keeps the buffer', async () => {
  useAppStore.setState({ previewTarget: CODE_FILE, editorDirty: true })

  const ok = await useAppStore.getState().setPreviewTarget({ ...CODE_FILE })

  assert.equal(ok, true)
  assert.equal(
    useAppStore.getState().editorDirty,
    true,
    'the edit buffer survives a same-file re-select, so the flag must too'
  )
})

test('closing a dirty editor asks first; declining keeps it open', async () => {
  useAppStore.setState({ previewTarget: CODE_FILE, editorDirty: true })
  answerConfirm(false)

  const ok = await useAppStore.getState().setPreviewTarget(null)

  assert.equal(ok, false)
  assert.equal(useAppStore.getState().previewTarget?.path, CODE_FILE.path)
})

test('opening the diff over a dirty editor asks first; declining keeps the panel', async () => {
  useAppStore.setState({ previewTarget: CODE_FILE, editorDirty: true, chatSidePanel: null })
  answerConfirm(false)

  const ok = await useAppStore.getState().setChatSidePanel('diff')

  assert.equal(ok, false)
  assert.equal(useAppStore.getState().chatSidePanel, null)
  assert.equal(useAppStore.getState().editorDirty, true)
})

test('accepting the diff-open discards the buffer', async () => {
  useAppStore.setState({ previewTarget: CODE_FILE, editorDirty: true, chatSidePanel: null })
  answerConfirm(true)

  const ok = await useAppStore.getState().setChatSidePanel('diff')

  assert.equal(ok, true)
  assert.equal(useAppStore.getState().chatSidePanel, 'diff')
  assert.equal(useAppStore.getState().editorDirty, false)
})

// The Tasks panel takes the whole side slot like the diff, so it unmounts the
// editor pane too.
test('opening the Tasks panel over a dirty editor asks first; declining keeps the panel', async () => {
  useAppStore.setState({ previewTarget: CODE_FILE, editorDirty: true, chatSidePanel: 'files' })
  answerConfirm(false)

  const ok = await useAppStore.getState().setChatSidePanel('tasks')

  assert.equal(ok, false)
  assert.equal(useAppStore.getState().chatSidePanel, 'files')
  assert.equal(useAppStore.getState().editorDirty, true)
})

test('accepting the Tasks-open discards the buffer', async () => {
  useAppStore.setState({ previewTarget: CODE_FILE, editorDirty: true, chatSidePanel: null })
  answerConfirm(true)

  const ok = await useAppStore.getState().setChatSidePanel('tasks')

  assert.equal(ok, true)
  assert.equal(useAppStore.getState().chatSidePanel, 'tasks')
  assert.equal(useAppStore.getState().editorDirty, false)
})

test('the file tree never asks — the editor pane stays mounted beside it', async () => {
  useAppStore.setState({ previewTarget: CODE_FILE, editorDirty: true, chatSidePanel: null })

  const ok = await useAppStore.getState().setChatSidePanel('files')

  assert.equal(ok, true)
  assert.equal(useAppStore.getState().chatSidePanel, 'files')
  assert.equal(useAppStore.getState().editorDirty, true)
})

test('exactly the diff, Tasks and Browser panels hide the file preview', () => {
  assert.deepEqual(
    (['files', 'diff', 'tasks', 'browser', null] as const).filter((panel) => sidePanelHidesPreview(panel)),
    ['diff', 'tasks', 'browser']
  )
})

test('activateWorkspace asks before discarding a dirty editor; declining aborts the switch', async () => {
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    previewTarget: CODE_FILE,
    editorDirty: true,
  })
  answerConfirm(false)

  const switched = await useAppStore.getState().activateWorkspace(WORKSPACE_ID)

  assert.equal(switched, false)
  assert.equal(
    calls.some((c) => c.startsWith('setActiveWorkspace:')),
    false,
    'a declined discard must abort the switch before setActive'
  )
  assert.equal(useAppStore.getState().previewTarget?.path, CODE_FILE.path)
  assert.equal(useAppStore.getState().editorDirty, true)
})

test('accepting the editor discard lets the workspace switch proceed', async () => {
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    previewTarget: CODE_FILE,
    editorDirty: true,
  })
  answerConfirm(true)

  const switched = await useAppStore.getState().activateWorkspace(WORKSPACE_ID)

  assert.equal(switched, true)
  assert.equal(calls.includes(`setActiveWorkspace:${WORKSPACE_ID}`), true)
  assert.equal(useAppStore.getState().editorDirty, false)
})

test('a committed workspace switch closes the preview', async () => {
  // The open file belongs to the workspace being left; the new workspace's
  // file service would refuse to touch it anyway.
  useAppStore.setState({ activeWorkspace: WORKSPACE_ONE, previewTarget: CODE_FILE })

  const switched = await useAppStore.getState().activateWorkspace(WORKSPACE_ID)

  assert.equal(switched, true)
  assert.equal(useAppStore.getState().previewTarget, null)
})

// ─── Workspace rules draft ───────────────────────────────────────────────────
// The rules editor's This workspace tab is keyed by scope, not by workspace:
// Save writes the draft into whichever workspace is active, so a draft must
// never outlive the workspace it was made in.

const DRAFT_RULE: PermissionRule = { action: 'allow', tool: 'bash', match: 'npm test' }

test('a committed workspace switch drops the rules draft before the next workspace shows', async () => {
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    permissionRulesDrafts: { global: [DRAFT_RULE], workspace: [DRAFT_RULE] },
  })
  // Settings reloads the workspace rules when the active workspace changes,
  // and a draft it finds then wins over the next workspace's own file.
  const draftWhenShown: Array<PermissionRule[] | null> = []
  const unsubscribe = useAppStore.subscribe((state, prev) => {
    if (state.activeWorkspace !== prev.activeWorkspace) draftWhenShown.push(state.permissionRulesDrafts.workspace)
  })
  try {
    assert.equal(await useAppStore.getState().activateWorkspace(WORKSPACE_ID), true)
  } finally {
    unsubscribe()
  }

  assert.deepEqual(draftWhenShown, [null])
  assert.deepEqual(
    useAppStore.getState().permissionRulesDrafts,
    { global: [DRAFT_RULE], workspace: null },
    'the global draft belongs to no workspace and stays'
  )
})

test('a switch that never commits keeps the rules draft', async () => {
  setActiveFailure = 'workspace backend gone'
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    permissionRulesDrafts: { global: null, workspace: [DRAFT_RULE] },
  })

  assert.equal(await useAppStore.getState().activateWorkspace(WORKSPACE_ID), false)

  assert.deepEqual(useAppStore.getState().permissionRulesDrafts.workspace, [DRAFT_RULE])
})

test('removing the active workspace drops its rules draft', async () => {
  workspaceListResult = [WORKSPACE_TWO]
  activeWorkspaceResult = WORKSPACE_TWO
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
    permissionRulesDrafts: { global: null, workspace: [DRAFT_RULE] },
  })
  answerConfirm(true)

  await useAppStore.getState().removeWorkspace(WORKSPACE_ONE.id)

  assert.equal(useAppStore.getState().activeWorkspace?.id, WORKSPACE_TWO.id)
  assert.equal(useAppStore.getState().permissionRulesDrafts.workspace, null)
})

test('a main-side activation adoption closes the preview too', async () => {
  // Same rationale as the committed switch: after main promotes another
  // workspace (duplicate-path create, active-workspace removal), the file on
  // screen belongs to a workspace that is no longer active.
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    previewTarget: CODE_FILE,
    editorDirty: true,
  })
  activeWorkspaceResult = WORKSPACE_TWO

  await useAppStore.getState().createWorkspace(WORKSPACE_TWO.name, WORKSPACE_TWO.path)

  assert.equal(useAppStore.getState().previewTarget, null)
  assert.equal(useAppStore.getState().editorDirty, false)
})

test('a chat file link declined by the dirty editor changes nothing', async () => {
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    previewTarget: CODE_FILE,
    editorDirty: true,
  })
  fileSearchResults = [
    { name: 'b.ts', path: '/tmp/one/b.ts', relativePath: 'b.ts', matchType: 'name' },
  ]
  answerConfirm(false)

  assert.equal(await openFileFromChat('b.ts'), 'declined')

  assert.equal(useAppStore.getState().previewTarget?.path, CODE_FILE.path)
  assert.equal(useAppStore.getState().editorDirty, true)
})

test('a chat file link that matches no file reports it unresolved', async () => {
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    previewTarget: CODE_FILE,
    editorDirty: false,
  })
  fileSearchResults = []

  assert.equal(await openFileFromChat('models/car.rpf'), 'unresolved')

  assert.equal(useAppStore.getState().previewTarget?.path, CODE_FILE.path)
})

test('a chat file link never opens a file that only shares the name text', async () => {
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    previewTarget: CODE_FILE,
    editorDirty: false,
  })
  fileSearchResults = [
    { name: 'data.ts', path: '/tmp/one/data.ts', relativePath: 'data.ts', matchType: 'name' },
    { name: 'a.ts', path: '/tmp/one/bar/a.ts', relativePath: 'bar/a.ts', matchType: 'name' },
  ]

  assert.equal(await openFileFromChat('foo/a.ts'), 'unresolved')

  assert.equal(useAppStore.getState().previewTarget?.path, CODE_FILE.path)
})

test('a chat link to a missing absolute path in the workspace is unresolved', async () => {
  useAppStore.setState({ activeWorkspace: WORKSPACE_ONE, previewTarget: CODE_FILE, editorDirty: false })
  pathKindResult = { exists: false, isDirectory: false }

  assert.equal(await openFileFromChat('/tmp/one/missing.ts'), 'unresolved')

  assert.equal(useAppStore.getState().previewTarget?.path, CODE_FILE.path)
})

test('a chat link to an existing absolute path in the workspace opens it', async () => {
  useAppStore.setState({ activeWorkspace: WORKSPACE_ONE, previewTarget: null, editorDirty: false })
  pathKindResult = { exists: true, isDirectory: false }

  assert.equal(await openFileFromChat('/tmp/one/src/b.ts'), 'opened')

  assert.equal(useAppStore.getState().previewTarget?.path, '/tmp/one/src/b.ts')
})

test('an accepted chat file link opens the file', async () => {
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    previewTarget: CODE_FILE,
    editorDirty: true,
  })
  fileSearchResults = [
    { name: 'b.ts', path: '/tmp/one/b.ts', relativePath: 'b.ts', matchType: 'name' },
  ]
  answerConfirm(true)

  assert.equal(await openFileFromChat('b.ts'), 'opened')

  assert.equal(useAppStore.getState().previewTarget?.path, '/tmp/one/b.ts')
  assert.equal(useAppStore.getState().editorDirty, false)
})

test('removing a workspace asks first; declining leaves it registered', async () => {
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
  })
  answerConfirm(false)

  await useAppStore.getState().removeWorkspace(WORKSPACE_TWO.id)

  assert.equal(
    calls.some((c) => c.startsWith('removeWorkspace:')),
    false,
    'a declined removal must never reach main'
  )
})

test('removing the active workspace with a dirty editor asks about the edits too', async () => {
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
    previewTarget: CODE_FILE,
    editorDirty: true,
  })
  // Yes to the removal, no to discarding the edits.
  answerConfirms([true, false])

  await useAppStore.getState().removeWorkspace(WORKSPACE_ONE.id)

  assert.equal(
    calls.some((c) => c.startsWith('removeWorkspace:')),
    false,
    'declining the discard must abort the removal'
  )
  assert.equal(useAppStore.getState().previewTarget?.path, CODE_FILE.path)
  assert.equal(useAppStore.getState().editorDirty, true)
})

test('removing an inactive workspace never asks about the editor', async () => {
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
    previewTarget: CODE_FILE,
    editorDirty: true,
  })
  // Only the removal dialog; an unexpected second dialog would hang the test.
  answerConfirm(true)

  await useAppStore.getState().removeWorkspace(WORKSPACE_TWO.id)

  assert.equal(calls.includes(`removeWorkspace:${WORKSPACE_TWO.id}`), true)
  assert.equal(useAppStore.getState().previewTarget?.path, CODE_FILE.path)
  assert.equal(useAppStore.getState().editorDirty, true)
})

test('keeping the active project in the sidebar closes only its tab; activating it shows the tab again', async () => {
  workspaceListResult = [WORKSPACE_ONE, WORKSPACE_TWO]
  activeWorkspaceResult = WORKSPACE_ONE
  const backgroundRuntime = runtimeIn(WORKSPACE_ONE, { runtimeId: 'rt-one', status: 'running', activity: 'working' })
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
    sessionRuntimes: { 'rt-one': backgroundRuntime },
  })
  answerConfirm('alternative')

  await useAppStore.getState().closeProjectTab(WORKSPACE_ONE.id)

  let state = useAppStore.getState()
  assert.equal(calls.some((c) => c.startsWith('removeWorkspace:')), false, 'the project stays registered in main')
  assert.equal(state.activeWorkspace?.id, WORKSPACE_TWO.id, 'the neighbouring tab takes over')
  assert.deepEqual(state.hiddenProjectTabIds, [WORKSPACE_ONE.id])
  assert.deepEqual(projectTabs(state.workspaces, state.projectTabOrder, state.hiddenProjectTabIds).map((w) => w.id), [WORKSPACE_TWO.id])
  assert.equal(state.sessionRuntimes['rt-one'], backgroundRuntime, 'its Pi keeps running')

  assert.equal(await useAppStore.getState().activateWorkspace(WORKSPACE_ONE.id), true)
  state = useAppStore.getState()
  assert.deepEqual(state.hiddenProjectTabIds, [])
})

test('keeping a project in the sidebar is abandoned when the dirty editor is kept', async () => {
  workspaceListResult = [WORKSPACE_ONE, WORKSPACE_TWO]
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
    previewTarget: CODE_FILE,
    editorDirty: true,
  })
  answerConfirms(['alternative', false])

  await useAppStore.getState().closeProjectTab(WORKSPACE_ONE.id)

  assert.equal(useAppStore.getState().activeWorkspace?.id, WORKSPACE_ONE.id)
  assert.deepEqual(useAppStore.getState().hiddenProjectTabIds, [])
  assert.equal(calls.some((c) => c.startsWith('setActiveWorkspace:')), false)
})

test('the last visible tab cannot be closed into the sidebar', async () => {
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
    hiddenProjectTabIds: [WORKSPACE_TWO.id],
  })
  answerConfirm('alternative')

  await useAppStore.getState().closeProjectTab(WORKSPACE_ONE.id)

  assert.equal(useAppStore.getState().activeWorkspace?.id, WORKSPACE_ONE.id)
  assert.deepEqual(useAppStore.getState().hiddenProjectTabIds, [WORKSPACE_TWO.id])
})

test('removing from the tab close dialog still removes the project', async () => {
  workspaceListResult = [WORKSPACE_ONE]
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
  })
  answerConfirm(true)

  await useAppStore.getState().closeProjectTab(WORKSPACE_TWO.id)

  assert.equal(calls.includes(`removeWorkspace:${WORKSPACE_TWO.id}`), true)
  assert.deepEqual(useAppStore.getState().hiddenProjectTabIds, [])
})

test('the tab close dialog names the engine and labels the destructive choice Remove', async () => {
  const worktreeTab: Workspace = { ...WORKSPACE_TWO, kind: 'worktree' }
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, worktreeTab],
    piEngine: 'omp',
  })

  const closing = useAppStore.getState().closeProjectTab(worktreeTab.id)
  const request = useAppStore.getState().confirmRequest
  useAppStore.getState().resolveConfirm(false)
  await closing

  assert.equal(request?.confirmLabel, t('common.remove'))
  assert.equal(request?.alternativeLabel, t('store.confirm.keepInSidebarLabel'))
  assert.match(request?.message ?? '', /its OMP keeps running/)
  assert.equal(calls.some((c) => c.startsWith('removeWorkspace:')), false)
})

test('removing a workspace drops its composer drafts and keeps the others', async (ctx) => {
  const rows = draftStorageRows(ctx, [
    [chatDraftKey(undefined, WORKSPACE_ONE, '/s/one.jsonl'), '{}'],
    [chatDraftKey(undefined, WORKSPACE_ONE, null, 'main'), '{}'],
    [chatDraftKey(undefined, WORKSPACE_TWO, '/s/two.jsonl'), '{}'],
    [`${chatDraftKey(undefined, WORKSPACE_TWO, '/s/two.jsonl')}:send-unconfirmed`, '1'],
    [chatDraftKey(undefined, WORKSPACE_TWO, null, 'split:1'), '{}'],
  ])
  activeWorkspaceResult = WORKSPACE_ONE
  workspaceListResult = [WORKSPACE_ONE]
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
  })
  answerConfirm(true)

  await useAppStore.getState().removeWorkspace(WORKSPACE_TWO.id)

  assert.deepEqual([...rows.keys()].sort(), [
    chatDraftKey(undefined, WORKSPACE_ONE, '/s/one.jsonl'),
    chatDraftKey(undefined, WORKSPACE_ONE, null, 'main'),
  ].sort())
})

test('a declined removal keeps the workspace drafts', async (ctx) => {
  const rows = draftStorageRows(ctx, [
    [chatDraftKey(undefined, WORKSPACE_TWO, '/s/two.jsonl'), '{}'],
  ])
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
  })
  answerConfirm(false)

  await useAppStore.getState().removeWorkspace(WORKSPACE_TWO.id)

  assert.deepEqual([...rows.keys()], [chatDraftKey(undefined, WORKSPACE_TWO, '/s/two.jsonl')])
})

test('creating a duplicate-path workspace asks before activating over a dirty editor', async () => {
  activeWorkspaceResult = WORKSPACE_ONE
  workspaceListResult = [WORKSPACE_ONE, WORKSPACE_TWO]
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
    previewTarget: CODE_FILE,
    editorDirty: true,
  })
  answerConfirm(false)

  await useAppStore.getState().createWorkspace(WORKSPACE_TWO.name, WORKSPACE_TWO.path)

  assert.equal(
    calls.some((c) => c.startsWith('createWorkspace:')),
    false,
    'main activates a duplicate path inside create, so the ask must come before the IPC'
  )
  assert.equal(useAppStore.getState().activeWorkspace?.id, WORKSPACE_ONE.id)
  assert.equal(useAppStore.getState().editorDirty, true)
})

test('a duplicate-path create routes through the full workspace switch', async () => {
  workspaceListResult = [WORKSPACE_ONE, WORKSPACE_TWO]
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
    messages: [{ id: 'old', role: 'user', content: 'from workspace one', timestamp: 0 }],
  })

  await useAppStore.getState().createWorkspace(WORKSPACE_TWO.name, WORKSPACE_TWO.path)

  assert.equal(
    calls.some((c) => c.startsWith('createWorkspace:')),
    false,
    'main would activate inside create, skipping the switch teardown'
  )
  assert.equal(calls.includes(`setActiveWorkspace:${WORKSPACE_TWO.id}`), true)
  assert.deepEqual(
    useAppStore.getState().messages,
    [],
    'the previous workspace chat must clear like any other switch'
  )
})

test('a duplicate-path create switches while Pi keeps working in the background', async () => {
  workspaceListResult = [WORKSPACE_ONE, WORKSPACE_TWO]
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
  })
  enterStreamingState()

  await useAppStore.getState().createWorkspace(WORKSPACE_TWO.name, WORKSPACE_TWO.path)

  assert.equal(calls.some((c) => c.startsWith('createWorkspace:')), false)
  assert.equal(calls.includes(`setActiveWorkspace:${WORKSPACE_TWO.id}`), true)
  assert.equal(useAppStore.getState().isStreaming, false)
})

test('creating the already-active path is a no-op', async () => {
  workspaceListResult = [WORKSPACE_ONE]
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE],
    messages: [{ id: 'keep', role: 'user', content: 'stay', timestamp: 0 }],
  })

  await useAppStore.getState().createWorkspace(WORKSPACE_ONE.name, WORKSPACE_ONE.path)

  assert.equal(calls.length, 0, 'nothing to create and nothing to switch')
  assert.equal(useAppStore.getState().messages[0]?.id, 'keep')
})

test('a new-path create leaves a dirty editor alone', async () => {
  activeWorkspaceResult = WORKSPACE_ONE
  workspaceListResult = [WORKSPACE_ONE]
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE],
    previewTarget: CODE_FILE,
    editorDirty: true,
  })

  await useAppStore.getState().createWorkspace('fresh', '/tmp/fresh')

  assert.equal(calls.includes('createWorkspace:fresh:/tmp/fresh'), true)
  assert.equal(useAppStore.getState().previewTarget?.path, CODE_FILE.path)
  assert.equal(useAppStore.getState().editorDirty, true)
})

test('changing the active workspace folder asks a dirty editor first', async () => {
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    previewTarget: CODE_FILE,
    editorDirty: true,
  })
  answerConfirm(false)

  await useAppStore.getState().changeWorkspaceFolder(WORKSPACE_ONE.id, '/tmp/elsewhere')

  assert.equal(
    calls.some((c) => c.startsWith('changePath:')),
    false,
    'a declined discard must leave the folder unchanged'
  )
  assert.equal(useAppStore.getState().previewTarget?.path, CODE_FILE.path)
  assert.equal(useAppStore.getState().editorDirty, true)
})

test('an accepted active-folder change closes the preview', async () => {
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    previewTarget: CODE_FILE,
    editorDirty: true,
  })
  answerConfirm(true)

  await useAppStore.getState().changeWorkspaceFolder(WORKSPACE_ONE.id, '/tmp/elsewhere')

  assert.equal(calls.includes(`changePath:${WORKSPACE_ONE.id}:/tmp/elsewhere`), true)
  assert.equal(
    useAppStore.getState().previewTarget,
    null,
    'the open file binds the old folder and is unsaveable under the new root'
  )
  assert.equal(useAppStore.getState().editorDirty, false)
})

test('changing the active folder warns while Pi is streaming', async () => {
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({ activeWorkspace: WORKSPACE_ONE })
  enterStreamingState()
  answerConfirm(false)

  await useAppStore.getState().changeWorkspaceFolder(WORKSPACE_ONE.id, '/tmp/elsewhere')

  assert.equal(
    calls.some((c) => c.startsWith('changePath:')),
    false,
    'the restart below would kill the in-flight turn, so declining must abort'
  )
  assert.equal(useAppStore.getState().isStreaming, true)
})

test('an accepted active-folder change restarts a running Pi', async () => {
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({ activeWorkspace: WORKSPACE_ONE, piStatus: 'running' })

  await useAppStore.getState().changeWorkspaceFolder(WORKSPACE_ONE.id, '/tmp/elsewhere')

  assert.equal(calls.includes(`changePath:${WORKSPACE_ONE.id}:/tmp/elsewhere`), true)
  assert.equal(
    calls.includes('pi.restart'),
    true,
    "Pi's cwd is bound at spawn — without a restart it keeps working in the old folder"
  )
})

test('a stopped Pi is not restarted by a folder change', async () => {
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({ activeWorkspace: WORKSPACE_ONE, piStatus: 'stopped' })

  await useAppStore.getState().changeWorkspaceFolder(WORKSPACE_ONE.id, '/tmp/elsewhere')

  assert.equal(calls.includes(`changePath:${WORKSPACE_ONE.id}:/tmp/elsewhere`), true)
  assert.equal(calls.includes('pi.restart'), false)
})

const TRUSTED_MODE: PermissionMode = 'trusted'

test('changing the permission mode warns while Pi is streaming', async () => {
  useAppStore.setState({ piStatus: 'running' })
  enterStreamingState()
  answerConfirm(false)

  await useAppStore.getState().setPermissionMode(TRUSTED_MODE)

  assert.equal(
    calls.some((c) => c.startsWith('saveSettings:') || c === 'pi.restart'),
    false,
    'the restart below would kill the in-flight turn, so declining must abort'
  )
  assert.equal(useAppStore.getState().isStreaming, true)
})

test('an accepted mid-turn permission mode change saves it and restarts Pi', async () => {
  useAppStore.setState({ piStatus: 'running' })
  enterStreamingState()

  const pending = useAppStore.getState().setPermissionMode(TRUSTED_MODE)
  const request = useAppStore.getState().confirmRequest
  assert.ok(request, 'a streaming turn must raise the dialog')
  assert.equal(request.confirmLabel, 'Change anyway')
  assert.match(request.message, /Changing the permission mode restarts Pi/)
  useAppStore.getState().resolveConfirm(true)
  await pending

  assert.deepEqual(calls, [`saveSettings:${TRUSTED_MODE}`, 'pi.restart', 'pi.applyPermissionMode'])
  assert.equal(useAppStore.getState().settings?.permissionMode, TRUSTED_MODE)
})

test('changing the permission mode on an idle Pi restarts it without a dialog', async () => {
  useAppStore.setState({ piStatus: 'running' })

  const pending = useAppStore.getState().setPermissionMode(TRUSTED_MODE)
  assert.equal(useAppStore.getState().confirmRequest, null, 'an idle Pi must not raise a dialog')
  await pending

  assert.deepEqual(
    calls,
    [`saveSettings:${TRUSTED_MODE}`, 'pi.restart', 'pi.applyPermissionMode'],
    'Pi reads the permission mode at spawn — without a restart the old mode stays in force'
  )
})

// A restart that never finishes must fail the test, not hang it.
const RESTART_TEST_DEADLINE_MS = 5000

test('a restart that ends after a workspace switch leaves the new workspace stopped', { timeout: RESTART_TEST_DEADLINE_MS }, async () => {
  activeWorkspaceResult = WORKSPACE_ONE
  workspaceListResult = [WORKSPACE_ONE, WORKSPACE_TWO]
  useAppStore.setState({ activeWorkspace: WORKSPACE_ONE, workspaces: [WORKSPACE_ONE, WORKSPACE_TWO], piStatus: 'running', piPid: 1 })
  let openRestartGate: () => void = () => undefined
  restartGate = new Promise((resolve) => { openRestartGate = resolve })

  const restart = useAppStore.getState().restartPi()
  assert.equal(await useAppStore.getState().activateWorkspace(WORKSPACE_TWO.id), true)
  openRestartGate()
  await restart

  const state = useAppStore.getState()
  assert.equal(state.activeWorkspace?.id, WORKSPACE_TWO.id)
  assert.equal(state.piStatus, 'stopped', "workspace one's restarted process is not workspace two's")
  assert.equal(state.piPid, null)
})

const ACTIVE_RUNTIME: SessionRuntimeInfo = {
  runtimeId: 'active', workspaceId: WORKSPACE_ONE.id, sessionPath: null, sessionId: null,
  status: 'running', pid: 1, error: null, activity: null, active: true,
}

test('applying the permission mode refreshes the active session when main restarted it', async () => {
  useAppStore.setState({
    piStatus: 'stopped',
    sessionRuntimes: { [ACTIVE_RUNTIME.runtimeId]: ACTIVE_RUNTIME },
  })
  permissionModeRestartedRuntimeIds = [ACTIVE_RUNTIME.runtimeId]

  await useAppStore.getState().applyPermissionModeToSessions()

  assert.deepEqual(calls.slice(0, 2), ['pi.applyPermissionMode', 'pi.getStatus'])
  assert.equal(useAppStore.getState().piStatus, 'running', 'main restarted the process, so the status bar must follow')
})

test('applying the permission mode leaves the active session alone when main did not restart it', async () => {
  useAppStore.setState({
    piStatus: 'running',
    sessionRuntimes: { [ACTIVE_RUNTIME.runtimeId]: ACTIVE_RUNTIME },
  })
  permissionModeRestartedRuntimeIds = ['background']

  await useAppStore.getState().applyPermissionModeToSessions()

  assert.deepEqual(calls, ['pi.applyPermissionMode'])
})

test('changing an inactive workspace folder touches neither dialog nor preview', async () => {
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    previewTarget: CODE_FILE,
    editorDirty: true,
  })

  await useAppStore.getState().changeWorkspaceFolder(WORKSPACE_TWO.id, '/tmp/elsewhere')

  assert.equal(calls.includes(`changePath:${WORKSPACE_TWO.id}:/tmp/elsewhere`), true)
  assert.equal(useAppStore.getState().previewTarget?.path, CODE_FILE.path)
  assert.equal(useAppStore.getState().editorDirty, true)
})

test('a chat file link closes a diff pane opened while its search was in flight', async () => {
  useAppStore.setState({ activeWorkspace: WORKSPACE_ONE, chatSidePanel: null })
  fileSearchResults = [
    { name: 'b.ts', path: '/tmp/one/b.ts', relativePath: 'b.ts', matchType: 'name' },
  ]
  // The user opens the diff pane while the search IPC is still out — the
  // pane check must read current state, not the pre-await snapshot.
  fileSearchHook = () => {
    useAppStore.setState({ chatSidePanel: 'diff' })
  }

  await openFileFromChat('b.ts')

  assert.equal(useAppStore.getState().previewTarget?.path, '/tmp/one/b.ts')
  assert.equal(
    useAppStore.getState().chatSidePanel,
    null,
    'the diff pane must make way for the preview it would otherwise hide'
  )
})

test('a chat file link closes the Tasks panel, which hides the preview like the diff', async () => {
  useAppStore.setState({ activeWorkspace: WORKSPACE_ONE, chatSidePanel: 'tasks', previewTarget: null, editorDirty: false })
  fileSearchResults = [
    { name: 'b.ts', path: '/tmp/one/b.ts', relativePath: 'b.ts', matchType: 'name' },
  ]

  await openFileFromChat('b.ts')

  assert.equal(useAppStore.getState().previewTarget?.path, '/tmp/one/b.ts')
  assert.equal(useAppStore.getState().chatSidePanel, null, 'the preview must not open behind the Tasks panel')
})

// ─── Cross-workspace session open (awaitingSession contract) ─────────────────
// The sidebar/session-panel flow is: activateWorkspace({awaitingSession}) then
// switchSession(target). The workspace switch clears the chat; the target is
// very often the new workspace's remembered active session, so the fast path
// must not eat the follow-up click.

test('switchSession loads history even when sessionState already names the target', async () => {
  // Post-workspace-switch state: chat cleared, sessionState already refreshed
  // to the very session the user clicked.
  useAppStore.setState({
    sessionState: sessionStateWith(SESSION_PATH),
    messages: [],
    sessionLoading: false,
  })

  await useAppStore.getState().switchSession(SESSION_PATH)

  assert.equal(
    calls.includes(`switch:${SESSION_PATH}`),
    true,
    'an empty chat means nothing is on screen — the session must load'
  )
})

test('switchSession refocuses without reloading when the session is already on screen', async () => {
  useAppStore.setState({
    composerFocusRequested: false,
    sessionState: sessionStateWith(SESSION_PATH),
    messages: [{ id: 'm1', role: 'user', content: 'hi', timestamp: 0 }],
    sessionLoading: false,
  })

  await useAppStore.getState().switchSession(SESSION_PATH)

  assert.equal(calls.includes(`switch:${SESSION_PATH}`), false)
  assert.equal(useAppStore.getState().currentView, 'chat')
  assert.equal(useAppStore.getState().composerFocusRequested, true)
})

test('leaving chat drops a pending composer focus request', () => {
  useAppStore.setState({ currentView: 'chat', composerFocusRequested: true })

  useAppStore.getState().setCurrentView('settings')

  assert.equal(useAppStore.getState().composerFocusRequested, false)
  useAppStore.getState().setCurrentView('chat')
  assert.equal(
    useAppStore.getState().composerFocusRequested,
    false,
    'returning to chat later must not steal focus from what the user opened'
  )
})

test('the model picker stays open in chat and closes when the user leaves chat', () => {
  useAppStore.setState({ currentView: 'chat', modelPickerOpen: true })
  // Starting the runtime from the picker remounts the composer; the open
  // state lives in the store so the remounted picker is still open.
  useAppStore.setState({ piStatus: 'running' })
  assert.equal(useAppStore.getState().modelPickerOpen, true)

  useAppStore.getState().setCurrentView('settings')

  assert.equal(useAppStore.getState().modelPickerOpen, false)
})

test('a composer focus request raised outside chat is dropped at once', () => {
  // The unmounting composer hands focus on after the view already changed.
  useAppStore.setState({ currentView: 'notes' })
  useAppStore.setState({ composerFocusRequested: true })

  assert.equal(useAppStore.getState().composerFocusRequested, false)
})

test('the cross-workspace open flow loads the clicked session end to end', async () => {
  workspaceListResult = [WORKSPACE_ONE, WORKSPACE_TWO]
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
  })
  // The target workspace's Pi resumes straight onto the very session the user
  // clicked (startPi refreshes sessionState to it) — the arrangement whose
  // refresh/fast-path race used to eat the click and leave an empty chat.
  sessionStateResult = sessionStateWith(SESSION_PATH)

  const ok = await useAppStore.getState().activateWorkspace(WORKSPACE_ID, { awaitingSession: true })
  assert.equal(ok, true)
  await useAppStore.getState().switchSession(SESSION_PATH)

  assert.equal(
    calls.includes(`switch:${SESSION_PATH}`),
    true,
    'the chat was cleared by the workspace switch, so the session must actually load'
  )
})

// ─── openSessionItem (shared sidebar / session-panel / quick-switcher flow) ──

function sessionItemFor(workspace: Workspace): SessionListItem {
  return {
    path: SESSION_PATH,
    name: 'target session',
    preview: null,
    sessionId: 'target-1',
    lastModified: 0,
    messageCount: 1,
    projectPath: workspace.path,
    projectName: workspace.name,
  }
}

test('openSessionItem in the active workspace switches straight to the session', async () => {
  workspaceListResult = [WORKSPACE_ONE]
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE],
    currentView: 'sessions',
  })

  await useAppStore.getState().openSessionItem(sessionItemFor(WORKSPACE_ONE))

  assert.equal(calls.some((c) => c.startsWith('setActiveWorkspace')), false)
  assert.equal(calls.includes(`switch:${SESSION_PATH}`), true)
  assert.equal(useAppStore.getState().currentView, 'chat')
})

test('openSessionItem auto-switches to the owning workspace first', async () => {
  workspaceListResult = [WORKSPACE_ONE, WORKSPACE_TWO]
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
    currentView: 'sessions',
  })

  await useAppStore.getState().openSessionItem(sessionItemFor(WORKSPACE_TWO))

  assert.equal(calls.includes(`setActiveWorkspace:${WORKSPACE_TWO.id}`), true)
  assert.equal(calls.includes(`switch:${SESSION_PATH}`), true)
  assert.equal(useAppStore.getState().currentView, 'chat')
})

// ─── Mid-turn re-attach on workspace switch-back ─────────────────────────────

function enterWorkspacesWithBackgroundTurn(): void {
  workspaceListResult = [WORKSPACE_ONE, WORKSPACE_TWO]
  activeWorkspaceResult = WORKSPACE_ONE
  // The background turn lives in WORKSPACE_TWO's own process, so main's
  // snapshot shows that workspace's active runtime running and working.
  sessionStateResult = sessionStateWith(SESSION_PATH)
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
    sessionRuntimes: { rt: runtimeIn(WORKSPACE_TWO, { status: 'running', active: true, activity: 'working' }) },
    workspaceActivity: { [WORKSPACE_ID]: { state: 'working', since: 1 } },
  })
}

test('openSessionItem switches tabs before opening the requested session', async () => {
  workspaceListResult = [WORKSPACE_ONE, WORKSPACE_TWO]
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
    currentView: 'sessions',
  })
  enterStreamingState()

  await useAppStore.getState().openSessionItem(sessionItemFor(WORKSPACE_TWO))

  assert.equal(calls.includes(`setActiveWorkspace:${WORKSPACE_TWO.id}`), true)
  assert.equal(calls.includes(`switch:${SESSION_PATH}`), true)
  assert.equal(useAppStore.getState().currentView, 'chat')
})

test('openSessionItem creates a workspace for an unknown project path', async () => {
  workspaceListResult = [WORKSPACE_ONE]
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE],
    currentView: 'sessions',
  })

  await useAppStore.getState().openSessionItem(sessionItemFor(WORKSPACE_TWO))

  assert.equal(
    calls.includes(`createWorkspace:${WORKSPACE_TWO.name}:${WORKSPACE_TWO.path}`),
    true,
    'an unknown project path must get a workspace before the session switch'
  )
  assert.equal(calls.includes(`switch:${SESSION_PATH}`), true)
})

// ─── openSessionItem with a Sessions search query (content-match jump) ───────

function sessionItemAtPath(workspace: Workspace, path: string, sessionId: string): SessionListItem {
  return { ...sessionItemFor(workspace), path, sessionId }
}

test('a search-query open registers a jump for the session it opens', async () => {
  workspaceListResult = [WORKSPACE_ONE]
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE],
    currentView: 'sessions',
  })

  await useAppStore.getState().openSessionItem(sessionItemFor(WORKSPACE_ONE), { searchQuery: '  retry  ' })

  assert.equal(calls.includes(`switch:${SESSION_PATH}`), true)
  assert.equal(useAppStore.getState().currentView, 'chat')
  const jump = useAppStore.getState().pendingChatSearchJump
  assert.equal(jump?.query, 'retry', 'the jump carries the actual (trimmed) Sessions query')
  assert.equal(jump?.sessionPath, SESSION_PATH)
  assert.equal(jump?.sessionId, 'target-1')
  assert.ok(jump && jump.nonce > 0, 'each jump click gets a fresh nonce')
})

test('a search-query open across workspaces goes through activation before registering the jump', async () => {
  workspaceListResult = [WORKSPACE_ONE, WORKSPACE_TWO]
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
    currentView: 'sessions',
  })

  await useAppStore.getState().openSessionItem(sessionItemFor(WORKSPACE_TWO), { searchQuery: 'retry' })

  assert.equal(calls.includes(`setActiveWorkspace:${WORKSPACE_TWO.id}`), true)
  assert.equal(calls.includes(`switch:${SESSION_PATH}`), true)
  assert.equal(useAppStore.getState().pendingChatSearchJump?.sessionPath, SESSION_PATH)
})

test('a declined workspace guard registers no jump and opens nothing', async () => {
  workspaceListResult = [WORKSPACE_ONE, WORKSPACE_TWO]
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
    currentView: 'sessions',
    editorDirty: true,
    previewTarget: { path: '/tmp/one/file.ts', name: 'file.ts', kind: 'code' } as PreviewTarget,
  })

  const pending = useAppStore.getState().openSessionItem(sessionItemFor(WORKSPACE_TWO), { searchQuery: 'retry' })
  const { promise: tick, resolve: tickNow } = Promise.withResolvers<void>()
  setImmediate(tickNow)
  await tick
  assert.ok(useAppStore.getState().confirmRequest, 'the dirty-editor guard must be asked first')
  useAppStore.getState().resolveConfirm(false)
  await pending

  assert.equal(useAppStore.getState().pendingChatSearchJump, null, 'a cancelled open leaves no jump behind')
  assert.equal(calls.some((c) => c.startsWith('switch:')), false, 'a declined switch must not reach main')
  assert.equal(useAppStore.getState().currentView, 'sessions', 'the view stays where the user was')
})

test('a plain open supersedes a pending jump and registers none of its own', async () => {
  workspaceListResult = [WORKSPACE_ONE]
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE],
    currentView: 'sessions',
  })

  await useAppStore.getState().openSessionItem(sessionItemFor(WORKSPACE_ONE), { searchQuery: 'retry' })
  assert.ok(useAppStore.getState().pendingChatSearchJump, 'the match click registered its jump')

  await useAppStore.getState().openSessionItem(sessionItemAtPath(WORKSPACE_ONE, '/tmp/session-c.jsonl', 'c-1'))

  assert.equal(calls.includes('switch:/tmp/session-c.jsonl'), true)
  assert.equal(useAppStore.getState().pendingChatSearchJump, null, 'normal opens are unchanged: no jump fires for them')
})

test('a second match click supersedes the first jump', async () => {
  workspaceListResult = [WORKSPACE_ONE]
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE],
    currentView: 'sessions',
  })

  await useAppStore.getState().openSessionItem(sessionItemFor(WORKSPACE_ONE), { searchQuery: 'retry' })
  const firstNonce = useAppStore.getState().pendingChatSearchJump?.nonce
  await useAppStore.getState().openSessionItem(
    sessionItemAtPath(WORKSPACE_ONE, '/tmp/session-c.jsonl', 'c-1'),
    { searchQuery: 'flake' }
  )

  const jump = useAppStore.getState().pendingChatSearchJump
  assert.equal(jump?.sessionPath, '/tmp/session-c.jsonl')
  assert.equal(jump?.query, 'flake')
  assert.ok(jump && firstNonce !== undefined && jump.nonce > firstNonce, 'the newer click wins with a fresh nonce')
})

test('a too-short search query opens normally with no jump', async () => {
  workspaceListResult = [WORKSPACE_ONE]
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE],
    currentView: 'sessions',
  })

  await useAppStore.getState().openSessionItem(sessionItemFor(WORKSPACE_ONE), { searchQuery: 'r' })

  assert.equal(calls.includes(`switch:${SESSION_PATH}`), true, 'the session still opens')
  assert.equal(useAppStore.getState().pendingChatSearchJump, null)
})

test('jumping to the already-open session registers the jump without reloading it', async () => {
  workspaceListResult = [WORKSPACE_ONE]
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE],
    currentView: 'sessions',
    sessionState: sessionStateWith(SESSION_PATH),
    sessionLoading: false,
    messages: [{ id: 'm1', role: 'user', content: 'retry this', timestamp: 0 }],
  })

  await useAppStore.getState().openSessionItem(sessionItemFor(WORKSPACE_ONE), { searchQuery: 'retry' })

  assert.equal(calls.some((c) => c.startsWith('switch:')), false, 'the open session is not switched again')
  assert.equal(useAppStore.getState().pendingChatSearchJump?.sessionPath, SESSION_PATH)
  assert.equal(useAppStore.getState().currentView, 'chat')
})

test('consumeChatSearchJump drops only its own request', async () => {
  workspaceListResult = [WORKSPACE_ONE]
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE],
    currentView: 'sessions',
  })

  await useAppStore.getState().openSessionItem(sessionItemFor(WORKSPACE_ONE), { searchQuery: 'retry' })
  const nonce = useAppStore.getState().pendingChatSearchJump?.nonce
  assert.ok(nonce !== undefined)

  useAppStore.getState().consumeChatSearchJump(nonce + 999)
  assert.ok(useAppStore.getState().pendingChatSearchJump, 'a stale consume leaves the newer request alone')

  useAppStore.getState().consumeChatSearchJump(nonce)
  assert.equal(useAppStore.getState().pendingChatSearchJump, null)
})

test('switching into a working workspace shows the indicator and marks the attach', async () => {
  enterWorkspacesWithBackgroundTurn()

  const ok = await useAppStore.getState().activateWorkspace(WORKSPACE_ID)

  assert.equal(ok, true)
  const state = useAppStore.getState()
  assert.equal(state.isStreaming, true, 'a running background turn must not render as an idle chat')
  assert.equal(state.reattachedMidTurn, true)
})

test('switching into an idle workspace attaches nothing', async () => {
  enterWorkspacesWithBackgroundTurn()
  useAppStore.setState({ workspaceActivity: {}, sessionRuntimes: { rt: runtimeIn(WORKSPACE_TWO, { status: 'running', active: true }) } })

  await useAppStore.getState().activateWorkspace(WORKSPACE_ID)

  const state = useAppStore.getState()
  assert.equal(state.isStreaming, false)
  assert.equal(state.reattachedMidTurn, false)
})

test('reopening a working session keeps the mid-turn attach armed', async () => {
  // The runtime main hands back is already mid-turn. The hydration that
  // follows tears the chat down (clearMessages resets every per-turn field),
  // so the attach must be armed after it — otherwise the reply streams into a
  // chat that looks idle and the turn end commits only the post-switch suffix.
  workspaceListResult = [WORKSPACE_TWO]
  activeWorkspaceResult = WORKSPACE_TWO
  useAppStore.setState({ activeWorkspace: WORKSPACE_TWO, workspaces: [WORKSPACE_TWO] })
  switchResult = runtimeIn(WORKSPACE_TWO, {
    runtimeId: 'rt-working',
    sessionId: 'session-working',
    status: 'running',
    pid: 11,
    activity: 'working',
    active: true,
  })

  await useAppStore.getState().switchSession(SESSION_PATH, WORKSPACE_TWO.path)
  // The hydration switchSession fires is not awaited; let it settle so the
  // assertions see the state the user is left looking at.
  await new Promise((resolve) => setTimeout(resolve, 20))

  const state = useAppStore.getState()
  assert.equal(calls.includes('getMessages'), true, 'the persisted history still has to load')
  assert.equal(state.isStreaming, true, 'a session reopened mid-turn must not render as idle')
  assert.equal(state.reattachedMidTurn, true, 'the turn end has to backfill the prefix the stream missed')
})

test('reopening an idle session arms no attach', async () => {
  workspaceListResult = [WORKSPACE_TWO]
  activeWorkspaceResult = WORKSPACE_TWO
  useAppStore.setState({ activeWorkspace: WORKSPACE_TWO, workspaces: [WORKSPACE_TWO] })
  switchResult = runtimeIn(WORKSPACE_TWO, {
    runtimeId: 'rt-idle',
    sessionId: 'session-idle',
    status: 'running',
    pid: 12,
    active: true,
  })

  await useAppStore.getState().switchSession(SESSION_PATH, WORKSPACE_TWO.path)
  await new Promise((resolve) => setTimeout(resolve, 20))

  const state = useAppStore.getState()
  assert.equal(state.isStreaming, false)
  assert.equal(state.reattachedMidTurn, false, 'an idle runtime must not trigger a backfill on the next turn')
})

test('agent_end after a mid-turn attach backfills from the session', async () => {
  enterWorkspacesWithBackgroundTurn()
  await useAppStore.getState().activateWorkspace(WORKSPACE_ID)
  // The switch hydrates without waiting; let that load settle first.
  await new Promise((resolve) => setTimeout(resolve, 20))
  const loadsBefore = calls.filter((c) => c === 'getMessages').length

  useAppStore.getState().handlePiEvent({ type: 'agent_end', messages: [] })
  await new Promise((resolve) => setTimeout(resolve, 20))

  const state = useAppStore.getState()
  assert.equal(state.reattachedMidTurn, false)
  assert.equal(state.isStreaming, false)
  assert.equal(
    calls.filter((c) => c === 'getMessages').length,
    loadsBefore + 1,
    'the stream buffers missed the pre-attach output — the session is the source of truth'
  )
})

test('the active runtime going quiet after an attach stops the indicator and backfills', async () => {
  enterWorkspacesWithBackgroundTurn()
  await useAppStore.getState().activateWorkspace(WORKSPACE_ID)
  // The switch hydrates without waiting; let that load settle first.
  await new Promise((resolve) => setTimeout(resolve, 20))
  const loadsBefore = calls.filter((c) => c === 'getMessages').length

  // The turn ended during the switch: its agent_end was filtered while the
  // manager was not yet active, so only the runtime snapshot reports it.
  useAppStore.getState().handleSessionRuntime(runtimeIn(WORKSPACE_TWO, { status: 'running', active: true, activity: 'completed' }))
  await new Promise((resolve) => setTimeout(resolve, 20))

  const state = useAppStore.getState()
  assert.equal(state.isStreaming, false)
  assert.equal(state.reattachedMidTurn, false)
  assert.equal(calls.filter((c) => c === 'getMessages').length, loadsBefore + 1)
})

test('opening a mid-turn session row leaves the other runtime working', async () => {
  enterWorkspacesWithBackgroundTurn()
  sessionStateResult = sessionStateWith(SESSION_PATH)
  switchResult = {
    runtimeId: 'rt-opened',
    workspaceId: WORKSPACE_TWO.id,
    sessionPath: SESSION_PATH,
    sessionId: 'session-2',
    status: 'stopped',
    pid: null,
    error: null,
    activity: null,
    active: true,
  }

  await useAppStore.getState().openSessionItem(sessionItemFor(WORKSPACE_TWO))

  const state = useAppStore.getState()
  assert.equal(calls.includes(`switch:${SESSION_PATH}`), true)
  assert.equal(state.sessionLoading, true, 'hydration defers until the runtime reports running')
  assert.equal(state.isStreaming, false, 'the selected session starts idle until its own events arrive')

  // Main finishes spawning the selected runtime; its running event hydrates.
  useAppStore.getState().handleSessionRuntime({
    runtimeId: 'rt-opened',
    workspaceId: WORKSPACE_TWO.id,
    sessionPath: SESSION_PATH,
    sessionId: 'session-2',
    status: 'running',
    pid: 7,
    error: null,
    activity: null,
    active: true,
  })
  // Flush the microtask chain the fire-and-forget hydration rides on — no
  // wall-clock wait needed for a mocked getMessages.
  await Promise.resolve()
  await Promise.resolve()

  assert.equal(calls.includes('getMessages'), true, 'the running event hydrates history')
  assert.equal(useAppStore.getState().sessionLoading, false)
})

test('opening a different session mid-turn does not prompt or stop the other runtime', async () => {
  enterWorkspacesWithBackgroundTurn()
  sessionStateResult = sessionStateWith('/tmp/other-turn-session.jsonl')

  await useAppStore.getState().openSessionItem(sessionItemFor(WORKSPACE_TWO))

  assert.equal(calls.includes(`switch:${SESSION_PATH}`), true)
  assert.equal(useAppStore.getState().reattachedMidTurn, false)
})

test('a background runtime never blocks session navigation with a warning', async () => {
  enterWorkspacesWithBackgroundTurn()
  sessionStateResult = sessionStateWith('/tmp/other-turn-session.jsonl')

  await useAppStore.getState().openSessionItem(sessionItemFor(WORKSPACE_TWO))

  assert.equal(calls.includes(`switch:${SESSION_PATH}`), true)
  assert.equal(useAppStore.getState().confirmRequest, null)
})

test('a mid-turn message_end preserves the chat without a history reload', async () => {
  enterWorkspacesWithBackgroundTurn()
  await useAppStore.getState().activateWorkspace(WORKSPACE_ID)
  // The switch hydrates without waiting; let that load settle first.
  await new Promise((resolve) => setTimeout(resolve, 20))
  const loadsBefore = calls.filter((c) => c === 'getMessages').length

  // The final event already contains the complete body, including the prefix
  // emitted before attachment. Reloading here would erase the next live chunk.
  useAppStore.getState().handlePiEvent({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Full response' }] } })
  await new Promise((resolve) => setTimeout(resolve, 20))

  const state = useAppStore.getState()
  assert.equal(state.reattachedMidTurn, true)
  assert.equal(state.isStreaming, true, 'the turn is still running — the UI must not look idle')
  assert.equal(state.messages.at(-1)?.content, 'Full response')
  assert.equal(calls.filter((c) => c === 'getMessages').length, loadsBefore)
})

test('an active-runtime broadcast arms the attach for a renderer that booted mid-turn', async () => {
  // Ctrl+R mid-turn: the fresh renderer is idle while Pi still streams.
  workspaceListResult = [WORKSPACE_TWO]
  activeWorkspaceResult = WORKSPACE_TWO
  useAppStore.setState({ activeWorkspace: WORKSPACE_TWO, workspaces: [WORKSPACE_TWO] })

  useAppStore.getState().handleSessionRuntime(runtimeIn(WORKSPACE_TWO, { status: 'running', active: true, activity: 'working', sessionPath: null }))

  const state = useAppStore.getState()
  assert.equal(state.isStreaming, true)
  assert.equal(state.reattachedMidTurn, true)
})

test('the boot arm stays out of session-change teardown windows', async () => {
  workspaceListResult = [WORKSPACE_TWO]
  activeWorkspaceResult = WORKSPACE_TWO
  useAppStore.setState({
    activeWorkspace: WORKSPACE_TWO,
    workspaces: [WORKSPACE_TWO],
    sessionLoading: true,
  })

  useAppStore.getState().handleSessionRuntime(runtimeIn(WORKSPACE_TWO, { status: 'running', active: true, activity: 'working', sessionPath: null }))

  assert.equal(useAppStore.getState().reattachedMidTurn, false)
})

test('session navigation does not require workspace re-attachment', async () => {
  enterWorkspacesWithBackgroundTurn()
  sessionStateResult = sessionStateWith(SESSION_PATH)
  await useAppStore.getState().openSessionItem(sessionItemFor(WORKSPACE_TWO))

  assert.equal(useAppStore.getState().reattachedMidTurn, false)
  assert.equal(useAppStore.getState().isStreaming, false)
})

test('a live on-screen stream is never re-attached over', async () => {
  // Same-workspace navigation back to the streaming session: the fast path
  // short-circuits (session already on screen) and the live stream needs no
  // attach — reattachedMidTurn stays clear so no spurious backfill runs.
  enterWorkspacesWithBackgroundTurn()
  activeWorkspaceResult = WORKSPACE_TWO
  useAppStore.setState({
    activeWorkspace: WORKSPACE_TWO,
    isStreaming: true,
    sessionState: sessionStateWith(SESSION_PATH),
    messages: [{ id: 'm1', role: 'user', content: 'hi', timestamp: 0 }],
  })

  await useAppStore.getState().openSessionItem(sessionItemFor(WORKSPACE_TWO))

  assert.equal(useAppStore.getState().reattachedMidTurn, false)
  assert.equal(useAppStore.getState().isStreaming, true)
})

test('an activity update that still shows working keeps the attach alive', async () => {
  enterWorkspacesWithBackgroundTurn()
  await useAppStore.getState().activateWorkspace(WORKSPACE_ID)
  // The switch hydrates without waiting; let that load settle first.
  await new Promise((resolve) => setTimeout(resolve, 20))
  const loadsBefore = calls.filter((c) => c === 'getMessages').length

  useAppStore.getState().handleWorkspaceActivity({ [WORKSPACE_ID]: { state: 'working', since: 2 } })
  await new Promise((resolve) => setTimeout(resolve, 20))

  const state = useAppStore.getState()
  assert.equal(state.isStreaming, true)
  assert.equal(state.reattachedMidTurn, true)
  assert.equal(calls.filter((c) => c === 'getMessages').length, loadsBefore)
})

// ─── A New Task prompt the engine refused ────────────────────────────────────
// Main sends a New Task's prompt itself, so the renderer learns of a refusal
// only from the runtime snapshot, and the refused prompt never reaches the
// session history.

const NO_KEY = 'No API key found for anthropic.'

// The launched task's 'working' snapshot armed the attach, as in launchTask.
function enterLaunchedTask(): void {
  workspaceListResult = [WORKSPACE_TWO]
  activeWorkspaceResult = WORKSPACE_TWO
  useAppStore.setState({
    activeWorkspace: WORKSPACE_TWO,
    workspaces: [WORKSPACE_TWO],
    activeSessionRuntimeId: 'rt',
    piStatus: 'running',
    isStreaming: true,
    reattachedMidTurn: true,
  })
}

function refusedTask(overrides: Partial<SessionRuntimeInfo> = {}): SessionRuntimeInfo {
  return runtimeIn(WORKSPACE_TWO, { status: 'running', active: true, activity: 'failed', promptRefusal: NO_KEY, ...overrides })
}

function chatLines(): Array<[string, string]> {
  return useAppStore.getState().messages.map((message) => [message.role, message.content])
}

test('a refused task prompt ends the working view and says why in the task chat', async () => {
  enterLaunchedTask()

  useAppStore.getState().handleSessionRuntime(refusedTask())
  await new Promise((resolve) => setTimeout(resolve, 20))

  const state = useAppStore.getState()
  assert.equal(state.isStreaming, false, 'no turn runs for a refused prompt')
  assert.equal(state.reattachedMidTurn, false)
  assert.deepEqual(chatLines(), [['system', `Error: ${NO_KEY}`]])
})

test('the refusal stays in the task chat when its history loads again', async () => {
  enterLaunchedTask()
  useAppStore.getState().handleSessionRuntime(refusedTask())
  await new Promise((resolve) => setTimeout(resolve, 20))

  await useAppStore.getState().reloadActiveSession({ refreshList: false })

  assert.deepEqual(chatLines(), [['system', `Error: ${NO_KEY}`]])
})

test('a task refused in the background shows why once its chat opens', async () => {
  workspaceListResult = [WORKSPACE_TWO]
  activeWorkspaceResult = WORKSPACE_TWO
  useAppStore.setState({ activeWorkspace: WORKSPACE_TWO, workspaces: [WORKSPACE_TWO] })
  useAppStore.getState().handleSessionRuntime(refusedTask({ active: false }))
  assert.deepEqual(chatLines(), [], 'the chat on screen belongs to another session')

  switchResult = refusedTask()
  await useAppStore.getState().switchSession(SESSION_PATH, WORKSPACE_TWO.path)
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.deepEqual(chatLines(), [['system', `Error: ${NO_KEY}`]])
})

// OMP also reports the refusal in a prompt_result event, which can reach the
// renderer before the snapshot does.
test('a refusal the chat already shows from OMP is not repeated by the snapshot', async () => {
  enterLaunchedTask()
  useAppStore.getState().handlePiEvent({
    type: 'prompt_result', agentInvoked: false, status: 'error', error: { message: NO_KEY },
  } as PiRpcEvent)

  useAppStore.getState().handleSessionRuntime(refusedTask())
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.deepEqual(chatLines(), [['system', `Error: ${NO_KEY}`]])
})

test('a task whose prompt was not refused shows no refusal', async () => {
  enterLaunchedTask()

  useAppStore.getState().handleSessionRuntime(refusedTask({ activity: 'completed', promptRefusal: undefined }))
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.equal(useAppStore.getState().isStreaming, false)
  assert.deepEqual(chatLines(), [])
})

// ─── Deleting the session on screen ──────────────────────────────────────────
// SESSION_DELETE closes the deleted session's runtime before unlinking the
// file. That close promotes a sibling runtime in the same workspace and
// broadcasts it as active, so the renderer has to follow the promotion.

function activeWorkspaceShowing(sessionFile: string): void {
  workspaceListResult = [WORKSPACE_ONE]
  activeWorkspaceResult = WORKSPACE_ONE
  useAppStore.setState({
    activeWorkspace: WORKSPACE_ONE,
    workspaces: [WORKSPACE_ONE],
    sessionState: sessionStateWith(sessionFile),
  })
}

test('deleting the session on screen opens the runtime main promoted', async (ctx) => {
  const rows = draftStorageRows(ctx, [
    [chatDraftKey(undefined, WORKSPACE_ONE, SESSION_PATH), '{}'],
    [`${chatDraftKey(undefined, WORKSPACE_ONE, SESSION_PATH)}:send-unconfirmed`, '1'],
    [chatDraftKey(undefined, WORKSPACE_ONE, REPLACEMENT_SESSION_PATH), '{}'],
  ])
  activeWorkspaceShowing(SESSION_PATH)
  sessionDeleteResult = { ok: true, method: 'trash', replacementSessionPath: REPLACEMENT_SESSION_PATH }

  const result = await useAppStore.getState().deleteSession(sessionItemFor(WORKSPACE_ONE))

  assert.equal(result.ok, true)
  assert.deepEqual([...rows.keys()], [chatDraftKey(undefined, WORKSPACE_ONE, REPLACEMENT_SESSION_PATH)],
    'the deleted session\'s draft is cleared with it; the sibling\'s stays')
  assert.equal(
    calls.includes(`switch:${REPLACEMENT_SESSION_PATH}`),
    true,
    'the chat must land on the sibling main already made active'
  )
  assert.equal(
    calls.includes('createNew'),
    false,
    'a third runtime would steal activation from the promoted sibling'
  )
})

test('deleting the last session in the workspace falls back to a new one', async () => {
  activeWorkspaceShowing(SESSION_PATH)
  sessionDeleteResult = { ok: true, method: 'trash', replacementSessionPath: null }

  await useAppStore.getState().deleteSession(sessionItemFor(WORKSPACE_ONE))

  assert.equal(calls.includes('createNew'), true, 'nothing is left to show, so the empty view needs a runtime')
  assert.equal(calls.some((c) => c.startsWith('switch:')), false)
})

test('deleting a session that is not on screen leaves the chat alone', async () => {
  activeWorkspaceShowing(REPLACEMENT_SESSION_PATH)
  sessionDeleteResult = { ok: true, method: 'trash', replacementSessionPath: REPLACEMENT_SESSION_PATH }

  await useAppStore.getState().deleteSession(sessionItemFor(WORKSPACE_ONE))

  assert.equal(calls.includes(`deleteSession:${SESSION_PATH}`), true)
  assert.equal(calls.includes('createNew'), false, 'deleting a background session must not replace the chat')
  assert.equal(calls.some((c) => c.startsWith('switch:')), false)
})

// ─── Boot/reload recovery ────────────────────────────────────────────────────

test('recoverPendingPrompts applies the counts snapshot and flushes the active workspace', async () => {
  pendingPromptsSnapshot = { 'ws-9': 2 }
  activeWorkspaceResult = WORKSPACE_TWO

  await useAppStore.getState().recoverPendingPrompts()

  assert.deepEqual(useAppStore.getState().pendingPromptCounts, { 'ws-9': 2 })
  assert.equal(
    calls.includes(`flushPendingPrompts:${WORKSPACE_TWO.id}`),
    true,
    'a reload leaves the dialog slot empty while main still holds the prompt'
  )
})

test('recoverPendingPrompts applies the workspace-activity snapshot', async () => {
  workspaceActivitySnapshot = { 'ws-9': { state: 'completed', since: 123 } }
  activeWorkspaceResult = WORKSPACE_TWO

  await useAppStore.getState().recoverPendingPrompts()

  assert.deepEqual(useAppStore.getState().workspaceActivity, {
    'ws-9': { state: 'completed', since: 123 },
  })
})

test('a rejected activity snapshot does not block prompt recovery', async () => {
  workspaceActivityFailure = 'activity bridge gone'
  pendingPromptsSnapshot = { 'ws-9': 2 }
  activeWorkspaceResult = WORKSPACE_TWO

  await assert.doesNotReject(() => useAppStore.getState().recoverPendingPrompts())

  assert.deepEqual(useAppStore.getState().pendingPromptCounts, { 'ws-9': 2 })
  assert.equal(calls.includes(`flushPendingPrompts:${WORKSPACE_TWO.id}`), true)
})

test('recoverPendingPrompts flushes nothing when no workspace is active', async () => {
  pendingPromptsSnapshot = { 'ws-9': 1 }
  activeWorkspaceResult = null

  await useAppStore.getState().recoverPendingPrompts()

  assert.deepEqual(useAppStore.getState().pendingPromptCounts, { 'ws-9': 1 })
  assert.equal(calls.some((c) => c.startsWith('flushPendingPrompts')), false)
})

test('recoverPendingPrompts swallows a rejected snapshot', async () => {
  pendingPromptsFailure = 'pending-prompts bridge gone'
  activeWorkspaceResult = WORKSPACE_TWO

  await assert.doesNotReject(() => useAppStore.getState().recoverPendingPrompts())

  assert.deepEqual(
    useAppStore.getState().pendingPromptCounts,
    {},
    'a failed recovery must leave the counts untouched'
  )
  assert.equal(calls.some((c) => c.startsWith('flushPendingPrompts')), false)
})

// ─── Extension UI stacking ───────────────────────────────────────────────────

// A toast and a blocking dialog can be on screen together. At the same tier the
// dialog's full-screen backdrop paints over the toast, so the click aimed at the
// toast lands on the backdrop and cancels the dialog — a permanent tool denial.
test('the notify toast sits above the blocking dialog backdrop', () => {
  assert.ok(
    NOTIFY_TOAST_Z_INDEX > DIALOG_OVERLAY_Z_INDEX,
    'a toast at or below the backdrop tier turns a toast click into a hard deny'
  )
})

// The bottom corner is the composer. A toast that an extension sends on every
// session start would sit on the model picker there.
test('the notify toast sits at the top right, clear of the composer', () => {
  const classes = NOTIFY_TOAST_POSITION_CLASS.split(' ')
  assert.ok(classes.includes('fixed'))
  assert.ok(classes.some((c) => c.startsWith('top-')), 'the toast is anchored to the top')
  assert.ok(classes.some((c) => c.startsWith('right-')), 'the toast is anchored to the right')
  assert.equal(classes.some((c) => c.startsWith('bottom-')), false, 'a bottom anchor covers the composer')
})

// ─── Settings auto-save drafts ───────────────────────────────────────────────

// Settings save by themselves. A key the user changed again while the save ran
// must stay in the draft, or that newer value would never reach the disk.
test('settleSettingsDraft keeps only keys that changed after the save', () => {
  useAppStore.setState({ settingsDraft: { piEngine: 'pi', uiFontFamily: 'Fira Code' } })
  useAppStore.getState().settleSettingsDraft({ piEngine: 'pi', uiFontFamily: 'Fira' })
  assert.deepEqual(useAppStore.getState().settingsDraft, { uiFontFamily: 'Fira Code' })
  useAppStore.getState().settleSettingsDraft({ uiFontFamily: 'Fira Code' })
  assert.deepEqual(useAppStore.getState().settingsDraft, {})
})

test('settlePermissionRulesDraft clears a scope only when its rules are the ones written', () => {
  const written: PermissionRule[] = [{ action: 'deny', tool: 'bash' }]
  const newer: PermissionRule[] = [{ action: 'deny', tool: 'bash' }, { action: 'allow', tool: 'read' }]
  useAppStore.getState().clearSettingsDraft()
  useAppStore.getState().setPermissionRulesDraft('global', newer)
  useAppStore.getState().settlePermissionRulesDraft('global', written)
  assert.equal(useAppStore.getState().permissionRulesDrafts.global, newer)
  useAppStore.getState().settlePermissionRulesDraft('global', newer)
  assert.equal(useAppStore.getState().permissionRulesDrafts.global, null)
})

// ─── View scopes (sessions + workflow panel) ─────────────────────────────────

// The sessions scope is lifted into the store so SessionPanel remounts (every
// navigation) can't drop it and sidebar entry points can set it explicitly.
test('setSessionsScope toggles the sessions view scope', () => {
  assert.equal(useAppStore.getState().sessionsScope, 'all')
  useAppStore.getState().setSessionsScope('current')
  assert.equal(useAppStore.getState().sessionsScope, 'current')
  useAppStore.getState().setSessionsScope('all')
  assert.equal(useAppStore.getState().sessionsScope, 'all')
})

test('openWorkflowRunsForWorkspace opens a project scope and clears session scope', () => {
  useAppStore.getState().openWorkflowRunsForWorkspace(WORKSPACE_ONE.id)
  const state = useAppStore.getState()
  assert.equal(state.workflowPanelOpen, true)
  assert.equal(state.workflowPanelWorkspaceId, WORKSPACE_ONE.id)
  assert.equal(state.workflowPanelFilter, null)
})

test('openWorkflowRunsForWorkspace(null) opens the global scope (Tools entry)', () => {
  useAppStore.getState().openWorkflowRunsForWorkspace(null)
  const state = useAppStore.getState()
  assert.equal(state.workflowPanelOpen, true)
  assert.equal(state.workflowPanelWorkspaceId, null)
  assert.equal(state.workflowPanelFilter, null)
})

test('openWorkflowRunsForSession overrides a project scope (session wins)', () => {
  useAppStore.getState().openWorkflowRunsForWorkspace(WORKSPACE_ONE.id)
  useAppStore.getState().openWorkflowRunsForSession('01b2b3c4-d5e6-4f70-a8b9-0c1d2e3f4a5b')
  const state = useAppStore.getState()
  assert.equal(state.workflowPanelWorkspaceId, null)
  assert.equal(state.workflowPanelFilter, '01b2b3c4-d5e6-4f70-a8b9-0c1d2e3f4a5b')
})

test('setWorkflowPanelOpen: direct open clears scope, close preserves it', () => {
  useAppStore.getState().openWorkflowRunsForWorkspace(WORKSPACE_ONE.id)
  useAppStore.getState().setWorkflowPanelOpen(false)
  assert.equal(useAppStore.getState().workflowPanelOpen, false)
  assert.equal(
    useAppStore.getState().workflowPanelWorkspaceId,
    WORKSPACE_ONE.id,
    'closing must preserve the scope so a reopen stays in the same project'
  )
  useAppStore.getState().setWorkflowPanelOpen(true)
  assert.equal(useAppStore.getState().workflowPanelWorkspaceId, null)
  assert.equal(useAppStore.getState().workflowPanelFilter, null)
})
