import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { I18nextProvider } from 'react-i18next'
import { ChatSessionContext, type ChatSessionBindings } from '../chat-session-context'
import { DEFAULT_SETTINGS } from '../../../shared/default-settings'
import type { AgentEngineKind, ModelInfo } from '../../../shared/ipc-contracts'
import { i18n } from '../../../shared/i18n'
import { ModelSelector } from './model-selector'
import { ThinkingLevelSelector } from './thinking-level-selector'

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
// Timers work in a hidden BrowserWindow too; requestAnimationFrame can be throttled.
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))
async function until(predicate: () => boolean): Promise<void> {
  const deadline = performance.now() + 3000
  while (!predicate()) {
    check(performance.now() < deadline, 'Timed out waiting for the rendered picker')
    await tick()
  }
}
const candidate: ModelInfo = {
  id: 'candidate', name: 'Candidate', provider: 'probe', api: 'openai-completions', baseUrl: '',
  reasoning: true, input: ['text'], contextWindow: 1000, maxTokens: 100,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, thinking: { efforts: ['low', 'high'] },
}

// Enough models that the list is taller than the room above the button.
const MANY_MODELS = 20
const PICKERS = { model: ModelSelector, thinking: ThinkingLevelSelector }
type Picker = keyof typeof PICKERS

function mount(engine: AgentEngineKind, picker: Picker) {
  const Selector = PICKERS[picker]
  const host = document.getElementById('root')!
  const root = createRoot(host)
  const calls: string[] = []
  let bindings: ChatSessionBindings = {
    engine, settings: DEFAULT_SETTINGS, permissionMode: 'ask-edits',
    models: {
      scopeKey: 'A', status: 'running', model: null, thinkingLevel: 'low',
      fastModeEnabled: null, fastModeActive: null,
      pendingModel: null, pendingThinkingLevel: null, useDefaults: false,
      locked: false, open: true,
      setOpen: (open) => { bindings.models.open = open; render() },
      list: async () => [candidate], select: async () => { calls.push('model') },
      selectThinking: async (level) => { calls.push(level) }, selectFastMode: async () => {}, cycle: async () => {},
    },
    composer: {
      scopeKey: 'A', active: true, loading: false, streaming: false, sending: false,
      focusRequested: false, requestFocus: () => {
        calls.push('focus'); host.querySelector('textarea')!.focus()
      }, clearFocusRequest: () => {}, pendingInsert: null,
      readDraft: () => ({ text: '', attachments: [] }), saveDraft: () => {},
      history: [], recordPrompt: () => {}, submit: async () => true, stop: () => {}, escape: 'abort',
      searchFiles: async () => [], pickAttachments: async () => ({ attachments: [], errors: [] }),
      commands: [], guiCommands: [],
    },
    approval: { request: null, notify: null, answering: false, respond: () => {}, cancel: () => {}, dismissNotify: () => {} },
    voice: {
      loadStatus: async () => { throw new Error('Voice is outside this picker probe') },
      transcribeOnServer: async () => { throw new Error('Voice is outside this picker probe') },
      openSettings: () => {},
      globalShortcuts: false,
    },
  }
  function render(): void {
    root.render(<I18nextProvider i18n={i18n}><ChatSessionContext.Provider value={{ ...bindings }}><textarea /><Selector /></ChatSessionContext.Provider></I18nextProvider>)
  }
  flushSync(render)
  const search = (): HTMLInputElement => {
    const input = host.querySelector('input')
    check(input, 'The model search must be visible')
    return input
  }
  const rows = (): HTMLButtonElement[] => Array.from(host.querySelectorAll<HTMLButtonElement>('[data-model-index]'))
  return {
    host, calls, search, rows,
    type: (text: string) => {
      const input = search()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    },
    provider: (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-expanded][title="${name}"]`),
    star: (index: number) => {
      const button = rows()[index]?.nextElementSibling
      check(button instanceof HTMLButtonElement, 'Each model must have a separate favorite button')
      return button
    },
    key: (key: string) => search().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })),
    ready: () => until(() => host.querySelector('[data-model-index]') !== null),
    change: (patch: Partial<ChatSessionBindings['models']>) => {
      bindings = { ...bindings, models: { ...bindings.models, ...patch } }
      flushSync(render)
    },
    unmount: () => { flushSync(() => root.unmount()) },
  }
}

export async function run(): Promise<Array<{ name: string; error?: string }>> {
  await i18n.changeLanguage('en')
  const results: Array<{ name: string; error?: string }> = []
  for (const engine of ['pi', 'omp'] as const) {
    const scenario = async (
      name: string, body: (probe: ReturnType<typeof mount>) => Promise<void>, picker: Picker = 'model',
    ): Promise<void> => {
      localStorage.clear()
      const probe = mount(engine, picker)
      try {
        await body(probe)
        results.push({ name: `${engine}: ${name}` })
      } catch (error) {
        results.push({ name: `${engine}: ${name}`, error: String(error) })
      } finally { probe.unmount() }
    }
    await scenario('effort is staged, confirmation waits for the model, and duplicate Enter is ignored', async (p) => {
      const selected = deferred<void>()
      p.change({ select: async () => { p.calls.push('model'); await selected.promise } })
      await p.ready()
      p.key('ArrowRight')
      await tick()
      check(!p.calls.length, 'Arrows must not change the engine model or effort')
      p.key('Enter'); p.key('Enter')
      await tick()
      check(p.calls.join() === 'model', 'Effort must wait for exactly one model selection')
      selected.resolve()
      await until(() => !p.host.querySelector('input'))
      check(p.calls.join() === 'model,high,focus', `Unexpected selection order: ${p.calls}`)
    })
    await scenario('a failed model selection leaves the picker and effort draft available for retry', async (p) => {
      let fail = true
      p.change({ select: async () => { p.calls.push('model'); if (fail) throw new Error('Model switch refused') } })
      await p.ready()
      p.key('ArrowRight'); await tick(); p.key('Enter')
      await until(() => !!p.host.querySelector('[role="alert"]'))
      check(p.host.textContent?.includes('Model switch refused'), 'The engine error must be visible')
      check(p.calls.join() === 'model', 'A rejected model must not apply effort or close')
      fail = false
      p.key('Enter')
      await until(() => !p.host.querySelector('input'))
      check(p.calls.join() === 'model,model,high,focus', 'Retry must preserve the chosen effort')
    })
    await scenario('keyboard selection follows provider groups across interleaved catalogs', async (p) => {
      p.change({
        list: async () => [candidate, { ...candidate, provider: 'other' }, { ...candidate, id: 'second' }],
        select: async (model) => { p.calls.push(`${model.provider}/${model.id}`) },
      })
      await p.ready()
      const rows = Array.from(p.host.querySelectorAll('[data-model-index]'))
      check(rows.map((row) => row.getAttribute('title')).join() === 'probe/candidate,probe/second,other/candidate', 'Rows must stay together by provider')
      p.key('ArrowDown'); await tick(); p.key('Enter')
      await until(() => !p.host.querySelector('input'))
      check(p.calls[0] === 'probe/second', 'Enter must choose the next visible row')
    })
    await scenario('a favorite is pinned once, survives a remount and selects the right provider', async (p) => {
      p.change({
        list: async () => [candidate, { ...candidate, provider: 'other' }],
        select: async (model) => { p.calls.push(`${model.provider}/${model.id}`) },
      })
      await p.ready()
      p.star(1).click()
      await until(() => p.rows()[0]?.title === 'other/candidate')
      check(!p.calls.length, 'Starring a model must not select it or close the picker')
      check(document.activeElement === p.search(), 'Moving a row must not lose keyboard focus')
      p.change({ scopeKey: 'B' })
      await p.ready()
      check(p.rows().map((row) => row.title).join() === 'other/candidate,probe/candidate', 'A favorite must appear just once at the top')
      check(p.rows()[0].textContent?.includes('other'), 'The pinned row must still identify its provider')
      check(p.star(0).getAttribute('aria-pressed') === 'true', 'The pin must survive changing sessions')
      check(p.star(1).getAttribute('aria-pressed') === 'false', 'The same ID on another provider must remain unpinned')
      p.key('Enter')
      await until(() => !p.host.querySelector('input'))
      check(p.calls.join() === 'other/candidate,focus', 'Enter must select the pinned provider')
    })
    await scenario('favorites can be removed from search without selecting or conflating custom model paths', async (p) => {
      p.change({
        list: async () => [
          { ...candidate, provider: 'local', id: 'lab/large', name: 'Large' },
          { ...candidate, provider: 'local/lab', id: 'large', name: 'Large' },
        ],
      })
      await p.ready()
      p.star(1).click()
      await until(() => p.star(0).getAttribute('aria-pressed') === 'true')
      check(p.star(1).getAttribute('aria-pressed') === 'false', 'Slashes in IDs and providers must not collide')
      p.type('large')
      await tick()
      p.star(0).click()
      await until(() => p.provider('local/lab') !== null)
      check(!p.calls.length && p.search().value === 'large', 'Unpinning must preserve the search and the active model')
      p.change({ scopeKey: 'B' })
      await p.ready()
      check(p.rows().every((_, i) => p.star(i).getAttribute('aria-pressed') === 'false'), 'Unpin must persist')
      p.star(0).focus()
      p.star(0).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      await until(() => !p.host.querySelector('input'))
      check(p.calls.join() === 'focus', 'Escape must also work from a favorite control')
    })
    await scenario('navigation skips collapsed providers and keeps effort attached to the visible model', async (p) => {
      p.change({
        list: async () => [candidate, { ...candidate, provider: 'middle' }, { ...candidate, provider: 'last' }],
        select: async (model) => { p.calls.push(model.provider) },
      })
      await p.ready()
      p.provider('middle')!.click()
      await until(() => p.provider('middle')?.getAttribute('aria-expanded') === 'false')
      check(p.rows().map((row) => row.title).join() === 'probe/candidate,last/candidate', 'Collapsed rows must not be reachable')
      p.key('ArrowDown'); await tick(); p.key('ArrowRight'); await tick(); p.key('Enter')
      await until(() => !p.host.querySelector('input'))
      check(p.calls.join() === 'last,high,focus', 'Arrow navigation and effort must skip the collapsed provider')
    })
    await scenario('search reveals folded providers temporarily, even when all providers are folded', async (p) => {
      await p.ready()
      p.provider('probe')!.click()
      await until(() => !p.rows().length)
      check(!p.host.textContent?.includes('No models match'), 'Folded models are not an empty catalog')
      p.key('ArrowUp'); p.key('Enter')
      await tick()
      check(!p.calls.length, 'Enter must not select a hidden model')
      p.change({ scopeKey: 'B' })
      await until(() => p.provider('probe')?.getAttribute('aria-expanded') === 'false')
      p.type('probe cand')
      await p.ready()
      check(p.rows()[0].title === 'probe/candidate', 'Search must reveal a match by provider and name')
      p.type('')
      await until(() => !p.rows().length)
      check(p.provider('probe')?.getAttribute('aria-expanded') === 'false', 'Clearing the query must restore the fold')
      p.type('candidate')
      await p.ready()
      p.key('Enter')
      await until(() => !p.host.querySelector('input'))
      check(p.calls.join() === 'model,focus', 'Enter must select the revealed match')
    })
    await scenario('only redundant IDs disappear; aliases stay distinct when filtered', async (p) => {
      p.change({
        list: async () => [
          { ...candidate, provider: 'openai', name: 'GPT-4o', id: 'gpt-4o' },
          { ...candidate, provider: 'my-cloud', name: 'Swift 3', id: 'swift-3' },
          { ...candidate, provider: 'my-cloud', name: 'Swift 3', id: 'swift_3' },
          { ...candidate, provider: 'my-cloud', name: 'Swift 4', id: 'swift-4:beta' },
        ],
      })
      await p.ready()
      const rows = p.rows()
      check(rows[0].textContent === 'GPT-4o' && rows[0].title === 'openai/gpt-4o', 'Keep the full ID available without echoing it')
      check(p.provider('my-cloud')?.textContent?.includes('MC'), 'Custom provider headers need a monogram')
      check(rows[1].textContent?.includes('swift-3') && rows[2].textContent?.includes('swift_3'), 'Identical labels need exact IDs')
      p.type('beta')
      await until(() => p.rows().length === 1)
      check(p.rows()[0].textContent?.includes('swift-4:beta'), 'An ID-only suffix must be visible and searchable')
    })
    // The picker opens in the top layer, so no parent clips it. It must still
    // stay inside its own split column.
    await scenario('the picker stays inside a narrow split column', async (p) => {
      p.host.dataset.splitColumn = ''
      Object.assign(p.host.style, { display: 'flex', justifyContent: 'flex-end', alignItems: 'flex-end', width: '240px', height: '220px', overflow: 'hidden' })
      try {
        const manyModels = Array.from({ length: MANY_MODELS }, (_, index) => ({ ...candidate, id: `model-${index}`, name: `Model ${index}` }))
        p.change({ open: false, list: async () => manyModels })
        p.change({ open: true })
        await p.ready()
        const popup = p.search().closest('[popover]')
        check(popup, 'The picker popup must be on screen')
        const box = popup.getBoundingClientRect()
        const column = p.host.getBoundingClientRect()
        check(box.left >= column.left, `The popup starts ${column.left - box.left}px left of its column`)
        check(box.right <= column.right, `The popup ends ${box.right - column.right}px right of its column`)
      } finally {
        p.host.removeAttribute('style')
        delete p.host.dataset.splitColumn
      }
    })
    await scenario('opening on a shared model ID previews the current provider before confirmation', async (p) => {
      const active = { ...candidate, provider: 'other' }
      p.change({
        model: active, list: async () => [candidate, active],
        select: async (model) => { p.calls.push(model.provider) },
      })
      await p.ready()
      p.key('Enter')
      await until(() => !p.host.querySelector('input'))
      check(p.calls.join() === 'other,focus', 'Enter without navigation must keep the current provider')
    })
    await scenario('provider and pinned filters combine with search without reloading the catalog', async (p) => {
      let loads = 0
      p.change({ list: async () => {
        loads++
        return [candidate, { ...candidate, provider: 'probe-plus', name: 'Large' }]
      } })
      await p.ready()
      const filter = (label: string) => p.host.querySelector<HTMLButtonElement>(`button[aria-pressed][title="${label}"]`)!
      p.star(1).click()
      await until(() => p.rows()[0].title === 'probe-plus/candidate')
      filter('probe').click()
      await until(() => p.rows().length === 1)
      check(p.rows()[0].title === 'probe/candidate', 'Provider filters must match exactly')
      p.type('large')
      await until(() => !p.rows().length)
      filter('Pinned').click()
      await p.ready()
      check(p.rows()[0].title === 'probe-plus/candidate' && p.search().value === 'large', 'Pinned search must preserve the query')
      p.host.querySelector<HTMLButtonElement>('[aria-label="Clear search"]')!.click()
      await until(() => !p.search().value)
      filter('All providers').click()
      await until(() => p.rows().length === 2)
      check(loads === 1 && !p.calls.length, 'Filters must stay local and never select a model')
    })
    await scenario('the effort control previews the exact model and waits for confirmation', async (p) => {
      p.change({
        list: async () => [candidate, { ...candidate, name: 'Vision', id: 'vision', input: ['text', 'image'], contextWindow: 128000 }],
        select: async (model) => { p.calls.push(model.id) },
      })
      await p.ready()
      p.host.querySelector<HTMLButtonElement>('[aria-label="Thinking effort: probe · Vision"]')!.click()
      await until(() => !!p.host.querySelector('[aria-label="vision"]'))
      check(p.host.textContent?.includes('128,000'), 'The preview must show the chosen model context window')
      p.host.querySelector<HTMLButtonElement>('[aria-label="Thinking effort: high"]')!.click()
      await tick()
      check(!p.calls.length, 'Changing effort must not switch the model yet')
      Array.from(p.host.querySelectorAll('button')).find((button) => button.textContent === 'Confirm')!.click()
      await until(() => !p.host.querySelector('input'))
      check(p.calls.join() === 'vision,high,focus', 'Confirmation must switch the previewed model before its effort')
    })
    await scenario('an effort the model does not list stays shown and Confirm leaves it to the engine', async (p) => {
      p.change({ thinkingLevel: 'xhigh' })
      await p.ready()
      const shown = Array.from(p.host.querySelectorAll('[aria-live="polite"]')).map((node) => node.textContent)
      check(shown.includes('xhigh') && !shown.includes('off'), `The footer must show the engine's effort, not ${shown}`)
      p.key('Enter')
      await until(() => !p.host.querySelector('input'))
      check(p.calls.join() === 'model,focus', 'Confirm without a staged effort must not send one')
    })
    await scenario('a failed catalog can be retried inside the picker', async (p) => {
      let loads = 0
      p.change({ list: async () => {
        if (++loads === 1) throw new Error('Unavailable')
        return [candidate]
      } })
      await until(() => !!p.host.querySelector('[role="alert"] button'))
      p.host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click()
      await p.ready()
      check(loads === 2 && p.rows()[0].title === 'probe/candidate', 'Retry must load the same session catalog')
    })
    await scenario('Escape closes the picker and returns focus without selecting a model', async (p) => {
      await p.ready()
      p.key('Escape')
      await until(() => !p.host.querySelector('input'))
      check(p.calls.join() === 'focus', 'Escape must only return focus')
      check(document.activeElement === p.host.querySelector('textarea'), 'Composer must regain focus')
    })
    await scenario('a late catalog from A cannot replace B after switching sessions', async (p) => {
      const oldCatalog = deferred<ModelInfo[]>()
      p.change({ list: () => oldCatalog.promise })
      await tick()
      p.change({ scopeKey: 'B', list: async () => [{ ...candidate, id: 'b', name: 'Model B' }] })
      await p.ready()
      oldCatalog.resolve([{ ...candidate, name: 'Stale A' }])
      await tick(); await tick()
      check(p.host.textContent?.includes('Model B'), 'B must retain its own catalog')
      check(!p.host.textContent?.includes('Stale A'), 'A must not overwrite B')
    })
    await scenario('switching sessions during selection cannot apply old effort or close the new picker', async (p) => {
      const pending = deferred<void>()
      p.change({ select: async () => { p.calls.push('model:A'); await pending.promise } })
      await p.ready()
      p.key('ArrowRight'); await tick(); p.key('Enter'); await tick()
      p.change({ scopeKey: 'B', list: async () => [{ ...candidate, id: 'b', name: 'Model B' }] })
      await p.ready()
      pending.resolve()
      await tick(); await tick()
      check(p.calls.join() === 'model:A', 'A completion must not apply effort or move focus in B')
      check(!!p.host.querySelector('input') && p.host.textContent?.includes('Model B'), 'B picker must remain open')
    })
    await scenario('Escape closes the effort menu without reaching the chat', async (p) => {
      let chatEscapes = 0
      const chatEscape = (event: KeyboardEvent): void => { if (event.key === 'Escape' && !event.defaultPrevented) chatEscapes++ }
      window.addEventListener('keydown', chatEscape)
      try {
        const trigger = p.host.querySelector<HTMLButtonElement>('button[aria-expanded]')!
        trigger.click()
        await until(() => trigger.getAttribute('aria-expanded') === 'true')
        trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
        await until(() => trigger.getAttribute('aria-expanded') === 'false')
        check(chatEscapes === 0, 'Closing the menu must not also stop the turn')
        check(document.activeElement === p.host.querySelector('textarea'), 'Composer must regain focus')
      } finally { window.removeEventListener('keydown', chatEscape) }
    }, 'thinking')
    await scenario('Fast mode is offered only where the model supports it, and stays while on', async (p) => {
      const fastRow = (): boolean => Array.from(p.host.querySelectorAll('button[aria-pressed]')).length > 0
      const deepseek = { ...candidate, identity: { class: 'deepseek' } }
      p.change({ model: deepseek, fastModeEnabled: false, fastModeActive: false })
      p.host.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click()
      await until(() => p.host.textContent?.includes('high') === true)
      check(!fastRow(), 'A model without a service tier must not offer Fast mode')
      p.change({ fastModeEnabled: true })
      check(fastRow(), 'Fast mode that is on must stay visible so it can be turned off')
      p.change({ model: { ...candidate, provider: 'openai', identity: { class: 'openai' } }, fastModeEnabled: false })
      check(fastRow(), 'An OpenAI model must offer Fast mode')
    }, 'thinking')
  }
  return results
}
