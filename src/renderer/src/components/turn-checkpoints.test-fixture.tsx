import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import { i18n } from '../../../shared/i18n'
import type { Workspace } from '../../../shared/ipc-contracts'
import type {
  CheckpointApi,
  CheckpointRestoreResult,
  CheckpointScope,
  TurnCheckpoint,
} from '../../../shared/turn-checkpoint'
import { useAppStore, type ConfirmOptions, type PreviewTarget } from '../store'
import type { ChromiumProbeResult } from './chromium-probe.test-helper'
import { TurnCheckpointsPanel } from './turn-checkpoints'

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

const WORKSPACE: Workspace = {
  id: 'ws-1', name: 'One', path: '/tmp/one', color: '#000', createdAt: 0, lastActiveAt: 0,
}
const NEW_TIME = Date.UTC(2024, 0, 2, 12, 30)
const OLD_TIME = Date.UTC(2024, 0, 2, 11, 30)

function newTurn(): TurnCheckpoint {
  return {
    id: 'turn-2',
    timestamp: NEW_TIME,
    partial: true,
    userEntryId: 'entry-2',
    files: [
      { path: 'src/a.ts', change: 'modified', conflict: false },
      { path: 'src/new.ts', change: 'created', conflict: false },
    ],
  }
}

function oldTurn(): TurnCheckpoint {
  return {
    id: 'turn-1',
    timestamp: OLD_TIME,
    partial: false,
    userEntryId: null,
    files: [
      { path: 'src/old.ts', change: 'deleted', conflict: true },
      { path: 'src/b.ts', change: 'modified', conflict: false },
    ],
  }
}

interface Mock {
  enabled: boolean
  turns: TurnCheckpoint[]
  listImpl?: (scope: CheckpointScope) => Promise<{ enabled: boolean; turns: TurnCheckpoint[] }>
  listCalls: CheckpointScope[]
  setEnabledCalls: Array<{ scope: CheckpointScope; enabled: boolean }>
  previewCalls: Array<{ scope: CheckpointScope; id: string; path: string }>
  restoreCalls: Array<{ scope: CheckpointScope; id: string; paths: string[] }>
  restoreResult: CheckpointRestoreResult
  confirms: ConfirmOptions[]
  confirmAnswer: boolean
  forkCalls: string[]
  forkResult: boolean
  previewTargets: Array<PreviewTarget | null>
  restoredCount: number
}

function freshMock(overrides: Partial<Mock> = {}): Mock {
  return {
    enabled: true,
    turns: [],
    listCalls: [],
    setEnabledCalls: [],
    previewCalls: [],
    restoreCalls: [],
    restoreResult: 'restored',
    confirms: [],
    confirmAnswer: true,
    forkCalls: [],
    forkResult: true,
    previewTargets: [],
    restoredCount: 0,
    ...overrides,
  }
}

interface Fixture {
  host: HTMLElement
  root: Root
  unmount(): void
  switchEl(): HTMLButtonElement
  buttons(): HTMLButtonElement[]
  buttonByText(text: string): HTMLButtonElement
  buttonsByText(text: string): HTMLButtonElement[]
  restoreFileButton(path: string): HTMLButtonElement
  text(): string
}

function mount(
  mock: Mock,
  state: { isStreaming?: boolean; editorDirty?: boolean; previewTarget?: PreviewTarget | null } = {},
): Fixture {
  const api: CheckpointApi = {
    list: async (scope) => {
      mock.listCalls.push(scope)
      if (mock.listImpl) return mock.listImpl(scope)
      return { enabled: mock.enabled, turns: mock.turns }
    },
    setEnabled: async (scope, enabled) => {
      mock.setEnabledCalls.push({ scope, enabled })
      mock.enabled = enabled
    },
    preview: async (scope, id, path) => {
      mock.previewCalls.push({ scope, id, path })
      if (path === 'src/a.ts') return { before: 'one\nold line\nthree', after: 'one\nnew line\nthree' }
      if (path === 'src/new.ts') return { before: null, after: 'brand new' }
      return null
    },
    restore: async (scope, id, paths) => {
      mock.restoreCalls.push({ scope, id, paths })
      return mock.restoreResult
    },
  }
  // The store mirrors editor-dirty transitions to main on every write path.
  Object.defineProperty(window, 'piDesktop', { value: { checkpoints: api, ui: { setEditorDirty: () => {} } }, configurable: true })
  useAppStore.setState({
    activeWorkspace: WORKSPACE,
    activeSessionRuntimeId: 'rt-1',
    isStreaming: false,
    editorDirty: false,
    previewTarget: null,
    requestConfirm: async (options) => {
      mock.confirms.push(options)
      return mock.confirmAnswer
    },
    forkFrom: async (entryId) => {
      mock.forkCalls.push(entryId)
      return mock.forkResult
    },
    setPreviewTarget: async (target) => {
      mock.previewTargets.push(target)
      if (target === null) useAppStore.setState({ previewTarget: null })
      return true
    },
    ...state,
  })
  const host = document.getElementById('root')!
  const root = createRoot(host)
  flushSync(() => root.render(
    <I18nextProvider i18n={i18n}>
      <TurnCheckpointsPanel onRestored={() => { mock.restoredCount += 1 }} />
    </I18nextProvider>,
  ))
  const buttons = (): HTMLButtonElement[] => [...host.querySelectorAll<HTMLButtonElement>('button')]
  return {
    host,
    root,
    unmount: () => flushSync(() => root.unmount()),
    switchEl: () => host.querySelector<HTMLButtonElement>('button[role="switch"]')!,
    buttons,
    buttonByText: (text) => {
      const found = buttons().find((button) => button.textContent?.trim() === text)
      check(found, `No button with text ${text}`)
      return found
    },
    buttonsByText: (text) => buttons().filter((button) => button.textContent?.trim() === text),
    restoreFileButton: (path) => {
      const found = host.querySelector<HTMLButtonElement>(`button[aria-label="Restore ${path} from this checkpoint"]`)
      check(found, `No restore button for ${path}`)
      return found
    },
    text: () => host.textContent ?? '',
  }
}

async function offByDefaultAndToggleScopes(): Promise<void> {
  const mock = freshMock({ enabled: false, turns: [] })
  const fixture = mount(mock)
  try {
    await until(() => fixture.text().includes('Turn checkpoints are off for this workspace.'), 'The off empty state never loaded')
    check(fixture.text().includes('Off by default'), 'The off-by-default explanation is missing')
    check(fixture.text().includes('Turn checkpoints are off for this workspace.'), 'The off empty state is missing')
    check(fixture.buttonsByText('Restore whole turn').length === 0, 'Restore must not show before any turn exists')
    flushSync(() => fixture.switchEl().click())
    await until(() => fixture.switchEl().getAttribute('aria-checked') === 'true', 'The switch never turned on')
    check(mock.setEnabledCalls.length === 1 && mock.setEnabledCalls[0].enabled === true, 'Enabling must call setEnabled once with true')
    check(JSON.stringify(mock.setEnabledCalls[0].scope) === JSON.stringify({ workspaceId: 'ws-1', runtimeId: 'rt-1' }), 'setEnabled must use the active workspace and session scope')
    check(fixture.text().includes('Capturing begins with the next turn'), 'Enabling must say capture begins with the next turn')
    flushSync(() => fixture.switchEl().click())
    await until(() => fixture.switchEl().getAttribute('aria-checked') === 'false', 'The switch never turned back off')
    check(mock.setEnabledCalls[1]?.enabled === false, 'Turning off must stop future captures through setEnabled(false)')
  } finally {
    fixture.unmount()
  }
}

async function listingCompareAndConflictRules(): Promise<void> {
  const mock = freshMock({ enabled: true, turns: [oldTurn(), newTurn()] })
  const fixture = mount(mock)
  try {
    await until(() => fixture.text().includes('src/a.ts'), 'Checkpoint turns never listed')
    const times = [...fixture.host.querySelectorAll('time')]
    check(times[0]?.getAttribute('datetime') === new Date(NEW_TIME).toISOString(), 'Turns must list newest first with its timestamp')
    check(fixture.text().includes('Only listed files can be restored'), 'A partial turn must identify the restore boundary')
    check(fixture.text().includes('Changed since checkpoint'), 'A conflicted file must be badged')
    check(fixture.buttonsByText('Fork session').length === 1, 'Fork must be offered only for the turn with a user entry id')
    const wholeButtons = fixture.buttonsByText('Restore whole turn')
    check(wholeButtons.length === 2 && !wholeButtons[0].disabled && wholeButtons[1].disabled, 'Whole-turn restore must be blocked when any file conflicts')
    check(fixture.restoreFileButton('src/old.ts').disabled, 'A conflicted file must not be restorable')
    check(!fixture.restoreFileButton('src/b.ts').disabled, 'An unaffected file in a conflicted turn must stay restorable')
    const compare = fixture.buttonByText('Compare')
    flushSync(() => compare.click())
    await until(() => fixture.text().includes('new line'), 'The before/after comparison never loaded')
    check(fixture.text().includes('old line'), 'The comparison must show the before text')
    check(mock.previewCalls.length === 1 && mock.previewCalls[0].id === 'turn-2' && mock.previewCalls[0].path === 'src/a.ts', 'Compare must preview only the clicked file of its turn')
    flushSync(() => fixture.buttonByText('Hide comparison').click())
    await tick()
    check(!fixture.text().includes('old line'), 'Hiding the comparison must collapse it')
    check(mock.previewCalls.length === 1, 'Reopening a comparison must reuse the loaded preview')
  } finally {
    fixture.unmount()
  }
}

async function individualRestoreClosesStaleEditor(): Promise<void> {
  const mock = freshMock({ enabled: true, turns: [newTurn()], confirmAnswer: false })
  const fixture = mount(mock, {
    previewTarget: { kind: 'code', name: 'a.ts', path: '/tmp/one/src/a.ts', relativePath: 'src/a.ts' },
  })
  try {
    await until(() => fixture.text().includes('src/a.ts'), 'Checkpoint turns never listed')
    flushSync(() => fixture.restoreFileButton('src/a.ts').click())
    await until(() => mock.confirms.length === 1, 'Restore never asked for confirmation')
    await tick()
    check(mock.restoreCalls.length === 0, 'Cancelling the confirm must not restore')
    check(mock.confirms[0].message?.includes('src/a.ts') === true, 'The confirm must name the file being restored')
    mock.confirmAnswer = true
    flushSync(() => fixture.restoreFileButton('src/a.ts').click())
    await until(() => fixture.text().includes('src/a.ts was restored from the checkpoint.'), 'A successful restore must be announced')
    check(JSON.stringify(mock.restoreCalls.map(call => call.paths)) === JSON.stringify([['src/a.ts']]), 'File restore must pass only that file')
    check(mock.restoreCalls[0].id === 'turn-2', 'File restore must use its own turn')
    check(mock.restoredCount === 1, 'A successful restore must notify the rail to refresh changed files')
    check(mock.previewTargets.includes(null) && useAppStore.getState().previewTarget === null, 'An open editor on a restored file must close instead of going stale')
    check(mock.listCalls.length >= 2, 'The checkpoint list must reload after a restore')
  } finally {
    fixture.unmount()
  }
}

async function streamingAndDirtyEditorBlockRestoreAndFork(): Promise<void> {
  const mock = freshMock({ enabled: true, turns: [newTurn()] })
  const fixture = mount(mock, { isStreaming: true, editorDirty: true })
  try {
    await until(() => fixture.text().includes('src/a.ts'), 'Checkpoint turns never listed')
    check(fixture.text().includes('A turn is running. Restore and fork become available when it finishes.'), 'The running-turn block must be explained')
    check(fixture.text().includes('Save or close the unsaved editor before restoring files.'), 'The dirty-editor block must be explained')
    check(fixture.restoreFileButton('src/a.ts').disabled, 'Restore must be blocked while streaming with a dirty editor')
    check(fixture.buttonsByText('Restore whole turn')[0].disabled, 'Whole-turn restore must be blocked while streaming')
    check(fixture.buttonByText('Fork session').disabled, 'Fork must be blocked while streaming')
    flushSync(() => useAppStore.setState({ isStreaming: false, editorDirty: false }))
    await tick()
    check(!fixture.restoreFileButton('src/a.ts').disabled, 'Restore must re-enable once the turn ends and the editor is clean')
    check(!fixture.buttonByText('Fork session').disabled, 'Fork must re-enable once the turn ends')
  } finally {
    fixture.unmount()
  }
}

async function turnCompletionRefreshesWithoutPolling(): Promise<void> {
  const mock = freshMock({ enabled: true, turns: [oldTurn()] })
  const fixture = mount(mock)
  try {
    await until(() => fixture.text().includes('src/b.ts'), 'Checkpoint turns never listed')
    check(mock.listCalls.length === 1, 'Mount must load the active scope once')
    flushSync(() => useAppStore.setState({ isStreaming: true }))
    await new Promise((resolve) => setTimeout(resolve, 25))
    check(mock.listCalls.length === 1, 'Starting a turn must not reload checkpoints')
    mock.turns = [newTurn(), oldTurn()]
    flushSync(() => useAppStore.setState({ isStreaming: false }))
    await until(() => fixture.text().includes('src/a.ts'), 'The finished turn never appeared')
    check(Number(mock.listCalls.length) === 2, 'Finishing a turn must reload checkpoints exactly once')
    check(JSON.stringify(mock.listCalls[1]) === JSON.stringify({ workspaceId: 'ws-1', runtimeId: 'rt-1' }), 'The turn-end reload must keep the active scope')
  } finally {
    fixture.unmount()
  }
}

async function newSessionFileReloadsTheList(): Promise<void> {
  const session = (sessionFile: string) => ({ sessionState: { sessionFile } as ReturnType<typeof useAppStore.getState>['sessionState'] })
  useAppStore.setState(session('/tmp/first.jsonl'))
  const mock = freshMock({ enabled: true, turns: [oldTurn()] })
  const fixture = mount(mock)
  try {
    await until(() => fixture.text().includes('src/b.ts'), 'Checkpoint turns never listed')
    mock.turns = []
    flushSync(() => useAppStore.setState(session('/tmp/forked.jsonl')))
    await until(() => !fixture.text().includes('src/b.ts'), 'Turns of the previous chat stayed listed after its file changed')
    check(mock.listCalls.length === 2, 'A new session file must reload checkpoints once')
  } finally {
    fixture.unmount()
    useAppStore.setState({ sessionState: null })
  }
}

async function forkIsSeparateFromRestore(): Promise<void> {
  const mock = freshMock({ enabled: true, turns: [newTurn()], confirmAnswer: false })
  const fixture = mount(mock)
  try {
    await until(() => fixture.text().includes('src/a.ts'), 'Checkpoint turns never listed')
    flushSync(() => fixture.buttonByText('Fork session').click())
    await until(() => mock.confirms.length === 1, 'Fork never asked for confirmation')
    await tick()
    check(mock.forkCalls.length === 0, 'Cancelling the fork confirm must not fork')
    check(mock.confirms[0].message?.includes('does not change files on disk') === true, 'The fork confirm must say files are untouched')
    mock.confirmAnswer = true
    flushSync(() => fixture.buttonByText('Fork session').click())
    await until(() => fixture.text().includes('Session forked from this turn. Files on disk were not changed.'), 'A successful fork must be announced')
    check(JSON.stringify(mock.forkCalls) === JSON.stringify(['entry-2']), 'Fork must use the checkpoint user entry id')
    check(mock.restoreCalls.length === 0, 'Forking must never restore files by itself')
  } finally {
    fixture.unmount()
  }
}

async function staleScopeResultsAreIgnored(): Promise<void> {
  let releaseFirst!: (value: { enabled: boolean; turns: TurnCheckpoint[] }) => void
  const first = new Promise<{ enabled: boolean; turns: TurnCheckpoint[] }>((resolve) => { releaseFirst = resolve })
  const rt2Turn: TurnCheckpoint = {
    id: 'turn-rt2',
    timestamp: NEW_TIME,
    partial: false,
    userEntryId: null,
    files: [{ path: 'src/rt2.ts', change: 'modified', conflict: false }],
  }
  const mock = freshMock({
    listImpl: async (scope) => (scope.runtimeId === 'rt-1' ? first : { enabled: true, turns: [rt2Turn] }),
  })
  const fixture = mount(mock)
  try {
    await until(() => mock.listCalls.length === 1, 'The first scope never loaded')
    flushSync(() => useAppStore.setState({ activeSessionRuntimeId: 'rt-2' }))
    await until(() => fixture.text().includes('src/rt2.ts'), 'The second scope never listed')
    releaseFirst({ enabled: true, turns: [newTurn()] })
    await new Promise((resolve) => setTimeout(resolve, 30))
    check(!fixture.text().includes('src/a.ts'), 'A late result for the previous session must not overwrite the panel')
    check(fixture.text().includes('src/rt2.ts'), 'The active session checkpoints must stay listed')
  } finally {
    fixture.unmount()
  }
}

export async function run(): Promise<ChromiumProbeResult[]> {
  await i18n.changeLanguage('en')
  const scenarios: Array<[string, () => Promise<void>]> = [
    ['capture is off by default and toggles within the active scope', offByDefaultAndToggleScopes],
    ['turns list newest first with partial and conflict rules; compare loads on demand', listingCompareAndConflictRules],
    ['individual restore confirms, closes a stale open editor, and refreshes', individualRestoreClosesStaleEditor],
    ['streaming and a dirty editor block restore and fork', streamingAndDirtyEditorBlockRestoreAndFork],
    ['a finished turn refreshes checkpoints once, with no other reload', turnCompletionRefreshesWithoutPolling],
    ['a new session file in the same runtime reloads the list', newSessionFileReloadsTheList],
    ['fork from a checkpoint never restores files', forkIsSeparateFromRestore],
    ['a late result for a previous session is ignored', staleScopeResultsAreIgnored],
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
