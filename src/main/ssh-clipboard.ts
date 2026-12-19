import type { WebContents } from 'electron'
import { isSshCopyText, SSH_COPY_TEXT } from '../shared/ssh'
import { assertTrustedSender } from './ipc/validation'

/** Desktop-only, even after disconnect. No read, rich-data or remote handler. */
export function registerSshClipboard(contents: WebContents, isFocused: () => boolean, write: (text: string) => void): void {
  contents.ipc.handle(SSH_COPY_TEXT, (event, text: unknown) => {
    assertTrustedSender(event)
    if (event.senderFrame !== contents.mainFrame || !isFocused() || !isSshCopyText(text)) throw new Error('Invalid SSH copy request')
    write(text)
  })
}
