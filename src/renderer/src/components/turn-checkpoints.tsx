import { AlertCircle, AlertTriangle, CheckCircle2, GitFork, History, Loader2, RefreshCw, RotateCcw } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { clsx } from 'clsx'
import { useAppStore } from '../store'
import { formatIpcError } from '../utils/ipc-error'
import { createStaleGuard } from '../utils/stale-guard'
import { pathsEqual } from '../../../shared/path-compare'
import { joinWorkspacePath } from '../utils/workspace-path'
import type {
  CheckpointChange,
  CheckpointFile,
  CheckpointPreview,
  CheckpointScope,
  TurnCheckpoint,
} from '../../../shared/turn-checkpoint'

function currentCheckpointScope(): CheckpointScope | null {
  const state = useAppStore.getState()
  const workspaceId = state.activeWorkspace?.id
  const runtimeId = state.activeSessionRuntimeId
  return workspaceId && runtimeId ? { workspaceId, runtimeId } : null
}

function sameScope(a: CheckpointScope | null, b: CheckpointScope | null): boolean {
  return a !== null && b !== null && a.workspaceId === b.workspaceId && a.runtimeId === b.runtimeId
}

export interface CheckpointDiffLine {
  type: 'context' | 'add' | 'remove' | 'elided'
  text: string
}

const MAX_COMPARE_LINES = 180
// Above this many line pairs, fall back to trimming the common prefix/suffix
// instead of building the quadratic LCS table for a preview.
const LCS_MAX_CELLS = 120_000

function splitLines(value: string | null): string[] | null {
  if (value === null) return null
  const lines = value.replace(/\r\n/g, '\n').split('\n')
  // A trailing newline is not an extra blank line at the end of the file.
  if (lines.at(-1) === '') lines.pop()
  return lines
}

function lcsDiff(before: string[], after: string[]): CheckpointDiffLine[] {
  const rows = before.length
  const cols = after.length
  const lengths: number[][] = Array.from({ length: rows + 1 }, () => new Array<number>(cols + 1).fill(0))
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = cols - 1; j >= 0; j -= 1) {
      lengths[i][j] = before[i] === after[j]
        ? lengths[i + 1][j + 1] + 1
        : Math.max(lengths[i + 1][j], lengths[i][j + 1])
    }
  }
  const lines: CheckpointDiffLine[] = []
  let i = 0
  let j = 0
  while (i < rows && j < cols) {
    if (before[i] === after[j]) {
      lines.push({ type: 'context', text: before[i] })
      i += 1
      j += 1
    } else if (lengths[i + 1][j] >= lengths[i][j + 1]) {
      lines.push({ type: 'remove', text: before[i] })
      i += 1
    } else {
      lines.push({ type: 'add', text: after[j] })
      j += 1
    }
  }
  while (i < rows) { lines.push({ type: 'remove', text: before[i] }); i += 1 }
  while (j < cols) { lines.push({ type: 'add', text: after[j] }); j += 1 }
  return lines
}

function trimmedDiff(before: string[], after: string[]): CheckpointDiffLine[] {
  let prefix = 0
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix += 1
  let suffix = 0
  while (suffix < before.length - prefix && suffix < after.length - prefix
    && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix += 1
  const lines: CheckpointDiffLine[] = []
  for (let k = 0; k < prefix; k += 1) lines.push({ type: 'context', text: before[k] })
  for (let k = prefix; k < before.length - suffix; k += 1) lines.push({ type: 'remove', text: before[k] })
  for (let k = prefix; k < after.length - suffix; k += 1) lines.push({ type: 'add', text: after[k] })
  for (let k = before.length - suffix; k < before.length; k += 1) lines.push({ type: 'context', text: before[k] })
  return lines
}

/** Keep two context lines around each change; collapse the rest behind one marker. */
function collapseContext(lines: CheckpointDiffLine[]): CheckpointDiffLine[] {
  if (!lines.some((line) => line.type === 'add' || line.type === 'remove')) return lines
  const collapsed: CheckpointDiffLine[] = []
  let index = 0
  let seenChange = false
  while (index < lines.length) {
    if (lines[index].type !== 'context') {
      collapsed.push(lines[index])
      seenChange = true
      index += 1
      continue
    }
    const runStart = index
    while (index < lines.length && lines[index].type === 'context') index += 1
    const run = lines.slice(runStart, index)
    if (!seenChange) {
      // Leading context: only the two lines before the first change matter.
      collapsed.push(...run.slice(-2))
    } else if (index >= lines.length) {
      collapsed.push(...run.slice(0, 2))
    } else if (run.length > 4) {
      collapsed.push(run[0], run[1], { type: 'elided', text: '…' }, run[run.length - 2], run[run.length - 1])
    } else {
      collapsed.push(...run)
    }
  }
  return collapsed
}

/** Before/after text comparison for one checkpointed file; a missing side is an empty file. */
export function diffCheckpointText(before: string | null, after: string | null): CheckpointDiffLine[] {
  const beforeLines = splitLines(before) ?? []
  const afterLines = splitLines(after) ?? []
  const lines = (beforeLines.length + 1) * (afterLines.length + 1) <= LCS_MAX_CELLS
    ? lcsDiff(beforeLines, afterLines)
    : trimmedDiff(beforeLines, afterLines)
  return collapseContext(lines)
}

export function formatCheckpointTime(timestamp: number, language: string): string {
  const date = new Date(timestamp)
  const today = date.toDateString() === new Date().toDateString()
  return new Intl.DateTimeFormat(language, {
    ...(today ? {} : { month: 'short', day: 'numeric' }), hour: 'numeric', minute: '2-digit',
  }).format(date)
}

interface CheckpointStatus {
  kind: 'success' | 'warning' | 'error'
  key: `review.checkpoints.${'enabledOn' | 'enabledOff' | 'blockedStreaming' | 'blockedDirty' | 'scopeChangedStatus'
    | 'restoredFileStatus' | 'restoreTurnStatus' | 'restoreConflictStatus' | 'restoreBusy' | 'restoreUnavailableStatus'
    | 'restoreFailedStatus' | 'toggleFailedStatus' | 'forkedStatus' | 'forkNotStarted'}`
  params?: Record<string, string>
}

function previewKey(turnId: string, path: string): string {
  return `${turnId}\0${path}`
}

function Comparison({ preview, change }: { preview: CheckpointPreview | null; change: CheckpointChange }): React.JSX.Element {
  const { t } = useTranslation()
  const lines = useMemo(
    () => (preview ? diffCheckpointText(preview.before, preview.after) : []),
    [preview],
  )
  if (preview === null) {
    return <p className="px-3 py-2 text-xs text-dim">{t('review.checkpoints.compareUnavailable')}</p>
  }
  const visible = lines.slice(0, MAX_COMPARE_LINES)
  return (
    <div className="px-3 py-2">
      {change === 'created' && <p className="mb-1 text-xs text-dim">{t('review.checkpoints.notPresentBefore')}</p>}
      {change === 'deleted' && <p className="mb-1 text-xs text-dim">{t('review.checkpoints.notPresentAfter')}</p>}
      {!lines.some((line) => line.type === 'add' || line.type === 'remove') ? (
        <p className="text-xs text-dim">{t('review.checkpoints.noChanges')}</p>
      ) : (
        <div className="overflow-x-auto rounded border border-border bg-surface/50 py-1 font-mono text-[11px] leading-5">
          {visible.map((line, index) => (
            <div
              key={index}
              className={clsx(
                'flex whitespace-pre-wrap break-all px-2',
                line.type === 'add' && 'bg-success-bg',
                line.type === 'remove' && 'bg-error-bg',
                line.type === 'elided' && 'text-dim',
              )}
            >
              <span className={clsx('w-4 shrink-0 select-none text-center', line.type === 'add' && 'text-success', line.type === 'remove' && 'text-error')}>
                {line.type === 'add' ? '+' : line.type === 'remove' ? '-' : line.type === 'elided' ? '…' : ''}
              </span>
              <span className="min-w-0 flex-1 text-secondary">{line.text === '' ? ' ' : line.text}</span>
            </div>
          ))}
        </div>
      )}
      {lines.length > MAX_COMPARE_LINES && (
        <p className="mt-1 text-xs text-dim">{t('review.checkpoints.moreLines')}</p>
      )}
    </div>
  )
}

/**
 * Turn checkpoints for the active workspace and session: an explicit opt-in,
 * refreshed when a turn finishes (never polled), with per-file or whole-turn
 * restore. Forking the session from a checkpoint is a separate action and
 * never restores files by itself.
 */
export function TurnCheckpointsPanel({ onRestored }: { onRestored?: () => void }): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const workspaceId = useAppStore((state) => state.activeWorkspace?.id ?? null)
  const runtimeId = useAppStore((state) => state.activeSessionRuntimeId)
  const sessionFile = useAppStore((state) => state.sessionState?.sessionFile ?? null)
  const isStreaming = useAppStore((state) => state.isStreaming)
  const editorDirty = useAppStore((state) => state.editorDirty)
  const requestConfirm = useAppStore((state) => state.requestConfirm)
  const forkFrom = useAppStore((state) => state.forkFrom)
  const panelId = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [turns, setTurns] = useState<TurnCheckpoint[]>([])
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [toggling, setToggling] = useState(false)
  const [status, setStatus] = useState<CheckpointStatus | null>(null)
  const [busyTurnId, setBusyTurnId] = useState<string | null>(null)
  const [forkingTurnId, setForkingTurnId] = useState<string | null>(null)
  const [openPreviews, setOpenPreviews] = useState<Record<string, boolean>>({})
  const [previews, setPreviews] = useState<Record<string, CheckpointPreview | null>>({})
  const [previewLoading, setPreviewLoading] = useState<Record<string, boolean>>({})
  const [previewErrors, setPreviewErrors] = useState<Record<string, string>>({})
  const loadGuard = useRef(createStaleGuard())
  const hasScope = workspaceId !== null && runtimeId !== null

  const load = useCallback(async (forScope: CheckpointScope) => {
    const isCurrent = loadGuard.current.begin()
    const stillCurrent = (): boolean => isCurrent() && sameScope(forScope, currentCheckpointScope())
    setLoading(true)
    try {
      const result = await window.piDesktop.checkpoints.list(forScope)
      if (!stillCurrent()) return
      setEnabled(result.enabled)
      setTurns(result.turns.sort((a, b) => b.timestamp - a.timestamp))
      setLoadError(null)
    } catch (err) {
      if (!stillCurrent()) return
      setLoadError(formatIpcError(err))
    } finally {
      if (isCurrent()) setLoading(false)
    }
  }, [])

  // A new workspace or session starts from a clean slate; in-flight results
  // for the old scope are invalidated by the stale guard in `load`.
  useEffect(() => {
    setEnabled(null)
    setTurns([])
    setLoadError(null)
    setStatus(null)
    setBusyTurnId(null)
    setForkingTurnId(null)
    setOpenPreviews({})
    setPreviews({})
    setPreviewLoading({})
    setPreviewErrors({})
    if (workspaceId === null || runtimeId === null) {
      loadGuard.current.begin()
      setLoading(false)
    }
  }, [workspaceId, runtimeId])

  // A fork or a new chat gives the same runtime another session file.
  useEffect(() => {
    if (workspaceId !== null && runtimeId !== null) void load({ workspaceId, runtimeId })
  }, [workspaceId, runtimeId, sessionFile, load])

  // Refresh only when a turn finishes in this session; no polling.
  const wasStreaming = useRef(isStreaming)
  useEffect(() => {
    const was = wasStreaming.current
    wasStreaming.current = isStreaming
    if (was && !isStreaming && workspaceId !== null && runtimeId !== null) {
      void load({ workspaceId, runtimeId })
    }
  }, [isStreaming, workspaceId, runtimeId, load])

  const toggleEnabled = async (next: boolean): Promise<void> => {
    const scope = currentCheckpointScope()
    if (scope === null || toggling) return
    setToggling(true)
    setStatus(null)
    try {
      await window.piDesktop.checkpoints.setEnabled(scope, next)
      if (!sameScope(scope, currentCheckpointScope())) return
      setEnabled(next)
      setStatus({ kind: 'success', key: next ? 'review.checkpoints.enabledOn' : 'review.checkpoints.enabledOff' })
      await load(scope)
    } catch (err) {
      if (!sameScope(scope, currentCheckpointScope())) return
      setStatus({ kind: 'error', key: 'review.checkpoints.toggleFailedStatus', params: { detail: formatIpcError(err) } })
    } finally {
      setToggling(false)
    }
  }

  const togglePreview = async (turn: TurnCheckpoint, file: CheckpointFile): Promise<void> => {
    const key = previewKey(turn.id, file.path)
    if (openPreviews[key]) {
      setOpenPreviews((current) => ({ ...current, [key]: false }))
      return
    }
    if (previews[key] !== undefined || previewLoading[key]) {
      setOpenPreviews((current) => ({ ...current, [key]: true }))
      return
    }
    const scope = currentCheckpointScope()
    if (scope === null) return
    setOpenPreviews((current) => ({ ...current, [key]: true }))
    setPreviewLoading((current) => ({ ...current, [key]: true }))
    setPreviewErrors((current) => { const next = { ...current }; delete next[key]; return next })
    try {
      const preview = await window.piDesktop.checkpoints.preview(scope, turn.id, file.path)
      if (!sameScope(scope, currentCheckpointScope())) return
      setPreviews((current) => ({ ...current, [key]: preview }))
    } catch (err) {
      if (!sameScope(scope, currentCheckpointScope())) return
      setPreviewErrors((current) => ({ ...current, [key]: formatIpcError(err) }))
    } finally {
      if (sameScope(scope, currentCheckpointScope())) {
        setPreviewLoading((current) => ({ ...current, [key]: false }))
      }
    }
  }

  const restoreBlocker = (): CheckpointStatus | null => {
    const state = useAppStore.getState()
    if (state.isStreaming) return { kind: 'warning', key: 'review.checkpoints.blockedStreaming' }
    if (state.editorDirty) return { kind: 'warning', key: 'review.checkpoints.blockedDirty' }
    return null
  }

  const restore = async (turn: TurnCheckpoint, paths: string[]): Promise<void> => {
    const scope = currentCheckpointScope()
    if (scope === null || busyTurnId !== null || paths.length === 0) return
    const blocker = restoreBlocker()
    if (blocker !== null) { setStatus(blocker); return }
    const wholeTurn = paths.length === turn.files.length
    const confirmed = await requestConfirm({
      title: wholeTurn ? t('review.checkpoints.restoreTurnTitle') : t('review.checkpoints.restoreFileTitle'),
      message: t('review.checkpoints.restoreConfirmMessage', { files: paths.join('\n') }),
      confirmLabel: t('review.checkpoints.restoreConfirmLabel'),
      cancelLabel: t('common.cancel'),
      danger: true,
    })
    if (!confirmed) return
    if (!sameScope(scope, currentCheckpointScope())) {
      setStatus({ kind: 'warning', key: 'review.checkpoints.scopeChangedStatus' })
      return
    }
    const afterConfirm = restoreBlocker()
    if (afterConfirm !== null) { setStatus(afterConfirm); return }
    setBusyTurnId(turn.id)
    setStatus(null)
    try {
      const result = await window.piDesktop.checkpoints.restore(scope, turn.id, paths)
      if (!sameScope(scope, currentCheckpointScope())) return
      switch (result) {
        case 'restored': {
          // Close an open editor on a restored file, as diff discard does: its
          // buffer would be stale and could overwrite the restored content.
          const current = useAppStore.getState()
          const opened = current.previewTarget?.path
          const root = current.activeWorkspace?.path
          if (root && opened && !current.editorDirty && paths.some(path => pathsEqual(joinWorkspacePath(root, path), opened))) {
            await current.setPreviewTarget(null)
          }
          if (!sameScope(scope, currentCheckpointScope())) return
          setStatus({
            kind: 'success',
            key: wholeTurn ? 'review.checkpoints.restoreTurnStatus' : 'review.checkpoints.restoredFileStatus',
            params: wholeTurn ? undefined : { path: paths[0] },
          })
          // The disk watcher refreshes the file tree and diff; tell the rail
          // to reload its changed-files list right away.
          if (useAppStore.getState().activeWorkspace?.id === scope.workspaceId) onRestored?.()
          await load(scope)
          return
        }
        case 'conflict':
          setStatus({ kind: 'warning', key: 'review.checkpoints.restoreConflictStatus' })
          break
        case 'busy':
          setStatus({ kind: 'warning', key: 'review.checkpoints.restoreBusy' })
          break
        case 'unavailable':
          setStatus({ kind: 'error', key: 'review.checkpoints.restoreUnavailableStatus' })
          break
        default:
          setStatus({ kind: 'error', key: 'review.checkpoints.restoreFailedStatus' })
      }
      if (sameScope(scope, currentCheckpointScope())) await load(scope)
    } catch {
      if (sameScope(scope, currentCheckpointScope())) {
        setStatus({ kind: 'error', key: 'review.checkpoints.restoreFailedStatus' })
      }
    } finally {
      setBusyTurnId((current) => (current === turn.id ? null : current))
    }
  }

  const forkTurn = async (turn: TurnCheckpoint): Promise<void> => {
    const entryId = turn.userEntryId
    const scope = currentCheckpointScope()
    if (entryId === null || entryId === '' || scope === null || forkingTurnId !== null || busyTurnId !== null) return
    if (useAppStore.getState().isStreaming) {
      setStatus({ kind: 'warning', key: 'review.checkpoints.blockedStreaming' })
      return
    }
    const confirmed = await requestConfirm({
      title: t('review.checkpoints.forkTitle'),
      message: t('review.checkpoints.forkMessage'),
      confirmLabel: t('review.checkpoints.forkConfirm'),
      cancelLabel: t('common.cancel'),
    })
    if (!confirmed) return
    if (!sameScope(scope, currentCheckpointScope())) {
      setStatus({ kind: 'warning', key: 'review.checkpoints.scopeChangedStatus' })
      return
    }
    if (useAppStore.getState().isStreaming) {
      setStatus({ kind: 'warning', key: 'review.checkpoints.blockedStreaming' })
      return
    }
    setForkingTurnId(turn.id)
    setStatus(null)
    try {
      const forked = await forkFrom(entryId)
      if (!sameScope(scope, currentCheckpointScope())) {
        // The fork moved the session; the scope effect reloads its checkpoints.
        const now = currentCheckpointScope()
        if (now !== null) void load(now)
        return
      }
      setStatus(forked
        ? { kind: 'success', key: 'review.checkpoints.forkedStatus' }
        : { kind: 'warning', key: 'review.checkpoints.forkNotStarted' })
      if (forked) await load(scope)
    } catch {
      if (sameScope(scope, currentCheckpointScope())) {
        setStatus({ kind: 'warning', key: 'review.checkpoints.forkNotStarted' })
      }
    } finally {
      setForkingTurnId((current) => (current === turn.id ? null : current))
    }
  }

  const restoreBlockedReason = isStreaming
    ? t('review.checkpoints.blockedStreaming')
    : editorDirty
      ? t('review.checkpoints.blockedDirty')
      : null
  const headingId = `${panelId}-heading`
  const descriptionId = `${panelId}-description`
  // Literal keys in this switch, so the i18n extractor registers every status string.
  const statusText = (body: CheckpointStatus): string => {
    switch (body.key) {
      case 'review.checkpoints.enabledOn': return t('review.checkpoints.enabledOn')
      case 'review.checkpoints.enabledOff': return t('review.checkpoints.enabledOff')
      case 'review.checkpoints.blockedStreaming': return t('review.checkpoints.blockedStreaming')
      case 'review.checkpoints.blockedDirty': return t('review.checkpoints.blockedDirty')
      case 'review.checkpoints.scopeChangedStatus': return t('review.checkpoints.scopeChangedStatus')
      case 'review.checkpoints.restoredFileStatus': return t('review.checkpoints.restoredFileStatus', { path: body.params?.path ?? '' })
      case 'review.checkpoints.restoreTurnStatus': return t('review.checkpoints.restoreTurnStatus')
      case 'review.checkpoints.restoreConflictStatus': return t('review.checkpoints.restoreConflictStatus')
      case 'review.checkpoints.restoreBusy': return t('review.checkpoints.restoreBusy')
      case 'review.checkpoints.restoreUnavailableStatus': return t('review.checkpoints.restoreUnavailableStatus')
      case 'review.checkpoints.restoreFailedStatus': return t('review.checkpoints.restoreFailedStatus')
      case 'review.checkpoints.toggleFailedStatus': return t('review.checkpoints.toggleFailedStatus', { detail: body.params?.detail ?? '' })
      case 'review.checkpoints.forkedStatus': return t('review.checkpoints.forkedStatus')
      case 'review.checkpoints.forkNotStarted': return t('review.checkpoints.forkNotStarted')
    }
  }

  return (
    <section className="mt-6" aria-labelledby={headingId}>
      <div className="mb-2 flex items-center justify-between">
        <h3 id={headingId} className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-dim">
          <History size={13} />
          {t('review.checkpoints.heading')}
        </h3>
        <button
          type="button"
          aria-label={t('review.checkpoints.refreshAriaLabel')}
          title={t('review.checkpoints.refreshAriaLabel')}
          disabled={!hasScope || loading}
          onClick={() => { const scope = currentCheckpointScope(); if (scope !== null) void load(scope) }}
          className="shrink-0 rounded p-1 text-dim transition-colors hover:bg-surface-hover hover:text-primary disabled:cursor-not-allowed disabled:opacity-40"
        >
          <RefreshCw size={13} className={loading ? 'animate-spin' : undefined} />
        </button>
      </div>

      <div className="rounded-md border border-border bg-surface/50 p-3">
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm text-secondary">{t('review.checkpoints.captureLabel')}</span>
          <button
            type="button"
            role="switch"
            aria-checked={enabled === true}
            aria-label={t('review.checkpoints.captureLabel')}
            aria-describedby={descriptionId}
            aria-busy={toggling || undefined}
            disabled={!hasScope || enabled === null || toggling}
            onClick={() => void toggleEnabled(enabled !== true)}
            className={clsx(
              'relative h-5 w-9 shrink-0 rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-40',
              enabled === true ? 'bg-success' : 'bg-border-strong',
            )}
          >
            <span
              className={clsx(
                'absolute top-0.5 h-4 w-4 rounded-full bg-surface shadow transition-transform',
                enabled === true ? 'left-[18px]' : 'left-0.5',
              )}
            />
          </button>
        </div>
        <p id={descriptionId} className="mt-2 text-xs leading-5 text-dim">
          {t('review.checkpoints.description')}
        </p>
        {isStreaming && (
          <p className="mt-2 flex items-start gap-1.5 text-xs leading-5 text-warning">
            <AlertTriangle size={13} className="mt-0.5 shrink-0" />
            <span>{t('review.checkpoints.workingNote')}</span>
          </p>
        )}
        {editorDirty && (
          <p className="mt-2 flex items-start gap-1.5 text-xs leading-5 text-warning">
            <AlertTriangle size={13} className="mt-0.5 shrink-0" />
            <span>{t('review.checkpoints.blockedDirty')}</span>
          </p>
        )}
        {toggling && (
          <p className="mt-2 flex items-center gap-1.5 text-xs text-dim" role="status">
            <Loader2 size={13} className="animate-spin" />
            <span>{t('review.checkpoints.loading')}</span>
          </p>
        )}
      </div>

      {status !== null && (
        <p
          role={status.kind === 'success' ? 'status' : 'alert'}
          className={clsx(
            'mt-2 flex items-start gap-1.5 rounded-md border p-2.5 text-xs leading-5',
            status.kind === 'success' && 'border-success/40 bg-success-bg text-success',
            status.kind === 'warning' && 'border-warning/40 bg-warning-bg text-warning',
            status.kind === 'error' && 'border-error/40 bg-error-bg text-error',
          )}
        >
          {status.kind === 'success'
            ? <CheckCircle2 size={13} className="mt-0.5 shrink-0" />
            : status.kind === 'warning'
              ? <AlertTriangle size={13} className="mt-0.5 shrink-0" />
              : <AlertCircle size={13} className="mt-0.5 shrink-0" />}
          <span>{statusText(status)}</span>
        </p>
      )}

      {!hasScope ? (
        <p className="mt-2 px-1 text-sm text-dim">{t('review.checkpoints.noScope')}</p>
      ) : loadError !== null ? (
        <div className="mt-2 rounded-md border border-border bg-surface/50 p-3">
          <p role="alert" className="flex items-start gap-1.5 text-sm text-warning">
            <AlertCircle size={14} className="mt-0.5 shrink-0" />
            <span className="min-w-0 flex-1">{loadError}</span>
          </p>
          <button
            type="button"
            onClick={() => { const scope = currentCheckpointScope(); if (scope !== null) void load(scope) }}
            className="mt-2 rounded border border-border px-2 py-1 text-xs text-secondary transition-colors hover:bg-surface-hover"
          >
            {t('common.retry')}
          </button>
        </div>
      ) : loading && enabled === null && turns.length === 0 ? (
        <p role="status" className="mt-2 flex items-center gap-1.5 px-1 text-sm text-dim" aria-busy="true">
          <Loader2 size={14} className="animate-spin" />
          <span>{t('review.checkpoints.loading')}</span>
        </p>
      ) : turns.length === 0 ? (
        <p className="mt-2 px-1 text-sm text-dim">
          {enabled === false ? t('review.checkpoints.offEmpty') : t('review.checkpoints.onEmpty')}
        </p>
      ) : (
        <ul className="mt-2 space-y-2">
          {turns.map((turn, turnIndex) => {
            const hasConflict = turn.files.some((file) => file.conflict)
            const busy = busyTurnId !== null
            const forking = forkingTurnId === turn.id
            const fullTime = new Intl.DateTimeFormat(i18n.language, {
              weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
            }).format(new Date(turn.timestamp))
            return (
              <li key={turn.id} className="rounded-md border border-border bg-surface/50">
                <div className="flex flex-wrap items-center gap-1.5 px-3 pt-2.5">
                  <time dateTime={new Date(turn.timestamp).toISOString()} title={fullTime} className="text-xs font-medium tabular-nums text-primary">
                    {formatCheckpointTime(turn.timestamp, i18n.language)}
                  </time>
                  <span className="rounded-full bg-card px-2 py-0.5 text-[10px] text-muted">
                    {t('diff.fileCount', { count: turn.files.length })}
                  </span>
                  {turn.partial && (
                    <span className="flex items-center gap-1 rounded bg-warning-bg px-1.5 py-0.5 text-[10px] font-medium text-warning" title={t('review.checkpoints.partialWarning')}>
                      <AlertTriangle size={10} />
                      {t('review.checkpoints.partial')}
                    </span>
                  )}
                </div>
                {turn.partial && (
                  <p className="px-3 pt-1 text-xs leading-5 text-warning">{t('review.checkpoints.partialWarning')}</p>
                )}
                {hasConflict && (
                  <p className="px-3 pt-1 text-xs leading-5 text-warning">{t('review.checkpoints.wholeTurnConflictNote')}</p>
                )}
                <ul className="py-1">
                  {turn.files.map((file, fileIndex) => {
                    const key = previewKey(turn.id, file.path)
                    const open = openPreviews[key] === true
                    const regionId = `${panelId}-compare-${turnIndex}-${fileIndex}`
                    const fileRestoreDisabled = busy || forkingTurnId !== null || restoreBlockedReason !== null || file.conflict
                    return (
                      <li key={file.path} className="px-3 py-1.5">
                        <div className="flex items-center gap-2">
                          <span className={clsx(
                            'shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium',
                            file.change === 'created' && 'bg-success-bg text-success',
                            file.change === 'deleted' && 'bg-error-bg text-error',
                            file.change === 'modified' && 'bg-card text-muted',
                          )}>
                            {file.change === 'created'
                              ? t('review.checkpoints.created')
                              : file.change === 'deleted'
                                ? t('review.checkpoints.deleted')
                                : t('review.checkpoints.modified')}
                          </span>
                          <span className="min-w-0 flex-1 truncate text-xs text-secondary" title={file.path}>{file.path}</span>
                          {file.conflict && (
                            <span className="shrink-0 rounded bg-warning-bg px-1.5 py-0.5 text-[10px] font-medium text-warning" title={t('review.checkpoints.conflictDisabled')}>
                              {t('review.checkpoints.conflict')}
                            </span>
                          )}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 pl-0.5">
                          <button
                            type="button"
                            aria-expanded={open}
                            aria-controls={regionId}
                            onClick={() => void togglePreview(turn, file)}
                            className="rounded border border-border px-1.5 py-0.5 text-[11px] text-dim transition-colors hover:bg-surface-hover hover:text-primary"
                          >
                            {open ? t('review.checkpoints.hideComparison') : t('review.checkpoints.compare')}
                          </button>
                          <button
                            type="button"
                            aria-label={t('review.checkpoints.restoreFileAriaLabel', { path: file.path })}
                            title={file.conflict ? t('review.checkpoints.conflictDisabled') : restoreBlockedReason ?? undefined}
                            disabled={fileRestoreDisabled}
                            onClick={() => void restore(turn, [file.path])}
                            className="flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-[11px] text-dim transition-colors hover:bg-surface-hover hover:text-primary disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <RotateCcw size={11} />
                            {t('review.checkpoints.restoreFile')}
                          </button>
                        </div>
                        {open && (
                          <div id={regionId} className="mt-1 rounded border border-border">
                            {previewLoading[key] ? (
                              <p className="flex items-center gap-1.5 px-3 py-2 text-xs text-dim" role="status">
                                <Loader2 size={13} className="animate-spin" />
                                <span>{t('review.checkpoints.compareLoading')}</span>
                              </p>
                            ) : previewErrors[key] !== undefined ? (
                              <p role="alert" className="px-3 py-2 text-xs text-error">{previewErrors[key]}</p>
                            ) : (
                              <Comparison preview={previews[key] ?? null} change={file.change} />
                            )}
                          </div>
                        )}
                      </li>
                    )
                  })}
                </ul>
                <div className="flex flex-wrap items-center gap-1.5 border-t border-border px-3 py-2">
                  <button
                    type="button"
                    aria-label={t('review.checkpoints.restoreTurnAriaLabel')}
                    title={hasConflict ? t('review.checkpoints.wholeTurnConflictNote') : restoreBlockedReason ?? undefined}
                    disabled={busy || forkingTurnId !== null || restoreBlockedReason !== null || turn.files.length === 0 || hasConflict}
                    onClick={() => void restore(turn, turn.files.map((file) => file.path))}
                    className="flex items-center gap-1 rounded border border-border px-2 py-1 text-[11px] text-secondary transition-colors hover:bg-surface-hover hover:text-primary disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <RotateCcw size={12} />
                    {t('review.checkpoints.restoreTurnButton')}
                  </button>
                  {turn.userEntryId !== null && turn.userEntryId !== '' && (
                    <button
                      type="button"
                      title={isStreaming ? t('review.checkpoints.blockedStreaming') : undefined}
                      disabled={busy || forkingTurnId !== null || isStreaming}
                      onClick={() => void forkTurn(turn)}
                      className="flex items-center gap-1 rounded border border-border px-2 py-1 text-[11px] text-secondary transition-colors hover:bg-surface-hover hover:text-primary disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {forking ? <Loader2 size={12} className="animate-spin" /> : <GitFork size={12} />}
                      {t('review.checkpoints.forkButton')}
                    </button>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
