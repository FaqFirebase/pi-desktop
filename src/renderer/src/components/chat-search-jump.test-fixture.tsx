import { createRef } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import { i18n } from '../../../shared/i18n'
import { useAppStore } from '../store'
import type { ChromiumProbeResult } from './chromium-probe.test-helper'
import { ChatSearch } from './chat-search'

export async function run(): Promise<ChromiumProbeResult[]> {
  await i18n.changeLanguage('en')
  const root = createRoot(document.getElementById('root')!)
  const container = createRef<HTMLDivElement>()
  const messages = ['Retry the task', 'retry now'].map((content, index) => ({
    id: String(index), role: 'user' as const, content, timestamp: index,
  }))
  const name = 'Sessions jump scrolls to a late hit, follows Enter and Shift+Enter, and resets on a repeat click'
  function render(nonce: number, loaded: boolean) {
    flushSync(() => {
      root.render(<I18nextProvider i18n={i18n}>
        <ChatSearch key={nonce} containerRef={container} focusNonce={nonce} initialQuery="retry" onClose={() => root.unmount()} />
        <div ref={container} style={{ height: 80, overflowY: 'auto' }}>
          {loaded && messages.map((message) => <p key={message.id} style={{ marginTop: 400 }}>{message.content}</p>)}
        </div>
      </I18nextProvider>)
      if (loaded) useAppStore.setState({ messages })
    })
  }
  function expectVisible(text: string) {
    const range = Array.from(CSS.highlights.get('pi-search-current') ?? [])[0] as Range | undefined
    const bounds = container.current!.getBoundingClientRect()
    if (!range || range.toString() !== text || range.getBoundingClientRect().top < bounds.top || range.getBoundingClientRect().bottom > bounds.bottom) {
      throw new Error(`Expected a visible highlight on ${text}`)
    }
  }
  try {
    render(1, false)
    const input = document.querySelector('input')!
    if (input.value !== 'retry' || document.activeElement !== input) throw new Error('Missing focused initial query')
    render(1, true)
    expectVisible('Retry')
    for (const shiftKey of [false, true, false]) {
      flushSync(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey, bubbles: true })))
      expectVisible(shiftKey ? 'Retry' : 'retry')
    }
    render(2, true)
    expectVisible('Retry')
    return [{ name }]
  } catch (error) {
    return [{ name, error: String(error) }]
  } finally { root.unmount() }
}
