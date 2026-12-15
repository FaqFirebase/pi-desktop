import { before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import type { PiMessageUpdateEvent, PiRpcEvent } from '../../shared/ipc-contracts'
import { placeStreamedDelta } from './streamed-delta'

type AppStore = typeof import('./store')['useAppStore']
let useAppStore: AppStore

before(async () => {
  ;(globalThis as unknown as { window: unknown }).window = {
    piDesktop: { session: { getStats: async () => null } },
  }
  ;({ useAppStore } = await import('./store'))
})

beforeEach(() => {
  useAppStore.setState({
    messages: [],
    timelineEvents: [],
    isStreaming: true,
    streamingContent: '',
    streamingThinking: '',
    streamingToolCalls: new Map(),
    subagentTasks: [],
    reattachedMidTurn: false,
  })
})

function emit(event: PiRpcEvent): void {
  useAppStore.getState().handlePiEvent(event)
}

function update(assistantMessageEvent: PiMessageUpdateEvent['assistantMessageEvent']): void {
  emit({ type: 'message_update', assistantMessageEvent })
}

test('tool argument streaming is visible before execution starts', () => {
  const toolCall = { type: 'toolCall', id: 'write-1', name: 'write', arguments: {} }
  const named = { id: toolCall.id, name: toolCall.name }
  update({ type: 'toolcall_start', contentIndex: 1, toolCall: named })

  assert.equal(useAppStore.getState().streamingToolCalls.get(toolCall.id)?.name, 'write')
  assert.equal(useAppStore.getState().streamingToolCalls.get(toolCall.id)?.isExecuting, true)

  update({ type: 'toolcall_delta', contentIndex: 1, toolCall: named, delta: '{"path":' })
  update({ type: 'toolcall_delta', contentIndex: 1, toolCall: named, delta: '"test.ts"}' })
  assert.equal(useAppStore.getState().streamingToolCalls.get(toolCall.id)?.args, '{"path":"test.ts"}')

  const completed = { ...toolCall, arguments: { path: 'test.ts', content: 'export {}' } }
  update({ type: 'toolcall_end', contentIndex: 1, toolCall: completed })
  assert.equal(useAppStore.getState().streamingToolCalls.get(toolCall.id)?.args, JSON.stringify(completed.arguments))

  emit({ type: 'message_end', message: { role: 'assistant', content: [completed] } })
  assert.equal(useAppStore.getState().streamingToolCalls.get(toolCall.id)?.isExecuting, true)
  assert.equal(useAppStore.getState().messages.length, 0)

  emit({ type: 'tool_execution_start', toolCallId: toolCall.id, toolName: 'write', args: completed.arguments })
  emit({
    type: 'tool_execution_end', toolCallId: toolCall.id, toolName: 'write',
    result: { content: [{ type: 'text', text: 'File written' }], details: {} }, isError: false,
  })
  emit({ type: 'message_end', message: { role: 'toolResult', toolCallId: toolCall.id, content: [] } })
  emit({ type: 'turn_end', message: { role: 'assistant', content: [completed] }, toolResults: [] })

  const calls = useAppStore.getState().messages.flatMap((message) => message.toolCalls ?? [])
  assert.equal(calls.length, 1, 'argument streaming and execution must produce only one tool call')
  assert.equal(calls[0].arguments, JSON.stringify(completed.arguments))
  assert.equal(calls[0].result, 'File written')
})

test('streamed text waits for a frame and is dropped when the chat changes first', () => {
  const frames: Array<() => void> = []
  const scope = globalThis as unknown as { requestAnimationFrame?: unknown; cancelAnimationFrame?: unknown }
  scope.requestAnimationFrame = (callback: () => void) => frames.push(callback)
  scope.cancelAnimationFrame = () => {}
  const paint = (): void => { for (const callback of frames.splice(0)) callback() }
  try {
    useAppStore.setState({ activeSessionRuntimeId: 'A' })
    const receive = useAppStore.getState().receivePiEvent
    receive({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Hello', offset: 0 } })
    receive({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: ' world', offset: 5 } })
    assert.equal(useAppStore.getState().streamingContent, '')
    paint()
    assert.equal(useAppStore.getState().streamingContent, 'Hello world')

    receive({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '!', offset: 11 } })
    useAppStore.setState({ activeSessionRuntimeId: 'B', streamingContent: '' })
    paint()
    assert.equal(useAppStore.getState().streamingContent, '')
  } finally {
    delete scope.requestAnimationFrame
    delete scope.cancelAnimationFrame
    useAppStore.setState({ activeSessionRuntimeId: null })
  }
})

test('one completed tool does not clear another running tool or its subagent progress', () => {
  emit({ type: 'tool_execution_start', toolCallId: 'read-1', toolName: 'read', args: { path: 'test.ts' } })
  emit({ type: 'tool_execution_start', toolCallId: 'agent-1', toolName: 'subagent', args: { agent: 'reviewer', task: 'Review changes' } })
  emit({
    type: 'tool_execution_end', toolCallId: 'read-1', toolName: 'read',
    result: { content: [{ type: 'text', text: 'file contents' }], details: {} }, isError: false,
  })
  emit({
    type: 'message_end',
    message: { role: 'toolResult', toolCallId: 'read-1', content: [{ type: 'text', text: 'file contents' }] },
  })

  assert.equal(useAppStore.getState().streamingToolCalls.get('agent-1')?.isExecuting, true)
  assert.equal(useAppStore.getState().streamingToolCalls.get('read-1')?.result, 'file contents')
  assert.equal(useAppStore.getState().subagentTasks[0]?.status, 'running')
  assert.equal(useAppStore.getState().timelineEvents.some((event) => event.type === 'assistant_message'), false)

  emit({
    type: 'tool_execution_update', toolCallId: 'agent-1', toolName: 'subagent', args: {},
    partialResult: { content: [{ type: 'text', text: 'Checking changes' }], details: {} },
  })
  assert.equal(useAppStore.getState().streamingToolCalls.get('agent-1')?.result, 'Checking changes')

  emit({
    type: 'tool_execution_end', toolCallId: 'agent-1', toolName: 'subagent',
    result: { content: [{ type: 'text', text: 'Review complete' }], details: {} }, isError: false,
  })
  emit({
    type: 'message_end',
    message: { role: 'toolResult', toolCallId: 'agent-1', content: [{ type: 'text', text: 'Review complete' }] },
  })
  emit({ type: 'turn_end', message: { role: 'assistant', content: [] }, toolResults: [] })

  const state = useAppStore.getState()
  assert.deepEqual(state.messages.filter((message) => message.role === 'toolResult').map((message) => message.content), [
    'file contents', 'Review complete',
  ])
  assert.equal(state.streamingToolCalls.size, 0)
  assert.equal(state.subagentTasks[0]?.status, 'done')
  assert.equal(state.isStreaming, true)

  update({ type: 'text_delta', delta: 'All checked.' })
  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'All checked.' }] } })
  emit({ type: 'turn_end', message: { role: 'assistant', content: [] }, toolResults: [] })
  emit({ type: 'agent_end', messages: [] })
  assert.equal(useAppStore.getState().messages.filter((message) => message.content === 'All checked.').length, 1)
  assert.equal(useAppStore.getState().isStreaming, false)
})

test('a committed tool result keeps the images the tool returned', () => {
  const image = { type: 'image', mimeType: 'image/png', data: 'abc123' }
  emit({ type: 'tool_execution_start', toolCallId: 'read-1', toolName: 'read', args: { path: 'shot.png' } })
  emit({
    type: 'tool_execution_end', toolCallId: 'read-1', toolName: 'read',
    result: { content: [{ type: 'text', text: 'Read image file [image/png]' }, image], details: {} }, isError: false,
  })
  emit({ type: 'tool_execution_start', toolCallId: 'shot-1', toolName: 'screenshot', args: {} })
  emit({
    type: 'tool_execution_end', toolCallId: 'shot-1', toolName: 'screenshot',
    result: { content: [image], details: {} }, isError: false,
  })
  emit({ type: 'turn_end', message: { role: 'assistant', content: [] }, toolResults: [] })

  const results = useAppStore.getState().messages.filter((message) => message.role === 'toolResult')
  assert.deepEqual(results.map((message) => [message.toolCallId, message.content, message.attachments?.[0]?.data]), [
    ['read-1', 'Read image file [image/png]', 'abc123'],
    ['shot-1', '', 'abc123'],
  ], 'an image-only result is committed too')
})

test('assistant text is committed while its tools stay live until the turn ends', () => {
  const toolCall = { type: 'toolCall', id: 'read-1', name: 'read', arguments: { path: 'test.ts' } }
  const message = { role: 'assistant', content: [{ type: 'text', text: 'Checking the file.' }, toolCall] }
  update({ type: 'text_delta', delta: 'Checking the file.' })
  update({ type: 'toolcall_start', contentIndex: 1, toolCall: { id: toolCall.id, name: toolCall.name } })
  update({ type: 'toolcall_end', contentIndex: 1, toolCall })
  emit({ type: 'message_end', message })

  assert.equal(useAppStore.getState().messages[0]?.content, 'Checking the file.')
  assert.equal(useAppStore.getState().messages[0]?.toolCalls, undefined)
  assert.equal(useAppStore.getState().streamingContent, '')
  assert.equal(useAppStore.getState().streamingToolCalls.get(toolCall.id)?.isExecuting, true)

  emit({ type: 'tool_execution_start', toolCallId: toolCall.id, toolName: 'read', args: toolCall.arguments })
  emit({
    type: 'tool_execution_end', toolCallId: toolCall.id, toolName: 'read',
    result: { content: [{ type: 'text', text: 'file contents' }], details: {} }, isError: false,
  })
  emit({ type: 'turn_end', message, toolResults: [] })

  const messages = useAppStore.getState().messages
  assert.equal(messages.filter((entry) => entry.content === 'Checking the file.').length, 1)
  assert.equal(messages.flatMap((entry) => entry.toolCalls ?? []).length, 1)
  assert.equal(useAppStore.getState().streamingToolCalls.size, 0)
})

test('a user message ending mid-stream leaves the assistant buffers intact', () => {
  update({ type: 'text_delta', delta: 'Current response' })
  update({ type: 'thinking_delta', delta: 'Current reasoning' })
  emit({ type: 'message_end', message: { role: 'user', content: 'Additional instruction' } })

  assert.equal(useAppStore.getState().streamingContent, 'Current response')
  assert.equal(useAppStore.getState().streamingThinking, 'Current reasoning')
  assert.equal(useAppStore.getState().messages.length, 0)
  assert.equal(useAppStore.getState().timelineEvents.length, 0)
})

test('a finished turn refreshes the session state and then the session list', async () => {
  const sessionFile = '/sessions/first-turn.jsonl'
  const session = (window as unknown as { piDesktop: { session: Record<string, unknown> } }).piDesktop.session
  const calls: string[] = []
  session.getState = async () => {
    calls.push('state')
    return { success: true, data: { sessionFile, sessionId: 'first-turn', messageCount: 2 } }
  }
  session.list = async () => {
    calls.push('list')
    return [{ path: sessionFile, name: null, preview: 'hi', sessionId: 'first-turn', lastModified: 1, messageCount: 2, projectPath: '', projectName: '' }]
  }
  try {
    useAppStore.setState({ sessionList: [], sessionState: null })
    emit({ type: 'agent_end', messages: [] })
    const listed = new Promise<void>((resolve) => {
      const unsubscribe = useAppStore.subscribe((state) => {
        if (state.sessionList.length === 0) return
        unsubscribe()
        resolve()
      })
    })
    await listed
    assert.deepEqual(calls, ['state', 'list'])
    assert.equal(useAppStore.getState().sessionState?.sessionFile, sessionFile)
    assert.deepEqual(useAppStore.getState().sessionList.map((item) => item.path), [sessionFile])
  } finally {
    delete session.getState
    delete session.list
  }
})

test('a turn of a session missing from the list lists it when the turn starts', async () => {
  const sessionFile = '/sessions/new-session.jsonl'
  const session = (window as unknown as { piDesktop: { session: Record<string, unknown> } }).piDesktop.session
  const calls: string[] = []
  session.getState = async () => {
    calls.push('state')
    return { success: true, data: { sessionFile, sessionId: 'new-session', messageCount: 1 } }
  }
  // Pi writes the file only after the first answer, so the store may not list it yet.
  session.list = async () => {
    calls.push('list')
    return []
  }
  try {
    useAppStore.setState({
      sessionList: [],
      sessionState: null,
      messages: [{ id: 'u1', role: 'user', content: 'Count to three', timestamp: 1 }],
    })
    emit({ type: 'agent_start' })
    const listed = new Promise<void>((resolve) => {
      const unsubscribe = useAppStore.subscribe((state) => {
        if (state.sessionList.length === 0) return
        unsubscribe()
        resolve()
      })
    })
    await listed
    assert.deepEqual(calls, ['state', 'list'])
    assert.deepEqual(
      useAppStore.getState().sessionList.map((item) => [item.path, item.preview]),
      [[sessionFile, 'Count to three']]
    )
  } finally {
    delete session.getState
    delete session.list
  }
})

test('a first prompt lists its new session at once, before the engine starts the turn', async () => {
  const sessionFile = '/sessions/sent.jsonl'
  const piDesktop = (window as unknown as { piDesktop: Record<string, Record<string, unknown>> }).piDesktop
  // The engine has not recorded the prompt yet: no messages, and no file content to list.
  piDesktop.session.list = async () => []
  piDesktop.commands = { prompt: () => new Promise(() => {}) }
  try {
    useAppStore.setState({
      piStatus: 'running',
      isStreaming: false,
      messages: [],
      sessionList: [],
      sessionState: { sessionFile, sessionId: 'sent', messageCount: 0 } as never,
    })
    const listed = new Promise<void>((resolve) => {
      const unsubscribe = useAppStore.subscribe((state) => {
        if (state.sessionList.length === 0) return
        unsubscribe()
        resolve()
      })
    })
    void useAppStore.getState().sendPrompt('Count to three')
    await listed
    assert.deepEqual(
      useAppStore.getState().sessionList.map((item) => [item.path, item.preview]),
      [[sessionFile, 'Count to three']]
    )
  } finally {
    delete piDesktop.session.list
    delete piDesktop.commands
  }
})

test('a turn of a session the list already holds does not reload the list when it starts', async () => {
  const sessionFile = '/sessions/listed.jsonl'
  const session = (window as unknown as { piDesktop: { session: Record<string, unknown> } }).piDesktop.session
  const calls: string[] = []
  session.getState = async () => {
    calls.push('state')
    return { success: true, data: { sessionFile, sessionId: 'listed', messageCount: 3 } }
  }
  session.list = async () => {
    calls.push('list')
    return []
  }
  try {
    const row = { path: sessionFile, name: null, preview: 'hi', sessionId: 'listed', lastModified: 1, messageCount: 3, projectPath: '', projectName: '' }
    useAppStore.setState({
      sessionList: [row],
      sessionState: { sessionFile, sessionId: 'listed', messageCount: 3 } as never,
    })
    emit({ type: 'agent_start' })
    const { SESSION_LIST_REFRESH_DELAY_MS } = await import('./store')
    await new Promise((resolve) => setTimeout(resolve, SESSION_LIST_REFRESH_DELAY_MS * 2))
    assert.deepEqual(calls, [])
  } finally {
    delete session.getState
    delete session.list
  }
})

test('refreshSessionList matches the active session by piSessionId without prepending a duplicate', async () => {
  const session = (window as unknown as { piDesktop: { session: Record<string, unknown> } }).piDesktop.session
  const listedRow = {
    path: '/sessions/2026-12-15_01a275aa.jsonl',
    name: 'Active chat',
    preview: 'hi',
    sessionId: '2026-12-15_01a275aa',
    piSessionId: '01a275aa-4aac-75d0-afcf-ee1fe9814fde',
    lastModified: 1,
    messageCount: 2,
    projectPath: '/repo',
    projectName: 'repo',
  }
  session.list = async () => [listedRow]
  try {
    useAppStore.setState({
      sessionList: [],
      sessionState: {
        sessionFile: '/sessions/alt/2026-12-15_01a275aa.jsonl',
        sessionId: '01a275aa-4aac-75d0-afcf-ee1fe9814fde',
        messageCount: 2,
      } as never,
    })
    await useAppStore.getState().refreshSessionList()
    assert.deepEqual(useAppStore.getState().sessionList, [listedRow])
  } finally {
    delete session.list
  }
})

test('refreshSessionList matches the active session by case-folded Windows path without prepending a duplicate', async () => {
  const session = (window as unknown as { piDesktop: { session: Record<string, unknown> } }).piDesktop.session
  const g = globalThis as { piDesktop?: unknown }
  const previousBridge = g.piDesktop
  const listedRow = {
    path: 'C:\\Users\\dev\\.omp\\agent\\sessions\\s1.jsonl',
    name: null,
    preview: 'hi',
    sessionId: 'file-stem-id',
    lastModified: 1,
    messageCount: 2,
    projectPath: 'C:\\repo',
    projectName: 'repo',
  }
  session.list = async () => [listedRow]
  g.piDesktop = { system: { platform: 'win32' } }
  try {
    useAppStore.setState({
      sessionList: [],
      sessionState: {
        sessionFile: 'c:\\users\\dev\\.omp\\agent\\sessions\\s1.jsonl',
        sessionId: 'different-runtime-id',
        messageCount: 2,
      } as never,
    })
    await useAppStore.getState().refreshSessionList()
    assert.deepEqual(useAppStore.getState().sessionList, [listedRow])
  } finally {
    if (previousBridge === undefined) delete g.piDesktop
    else g.piDesktop = previousBridge
    delete session.list
  }
})

test('deltas take their place by offset, and a delta the view already holds changes nothing', () => {
  assert.equal(placeStreamedDelta('', 'Hello', 0), 'Hello')
  assert.equal(placeStreamedDelta('Hello', ' world', 5), 'Hello world')
  assert.equal(placeStreamedDelta('Hello world', ' world', 5), 'Hello world')
  assert.equal(placeStreamedDelta('Hello', ' there', undefined), 'Hello there')
  assert.equal(placeStreamedDelta('', 'middle of a sentence', 40), null)
})

test('a view that missed the start of a message shows what main kept, then continues from it', async () => {
  const session = (window as unknown as { piDesktop: { session: Record<string, unknown> } }).piDesktop.session
  const prefix = 'The first part streamed while another project was on screen. '
  session.getStreamingText = async () => ({ content: `${prefix}Then`, thinking: 'Earlier reasoning.' })
  try {
    useAppStore.setState({ reattachedMidTurn: true })
    update({ type: 'text_delta', delta: 'Then', offset: prefix.length })
    assert.equal(useAppStore.getState().streamingContent, '', 'no mid-sentence fragment before the start is known')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(useAppStore.getState().streamingContent, `${prefix}Then`)
    assert.equal(useAppStore.getState().streamingThinking, 'Earlier reasoning.')

    update({ type: 'text_delta', delta: ' this.', offset: `${prefix}Then`.length })
    assert.equal(useAppStore.getState().streamingContent, `${prefix}Then this.`)
  } finally {
    delete session.getStreamingText
  }
})

test('without the kept text, the view shows no mid-sentence fragment', async () => {
  const session = (window as unknown as { piDesktop: { session: Record<string, unknown> } }).piDesktop.session
  session.getStreamingText = async () => null
  try {
    update({ type: 'text_delta', delta: 'middle of a sentence', offset: 120 })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(useAppStore.getState().streamingContent, '')
  } finally {
    delete session.getStreamingText
  }
})

test('an answer the user stopped is marked once, even when nothing streamed', () => {
  const stopped = { role: 'assistant', stopReason: 'aborted', content: [{ type: 'text', text: 'Partial answ' }] }
  emit({ type: 'message_end', message: stopped })
  emit({ type: 'turn_end', message: stopped, toolResults: [] } as PiRpcEvent)
  assert.deepEqual(useAppStore.getState().messages.map((message) => [message.content, message.stopped]), [['Partial answ', true]])

  useAppStore.setState({ messages: [] })
  emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'aborted', content: [] } })
  assert.deepEqual(useAppStore.getState().messages.map((message) => [message.content, message.stopped]), [['', true]])

  useAppStore.setState({ messages: [] })
  emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Done' }] } })
  assert.equal(useAppStore.getState().messages[0]?.stopped, undefined)
})
