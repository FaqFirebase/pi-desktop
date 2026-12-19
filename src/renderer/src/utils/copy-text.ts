/** Local windows (including Quick Chat) keep the browser clipboard. SSH
 * windows copy to the desktop through a gesture-gated, write-only bridge. */
export async function copyText(text: string): Promise<boolean> {
  try {
    const ssh = window.piDesktop?.ssh
    if (ssh?.host) await ssh.copyText(text)
    else await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}
