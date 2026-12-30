import { EditorView } from '@codemirror/view'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import { i18n, t } from '../../../shared/i18n'
import { useAppStore } from '../store'
import { FilePreview } from './file-tree'
import { EditorRecoveryList } from './editor-recovery-panel'
import { recoveryScope, storedEditorCopy } from './editor-recovery'
import type { ChromiumProbeResult } from './chromium-probe.test-helper'

// Longer than the editor's input debounce, so a write would have happened.
const CONNECTED_WRITE_WAIT_MS = 400

async function until<T>(get: () => T | null | undefined): Promise<T> {
  const deadline = performance.now() + 3000
  do {
    const value = get()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, 10))
  } while (performance.now() < deadline)
  throw new Error('Expected recovery UI not found: ' + document.body.innerText)
}

export async function run(): Promise<ChromiumProbeResult[]> {
  let remote: string | null = 'original'
  let writes = 0
  const host = 'User@remote'
  let linkDown = false
  const disconnectListeners = new Set<() => void>()
  const onDisconnect = (callback: () => void): (() => void) => {
    if (linkDown) callback()
    disconnectListeners.add(callback)
    return () => { disconnectListeners.delete(callback) }
  }
  const ws = { id: 'w1', name: 'Workspace', path: '/repo', color: '', createdAt: 0, lastActiveAt: 0 }
  Object.defineProperty(window, 'piDesktop', { value: { ssh: { host, onDisconnect }, files: {
    read: async () => { if (remote === null) throw new Error('unavailable'); return remote },
    write: async (_path: string, text: string) => { writes++; remote = text }, getDiff: async () => '',
  }, onFileChange: () => () => {}, ui: { setEditorDirty: () => {} } } })
  const scope = recoveryScope(host, ws)!
  const key = scope + 'note.txt'
  const target = { kind: 'code' as const, name: 'note.txt', path: '/repo/note.txt', relativePath: 'note.txt' }
  useAppStore.setState({ activeWorkspace: ws, previewTarget: target })
  const root = createRoot(document.getElementById('root')!)
  flushSync(() => root.render(<I18nextProvider i18n={i18n}><EditorRecoveryList scope={scope} root={ws.path} /><FilePreview /></I18nextProvider>))
  const cm = () => {
    const el = document.querySelector('.cm-content')
    return el ? EditorView.findFromDOM(el as HTMLElement) : null
  }
  const button = (text: string) => Array.from(document.querySelectorAll('button')).find(b => b.textContent === text)
  const save = () => Array.from(document.querySelectorAll('button')).find(b => b.title === t('files.preview.saveTitle'))!
  const view = await until(cm)
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: 'unsaved' } })
  await new Promise(resolve => setTimeout(resolve, CONNECTED_WRITE_WAIT_MS))
  if (localStorage.getItem(key) !== null) throw new Error('A connected editor must not keep a local copy')
  linkDown = true
  for (const notify of disconnectListeners) notify()
  await until(() => storedEditorCopy(localStorage, key)?.text === 'unsaved')
  flushSync(() => useAppStore.setState({ previewTarget: null, editorDirty: false }))
  remote = 'changed remotely'
  ;(await until(() => button('note.txt'))).click()
  const use = await until(() => button(t('files.preview.recoveryUse')))
  if (!document.body.innerText.includes(t('files.preview.recoveryChanged')) || document.querySelector('textarea')?.value !== remote) throw new Error('Remote divergence not shown')
  flushSync(() => use.click())
  if ((await until(cm)).state.doc.toString() !== 'unsaved' || writes) throw new Error('Use must change only the buffer')
  remote = 'changed again'
  save().click()
  const useAgain = await until(() => button(t('files.preview.recoveryUse')))
  if (writes || document.querySelector('textarea')?.value !== remote) throw new Error('Stale Save overwrote remote change')
  flushSync(() => useAgain.click())
  await until(cm)
  save().click()
  await until(() => writes === 1 && localStorage.getItem(key) === null)
  if (String(remote) !== 'unsaved') throw new Error('Explicit Save did not persist the copy')
  await until(() => !useAppStore.getState().editorDirty)
  const next = await until(cm)
  next.dispatch({ changes: { from: 0, insert: 'more ' } })
  await until(() => storedEditorCopy(localStorage, key)?.text === 'more unsaved')
  flushSync(() => useAppStore.setState({ previewTarget: null, editorDirty: false }))
  remote = null
  ;(await until(() => button('note.txt'))).click()
  const discard = await until(() => button(t('files.preview.recoveryDiscard')))
  if (button(t('files.preview.recoveryUse')) || document.querySelector('textarea')?.value !== 'more unsaved') throw new Error('Unavailable file not handled safely')
  flushSync(() => discard.click())
  if (localStorage.getItem(key) !== null || Number(writes) !== 1) throw new Error('Discard must remove only local data')
  remote = 'back'
  flushSync(() => useAppStore.setState({ previewTarget: null }))
  flushSync(() => useAppStore.setState({ previewTarget: target }))
  const editor = await until(cm)
  const originalSet = Storage.prototype.setItem
  try {
    Storage.prototype.setItem = () => { throw new DOMException('Full', 'QuotaExceededError') }
    editor.dispatch({ changes: { from: 0, insert: 'new ' } })
    await until(() => document.querySelector('[role="alert"]'))
    if (editor.state.doc.toString() !== 'new back' || localStorage.getItem(key) !== null) throw new Error('Storage failure lost the buffer')
  } finally { Storage.prototype.setItem = originalSet }
  remote = 'another writer'
  ;(await until(() => save().disabled ? null : save())).click()
  const useLive = await until(() => button(t('files.preview.recoveryUse')))
  const versions = Array.from(document.querySelectorAll('textarea'), area => area.value)
  if (versions.join('|') !== 'another writer|new back' || Number(writes) !== 1) throw new Error('First SSH save must compare a changed file, even without local storage')
  flushSync(() => useLive.click())
  const live = await until(cm)
  if (live.state.doc.toString() !== 'new back' || Number(writes) !== 1) throw new Error('Accepting the live conflict must not write')
  root.unmount()
  return [{ name: 'SSH recovery: discovery, conflicts, explicit save/discard, missing file and storage failure' }]
}
