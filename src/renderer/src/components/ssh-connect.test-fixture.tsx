import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import { i18n } from '../../../shared/i18n'
import type { ChromiumProbeResult } from './chromium-probe.test-helper'
import { SshSession } from './ssh-connect'

export async function run(): Promise<ChromiumProbeResult[]> {
  let pick!: Parameters<typeof window.piDesktop.ssh.setPathPicker>[0]
  let drop!: () => void
  let reconnectCalls = 0
  const firstAttempt = Promise.withResolvers<'busy' | null>()
  Object.defineProperty(window, 'piDesktop', { value: {
    workspace: { list: async () => [{ path: '/srv/app' }, { path: '/home/user/code' }] },
    ssh: {
      host: 'remote',
      onDisconnect: (callback: () => void) => { drop = callback; return () => {} },
      reconnect: () => {
        reconnectCalls++
        return reconnectCalls === 1 ? firstAttempt.promise : Promise.resolve(reconnectCalls === 2 ? 'cancelled' : null)
      },
      setPathPicker: (callback: typeof pick) => { pick = callback },
      inspect: async () => ({ ok: true, home: '/home/user', folders: ['code', 'new project'], installed: true }),
    },
  } })
  const root = createRoot(document.getElementById('root')!)
  flushSync(() => root.render(<I18nextProvider i18n={i18n}><SshSession /></I18nextProvider>))
  const result = pick('Open Project', true)
  const rows = () => Array.from(document.querySelectorAll<HTMLButtonElement>('dialog[open] button[aria-pressed]'))
  const deadline = performance.now() + 3000
  while (rows().length < 4 && performance.now() < deadline) {
    const { promise, resolve } = Promise.withResolvers<void>()
    setTimeout(resolve, 10)
    await promise
  }
  const paths = rows().map(button => button.innerText)
  if (paths.join('|') !== '/srv/app|/home/user/code|/home/user|/home/user/new project') throw new Error(paths.join('|'))
  flushSync(() => rows()[3].click())
  document.querySelector<HTMLButtonElement>('button[value="pick"]')!.click()
  if (await result !== '/home/user/new project') throw new Error('Wrong folder selected')
  const attachment = flushSync(() => pick('Attachment', false))
  if (rows().length || document.querySelector('input')!.value) throw new Error('Previous directory leaked into attachment picker')
  document.querySelector('dialog')!.close()
  if (await attachment !== null) throw new Error('Cancel returned a path')

  // The dropped link offers a user-triggered reconnect: pending disables it,
  // a problem stays up for retry, and a success clears the banner.
  const waitFor = async (check: () => boolean, what: string): Promise<void> => {
    const until = performance.now() + 3000
    while (!check() && performance.now() < until) {
      const { promise, resolve } = Promise.withResolvers<void>()
      setTimeout(resolve, 10)
      await promise
    }
    if (!check()) throw new Error(`Timed out waiting for ${what}`)
  }
  const bannerButton = (): HTMLButtonElement | null =>
    document.querySelector<HTMLButtonElement>('[role="alert"] button')
  flushSync(() => drop())
  await waitFor(() => bannerButton() !== null, 'the reconnect button')
  const button = bannerButton()!
  if (!button.innerText.includes('Reconnect')) throw new Error(`No reconnect button: ${button.innerText}`)
  flushSync(() => button.click())
  if (reconnectCalls !== 1) throw new Error(`Reconnect calls: ${reconnectCalls}`)
  if (!bannerButton()!.disabled) throw new Error('Reconnect button stayed enabled while pending')
  flushSync(() => bannerButton()!.click())
  if (reconnectCalls !== 1) throw new Error('A second click while pending reconnected again')
  firstAttempt.resolve('busy')
  await waitFor(() => document.body.innerText.includes('already has a remote window'), 'the busy problem')
  if (bannerButton()!.disabled) throw new Error('Reconnect button stayed disabled after a problem')
  flushSync(() => bannerButton()!.click())
  await waitFor(() => bannerButton()?.disabled === false, 'retry after keeping edits')
  flushSync(() => bannerButton()!.click())
  await waitFor(() => bannerButton() === null, 'the banner to clear')
  if (Number(reconnectCalls) !== 3) throw new Error(`Reconnect calls after retry: ${reconnectCalls}`)

  root.unmount()
  return [
    { name: 'remote path selection and cancellation' },
    { name: 'reconnect from the disconnected banner, with pending, error and retry' },
  ]
}
