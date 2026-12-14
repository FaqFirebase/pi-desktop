import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import { i18n } from '../../../shared/i18n'
import type { ChromiumProbeResult } from './chromium-probe.test-helper'
import { SshSession } from './ssh-connect'

export async function run(): Promise<ChromiumProbeResult[]> {
  let pick!: Parameters<typeof window.piDesktop.ssh.setPathPicker>[0]
  Object.defineProperty(window, 'piDesktop', { value: {
    workspace: { list: async () => [{ path: '/srv/app' }, { path: '/home/user/code' }] },
    ssh: {
      host: 'remote', onDisconnect: () => () => {},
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
  root.unmount()
  return [{ name: 'remote path selection and cancellation' }]
}
