import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Server, X } from 'lucide-react'
import { isSshTarget, type SshTarget } from '../../../shared/ssh'

const HISTORY = 'pi-desktop.ssh-targets'
const inputClass = 'mt-1 w-full rounded-md border border-border-strong bg-card px-3 py-2 text-sm text-primary focus:outline-focus'
const panel = 'fixed inset-0 m-auto w-[min(26rem,90vw)] rounded-xl border border-border-strong bg-surface p-5 text-left text-primary shadow-xl backdrop:bg-black/50'
const action = 'rounded-md bg-accent-bg px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-50'

function recentTargets(): SshTarget[] {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(HISTORY) || '[]')
    if (Array.isArray(data)) return data.filter(isSshTarget).slice(0, 8)
  } catch { /* History is optional. */ }
  return []
}

export function SshConnect(): React.JSX.Element {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const host = window.piDesktop?.ssh?.host
  return host ? (
    <div className="flex items-center gap-2 py-2 text-xs text-accent-fg"><Server size={14} /><span className="truncate">{host}</span></div>
  ) : (
    <>
      <button type="button" onClick={() => setOpen(true)} className="flex items-center gap-2 rounded-md px-2 py-2 text-xs text-muted hover:bg-surface-hover hover:text-primary">
        <Server size={14} />{t('ssh.connect')}
      </button>
      {open && <ConnectDialog close={() => setOpen(false)} />}
    </>
  )
}

function ConnectDialog({ close }: { close(): void }): React.JSX.Element {
  const { t } = useTranslation()
  const ref = useRef<HTMLDialogElement>(null)
  const [target, setTarget] = useState({ host: '', folder: '' })
  const [recent, setRecent] = useState(recentTargets)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  useEffect(() => { ref.current?.showModal() }, [])
  const save = (items: SshTarget[]): void => {
    setRecent(items)
    try { localStorage.setItem(HISTORY, JSON.stringify(items)) } catch { /* Private storage unavailable. */ }
  }
  const connect = async (): Promise<void> => {
    if (busy || !isSshTarget(target)) return
    setBusy(true)
    setFailed(false)
    try {
      await window.piDesktop.ssh.connect(target)
      save([target, ...recent.filter(item => item.host !== target.host || item.folder !== target.folder)].slice(0, 8))
      close()
    } catch {
      setBusy(false)
      setFailed(true)
    }
  }
  return (
    <dialog ref={ref} className={panel} aria-label={t('ssh.connect')} onCancel={event => busy ? event.preventDefault() : close()}>
      <form className="space-y-4" onSubmit={event => { event.preventDefault(); void connect() }}>
        <h2 className="flex items-center gap-2 font-semibold"><Server size={18} />{t('ssh.connect')}</h2>
        <p className="text-xs leading-relaxed text-muted">{t('ssh.hint')}</p>
        <label className="block text-xs">{t('ssh.host')}
          <input required autoFocus disabled={busy} className={inputClass} value={target.host} onChange={e => setTarget({ ...target, host: e.target.value.trim() })} />
        </label>
        <label className="block text-xs">{t('ssh.folder')}
          <input required disabled={busy} className={inputClass} value={target.folder} onChange={e => setTarget({ ...target, folder: e.target.value })} />
        </label>
        {recent.length > 0 && <div className="max-h-36 overflow-auto">{recent.map(item => (
          <div key={`${item.host}:${item.folder}`} className="flex items-center gap-2 text-xs">
            <button type="button" disabled={busy} className="flex-1 truncate rounded-md p-2 text-left hover:bg-surface-hover" onClick={() => setTarget(item)}>{item.host} · {item.folder}</button>
            <button type="button" disabled={busy} className="p-2 text-muted hover:text-primary" aria-label={t('common.remove')} onClick={() => save(recent.filter(entry => entry !== item))}><X size={14} /></button>
          </div>
        ))}</div>}
        {failed && <p role="alert" className="text-xs text-error">{t('ssh.failed')}</p>}
        <div className="flex justify-end gap-3">
          <button type="button" disabled={busy} className="text-sm text-muted" onClick={close}>{t('common.cancel')}</button>
          <button className={action} disabled={busy || !isSshTarget(target)}>{busy ? t('common.loading') : t('ssh.connect')}</button>
        </div>
      </form>
    </dialog>
  )
}

export function SshSession(): React.JSX.Element {
  const { t } = useTranslation()
  const [disconnected, setDisconnected] = useState(false)
  const [title, setTitle] = useState('')
  const [path, setPath] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  const pending = useRef<((value: string | null) => void) | null>(null)
  useEffect(() => {
    window.piDesktop.ssh.setPathPicker(async label => {
      if (pending.current || !dialog.current) return null
      const request = Promise.withResolvers<string | null>()
      pending.current = request.resolve
      setTitle(label || t('ssh.folder'))
      setPath('')
      dialog.current.showModal()
      return request.promise
    })
    return window.piDesktop.ssh.onDisconnect(() => setDisconnected(true))
  }, [t])
  return (
    <>
      {disconnected && <div role="alert" className="fixed inset-x-0 top-0 z-50 bg-error-bg p-2 text-center text-sm text-error">{t('ssh.disconnected')}</div>}
      <dialog className={panel} ref={dialog} onClose={() => {
        pending.current?.(dialog.current?.returnValue === 'pick' ? path : null)
        pending.current = null
        if (dialog.current) dialog.current.returnValue = ''
      }}>
        <form method="dialog" className="space-y-4">
          <label className="block text-sm">{title} · {window.piDesktop.ssh.host}
            <input autoFocus className={inputClass} value={path} onChange={e => setPath(e.target.value)} />
          </label>
          <div className="flex justify-end gap-3">
            <button type="button" onClick={() => dialog.current?.close()}>{t('common.cancel')}</button>
            <button value="pick" disabled={!path.startsWith('/')} className={action}>{t('common.confirm')}</button>
          </div>
        </form>
      </dialog>
    </>
  )
}
