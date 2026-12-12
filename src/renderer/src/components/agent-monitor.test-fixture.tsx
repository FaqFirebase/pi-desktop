import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import type { AgentChange, AgentMonitor, ModelChoice } from '../../../shared/agent-monitor'
import { i18n } from '../../../shared/i18n'
import type { ModelInfo } from '../../../shared/ipc-contracts'
import type { SubagentTask } from '../../../shared/subagent-task'
import { useAppStore } from '../store'
import type { ChromiumProbeResult } from './chromium-probe.test-helper'
import { SubagentPanel } from './subagent-panel'

function check(condition: unknown, message: string): void {
  if (!condition) throw new Error(message)
}

async function until(predicate: () => boolean): Promise<void> {
  const deadline = performance.now() + 5000
  while (!predicate()) {
    check(performance.now() < deadline, 'Timed out waiting for the agent panel')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const candidate: ModelInfo = {
  provider: 'test/provider', id: 'model/variant', name: 'Example', api: 'test', baseUrl: '',
  reasoning: false, input: ['text'], contextWindow: 1000, maxTokens: 100,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
}
const task: SubagentTask = {
  id: 'worker', source: 'omp', agent: 'scout', status: 'running', label: 'Read files',
  tokens: 655, toolCount: 2, durationMs: 1200, transcriptRef: { kind: 'none' },
}
const initial: AgentMonitor = {
  models: {
    main: { provider: 'p', id: 'primary' }, smol: { provider: 'p', id: 'small' },
    slow: { provider: 'p', id: 'reasoner' }, advisor: { provider: 'p', id: 'reviewer' },
  },
  overrides: ['smol'], busy: false, controlsAvailable: true, advisorEnabled: null,
  reviewing: false, advisorStatus: 'Waiting for a review', partial: true,
  usage: { main: { tokens: 1250, cost: 0.18 }, smol: { tokens: null, cost: null } },
  tasks: { worker: { tokens: null, cost: 0.04, model: 'p/worker' } },
  advisors: [{ name: 'Quality', tokens: 217, cost: 0.0025, model: 'p/quality' }],
  notes: [{ severity: 'warning', advisor: 'Quality', text: 'Inspect <untrusted> text' }],
}

export async function run(): Promise<ChromiumProbeResult[]> {
  await i18n.changeLanguage('en')
  const results: ChromiumProbeResult[] = []
  const host = document.getElementById('root')!
  const root = createRoot(host)
  let snapshot = initial
  const reads: Array<{ id: string; refresh: boolean }> = []
  const changes: AgentChange[] = []
  const primary: ModelChoice[] = []
  let read: (id: string, refresh: boolean) => Promise<AgentMonitor | null> = async () => snapshot
  const subagents: Pick<typeof window.piDesktop.subagents, 'monitor' | 'changeRole'> = {
    monitor: (id, refresh) => {
      reads.push({ id, refresh })
      return read(id, refresh)
    },
    changeRole: async (id, change) => {
      check(id === useAppStore.getState().activeSessionRuntimeId, 'Wrong session changed')
      changes.push(change)
      if ('enabled' in change) snapshot = { ...snapshot, advisorEnabled: change.enabled }
      return true
    },
  }
  Object.defineProperty(window, 'piDesktop', { value: { subagents } })
  useAppStore.setState({
    currentView: 'chat', piEngine: 'pi', piStatus: 'running', activeSessionRuntimeId: 'P',
    listModels: async () => [candidate],
    setModel: async (provider, id) => { primary.push({ provider, id }); return true },
  })
  function button(label: string): HTMLButtonElement {
    const node = host.querySelector<HTMLButtonElement>(`button[aria-label^="${label}"]`)
    if (!node) throw new Error(`Missing control: ${label}`)
    return node
  }
  const editor = async (role: string): Promise<HTMLButtonElement> => {
    button(`Choose a model for ${role}`).click()
    await until(() => !!host.querySelector('select option'))
    return host.querySelector<HTMLButtonElement>('form button[type="submit"]')!
  }
  const confirm = async (accept: boolean): Promise<void> => {
    await until(() => !!useAppStore.getState().confirmRequest)
    const message = useAppStore.getState().confirmRequest!.message
    check(message.includes('restarts OMP') && message.includes('next time'), 'Confirmation must explain both restart scopes')
    flushSync(() => useAppStore.getState().resolveConfirm(accept))
  }
  const refresh = async (): Promise<void> => {
    const before = reads.length
    flushSync(() => button('Refresh').click())
    await until(() => reads.length > before && !button('Refresh').disabled)
  }
  let name = 'Pi keeps its task list and explains how to access auxiliary roles without making monitor calls'
  try {
    flushSync(() => root.render(<I18nextProvider i18n={i18n}><SubagentPanel onClose={() => root.unmount()} /></I18nextProvider>))
    check(host.textContent?.includes('Choose OMP') && !reads.length, 'Pi must show guidance without requesting OMP settings')
    results.push({ name })

    name = 'An empty chat still has model controls; usage, unknown values and on-demand roles stay distinct'
    snapshot = { ...initial, controlsAvailable: false }
    flushSync(() => useAppStore.setState({ piEngine: 'omp', activeSessionRuntimeId: 'A' }))
    await until(() => !!host.textContent?.includes('p/primary'))
    check(reads[0]?.id === 'A' && reads[0].refresh, 'Open must refresh the active runtime')
    const smol = host.querySelector('[role="group"][aria-label="Smol"]')?.textContent
    check(smol?.includes('On demand') && smol.includes('p/small') && !smol.includes('0') && smol.includes('—'), 'An assigned model is not a running or zero-usage role')
    const text = host.textContent ?? ''
    check(text.includes('1.3k') && text.includes('$0.18'), 'Main usage is missing')
    check(text.includes('Quality') && text.includes('217') && text.includes('$0.0025'), 'Per-advisor usage is missing')
    check(text.includes(initial.advisorStatus!) && text.includes(initial.notes[0].text) && !host.querySelector('untrusted'), 'Advisor details must be plain text')
    check(!host.querySelector('input[type="checkbox"]') && !button('Choose a model for Advisor').disabled, 'Toggle availability must not lock models')
    results.push({ name })

    name = 'Auxiliary changes and resets require confirmation; primary selection uses the normal model action'
    const submit = await editor('Slow')
    submit.click()
    await confirm(false)
    await until(() => !submit.disabled)
    check(!changes.length, 'Cancelling restarted the runtime')
    submit.click()
    await confirm(true)
    await until(() => !host.querySelector('form'))
    check(JSON.stringify(changes[0]) === JSON.stringify({ role: 'slow', model: { provider: candidate.provider, id: candidate.id } }), 'Provider and model identifiers must survive without catalog metadata')
    button('Reset the Smol').click()
    await confirm(true)
    await until(() => !button('Reset the Smol').disabled)
    check(changes[1]?.role === 'smol' && changes[1].model === null, 'Reset must clear only the workspace override')
    const before = reads.length
    const mainSubmit = await editor('Main')
    mainSubmit.click()
    await until(() => !host.querySelector('form'))
    check(primary[0]?.provider === candidate.provider && primary[0].id === candidate.id && changes.length === 2, 'Main must use setModel, not changeRole')
    check(reads.slice(before).some((call) => call.refresh), 'Model change must request a fresh snapshot')
    results.push({ name })

    name = 'Session controls respect unknown Advisor state, active jobs and tab switches during confirmation'
    snapshot = initial
    await refresh()
    const toggle = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    check(toggle.indeterminate && !toggle.disabled, 'An unknown status is not the same as off')
    toggle.click()
    await until(() => toggle.checked && !toggle.disabled)
    const toggleChange = changes.at(-1)
    check(toggleChange?.role === 'advisor' && 'enabled' in toggleChange && toggleChange.enabled, 'Enabling Advisor must be session-only')
    const count = changes.length
    button('Reset the Smol').click()
    await until(() => !!useAppStore.getState().confirmRequest)
    flushSync(() => useAppStore.setState({ activeSessionRuntimeId: 'B', subagentTasks: [task] }))
    await confirm(true)
    await until(() => !!host.textContent?.includes('p/worker'))
    check(changes.length === count, 'A stale dialog applied a change to another chat')
    check(button('Choose a model for Main').disabled && host.querySelector<HTMLInputElement>('input[type="checkbox"]')?.disabled, 'A running task must prevent changes')
    const worker = Array.from(host.querySelectorAll('button')).find((node) => node.textContent?.includes(task.label))
    if (!worker) throw new Error('The running subagent disappeared from the panel')
    check(worker.textContent?.includes('655') && worker.textContent.includes('$0.04') && worker.textContent.includes('1.2s'), 'A partial task ledger must preserve progress metrics')
    flushSync(() => worker.click())
    check(useAppStore.getState().selectedSubagentTaskId === task.id, 'A usage row must still open its transcript')
    flushSync(() => useAppStore.setState({ selectedSubagentTaskId: null, subagentTasks: [], activeSessionRuntimeId: 'C' }))
    results.push({ name })

    name = 'Manual refresh waits for an in-flight poll and a late result cannot replace a different runtime'
    // The renderer's ES2022 library target has no Promise.withResolvers.
    let release!: (value: AgentMonitor) => void
    const pending = new Promise<AgentMonitor>((resolve) => { release = resolve })
    read = async (_id, force) => force ? snapshot : pending
    await until(() => reads.some(({ id, refresh }) => id === 'C' && !refresh))
    const since = reads.length
    snapshot = { ...initial, advisorStatus: 'Manual refresh complete' }
    flushSync(() => button('Refresh').click())
    check(reads.length === since, 'Manual refresh overlapped the previous poll')
    release(initial)
    await until(() => !!host.textContent?.includes('Manual refresh complete'))
    check(reads[since]?.refresh, 'Manual refresh was lost behind the periodic read')
    const late = new Promise<AgentMonitor>((resolve) => { release = resolve })
    read = async (id) => id === 'C' ? late : { ...initial, advisorStatus: 'Different session' }
    flushSync(() => button('Refresh').click())
    flushSync(() => useAppStore.setState({ activeSessionRuntimeId: 'D' }))
    await until(() => !!host.textContent?.includes('Different session'))
    release(initial)
    await new Promise((resolve) => setTimeout(resolve, 25))
    check(host.textContent?.includes('Different session'), 'The previous runtime overwrote the open panel')
    results.push({ name })
  } catch (error) {
    results.push({ name, error: String(error) })
  } finally {
    flushSync(() => root.unmount())
  }
  return results
}
