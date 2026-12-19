import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { I18nextProvider } from 'react-i18next'
import type { OpenPathRequest } from '../../../shared/editors'
import { i18n } from '../../../shared/i18n'
import { useAppStore } from '../store'
import { MarkdownRenderer } from './markdown-renderer'
import type { ChromiumProbeResult } from './chromium-probe.test-helper'

function tick(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, 0)
  return promise
}

export async function run(): Promise<ChromiumProbeResult[]> {
  await i18n.changeLanguage('en')
  const host = document.getElementById('root')!
  const root = createRoot(host)
  const requests: OpenPathRequest[] = []
  const files = ['dist/report.zip', 'clip.mp4', 'out/模型.7z', 'car.rpf']
  const paths = files.map((file) => `C:\\work\\${file.replaceAll('/', '\\')}`)
  const reveal = i18n.t('openPath.showInExplorer')
  const open = i18n.t('openPath.openWithSystem')
  Object.assign(window, { piDesktop: {
    system: {
      platform: 'win32',
      pathKind: async (path: string) => ({ exists: paths.includes(path), isDirectory: false }),
      openPath: async (request: OpenPathRequest) => { requests.push(request); return { ok: true } },
    },
    files: { search: async () => [] },
  } })
  useAppStore.setState({ activeWorkspace: { id: 'work', name: 'work', path: 'C:\\work', createdAt: 0, lastActiveAt: 0, color: '' } })
  const content = [...files, 'C:\\other\\report.zip', 'object.property'].map((file) => `\`${file}\``).join(' ')
  const result = { name: 'File actions target generated files and stay off unrelated code and outside paths' }
  try {
    flushSync(() => root.render(<I18nextProvider i18n={i18n}><MarkdownRenderer content={content} /></I18nextProvider>))
    const snippets = host.querySelectorAll('code')
    if (snippets.length !== files.length + 2) throw new Error('Missing inline code')
    if (host.querySelector('code.chat-file-link')) throw new Error('Binary artifacts must not open in the text editor on click')
    for (let index = 0; index < snippets.length; index++) {
      flushSync(() => snippets[index].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
      const find = (label: string) => Array.from(host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find((item) => item.textContent === label)
      if (index >= files.length) {
        await tick()
        if (find(open) || find(reveal)) throw new Error('Unexpected file action')
        continue
      }
      const deadline = performance.now() + 3000
      while (!find(reveal) || !find(open)) {
        if (performance.now() > deadline) throw new Error(`Missing menu for ${files[index]}`)
        await tick()
      }
      const action = index % 2 ? 'system' : 'reveal'
      flushSync(() => find(action === 'system' ? open : reveal)!.click())
      await tick()
      if (requests[index]?.path !== paths[index] || requests[index].action !== action) throw new Error(`Wrong action for ${files[index]}`)
    }
    return [result]
  } catch (error) {
    return [{ ...result, error: String(error) }]
  } finally { root.unmount() }
}
