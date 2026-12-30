import { useEffect, useRef, useState, useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useAppStore } from '../store'
import { useChatVisible } from '../hooks'
import { createDebouncedBuffer } from '../utils/debounced-buffer'
import { createStaleGuard } from '../utils/stale-guard'
import { createSingleFlight } from '../utils/single-flight'
import { isFolderExpanded, loadOpenFolders, type FolderListings } from '../utils/file-tree-listing'
import { toPreviewLoadError, type PreviewLoadError } from '../utils/preview-load-error'
import type { FileTreeNode, GitFileStatus, FileSearchResult } from '../../../shared/ipc-contracts'
import { toFileUrl } from '../../../shared/file-url'
import { HTML_PREVIEW_PARTITION, PDF_PREVIEW_PARTITION } from '../../../shared/preview-partitions'
import { CodeEditor } from './code-editor'
import { editorCopyToKeep, editorFingerprint, persistEditorCopy, recoveryPath, recoveryScope, storedEditorCopy, type EditorCopy } from './editor-recovery'
import { EditorRecoveryCompare, EditorRecoveryList } from './editor-recovery-panel'
import { MarkdownRenderer } from './markdown-renderer'
import { isImagePath } from '../utils/file-reference'
import { buildOpenPathMenuItems, useContextMenu } from './context-menu'
import { clsx } from 'clsx'
import {
  FolderOpen,
  FolderClosed,
  File,
  Search,
  ChevronRight,
  ChevronDown,
  X,
  FileText,
  GitBranch,
  Loader2,
  Save,
  RotateCcw,
  Eye,
  Code2,
  ShieldAlert,
} from 'lucide-react'
import { isImeComposing } from '../utils/ime-composing'
import { Webview } from './webview-tag'

// ─── File Tree ───────────────────────────────────────────────────────────────

// Disk changes refresh the tree instantly via the main-process watcher
// (window.piDesktop.onFileChange). This interval is only a safety net for
// environments where watching is unavailable (e.g. inotify limits), so it can
// be slow; focus also triggers an immediate refresh.
const SAFETY_POLL_MS = 15000

export function FileTree(): React.JSX.Element {
  const ws = useAppStore(state => state.activeWorkspace)
  const scope = recoveryScope(window.piDesktop.ssh?.host, ws)
  return <>{scope && ws && <EditorRecoveryList key={scope} scope={scope} root={ws.path} />}<WorkspaceFileTree /></>
}

function WorkspaceFileTree(): React.JSX.Element {
  const { t } = useTranslation()
  const [listings, setListings] = useState<FolderListings | null>(null)
  const [toggled, setToggled] = useState<ReadonlySet<string>>(() => new Set())
  const [gitStatus, setGitStatus] = useState<Record<string, GitFileStatus>>({})
  const [gitBranch, setGitBranch] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [selectedFile, setSelectedFile] = useState<string | null>(null)
  const [pathExists, setPathExists] = useState(true)
  const activeWorkspace = useAppStore((state) => state.activeWorkspace)
  // Path included: "Change folder…" repoints a workspace without changing its
  // id, and the tree must reload for that too.
  const workspaceKey = activeWorkspace ? `${activeWorkspace.id}:${activeWorkspace.path}` : null
  const { show: showContextMenu, ContextMenuComponent } = useContextMenu()
  const handleNodeContextMenu = useCallback((e: React.MouseEvent, node: FileTreeNode) => {
    e.preventDefault()
    showContextMenu(e, buildOpenPathMenuItems(async () => node.path))
  }, [showContextMenu])
  // A running load reads the open folders live, so a folder opened mid-load
  // is still listed when the load reaches its level.
  const toggledRef = useRef(toggled)
  // Loads run one at a time per workspace, but a load of the previous
  // workspace can still land after a switch; only the latest may commit.
  const listingGuard = useMemo(() => createStaleGuard(), [])
  const gitGuard = useMemo(() => createStaleGuard(), [])
  const refreshRef = useRef<{ listings: () => Promise<void>; all: () => void } | null>(null)

  const loadListings = useCallback(async () => {
    const isCurrent = listingGuard.begin()
    try {
      const next = await loadOpenFolders(
        (dir) => window.piDesktop.files.listDir(dir),
        (dir) => isFolderExpanded(dir, toggledRef.current)
      )
      if (!isCurrent()) return
      setListings(next)
      setPathExists(true)
    } catch {
      // The root couldn't be listed — usually the workspace folder is missing
      // or unreadable. Record whether it exists so the UI can say which.
      let exists: boolean
      try {
        exists = await window.piDesktop.workspace.pathExists()
      } catch {
        exists = true
      }
      if (!isCurrent()) return
      setListings(null)
      setPathExists(exists)
    }
  }, [listingGuard])

  const loadGit = useCallback(async () => {
    const isCurrent = gitGuard.begin()
    // A git failure must not take the tree down with it — the tree is still
    // useful without status badges.
    const [status, branch] = await Promise.all([
      window.piDesktop.files.getGitStatus().catch(() => ({})),
      window.piDesktop.files.getGitBranch().catch(() => null),
    ])
    if (!isCurrent()) return
    setGitStatus(status)
    setGitBranch(branch)
  }, [gitGuard])

  // Keyed on the workspace id+path: switching (or repointing) workspaces must
  // reload immediately — main only watches the active workspace and attaches
  // its watcher without an initial scan event, so no file-change event
  // announces the switch, and the 15s safety poll is far too slow to be the
  // primary refresh.
  useEffect(() => {
    let disposed = false
    // The open folders and the highlight belong to the previous workspace's tree.
    setSelectedFile(null)
    toggledRef.current = new Set()
    setToggled(toggledRef.current)
    setLoading(true)

    // One load at a time: change events, focus, and the poll arriving while a
    // load runs share one follow-up load instead of each starting a walk.
    // A disposed workspace's queued follow-up does nothing.
    const refreshListings = createSingleFlight(() => (disposed ? Promise.resolve() : loadListings()))
    const refreshGit = createSingleFlight(() => (disposed ? Promise.resolve() : loadGit()))
    const refresh = (): void => {
      void refreshListings()
      void refreshGit()
    }
    refreshRef.current = { listings: refreshListings, all: refresh }

    void refreshListings().finally(() => {
      if (!disposed) setLoading(false)
    })
    void refreshGit()

    // Primary path: refresh the instant the main process reports a disk change
    // in the active workspace.
    const unsubscribe = window.piDesktop.onFileChange(() => {
      if (!document.hidden) refresh()
    })

    const interval = window.setInterval(() => {
      // Skip polling while the window is hidden/minimized; the 'focus' listener
      // below refreshes immediately when the user returns.
      if (!document.hidden) refresh()
    }, SAFETY_POLL_MS)

    window.addEventListener('focus', refresh)

    return () => {
      disposed = true
      refreshRef.current = null
      unsubscribe()
      window.clearInterval(interval)
      window.removeEventListener('focus', refresh)
    }
  }, [loadListings, loadGit, workspaceKey])

  // The disk watcher only runs while this panel is visible (see ChatPanel's
  // watch-demand effect): navigating away stops it, so coming back can land
  // on a stale tree. Treat the return as a focus event and reload once — the
  // 15s safety poll would otherwise be the only refresh for up to 15s.
  // The tree is on screen only inside a visible chat, so useChatVisible flips
  // exactly when ChatPanel's demand for this pane does (isFileWatchDemanded):
  // the reload edge and the watcher edge can never drift apart.
  const chatVisible = useChatVisible()
  const wasChatVisible = useRef(chatVisible)
  useEffect(() => {
    if (chatVisible && !wasChatVisible.current) refreshRef.current?.all()
    wasChatVisible.current = chatVisible
  }, [chatVisible])

  const toggleFolder = useCallback((relativePath: string) => {
    const next = new Set(toggledRef.current)
    if (!next.delete(relativePath)) next.add(relativePath)
    toggledRef.current = next
    setToggled(next)
    // Loads list only open folders, so an opened one (and any open folder
    // inside it) needs a load; a cached listing shows until it lands.
    if (isFolderExpanded(relativePath, next)) void refreshRef.current?.listings()
  }, [])

  const handleFileClick = useCallback(async (path: string, relativePath: string) => {
    // Open the preview first (images route to the image viewer); a dirty
    // editor may decline the change, and the highlight must only follow what
    // is actually on screen.
    const name = relativePath.split(/[\\/]/).pop() ?? relativePath
    const ok = await useAppStore.getState().setPreviewTarget({
      kind: isImagePath(name) ? 'image' : 'code',
      name,
      path,
      relativePath,
    })
    if (ok) setSelectedFile(relativePath)
  }, [])

  if (loading) {
    return (
      <div className="flex items-center justify-center py-8">
        <Loader2 size={20} className="animate-spin text-dim" />
      </div>
    )
  }

  if (!listings) {
    // Active workspace whose folder is missing/unreadable — say so explicitly
    // (e.g. the folder was moved/deleted or the saved path is wrong).
    if (activeWorkspace && !pathExists) {
      return (
        <div className="flex flex-col items-center justify-center px-4 py-8 text-center text-dim">
          <FolderOpen size={24} className="mb-2 text-warning/70" />
          <p className="text-xs text-warning">{t('files.tree.folderNotFound')}</p>
          <p className="mt-1 break-all text-[11px] text-dim">{activeWorkspace.path}</p>
          <p className="mt-2 text-[11px] text-faint">
            {t('files.tree.folderMissingHint')}
          </p>
        </div>
      )
    }
    return (
      <div className="flex flex-col items-center justify-center px-4 py-8 text-center text-dim">
        <FolderOpen size={24} className="mb-2 text-faint" />
        <p className="text-xs">{t('files.tree.noWorkspaceOpen')}</p>
        <p className="mt-1 text-[11px] text-faint">
          {t('files.tree.noWorkspaceHint')}
        </p>
      </div>
    )
  }

  return (
    <div className="flex flex-col h-full">
      {/* Branch indicator */}
      {gitBranch && (
        <div className="flex h-8 shrink-0 items-center gap-1.5 px-3 text-xs text-dim border-b border-border">
          <GitBranch size={12} />
          <span>{gitBranch}</span>
        </div>
      )}

      {/* Tree */}
      <div className="flex-1 overflow-y-auto py-1">
        {listings.get('')?.map((child) => (
          <TreeNodeComponent
            key={child.relativePath}
            node={child}
            listings={listings}
            toggled={toggled}
            gitStatus={gitStatus}
            selectedFile={selectedFile}
            onFileClick={handleFileClick}
            onContextMenu={handleNodeContextMenu}
            onToggleFolder={toggleFolder}
            depth={0}
          />
        ))}
      </div>
      {ContextMenuComponent}
    </div>
  )
}

function TreeNodeComponent({
  node,
  listings,
  toggled,
  gitStatus,
  selectedFile,
  onFileClick,
  onContextMenu,
  onToggleFolder,
  depth,
}: {
  node: FileTreeNode
  listings: FolderListings
  toggled: ReadonlySet<string>
  gitStatus: Record<string, GitFileStatus>
  selectedFile: string | null
  onFileClick: (path: string, relativePath: string) => Promise<void>
  onContextMenu: (e: React.MouseEvent, node: FileTreeNode) => void
  onToggleFolder: (relativePath: string) => void
  depth: number
}): React.JSX.Element {
  const status = gitStatus[node.relativePath]
  const isSelected = selectedFile === node.relativePath

  if (node.type === 'directory') {
    const expanded = isFolderExpanded(node.relativePath, toggled)
    const children = expanded ? listings.get(node.relativePath) : undefined
    return (
      <div>
        <button
          onClick={() => onToggleFolder(node.relativePath)}
          onContextMenu={(e) => onContextMenu(e, node)}
          className="flex w-full items-center gap-1 py-0.5 px-2 text-sm text-muted hover:bg-surface-hover/50 hover:text-secondary transition-colors"
          style={{ paddingLeft: `${depth * 12 + 8}px` }}
        >
          {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          {expanded ? (
            <FolderOpen size={12} className="text-accent-fg shrink-0" />
          ) : (
            <FolderClosed size={12} className="text-dim shrink-0" />
          )}
          <span className="truncate">{node.name}</span>
        </button>
        {expanded && !children && (
          <div className="flex py-1" style={{ paddingLeft: `${(depth + 1) * 12 + 20}px` }}>
            <Loader2 size={12} className="animate-spin text-dim" />
          </div>
        )}
        {children?.map((child) => (
          <TreeNodeComponent
            key={child.relativePath}
            node={child}
            listings={listings}
            toggled={toggled}
            gitStatus={gitStatus}
            selectedFile={selectedFile}
            onFileClick={onFileClick}
            onContextMenu={onContextMenu}
            onToggleFolder={onToggleFolder}
            depth={depth + 1}
          />
        ))}
      </div>
    )
  }

  return (
    <button
      onClick={() => void onFileClick(node.path, node.relativePath)}
      onContextMenu={(e) => onContextMenu(e, node)}
      className={clsx(
        'flex w-full items-center gap-1.5 py-0.5 px-2 text-sm transition-colors',
        isSelected
          ? 'bg-accent-bg text-accent-fg'
          : 'text-muted hover:bg-surface-hover/50 hover:text-secondary'
      )}
      style={{ paddingLeft: `${depth * 12 + 20}px` }}
    >
      <File size={12} className="shrink-0 text-dim" />
      <span className="truncate">{node.name}</span>
      {status && <GitStatusBadge status={status} />}
    </button>
  )
}

function GitStatusBadge({ status }: { status: GitFileStatus }): React.JSX.Element {
  const label = status.isStaged ? status.index : status.worktree
  if (label === ' ' || label === '?') {
    if (label === '?') {
      return (
        <span className="ml-auto rounded px-1 py-0.5 text-[9px] bg-success-bg text-success">
          U
        </span>
      )
    }
    return <></>
  }

  const colorMap: Record<string, string> = {
    M: 'bg-warning-bg text-warning',
    A: 'bg-success-bg text-success',
    D: 'bg-error-bg text-error',
    R: 'bg-special-bg text-special',
    C: 'bg-accent-bg text-accent-fg',
  }

  return (
    <span className={clsx('ml-auto rounded px-1 py-0.5 text-[9px]', colorMap[label] ?? 'bg-card text-dim')}>
      {label}
    </span>
  )
}

// ─── File Search ─────────────────────────────────────────────────────────────

interface FileSearchProps {
  isOpen: boolean
  onClose: () => void
}

export function FileSearch({ isOpen, onClose }: FileSearchProps): React.JSX.Element | null {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<FileSearchResult[]>([])
  const [loading, setLoading] = useState(false)
  const [contentMode, setContentMode] = useState(false)

  useEffect(() => {
    if (!isOpen) {
      setQuery('')
      setResults([])
    }
  }, [isOpen])

  // Close on Escape. Capture phase + stopPropagation so it preempts the
  // window-level Escape-to-abort handler while the modal is open.
  useEffect(() => {
    if (!isOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isImeComposing(e)) {
        // A confirm dialog stacked on top (dirty-editor discard) owns Escape;
        // swallowing it here would close the palette and leave the dialog.
        if (useAppStore.getState().confirmRequest) return
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [isOpen, onClose])

  useEffect(() => {
    if (!query.trim()) {
      setResults([])
      return
    }

    const timer = setTimeout(async () => {
      setLoading(true)
      try {
        const searchResults = contentMode
          ? await window.piDesktop.files.searchContent(query)
          : await window.piDesktop.files.search(query)
        setResults(searchResults)
      } catch {
        setResults([])
      } finally {
        setLoading(false)
      }
    }, 200)

    return () => clearTimeout(timer)
  }, [query, contentMode])

  const handleSelect = async (result: FileSearchResult) => {
    const ok = await useAppStore.getState().setPreviewTarget({
      kind: isImagePath(result.name) ? 'image' : 'code',
      name: result.name,
      path: result.path,
      relativePath: result.relativePath,
    })
    // A declined dirty-editor discard keeps the palette open for a re-pick.
    // onClose is a toggle: only fire it while the palette is still open, or a
    // palette the user closed during the confirm would pop back up.
    if (ok && useAppStore.getState().fileSearchOpen) onClose()
  }

  if (!isOpen) return null

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center pt-[15vh] bg-black/60 backdrop-blur-sm animate-fade-in">
      <div className="w-full max-w-lg rounded-xl border border-border-strong bg-surface shadow-2xl overflow-hidden">
        {/* Search input */}
        <div className="flex items-center border-b border-border px-4 py-3">
          <Search size={16} className="text-dim shrink-0" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={contentMode ? t('files.search.contentPlaceholder') : t('files.search.namePlaceholder')}
            className="flex-1 ml-3 bg-transparent text-sm text-primary placeholder:text-faint outline-none"
            autoFocus
          />
          <button
            onClick={() => setContentMode(!contentMode)}
            className={clsx(
              'rounded px-2 py-0.5 text-[10px] transition-colors',
              contentMode
                ? 'bg-accent-bg text-accent-fg'
                : 'bg-card text-dim hover:text-secondary'
            )}
          >
            {contentMode ? t('files.search.contentToggle') : t('files.search.filesToggle')}
          </button>
          <button
            onClick={onClose}
            className="ml-2 rounded p-1 text-dim hover:text-secondary"
          >
            <X size={14} />
          </button>
        </div>

        {/* Results */}
        <div className="max-h-80 overflow-y-auto">
          {loading ? (
            <div className="flex items-center justify-center py-8">
              <Loader2 size={20} className="animate-spin text-dim" />
            </div>
          ) : results.length === 0 ? (
            <div className="py-8 text-center text-xs text-faint">
              {query.trim() ? t('files.search.noResults') : t('files.search.typeToSearch')}
            </div>
          ) : (
            <div className="py-1">
              {results.map((result, i) => (
                <button
                  key={`${result.path}-${i}`}
                  onClick={() => void handleSelect(result)}
                  className="flex w-full items-center gap-3 px-4 py-2 text-left hover:bg-surface-hover transition-colors"
                >
                  <FileText size={14} className="shrink-0 text-dim" />
                  <div className="min-w-0 flex-1">
                    <div className="text-sm text-primary truncate">
                      {result.relativePath}
                    </div>
                    {result.matchType === 'content' && result.snippet && (
                      <div className="text-xs text-dim truncate mt-0.5">
                        {t('files.search.lineSnippet', { line: result.line, snippet: result.snippet })}
                      </div>
                    )}
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="border-t border-border px-4 py-2 flex items-center justify-between text-xs text-faint">
          <span>{t('files.search.resultCount', { count: results.length })}</span>
          <span>{t('files.search.escToClose')}</span>
        </div>
      </div>
    </div>
  )
}

// ─── File Preview ────────────────────────────────────────────────────────────

// Quiet period after the last keystroke before the editor text commits to
// state (smoothing markdown/HTML preview re-renders). Save, revert, and file
// switches flush or discard the buffer instead of racing this timer.
const EDITOR_INPUT_DEBOUNCE_MS = 150

type FilePreviewError = PreviewLoadError<'readFailed' | 'saveFailed'>

export function FilePreview(): React.JSX.Element | null {
  const ws = useAppStore(state => state.activeWorkspace)
  const target = useAppStore(state => state.previewTarget)
  const scope = recoveryScope(window.piDesktop.ssh?.host, ws)
  const relative = scope && ws && target?.kind === 'code' ? recoveryPath(ws.path, target.path) : null
  const copyKey = scope && relative ? scope + relative : null
  return <FilePreviewBuffer key={scope ? JSON.stringify([scope, target?.path]) : 'local'} copyKey={copyKey} />
}

function FilePreviewBuffer({ copyKey }: { copyKey: string | null }): React.JSX.Element | null {
  const { t } = useTranslation()
  const target = useAppStore((state) => state.previewTarget)
  const file = target?.kind === 'code' ? target : null
  const [content, setContent] = useState<string | null>(null)
  const [savedContent, setSavedContent] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<FilePreviewError | null>(null)
  const [saveSuccess, setSaveSuccess] = useState(false)
  const [viewMode, setViewMode] = useState<'source' | 'preview'>('preview')
  const [copy, setCopy] = useState<EditorCopy | null>(null)
  const [base, setBase] = useState<string | null>(null)
  const [storageError, setStorageError] = useState(false)
  const [linkDown, setLinkDown] = useState(false)
  const storeCopy = useCallback((value: EditorCopy | null) => {
    if (!copyKey) return true
    try { persistEditorCopy(copyKey, value); setStorageError(false); return true }
    catch { setStorageError(true); return false }
  }, [copyKey])
  // Bumped after a save so the HTML <webview> remounts and reloads from disk.
  const [reloadKey, setReloadKey] = useState(0)
  // null until resolved; false means the HTML preview runs without scripts.
  const [workspaceTrusted, setWorkspaceTrusted] = useState<boolean | null>(null)
  const editBuffer = useMemo(() => createDebouncedBuffer(EDITOR_INPUT_DEBOUNCE_MS, setContent), [])
  const setEditorDirty = useAppStore((state) => state.setEditorDirty)
  const isDirty = content !== null && savedContent !== null && content !== savedContent

  const displayPath = file?.relativePath ?? file?.name ?? ''
  const isMarkdown = /\.(md|markdown|mdx)$/i.test(displayPath)
  const isHtml = /\.(html?|htm)$/i.test(displayPath)
  // PDFs render in Chromium's built-in viewer via the <webview> — binary, so we
  // never read them as text or offer editing.
  const isPdf = /\.pdf$/i.test(displayPath)
  const canPreview = isMarkdown || isHtml
  const path = file?.path ?? null

  // Mirror the dirty flag into the store so actions that would destroy this
  // buffer (new preview target, diff pane, workspace switch) can ask first;
  // the cleanup keeps the flag honest when the pane unmounts.
  useEffect(() => {
    setEditorDirty(isDirty)
    return () => setEditorDirty(false)
  }, [isDirty, setEditorDirty])

  useEffect(() => {
    // Both the pending keystrokes and the committed text belong to the
    // previous file. The buffer firing after this load would put the old
    // file's text into the new one; the old content surviving into the error
    // path would leave a live Save button writing it to the new file's path.
    editBuffer.cancel()
    setContent(null)
    setSavedContent(null)
    if (!path || isPdf) return

    let cancelled = false

    const load = async () => {
      setLoading(true)
      setError(null)
      if (copyKey) {
        try { setCopy(storedEditorCopy(window.localStorage, copyKey)) }
        catch { setStorageError(true) }
      }
      try {
        const data = await window.piDesktop.files.read(path)
        if (copyKey && !cancelled) {
          try {
            const digest = await editorFingerprint(data)
            if (!cancelled) setBase(digest)
          } catch { if (!cancelled) setStorageError(true) }
        }
        if (!cancelled) {
          setContent(data)
          setSavedContent(data)
        }
      } catch (err) {
        if (!cancelled) {
          setError(toPreviewLoadError(err, 'readFailed'))
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    load()

    return () => {
      cancelled = true
    }
  }, [path, isPdf, editBuffer, copyKey])

  // Default to the rendered preview for markdown/HTML, source otherwise.
  useEffect(() => {
    setViewMode(canPreview ? 'preview' : 'source')
  }, [path, canPreview])

  // The HTML preview runs scripts only for a trusted workspace; fetch that state
  // so we can offer to trust it when scripts are disabled.
  useEffect(() => {
    if (!isHtml) {
      setWorkspaceTrusted(null)
      return
    }
    let cancelled = false
    void window.piDesktop.permissionRules.workspaceStatus().then((status) => {
      if (!cancelled) setWorkspaceTrusted(status.trusted)
    })
    return () => {
      cancelled = true
    }
  }, [isHtml, path])

  const handleTrustWorkspace = useCallback(async () => {
    const status = await window.piDesktop.permissionRules.setWorkspaceTrust(true)
    setWorkspaceTrusted(status.trusted)
    // Remount the <webview> so it re-attaches with scripts enabled.
    setReloadKey((k) => k + 1)
  }, [])

  // Discard any pending keystrokes when the pane closes.
  useEffect(() => {
    return () => {
      editBuffer.cancel()
    }
  }, [editBuffer])

  useEffect(() => copyKey ? window.piDesktop.ssh?.onDisconnect(() => setLinkDown(true)) : undefined, [copyKey])
  // Writes follow the committed buffer, so they share the editor's input debounce.
  useEffect(() => {
    const keep = editorCopyToKeep(content, savedContent, base, linkDown)
    if (keep) storeCopy(keep)
  }, [content, savedContent, base, linkDown, storeCopy])

  const handleChange = useCallback(
    (value: string) => {
      editBuffer.push(value)
      if (copyKey && value === savedContent) storeCopy(null)
      // The store flag must not lag the debounce window: a file switch inside
      // it would otherwise discard these keystrokes without asking.
      setEditorDirty(savedContent !== null && value !== savedContent)
    },
    [editBuffer, savedContent, setEditorDirty, copyKey, storeCopy]
  )

  if (!file || !path) return null

  const handleSave = async () => {
    // Flush keystrokes still inside the debounce window so the newest text is
    // written, not the state snapshot from before the timer fired.
    const text = editBuffer.flush() ?? content
    if (text === null) return

    setSaving(true)
    setError(null)
    setSaveSuccess(false)
    try {
      // Compare again on Save, including the first save of a live SSH edit.
      if (copyKey) {
        const remote = await window.piDesktop.files.read(path).catch(() => null)
        const { activeWorkspace: ws, previewTarget } = useAppStore.getState()
        const scope = recoveryScope(window.piDesktop.ssh?.host, ws)
        if (previewTarget?.path !== path || !ws || !scope || scope + recoveryPath(ws.path, path) !== copyKey) return
        if (remote !== savedContent || remote === null) {
          const latest = { text, base: base ?? '' }
          setCopy(latest)
          setContent(remote)
          setSavedContent(remote)
          setBase(remote === null ? null : await editorFingerprint(remote))
          if (remote === null) setError({ kind: 'readFailed' })
          return
        }
      }
      await window.piDesktop.files.write(path, text)
      // Saved text first: a copy is only ever kept for text that differs from it.
      setSavedContent(text)
      if (copyKey) {
        storeCopy(null)
        try { setBase(await editorFingerprint(text)) }
        catch { setBase(null); setStorageError(true) }
      }
      setSaveSuccess(true)
      setReloadKey((k) => k + 1)
      setTimeout(() => setSaveSuccess(false), 2000)
    } catch (err) {
      setError(toPreviewLoadError(err, 'saveFailed'))
    } finally {
      setSaving(false)
    }
  }

  const handleRevert = () => {
    if (savedContent !== null) {
      // Pending keystrokes are part of what is being reverted.
      editBuffer.cancel()
      if (copyKey) storeCopy(null)
      setContent(savedContent)
    }
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-[var(--color-app)]">
      {/* Header */}
      <div className="flex h-8 shrink-0 items-center justify-between border-b border-border px-3">
        <div className="flex items-center gap-2 min-w-0">
          <FileText size={14} className="shrink-0 text-dim" />
          <span className="text-xs text-secondary truncate">{displayPath}</span>
          {saveSuccess ? (
            <span className="rounded bg-success-bg px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-success">
              {t('files.preview.savedBadge')}
            </span>
          ) : isDirty ? (
            <span className="rounded bg-warning-bg px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-warning">
              {t('files.preview.modifiedBadge')}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1">
          {canPreview && (
            <div className="mr-1 flex items-center rounded bg-surface p-0.5">
              <button
                onClick={() => setViewMode('source')}
                className={clsx(
                  'rounded p-1 transition-colors',
                  viewMode === 'source' ? 'bg-elevated text-primary' : 'text-dim hover:text-secondary'
                )}
                title={t('files.preview.sourceViewTitle')}
              >
                <Code2 size={12} />
              </button>
              <button
                onClick={() => setViewMode('preview')}
                className={clsx(
                  'rounded p-1 transition-colors',
                  viewMode === 'preview' ? 'bg-elevated text-primary' : 'text-dim hover:text-secondary'
                )}
                title={t('files.preview.previewViewTitle')}
              >
                <Eye size={12} />
              </button>
            </div>
          )}
          {!isPdf && (
            <>
              <button
                onClick={handleRevert}
                disabled={!isDirty || saving}
                className="rounded p-1 text-dim transition-colors hover:text-secondary disabled:cursor-not-allowed disabled:opacity-40"
                title={t('files.preview.revertTitle')}
              >
                <RotateCcw size={12} />
              </button>
              <button
                onClick={handleSave}
                disabled={!isDirty || saving}
                className="rounded p-1 text-dim transition-colors hover:text-secondary disabled:cursor-not-allowed disabled:opacity-40"
                title={t('files.preview.saveTitle')}
              >
                <Save size={12} />
              </button>
            </>
          )}
          <button
            onClick={() => void useAppStore.getState().setPreviewTarget(null)}
            className="rounded p-1 text-dim hover:text-secondary"
            title={t('files.preview.closeTitle')}
          >
            <X size={12} />
          </button>
        </div>
      </div>

      {/* Content */}
      {storageError && <p role="alert" className="px-3 py-1 text-xs text-warning">{t('files.preview.recoveryError')}</p>}
      <div className="flex flex-1 flex-col overflow-auto">
        {isPdf ? (
          <Webview
            // Ask Chromium's PDF viewer to open with both the thumbnail/bookmark
            // sidebar and the top toolbar hidden, for a clean embedded preview.
            src={`${toFileUrl(path)}#toolbar=0&navpanes=0`}
            partition={PDF_PREVIEW_PARTITION}
            plugins
            className="flex-1"
            style={{ display: 'flex', width: '100%', height: '100%', border: 'none' }}
          />
        ) : loading || (copyKey && saving) ? (
          <div className="flex items-center justify-center py-8">
            <Loader2 size={20} className="animate-spin text-dim" />
          </div>
        ) : copy ? (
          <EditorRecoveryCompare remote={savedContent} recovered={copy.text} changed={copy.base !== base}
            discard={() => { if (storeCopy(null)) setCopy(null) }}
            useCopy={() => {
              if (savedContent === null) return
              // The text moves into the buffer; it is stored again only while the link is down.
              storeCopy(null)
              setContent(copy.text)
              setViewMode('source')
              setCopy(null)
            }} />
        ) : error ? (
          <div className="p-4 text-xs text-error">
            {error.kind === 'message'
              ? error.text
              : error.kind === 'readFailed'
                ? t('files.preview.readFailed')
                : t('files.preview.saveFailed')}
          </div>
        ) : content === null || savedContent === null ? null : viewMode === 'preview' && isMarkdown ? (
          <div className="markdown-body text-sm p-4">
            <MarkdownRenderer content={content} />
          </div>
        ) : viewMode === 'preview' && isHtml ? (
          <div className="flex flex-1 flex-col">
            {workspaceTrusted === false && (
              <div className="flex items-center justify-between gap-2 border-b border-warning-bg bg-warning-bg px-3 py-1.5 text-xs text-warning">
                <span className="flex items-center gap-1.5">
                  <ShieldAlert size={13} className="shrink-0" />
                  {t('files.preview.scriptsDisabledNotice')}
                </span>
                <button
                  type="button"
                  onClick={() => void handleTrustWorkspace()}
                  className="shrink-0 rounded-md border border-border-strong bg-surface px-2 py-1 text-primary transition-colors hover:border-border-strong-hover"
                >
                  {t('permissionRules.trustWorkspaceButton')}
                </button>
              </div>
            )}
            <Webview
              key={reloadKey}
              src={toFileUrl(path)}
              partition={HTML_PREVIEW_PARTITION}
              className="flex-1"
              style={{ display: 'flex', width: '100%', height: '100%', border: 'none' }}
            />
          </div>
        ) : (
          <CodeEditor
            filePath={displayPath}
            value={content}
            savedValue={savedContent}
            readOnly={false}
            onChange={handleChange}
          />
        )}
      </div>
    </div>
  )
}
