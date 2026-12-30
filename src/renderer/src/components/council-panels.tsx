import React from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useAppStore, councilRunOnScreen, type CouncilPhase } from '../store'
import { councilAgentLabel, type ConsultantStatus } from '../../../shared/council-config'
import { isImeComposing } from '../utils/ime-composing'

const COUNCIL_PHASE_KEYS = {
  detecting: 'council.phase.detecting',
  consulting: 'council.phase.consulting',
  merging: 'council.phase.merging',
  'awaiting-approval': 'council.phase.awaitingApproval',
  refused: 'council.phase.refused',
} as const satisfies Record<CouncilPhase, string>

const COUNCIL_STATUS_KEYS = {
  contributed: 'council.status.contributed',
  'timed-out': 'council.status.timedOut',
  errored: 'council.status.errored',
} as const satisfies Record<ConsultantStatus, string>

function formatElapsed(seconds: number): string {
  const m = Math.floor(seconds / 60)
  const s = seconds % 60
  return `${m}:${s.toString().padStart(2, '0')}`
}

export function CouncilPanels(): React.JSX.Element | null {
  const { t } = useTranslation()
  const run = useAppStore(councilRunOnScreen)
  const approve = useAppStore((s) => s.approveCouncilPlan)
  const revise = useAppStore((s) => s.reviseCouncilPlan)
  const cancel = useAppStore((s) => s.cancelCouncil)
  const isStreaming = useAppStore((s) => s.isStreaming)
  const [reviseText, setReviseText] = React.useState('')

  const consulting = run?.phase === 'consulting'
  const startedAt = run?.startedAt
  const phase = run?.phase
  const [elapsed, setElapsed] = React.useState(0)
  const [collapsed, setCollapsed] = React.useState(false)

  React.useEffect(() => {
    if (!consulting || !startedAt) {
      setElapsed(0)
      return
    }
    const tick = (): void => setElapsed(Math.floor((Date.now() - startedAt) / 1000))
    tick()
    const interval = setInterval(tick, 1000)
    return () => clearInterval(interval)
  }, [consulting, startedAt])

  // Expand while consultants stream; collapse once a plan is ready so the
  // consensus output below stays readable. The user can still toggle manually.
  React.useEffect(() => {
    if (phase === 'consulting') setCollapsed(false)
    else if (phase === 'awaiting-approval') setCollapsed(true)
  }, [phase])

  if (!run) return null

  const awaiting = run.phase === 'awaiting-approval'

  return (
    <div className="my-2 rounded-lg border border-border-strong bg-surface/60 p-3">
      <button
        type="button"
        onClick={() => setCollapsed((c) => !c)}
        className="flex w-full items-center gap-1 text-xs font-medium uppercase tracking-wide text-muted hover:text-primary"
      >
        {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
        <span>{t('council.header', { phase: t(COUNCIL_PHASE_KEYS[run.phase]) })}</span>
        {consulting && startedAt ? <span className="text-dim">({formatElapsed(elapsed)})</span> : null}
        {collapsed && run.results.length > 0 ? (
          <span className="ml-2 normal-case text-dim">
            {run.results.map((r) => `${councilAgentLabel(r.id)} ${r.status === 'contributed' ? '✓' : '✕'}`).join(' · ')}
          </span>
        ) : null}
      </button>

      {!collapsed && (
        <div className="mt-2">
          {run.phase === 'refused' && <div className="text-sm text-warning">{run.reason}</div>}

          {/* Live streaming view while consultants are working. */}
          {run.phase === 'consulting' && (run.members?.length ?? 0) > 0 && (
            <div className="grid gap-2 sm:grid-cols-2">
              {run.members!.map((id) => {
                const text = run.partials?.[id] ?? ''
                return (
                  <div key={id} className="rounded border border-border bg-app p-2">
                    <div className="mb-1 flex items-center justify-between">
                      <span className="text-sm text-primary">{councilAgentLabel(id)}</span>
                      <span className="text-xs text-accent-fg">{text ? t('council.status.streaming') : t('council.status.working')}</span>
                    </div>
                    <pre className="max-h-40 overflow-auto whitespace-pre-wrap text-xs text-muted">
                      {text}
                    </pre>
                  </div>
                )
              })}
            </div>
          )}

          {run.results.length > 0 && (
            <div className="grid gap-2 sm:grid-cols-2">
              {run.results.map((r) => (
                <div key={r.id} className="rounded border border-border bg-app p-2">
                  <div className="mb-1 flex items-center justify-between">
                    <span className="text-sm text-primary">{councilAgentLabel(r.id)}</span>
                    <span
                      className={`text-xs ${r.status === 'contributed' ? 'text-success' : 'text-warning'}`}
                    >
                      {t(COUNCIL_STATUS_KEYS[r.status])}
                    </span>
                  </div>
                  <pre className="max-h-40 overflow-auto whitespace-pre-wrap text-xs text-muted">
                    {r.plan ?? r.error ?? ''}
                  </pre>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Consensus plan from the read-only arbiter: streamed while merging, then */}
      {/* held here for review. Stays visible even when the consultant cards are  */}
      {/* collapsed, and is never sent to the live session until the user         */}
      {/* approves it below. */}
      {(run.phase === 'merging' || awaiting) && (
        <div className="mt-2 rounded border border-border bg-app p-2">
          <div className="mb-1 flex items-center justify-between">
            <span className="text-sm text-primary">{t('council.consensusPlan.heading')}</span>
            <span className="text-xs text-accent-fg">
              {run.phase === 'merging' ? (run.consensus ? t('council.status.merging') : t('council.status.working')) : t('council.status.readyForReview')}
            </span>
          </div>
          <pre className="max-h-80 overflow-auto whitespace-pre-wrap text-xs text-secondary">
            {run.consensus ?? ''}
          </pre>
        </div>
      )}

      {/* Approval controls stay visible even when the cards are collapsed. */}
      {awaiting && (
        <div className="mt-3 space-y-2">
          <div className="flex gap-2">
            <input
              type="text"
              dir="auto"
              value={reviseText}
              onChange={(e) => setReviseText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !isImeComposing(e.nativeEvent) && reviseText.trim() && !isStreaming) {
                  void revise(reviseText)
                  setReviseText('')
                }
              }}
              placeholder={t('council.consensusPlan.reviseInputPlaceholder')}
              disabled={isStreaming}
              className="flex-1 rounded-md border border-border-strong bg-surface px-3 py-1.5 text-sm text-primary placeholder:text-faint focus:border-focus focus:outline-none disabled:opacity-50"
            />
            <button
              disabled={isStreaming || !reviseText.trim()}
              className="rounded border border-border-strong px-3 py-1 text-sm text-secondary hover:bg-surface-hover disabled:opacity-50"
              onClick={() => {
                void revise(reviseText)
                setReviseText('')
              }}
            >
              {t('council.consensusPlan.reviseButton')}
            </button>
          </div>
          <div className="flex justify-end gap-2">
            <button
              className="rounded px-3 py-1 text-sm text-secondary hover:bg-surface-hover"
              onClick={cancel}
            >
              {t('common.cancel')}
            </button>
            <button
              disabled={isStreaming}
              className="rounded bg-accent px-3 py-1 text-sm text-white hover:bg-accent-hover disabled:opacity-50"
              onClick={() => void approve()}
            >
              {t('council.consensusPlan.implementButton')}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
