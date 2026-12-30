import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { clsx } from 'clsx'
import { ArrowLeft, Check, Folder, History, Loader2, Pin, PinOff, RefreshCw, Server, X } from 'lucide-react'
import { isSshHost, isSshTarget, normalizeSshHost, shownSshHosts, type SshInspection, type SshProblem, type SshTarget } from '../../../shared/ssh'
import { useAppStore } from '../store'

const HISTORY = 'pi-desktop.ssh-targets'
// Fired on window when the history changes, so every server list shows it.
const HISTORY_CHANGED = 'pi-desktop.ssh-targets-changed'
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

function storeTargets(items: SshTarget[]): void {
  try { localStorage.setItem(HISTORY, JSON.stringify(items)) } catch { /* Private storage unavailable. */ }
  window.dispatchEvent(new Event(HISTORY_CHANGED))
}

/** The connection history, newest first; moves `target` to the front. */
function rememberTarget(target: SshTarget): void {
  storeTargets([target, ...recentTargets().filter(item => item.host !== target.host || item.folder !== target.folder)].slice(0, 8))
}

function useRecentTargets(): SshTarget[] {
  const [recent, setRecent] = useState(recentTargets)
  useEffect(() => {
    const refresh = (): void => setRecent(recentTargets())
    window.addEventListener(HISTORY_CHANGED, refresh)
    return () => window.removeEventListener(HISTORY_CHANGED, refresh)
  }, [])
  return recent
}

type ReadyServer = Extract<SshInspection, { ok: true }>
/** Where the dialog starts: a server already chosen, and its inspection when one ran. */
interface DialogStart { host: string; server?: ReadyServer }

// One empty list, so the settings selector keeps its identity while settings load.
const NO_HOSTS: string[] = []

/**
 * "Connect via SSH" and the servers to connect to: the ones pinned in the
 * dialog, or until there are any, the ones connected before. A click connects
 * and the server reopens its projects from last time; the dialog opens only to
 * install or update the helper.
 */
export function SshConnect({ variant }: { variant: 'sidebar' | 'home' }): React.JSX.Element {
  const { t } = useTranslation()
  const [dialog, setDialog] = useState<DialogStart | null | false>(false)
  const recent = useRecentTargets()
  const pinned = useAppStore((state) => state.settings?.sshHosts ?? NO_HOSTS)
  const [pending, setPending] = useState<string | null>(null)
  const [problem, setProblem] = useState<SshProblem | null>(null)
  const servers = useMemo(() => shownSshHosts(pinned, recent), [pinned, recent])
  const host = window.piDesktop?.ssh?.host
  if (host) return <div className="flex items-center gap-2 py-2 text-xs text-accent-fg"><Server size={14} /><span className="truncate">{host}</span></div>

  const open = async (server: string): Promise<void> => {
    setProblem(null)
    setPending(server)
    try {
      const inspection = await window.piDesktop.ssh.inspect(server)
      if (!inspection.ok) { setProblem(inspection.problem); return }
      // Installing or updating the helper asks first, in the dialog.
      if (inspection.helper !== 'current') { setDialog({ host: server, server: inspection }); return }
      const error = await window.piDesktop.ssh.connect({ host: server })
      if (error) { setProblem(error); return }
      rememberTarget({ host: server })
    } catch { setProblem('failed') } finally { setPending(null) }
  }

  return (
    <>
      <button type="button" onClick={() => setDialog(null)} className="flex items-center gap-2 rounded-md px-2 py-2 text-xs text-muted hover:bg-surface-hover hover:text-primary">
        <Server size={14} />{t('ssh.connect')}
      </button>
      {servers.length > 0 && (
        <div className={variant === 'home' ? 'mt-1 flex max-w-2xl flex-wrap justify-center gap-2' : 'max-h-40 overflow-y-auto pl-2'}>
          {servers.map(server => (
            <button
              key={server}
              type="button"
              disabled={pending !== null}
              onClick={() => void open(server)}
              title={t('ssh.openServer', { host: server })}
              className={clsx(
                'flex min-w-0 items-center gap-2 text-xs text-muted hover:bg-surface-hover hover:text-primary disabled:opacity-60',
                variant === 'home' ? 'rounded-full border border-border px-3 py-1' : 'w-full rounded-md px-2 py-1.5 text-left',
              )}
            >
              {pending === server ? <Loader2 size={13} className="shrink-0 animate-spin" /> : <Server size={13} className="shrink-0" />}
              <span className="truncate text-primary">{server}</span>
            </button>
          ))}
        </div>
      )}
      {problem && <p role="alert" className="px-2 pt-1 text-[11px] text-error">{t(problemKeys[problem])}</p>}
      {dialog !== false && <ConnectDialog start={dialog} close={() => setDialog(false)} />}
    </>
  )
}

const problemKeys = {
  auth: 'ssh.auth', trust: 'ssh.trust', network: 'ssh.network', runtime: 'ssh.runtime',
  setup: 'ssh.setup', busy: 'ssh.busy', folder: 'ssh.invalidFolder', failed: 'ssh.failed',
} as const

const row = 'flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-2 text-left text-xs hover:bg-surface-hover focus-visible:ring-1 focus-visible:ring-focus'

function homePaths(server: Extract<SshInspection, { ok: true }>): string[] {
  const base = server.home.replace(/\/$/, '')
  return [server.home, ...server.folders.map(name => `${base}/${name}`)]
}

function FolderChoices({ paths, selected, choose, disabled }: {
  paths: string[]; selected: string; choose(path: string): void; disabled?: boolean
}): React.JSX.Element {
  return (
    <div className="max-h-44 overflow-auto">
      {paths.map(path => (
        <button type="button" key={path} disabled={disabled} className={row} aria-pressed={path === selected}
          onClick={() => choose(path)}>
          <Folder size={14} className="shrink-0 text-muted" /><span className="min-w-0 flex-1 break-all">{path}</span>
          {path === selected && <Check size={14} className="shrink-0 text-accent-fg" />}
        </button>
      ))}
    </div>
  )
}

function ConnectDialog({ start, close }: { start: DialogStart | null; close(): void }): React.JSX.Element {
  const { t } = useTranslation()
  const ref = useRef<HTMLDialogElement>(null)
  const [input, setInput] = useState(start?.host ?? '')
  // Empty: the server reopens its projects from last time.
  const [folder, setFolder] = useState('')
  const [aliases, setAliases] = useState<string[]>([])
  const [server, setServer] = useState<ReadyServer | null>(start?.server ?? null)
  const recent = useRecentTargets()
  const pinned = useAppStore((state) => state.settings?.sshHosts ?? NO_HOSTS)
  const updateSshHosts = useAppStore((state) => state.updateSshHosts)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<SshProblem | null>(null)
  const host = normalizeSshHost(input)
  const matches = aliases.filter(alias => alias.toLowerCase().includes(host.toLowerCase()))
  const needsInstall = server && server.helper !== 'current'
  const outdated = server?.helper === 'outdated'
  useEffect(() => {
    ref.current?.showModal()
    void window.piDesktop.ssh.aliases().then(setAliases, () => setAliases([]))
    // A server chosen from the list goes straight to its next step.
    if (start && !start.server) void inspect(start.host)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on open
  }, [])
  const inspect = async (name: string, previousFolder?: string): Promise<void> => {
    if (busy || !isSshHost(name)) return
    setInput(name)
    setBusy(true)
    setProblem(null)
    try {
      const result = await window.piDesktop.ssh.inspect(name)
      if (!result.ok) { setProblem(result.problem); return }
      setServer(result)
      setFolder(previousFolder ?? '')
    } catch { setProblem('failed') } finally { setBusy(false) }
  }
  const submit = async (): Promise<void> => {
    if (busy) return
    if (!server) return inspect(host)
    const target: SshTarget = folder ? { host, folder } : { host }
    if (!isSshTarget(target)) return
    setBusy(true)
    setProblem(null)
    try {
      if (needsInstall) {
        const error = await window.piDesktop.ssh.install(host)
        if (error === 'cancelled') return
        if (error) { setProblem(error); return }
        setServer({ ...server, helper: 'current' })
      }
      const error = await window.piDesktop.ssh.connect(target)
      if (error) { setProblem(error); return }
      rememberTarget(target)
      close()
    } catch { setProblem(needsInstall ? 'setup' : 'failed') } finally { setBusy(false) }
  }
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
              <div key={`${item.host}:${item.folder ?? ''}`} className="flex items-center gap-2 text-xs">
                <button type="button" disabled={busy} className={row} onClick={() => void inspect(item.host, item.folder)}>
                  {item.folder ? <Folder size={14} /> : <History size={14} />}
                  <span className="truncate">{item.folder ? `${item.host} · ${item.folder}` : item.host}</span>
                </button>
                <button type="button" disabled={busy} className="p-2 text-muted hover:text-primary" aria-label={t('common.remove')} onClick={() => storeTargets(recent.filter(entry => entry !== item))}><X size={14} /></button>
              </div>
            ))}</div>}
            {matches.length > 0 && <div className="max-h-48 overflow-auto border-t border-border pt-1">
              {matches.map(alias => {
                const isPinned = pinned.some(entry => entry.toLowerCase() === alias.toLowerCase())
                return (
                  <div key={alias} className="flex items-center gap-1">
                    <button type="button" disabled={busy} className={row} onClick={() => void inspect(alias)}>
                      <Server size={14} className="shrink-0 text-muted" /><span className="truncate">{alias}</span>
                    </button>
                    <button type="button" disabled={busy} aria-pressed={isPinned}
                      className={clsx('p-2 hover:text-primary', isPinned ? 'text-accent-fg' : 'text-muted')}
                      title={isPinned ? t('ssh.unpin', { host: alias }) : t('ssh.pin', { host: alias })}
                      aria-label={isPinned ? t('ssh.unpin', { host: alias }) : t('ssh.pin', { host: alias })}
                      onClick={() => void updateSshHosts(hosts => isPinned
                        ? hosts.filter(entry => entry.toLowerCase() !== alias.toLowerCase())
                        : [...hosts, alias])}>
                      {isPinned ? <PinOff size={14} /> : <Pin size={14} />}
                    </button>
                  </div>
                )
              })}
            </div>}
          </>
        ) : (
          <>
            <button type="button" className={row} disabled={busy} onClick={() => { setServer(null); setInput(''); setProblem(null) }}>
              <ArrowLeft size={15} /><span className="flex-1 truncate">{host}</span><Check size={15} className="text-success" />
            </button>
            {needsInstall && <p className="text-xs leading-relaxed text-muted">{outdated ? t('ssh.updateDetail') : t('ssh.installDetail')}</p>}
            <button type="button" disabled={busy} className={row} aria-pressed={!folder}
              onClick={() => { setFolder(''); setProblem(null) }}>
              <History size={14} className="shrink-0 text-muted" /><span className="min-w-0 flex-1">{t('ssh.lastProjects')}</span>
              {!folder && <Check size={14} className="shrink-0 text-accent-fg" />}
            </button>
            <label className="block text-xs">{t('ssh.folder')}
              <input disabled={busy} className={inputClass} value={folder} placeholder={t('ssh.folderOptional')}
                onChange={e => { setFolder(e.target.value); setProblem(null) }} />
            </label>
            <FolderChoices paths={homePaths(server)} selected={folder} disabled={busy}
              choose={path => { setFolder(path); setProblem(null) }} />
          </>
        )}
        {problem && <p role="alert" className="text-xs text-error">{t(problemKeys[problem])}</p>}
        <div className="flex justify-end gap-3">
          <button type="button" disabled={busy} className="text-sm text-muted" onClick={close}>{t('common.cancel')}</button>
          <button className={action} disabled={busy || (server ? !isSshTarget(folder ? { host, folder } : { host }) : !isSshHost(host))}>
            {busy ? t('common.loading') : !server ? t('ssh.test') : outdated ? t('ssh.updateConnect') : needsInstall ? t('ssh.installConnect') : t('ssh.connect')}
          </button>
        </div>
      </form>
    </dialog>
  )
}

function RemoteFolders({ host, path, choose }: {
  host: string; path: string; choose(path: string): void
}): React.JSX.Element {
  const { t } = useTranslation()
  const [projects, setProjects] = useState<string[]>([])
  const [inspection, setInspection] = useState<SshInspection | null>(null)
  useEffect(() => {
    let active = true
    void window.piDesktop.workspace.list().then(items => {
      if (active) setProjects(items.map(item => item.path))
    }, () => { /* Home folders and manual input remain available. */ })
    void window.piDesktop.ssh.inspect(host).then(result => {
      if (active) setInspection(result)
    }, () => {
      if (active) setInspection({ ok: false, problem: 'failed' })
    })
    return () => { active = false }
  }, [host])
  const paths = useMemo(() => [...new Set(inspection?.ok ? projects.concat(homePaths(inspection)) : projects)], [inspection, projects])
  return (
    <div>
      {paths.length > 0 && <FolderChoices paths={paths} selected={path} choose={choose} />}
      {!inspection && <p role="status" className="text-xs text-muted">{t('common.loading')}</p>}
      {inspection && !inspection.ok && <p role="alert" className="text-xs text-error">{t(problemKeys[inspection.problem])}</p>}
    </div>
  )
}

export function SshSession(): React.JSX.Element {
  const { t } = useTranslation()
  const [disconnected, setDisconnected] = useState(false)
  const [reconnecting, setReconnecting] = useState(false)
  const [problem, setProblem] = useState<SshProblem | null>(null)
  const [title, setTitle] = useState('')
  const [path, setPath] = useState('')
  const [directory, setDirectory] = useState(false)
  const host = window.piDesktop.ssh.host
  const dialog = useRef<HTMLDialogElement>(null)
  const pending = useRef<((value: string | null) => void) | null>(null)
  useEffect(() => {
    window.piDesktop.ssh.setPathPicker(async (label, folders) => {
      if (pending.current || !dialog.current) return null
      const request = Promise.withResolvers<string | null>()
      pending.current = request.resolve
      setTitle(label || t('ssh.folder'))
      setPath('')
      setDirectory(folders)
      dialog.current.showModal()
      return request.promise
    })
    return window.piDesktop.ssh.onDisconnect(() => {
      setDisconnected(true)
      setProblem(null)
      setReconnecting(false)
    })
  }, [t])
  // Only from this button: a dropped link never reconnects on its own, and a
  // failed prompt or command is never resent — the reload re-reads server state.
  const reconnect = async (): Promise<void> => {
    if (reconnecting) return
    setReconnecting(true)
    setProblem(null)
    try {
      const result = await window.piDesktop.ssh.reconnect()
      if (result === 'cancelled') return
      if (result) setProblem(result)
      else setDisconnected(false)
    } catch { setProblem('failed') } finally { setReconnecting(false) }
  }
  return (
    <>
      {disconnected && (
        <div role="alert" className="fixed inset-x-0 top-0 z-50 flex flex-col items-center gap-2 border-b border-error bg-surface p-2 text-center text-sm text-error shadow-lg">
          <p>{t('ssh.disconnected')}</p>
          <button
            type="button"
            disabled={reconnecting}
            onClick={() => void reconnect()}
            className="inline-flex items-center gap-2 rounded-md bg-accent-bg px-3 py-1.5 font-medium text-accent-fg disabled:opacity-50"
          >
            {reconnecting ? <Loader2 size={14} className="shrink-0 animate-spin" /> : <RefreshCw size={14} className="shrink-0" />}
            {reconnecting ? t('common.loading') : t('ssh.reconnect')}
          </button>
          {problem && <p className="text-xs">{t(problemKeys[problem])}</p>}
        </div>
      )}
      <dialog className={panel} ref={dialog} onClose={() => {
        pending.current?.(dialog.current?.returnValue === 'pick' ? path : null)
        pending.current = null
        setDirectory(false)
        if (dialog.current) dialog.current.returnValue = ''
      }}>
        <form method="dialog" className="space-y-4">
          <label className="block text-sm">{title} · {host}
            <input autoFocus className={inputClass} value={path} onChange={e => setPath(e.target.value)} />
          </label>
          {directory && host && <RemoteFolders host={host} path={path} choose={setPath} />}
          <div className="flex justify-end gap-3">
            <button type="button" onClick={() => dialog.current?.close()}>{t('common.cancel')}</button>
            <button value="pick" disabled={!path.startsWith('/')} className={action}>{t('common.confirm')}</button>
          </div>
        </form>
      </dialog>
    </>
  )
}
