import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import { i18n } from '../../../shared/i18n'
import { handleAppShortcut } from '../utils/app-shortcuts'
import { useAppStore } from '../store'
import { StatusBar } from './status-bar'
import { FocusModeControls } from './focus-mode-controls'
import { WorkspaceTabs } from './workspace-tabs'
import type { ChromiumProbeResult } from './chromium-probe.test-helper'

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

export async function run(): Promise<ChromiumProbeResult[]> {
  await i18n.changeLanguage('en')
  Object.defineProperty(window, 'piDesktop', { value: { system: { platform: 'win32' } } })
  useAppStore.setState({ currentView: 'chat' })
  document.addEventListener('keydown', handleAppShortcut, true)
  const host = document.getElementById('root')!
  const root = createRoot(host)
  const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
  const projects = () => button(i18n.t('workspaceTabs.newIsolatedTabAriaLabel'))
  const exit = () => button(i18n.t('workspaceLayout.exitFocusMode'))
  const press = (key: string, options?: KeyboardEventInit): boolean => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })
    flushSync(() => { (document.activeElement ?? document.body).dispatchEvent(event) })
    return event.defaultPrevented
  }
  const results: ChromiumProbeResult[] = []
  try {
    flushSync(() => root.render(
      <I18nextProvider i18n={i18n}>
        <WorkspaceTabs />
        <StatusBar />
      </I18nextProvider>
    ))
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-expanded]')
    check(trigger && projects(), 'The layout controls and projects must be available before entering focus')
    flushSync(() => trigger.click())
    const row = [...host.querySelectorAll('label')].find((label) => label.textContent === i18n.t('workspaceLayout.projectTabs'))
    const checkbox = row?.querySelector('input')
    check(checkbox, 'The layout menu must expose the project row')
    checkbox.focus()
    flushSync(() => checkbox.click())
    check(!projects(), 'Hiding project tabs must remove the row even with no active workspace')
    check(press('Escape') && document.activeElement === trigger, 'Escape must be claimed and return focus to Layout')
    results.push({ name: 'a hidden project row leaves keyboard access to the layout menu' })

    const focusChord = { code: 'KeyB', ctrlKey: true, shiftKey: true }
    check(press('B', focusChord), 'The focus shortcut must claim the key')
    check(button(i18n.t('common.showSidebar')) && exit(), 'A visible exit button must remain after the sidebar and tabs disappear')
    press('B', { ...focusChord, repeat: true })
    check(exit(), 'Holding the shortcut must not toggle twice')
    flushSync(() => exit()!.click())
    check(!exit() && !projects() && useAppStore.getState().sidebarOpen, 'Restoration must respect the prior mixed layout')
    results.push({ name: 'the visible restore control works when both tab rows are absent' })

    const enter = button(i18n.t('workspaceLayout.focusMode'))
    check(enter, 'Focus mode must be reachable from the status bar')
    flushSync(() => enter.click())
    check(exit(), 'The button must enter focus mode')
    press('B', focusChord)
    check(!exit() && useAppStore.getState().sidebarOpen, 'The keyboard must restore the sidebar')
    flushSync(() => useAppStore.getState().toggleSidebar())
    check(button(i18n.t('common.showSidebar')), 'The sidebar must be recoverable without the project row')
    results.push({ name: 'keyboard restore and the ordinary sidebar toggle remain independent' })

    // Isolate the tab rows from the status bar's Git and file-watching IPC
    // while switching to a project that has not started a session yet.
    flushSync(() => root.render(
      <I18nextProvider i18n={i18n}>
        <WorkspaceTabs />
        <FocusModeControls />
      </I18nextProvider>
    ))
    const project = { id: 'local', name: 'Local', path: '/local', color: '', createdAt: 0, lastActiveAt: 0 }
    flushSync(() => useAppStore.setState({ workspaces: [project], activeWorkspace: project, customModelsEdited: true }))
    const sessions = () => button(i18n.t('workspaceTabs.newSessionAriaLabel'))
    check(sessions() && !projects(), 'The session row must work without the project row')
    press('B', focusChord)
    check(!sessions() && exit(), 'Focus must hide the session row even when it is the only row')
    press('B', focusChord)
    check(sessions() && !projects(), 'Exiting focus must restore only the session row')
    flushSync(() => host.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click())
    for (const name of [i18n.t('workspaceLayout.sessionTabs'), i18n.t('workspaceLayout.projectTabs')]) {
      const label = [...host.querySelectorAll('label')].find((item) => item.textContent === name)
      check(label, `Missing layout control: ${name}`)
      flushSync(() => label.click())
    }
    check(!sessions() && projects(), 'The project row must work without the session row')
    results.push({ name: 'each row can remain visible on its own across focus changes' })
    return results
  } finally {
    document.removeEventListener('keydown', handleAppShortcut, true)
    flushSync(() => root.unmount())
  }
}
