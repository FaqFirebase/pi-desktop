import { createRoot } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import { DEFAULT_SETTINGS } from '../../../shared/default-settings'
import { i18n } from '../../../shared/i18n'
import type { PiRpcEvent } from '../../../shared/ipc-contracts'
import type { QuickChatApi, QuickChatBinding, QuickChatContext, QuickChatUpdate } from '../../../shared/quick-chat'
import { SPLIT_PANE_SLOTS } from '../../../shared/split-pane'
import { parseChatMessages } from '../chat-session-state'
import { ChatPanel } from '../components/chat-panel'
import { MainColumnHeader, SplitPanes } from '../components/split-panes'
import { WorkspaceTabs } from '../components/workspace-tabs'
import { MainChatProvider } from '../main-chat-provider'
import { useAppStore } from '../store'
import '../index.css'
import { history, summarize, WORKLOAD } from './four-chat-workload'

const workspace = { id: 'bench', name: 'Bench', path: '/bench', color: '', createdAt: 0, lastActiveAt: 0 }
const voiceUnavailable = async () => { throw new Error('Voice is unavailable in the offline benchmark') }
const runtimes = [0, ...SPLIT_PANE_SLOTS].map((slot): QuickChatBinding['runtime'] => ({
  runtimeId: `runtime-${slot}`, sessionName: `Bench ${slot}`, sessionId: `bench-${slot}`, sessionPath: `/bench/${slot}.jsonl`,
  workspaceId: workspace.id, status: 'running', pid: null, error: null, activity: 'working', active: slot === 0,
}))

function mockSlot(slot: number) {
  const binding = { version: 1, runtime: runtimes[slot] }
  let receive: ((update: QuickChatUpdate) => void) | undefined
  const api = {
    newDraft: async () => {}, listCommands: async () => [], voiceStatus: voiceUnavailable,
    getContext: async (): Promise<QuickChatContext> => ({ binding, runtimes, workspaces: [workspace], defaultWorkspaceId: workspace.id,
      runtimeUpdatedAt: {}, sessions: [], settings: DEFAULT_SETTINGS, themes: [], i18nEnvironment: { systemLanguages: ['en'], pseudoLanguageEnabled: false } }),
    getSnapshot: async () => ({ binding, messages: history(slot), streaming: { content: '', thinking: '' }, request: null,
      model: null, thinkingLevel: null, fastModeEnabled: null, fastModeActive: null, permissionMode: null }),
    onUpdate: callback => { receive = callback; return () => { receive = undefined } },
  } satisfies Partial<QuickChatApi>
  return { api, emit(event: PiRpcEvent) {
    if (!receive) throw new Error(`Split slot ${slot} is not listening`)
    receive({ type: 'event', version: binding.version, runtimeId: binding.runtime.runtimeId, event })
  } }
}

// A task posted from rAF runs after Chromium's rendering opportunity. Not a hardware paint timestamp.
const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)))
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

export async function run() {
  await i18n.changeLanguage('en')
  const slots = SPLIT_PANE_SLOTS.map(mockSlot)
  Object.defineProperty(window, 'piDesktop', { value: {
    system: { platform: 'linux' }, files: { setWatchDemand: async () => {} }, session: { setVisible: async () => {} },
    voice: { status: voiceUnavailable },
    splitPanes: Object.fromEntries(slots.map(({ api }, i) => [i + 1, api])),
  } })
  useAppStore.setState({ currentView: 'chat', piStatus: 'running', activeWorkspace: workspace, workspaces: [workspace],
    activeSessionRuntimeId: runtimes[0].runtimeId, sessionRuntimes: Object.fromEntries(runtimes.map(r => [r.runtimeId, r])),
    messages: parseChatMessages(history(0)), isStreaming: true,
    splitPanes: SPLIT_PANE_SLOTS.map(slot => ({ slot, target: null, focus: false, runtimeId: null, weight: 1 })),
  })
  const root = createRoot(document.getElementById('root')!)
  root.render(<I18nextProvider i18n={i18n}><MainChatProvider><div className="flex h-screen flex-col"><WorkspaceTabs />
    <div className="flex min-h-0 flex-1"><main data-split-column="main" className="relative flex min-w-0 flex-1 flex-col overflow-hidden"><MainColumnHeader /><ChatPanel /></main>
    <SplitPanes hidden={false} /></div></div></MainChatProvider></I18nextProvider>)
  try {
    const column = (i: number) => document.querySelector<HTMLElement>(`[data-split-column="${i || 'main'}"]`)
    const deadline = performance.now() + 5000
    while (!runtimes.every((_, i) => column(i)?.textContent?.includes(`pane${i}-turn${WORKLOAD.turns - 1}`))) {
      check(performance.now() < deadline, `History not mounted: ${document.body.innerText.slice(-500)}`)
      await frame()
    }
    await document.fonts.ready
    await frame() // Let initial composer focus requests finish before measuring user focus changes.
    const boxes = runtimes.map((_, i) => column(i)!.querySelector('textarea')!)
    check(boxes.every(box => box?.clientWidth > 0 && !box.disabled), 'Four visible composers required')
    const tabs = runtimes.map(r => [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === r.sessionName))
    check(tabs.slice(1).every(Boolean), 'Missing split session tab')
    boxes[3].focus()
    const switches: number[] = [], inputs: number[] = []
    let tick = 0
    const stream = () => {
      tick++
      runtimes.forEach((_, i) => {
        const event: PiRpcEvent = { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: ` token${i}x${tick};` } }
        if (i === 0) useAppStore.getState().receivePiEvent(event)
        else slots[i - 1].emit(event)
      })
    }
    for (let n = 0; n < WORKLOAD.warmup + WORKLOAD.samples; n++) {
      const i = n % boxes.length, box = boxes[i]
      stream()
      const switchStart = performance.now()
      if (i) tabs[i]!.click()
      else box.focus() // The already-active main session tab does not transfer focus.
      await frame()
      const switchMs = performance.now() - switchStart
      check(document.activeElement === box, `Switch did not focus pane ${i}`)
      stream()
      const previous = box.value
      const inputStart = performance.now()
      const inserted = document.execCommand('insertText', false, 'x') // Chromium editing path and real input event
      await frame()
      const inputMs = performance.now() - inputStart
      check(inserted && box.value === previous + 'x', `Input did not reach pane ${i}`)
      if (n >= WORKLOAD.warmup) { switches.push(switchMs); inputs.push(inputMs) }
    }
    await frame()
    runtimes.forEach((_, i) => check(column(i)?.textContent?.includes(`token${i}x${tick};`), `Pane ${i} never rendered its last stream update`))
    return [{ name: 'four-chat', workload: WORKLOAD, updatesPerPane: tick, viewport: [innerWidth, innerHeight],
      userAgent: navigator.userAgent, input: summarize(inputs), paneSwitch: summarize(switches) }]
  } finally { root.unmount() }
}
