import { createRoot, type Root } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { I18nextProvider } from 'react-i18next'
import { ChatSessionContext, type ChatSessionBindings } from '../chat-session-context'
import { DEFAULT_SETTINGS } from '../../../shared/default-settings'
import type { AgentEngineKind } from '../../../shared/ipc-contracts'
import { i18n } from '../../../shared/i18n'
import type { ChromiumProbeResult } from './chromium-probe.test-helper'
import { ThinkingLevelSelector } from './thinking-level-selector'

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

async function until(predicate: () => boolean, message: string): Promise<void> {
  const deadline = performance.now() + 3000
  while (!predicate()) {
    check(performance.now() < deadline, message)
    await tick()
  }
}

interface SelectorFixture {
  host: HTMLElement
  root: Root
  calls: boolean[]
  open(): Promise<void>
  fastButton(): HTMLButtonElement | null
  opener(): HTMLButtonElement
}

function mount(
  engine: AgentEngineKind,
  fastModeEnabled: boolean | null,
  fastModeActive: boolean | null,
  selectFastMode: (enabled: boolean) => Promise<void>,
): SelectorFixture {
  const host = document.getElementById('root')!
  const root = createRoot(host)
  const calls: boolean[] = []
  let bindings: ChatSessionBindings = {
    engine, settings: DEFAULT_SETTINGS, permissionMode: 'ask-edits',
    models: {
      scopeKey: 'A', status: 'running', model: null, thinkingLevel: 'high',
      fastModeEnabled, fastModeActive,
      pendingModel: null, pendingThinkingLevel: null, useDefaults: false,
      locked: false, open: false, setOpen: () => {},
      list: async () => [], select: async () => {}, selectThinking: async () => {},
      selectFastMode: async (enabled) => {
        calls.push(enabled)
        await selectFastMode(enabled)
        bindings = { ...bindings, models: { ...bindings.models, fastModeEnabled: enabled, fastModeActive: enabled } }
        flushSync(render)
      },
      cycle: async () => {},
    },
    composer: {
      scopeKey: 'A', active: true, loading: false, streaming: false, sending: false,
      focusRequested: false, requestFocus: () => {}, clearFocusRequest: () => {}, pendingInsert: null,
      readDraft: () => ({ text: '', attachments: [] }), saveDraft: () => {},
      history: [], recordPrompt: () => {}, submit: async () => true, stop: () => {}, escape: 'abort',
      searchFiles: async () => [], pickAttachments: async () => ({ attachments: [], errors: [] }),
      commands: [], guiCommands: [],
    },
    approval: { request: null, notify: null, answering: false, respond: () => {}, cancel: () => {}, dismissNotify: () => {} },
    voice: {
      loadStatus: async () => { throw new Error('Voice is outside this selector probe') },
      transcribeOnServer: async () => { throw new Error('Voice is outside this selector probe') },
      openSettings: () => {}, globalShortcuts: false,
    },
  }
  const render = (): void => {
    root.render(<I18nextProvider i18n={i18n}><ChatSessionContext.Provider value={bindings}><ThinkingLevelSelector /></ChatSessionContext.Provider></I18nextProvider>)
  }
  flushSync(render)
  return {
    host, root, calls,
    open: async () => {
      host.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click()
      await until(() => host.querySelector('.absolute.bottom-full') !== null, 'The effort menu did not open')
    },
    fastButton: () => host.querySelector<HTMLButtonElement>('button[aria-pressed]'),
    opener: () => host.querySelector<HTMLButtonElement>('button[aria-expanded]')!,
  }
}

async function piHidesFastMode(): Promise<void> {
  const fixture = mount('pi', null, null, async () => { throw new Error('Pi must not receive fast mode') })
  try {
    await fixture.open()
    check(fixture.fastButton() === null, 'Pi must not show an OMP-only fast-mode toggle')
  } finally {
    flushSync(() => fixture.root.unmount())
  }
}

async function unsupportedModelKeepsEngineError(): Promise<void> {
  const fixture = mount('omp', false, false, async () => { throw new Error('Fast mode is unavailable for the current model.') })
  try {
    await fixture.open()
    const button = fixture.fastButton()
    check(button, 'OMP fast-mode state must expose the toggle')
    button.click()
    await until(() => fixture.host.querySelector('[role="alert"]')?.textContent?.includes('Fast mode is unavailable for the current model.') === true, 'The engine refusal was not shown')
    check(fixture.fastButton()?.getAttribute('aria-pressed') === 'false', 'A refused toggle must stay off')
    check(fixture.host.querySelector('.absolute.bottom-full'), 'The menu stays open to show the refusal')
    check(fixture.calls.length === 1 && fixture.calls[0] === true, 'The toggle must request enablement once')
  } finally {
    flushSync(() => fixture.root.unmount())
  }
}

async function activeFastModeCanBeDisabled(): Promise<void> {
  const fixture = mount('omp', true, true, async () => {})
  try {
    check(fixture.opener().textContent?.includes('high · fast'), 'Active fast mode must be visible on the closed selector')
    await fixture.open()
    fixture.fastButton()!.click()
    await until(() => fixture.host.querySelector('.absolute.bottom-full') === null, 'The menu did not close after disabling fast mode')
    check(fixture.calls.length === 1 && fixture.calls[0] === false, 'An active toggle must request disablement')
    check(!fixture.opener().textContent?.includes('fast'), 'Disabling fast mode must remove its active label')
  } finally {
    flushSync(() => fixture.root.unmount())
  }
}

export async function run(): Promise<ChromiumProbeResult[]> {
  const scenarios: Array<[string, () => Promise<void>]> = [
    ['Pi hides OMP fast mode', piHidesFastMode],
    ['an unsupported model keeps the engine error and off state', unsupportedModelKeepsEngineError],
    ['active fast mode can be disabled', activeFastModeCanBeDisabled],
  ]
  const results: ChromiumProbeResult[] = []
  for (const [name, scenario] of scenarios) {
    try {
      await scenario()
      results.push({ name })
    } catch (error) {
      results.push({ name, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return results
}
