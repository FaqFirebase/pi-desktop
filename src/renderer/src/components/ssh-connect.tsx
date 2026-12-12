import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, Check, Folder, Server, X } from 'lucide-react'
import { isSshHost, isSshTarget, normalizeSshHost, type SshInspection, type SshProblem, type SshTarget } from '../../../shared/ssh'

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

const problemKeys = {
  auth: 'ssh.auth', trust: 'ssh.trust', network: 'ssh.network', runtime: 'ssh.runtime',
  setup: 'ssh.setup', busy: 'ssh.busy', folder: 'ssh.invalidFolder', failed: 'ssh.failed',
} as const

function ConnectDialog({ close }: { close(): void }): React.JSX.Element {
  const { t } = useTranslation()
  const ref = useRef<HTMLDialogElement>(null)
  const [input, setInput] = useState('')
  const [folder, setFolder] = useState('')
  const [aliases, setAliases] = useState<string[]>([])
  const [server, setServer] = useState<Extract<SshInspection, { ok: true }> | null>(null)
  const [recent, setRecent] = useState(recentTargets)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<SshProblem | null>(null)
  const host = normalizeSshHost(input)
  const matches = aliases.filter(alias => alias.toLowerCase().includes(host.toLowerCase()))
  const needsInstall = server && !server.installed
  useEffect(() => {
    ref.current?.showModal()
    void window.piDesktop.ssh.aliases().then(setAliases, () => setAliases([]))
  }, [])
  const save = (items: SshTarget[]): void => {
    setRecent(items)
    try { localStorage.setItem(HISTORY, JSON.stringify(items)) } catch { /* Private storage unavailable. */ }
  }
  const inspect = async (name: string, previousFolder?: string): Promise<void> => {
    if (busy || !isSshHost(name)) return
    setInput(name)
    setBusy(true)
    setProblem(null)
    try {
      const result = await window.piDesktop.ssh.inspect(name)
      if (!result.ok) { setProblem(result.problem); return }
      setServer(result)
      setFolder(previousFolder || result.home)
    } catch { setProblem('failed') } finally { setBusy(false) }
  }
  const submit = async (): Promise<void> => {
    if (busy) return
    if (!server) return inspect(host)
    const target = { host, folder }
    if (!isSshTarget(target)) return
    setBusy(true)
    setProblem(null)
    try {
      if (needsInstall) {
        const error = await window.piDesktop.ssh.install(host)
        if (error === 'cancelled') return
        if (error) { setProblem(error); return }
        setServer({ ...server, installed: true })
      }
      const error = await window.piDesktop.ssh.connect(target)
      if (error) { setProblem(error); return }
      save([target, ...recent.filter(item => item.host !== host || item.folder !== folder)].slice(0, 8))
      close()
    } catch { setProblem(needsInstall ? 'setup' : 'failed') } finally { setBusy(false) }
  }
  const row = 'flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-2 text-left text-xs hover:bg-surface-hover focus-visible:ring-1 focus-visible:ring-focus'
  return (
    <dialog ref={ref} className={panel} aria-label={t('ssh.connect')} onCancel={event => busy ? event.preventDefault() : close()}>
      <form className="space-y-4" onSubmit={event => { event.preventDefault(); void submit() }}>
        <h2 className="flex items-center gap-2 font-semibold"><Server size={18} />{t('ssh.connect')}</h2>
        {!server ? (
          <>
            <p className="text-xs leading-relaxed text-muted">{t('ssh.hint')}</p>
            <label className="block text-xs">{t('ssh.host')}
              <input required autoFocus disabled={busy} className={inputClass} value={input}
                onChange={e => { setInput(e.target.value); setProblem(null) }} />
            </label>
            {!host && recent.length > 0 && <div className="max-h-28 overflow-auto">{recent.map(item => (
              <div key={`${item.host}:${item.folder}`} className="flex items-center gap-2 text-xs">
                <button type="button" disabled={busy} className={row} onClick={() => void inspect(item.host, item.folder)}>
                  <Folder size={14} /><span className="truncate">{item.host} · {item.folder}</span>
                </button>
                <button type="button" disabled={busy} className="p-2 text-muted hover:text-primary" aria-label={t('common.remove')} onClick={() => save(recent.filter(entry => entry !== item))}><X size={14} /></button>
              </div>
            ))}</div>}
            {matches.length > 0 && <div className="max-h-48 overflow-auto border-t border-border pt-1">
              {matches.map(alias => (
                <button type="button" key={alias} disabled={busy} className={row} onClick={() => void inspect(alias)}>
                  <Server size={14} className="shrink-0 text-muted" /><span className="truncate">{alias}</span>
                </button>
              ))}
            </div>}
          </>
        ) : (
          <>
            <button type="button" className={row} disabled={busy} onClick={() => { setServer(null); setInput(''); setProblem(null) }}>
              <ArrowLeft size={15} /><span className="flex-1 truncate">{host}</span><Check size={15} className="text-success" />
            </button>
            {needsInstall && <p className="text-xs leading-relaxed text-muted">{t('ssh.installDetail')}</p>}
            <label className="block text-xs">{t('ssh.folder')}
              <input required disabled={busy} className={inputClass} value={folder}
                onChange={e => { setFolder(e.target.value); setProblem(null) }} />
            </label>
            <div className="max-h-44 overflow-auto">
              {[server.home, ...server.folders.map(name => `${server.home.replace(/\/$/, '')}/${name}`)].map(path => (
                <button type="button" key={path} disabled={busy} className={row} aria-pressed={path === folder}
                  onClick={() => { setFolder(path); setProblem(null) }}>
                  <Folder size={14} className="shrink-0 text-muted" /><span className="flex-1 truncate">{path}</span>
                  {path === folder && <Check size={14} className="text-accent-fg" />}
                </button>
              ))}
            </div>
          </>
        )}
        {problem && <p role="alert" className="text-xs text-error">{t(problemKeys[problem])}</p>}
        <div className="flex justify-end gap-3">
          <button type="button" disabled={busy} className="text-sm text-muted" onClick={close}>{t('common.cancel')}</button>
          <button className={action} disabled={busy || (server ? !isSshTarget({ host, folder }) : !isSshHost(host))}>
            {busy ? t('common.loading') : !server ? t('ssh.test') : needsInstall ? t('ssh.installConnect') : t('ssh.connect')}
          </button>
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
