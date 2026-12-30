import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { clsx } from 'clsx'
import { ChevronDown, RefreshCw, RotateCcw } from 'lucide-react'
import { agentEngineLabel } from '../../../shared/agent-engine-label'
import type { AgentMonitor, ModelChoice, MonitorRole } from '../../../shared/agent-monitor'
import { useAppStore } from '../store'
import { formatRelativeTime } from '../utils/format-relative-time'
import { AgentMonitorPicker } from './agent-monitor-picker'
import type { MonitorState } from './agent-monitor-session'
import { AgentUsageValues } from './agent-monitor-usage'

const ROLES: MonitorRole[] = ['main', 'smol', 'slow', 'advisor']
const FOCUS_RING = 'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus'

function modelName(model: ModelChoice): string {
  return model.provider ? `${model.provider}/${model.id}` : model.id
}

export function AgentMonitorSection({ monitor }: { monitor: MonitorState }): React.JSX.Element {
  const { t } = useTranslation()
  const { data, busy, refreshing, saving, changeFailed, readFailed } = monitor
  const [editing, setEditing] = useState<MonitorRole | null>(null)
  const trigger = useRef<HTMLButtonElement | null>(null)
  const mainModel = useAppStore((state) => state.sessionState?.model)
  const activity = useAppStore((state) => {
    const id = state.activeSessionRuntimeId
    const current = id ? state.sessionRuntimes[id]?.activity : null
    if (current === 'needs-approval') return current
    if (state.sessionState?.isCompacting) return 'compacting'
    return state.isStreaming || current === 'working' ? 'working' : 'idle'
  })
  const disabled = busy || saving || readFailed
  const labels = {
    main: t('chat.subagentPanel.monitor.main'),
    smol: t('chat.subagentPanel.monitor.smol'),
    slow: t('chat.subagentPanel.monitor.slow'),
    advisor: t('chat.subagentPanel.monitor.advisor'),
  }
  const states = {
    main: activity === 'needs-approval' ? t('missionControl.runtimeState.needsApproval')
      : activity === 'compacting' ? t('status.compactButton.compacting')
      : activity === 'working' ? t('missionControl.runtimeState.working') : t('missionControl.runtimeState.idle'),
    smol: t('chat.subagentPanel.monitor.onDemand'),
    slow: t('chat.subagentPanel.monitor.onDemand'),
    advisor: data?.reviewing ? t('chat.subagentPanel.monitor.reviewing')
      : data?.advisorEnabled == null ? t('missionControl.workflowStatus.unknown')
      : data.advisorEnabled ? t('missionControl.runtimeState.idle') : t('chat.subagentPanel.monitor.off'),
  }
  const closePicker = (): void => {
    setEditing(null)
    trigger.current?.focus()
  }
  const selectModel = async (role: MonitorRole, model: ModelChoice | null): Promise<void> => {
    if (role === 'main') {
      if (model && await monitor.apply({ role, model })) closePicker()
      return
    }
    const agent = agentEngineLabel('omp')
    const changed = await monitor.apply({ role, model }, {
      title: model ? t('chat.subagentPanel.monitor.confirmModel', { role: labels[role], model: modelName(model) })
        : t('chat.subagentPanel.monitor.confirmReset', { role: labels[role] }),
      message: t('chat.subagentPanel.monitor.restart', { agent }),
      confirmLabel: t('chat.permissionModeRestart.restart', { agent }),
    })
    if (changed) closePicker()
  }
  const now = Date.now()
  return (
    <section className="mb-2 grid grid-cols-[minmax(0,1fr)_max-content_max-content] items-baseline gap-x-3 border-b border-border px-3 pb-2 text-[11px] leading-normal text-secondary">
      <div className="flex flex-wrap items-center gap-x-1">
        <h3 className="font-medium">{t('chat.subagentPanel.monitor.sessionUsage')}</h3>
        <button
          type="button"
          title={t('common.refresh')}
          aria-label={t('common.refresh')}
          disabled={refreshing || saving}
          className={clsx('flex size-6 items-center justify-center rounded text-muted enabled:hover:bg-surface-hover enabled:hover:text-primary disabled:opacity-60', FOCUS_RING)}
          onClick={() => void monitor.refresh()}
        >
          <RefreshCw size={12} className={clsx(refreshing && 'motion-safe:animate-spin')} />
        </button>
      </div>
      <span className="text-right text-muted">{t('status.row.tokens')}</span>
      <span className="text-right text-muted">{t('status.row.cost')}</span>
      <div role="status" className="col-span-full text-muted empty:hidden">
        {readFailed ? <span className="text-warning">{t('chat.subagentPanel.monitor.unavailable')}</span>
          : !data || saving ? t('common.loading') : busy ? t('chat.subagentPanel.monitor.busy') : null}
      </div>
      {changeFailed && <p role="alert" className="col-span-full text-error">{t('chat.subagentPanel.monitor.changeFailed')}</p>}
      {data && (
        <>
          {ROLES.map((role) => {
            const usage = data.usage[role]
            const choice = data.models[role] ?? (role === 'main' ? mainModel : null)
            const model = choice ? modelName(choice) : t('chat.subagentPanel.monitor.unknownModel')
            const label = t('chat.subagentPanel.monitor.chooseModel', { role: labels[role] })
            const expanded = editing === role
            const active = role === 'main' ? activity !== 'idle' : role === 'advisor' && data.reviewing
            const previous = usage?.model && usage.model !== model && usage.model !== choice?.id ? usage.model : null
            const lastUse = usage?.lastUsed != null ? formatRelativeTime(usage.lastUsed, now) : null
            return (
              <div key={role} role="group" aria-label={labels[role]} className="col-span-full grid grid-cols-subgrid items-baseline pt-1.5">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <h4 className="font-medium text-primary">{labels[role]}</h4>
                  <span className={active ? 'text-accent-fg' : 'text-muted'}>{states[role]}</span>
                </div>
                <AgentUsageValues tokens={usage?.tokens} cost={usage?.cost} />
                <div className="col-span-full flex min-w-0 items-center gap-1">
                  <button
                    type="button"
                    aria-expanded={expanded}
                    aria-label={`${label}: ${model}`}
                    title={label}
                    disabled={disabled}
                    className={clsx('flex min-h-6 min-w-0 items-center gap-1 rounded text-left text-muted enabled:hover:text-accent-fg', FOCUS_RING)}
                    onClick={(event) => {
                      trigger.current = event.currentTarget
                      setEditing(expanded ? null : role)
                    }}
                  >
                    <span className="[overflow-wrap:anywhere]">{model}</span>
                    <ChevronDown size={12} className={clsx('shrink-0', expanded && 'rotate-180')} />
                  </button>
                  {role !== 'main' && data.overrides.includes(role) && (
                    <button
                      type="button"
                      disabled={disabled}
                      title={t('chat.subagentPanel.monitor.resetModel', { role: labels[role] })}
                      aria-label={t('chat.subagentPanel.monitor.resetModel', { role: labels[role] })}
                      className={clsx('ml-auto flex min-h-6 shrink-0 items-center gap-1 rounded px-1 text-accent-fg enabled:hover:bg-surface-hover disabled:opacity-60', FOCUS_RING)}
                      onClick={() => void selectModel(role, null)}
                    >
                      <RotateCcw size={11} />
                      {t('chat.subagentPanel.monitor.reset')}
                    </button>
                  )}
                </div>
                {(previous || lastUse) && (
                  <p className="col-span-full text-muted [overflow-wrap:anywhere]">
                    {t('chat.subagentPanel.monitor.lastUsed', { value: [previous, lastUse].filter(Boolean).join(' · ') })}
                  </p>
                )}
                {expanded && (
                  <AgentMonitorPicker
                    label={label}
                    current={choice ?? undefined}
                    disabled={disabled}
                    onCancel={closePicker}
                    onSelect={(model) => void selectModel(role, model)}
                  />
                )}
              </div>
            )
          })}
          {data.controlsAvailable ? (
            <label className="col-span-full flex min-h-6 items-center gap-1.5">
              <input
                type="checkbox"
                className="size-3.5 accent-accent"
                checked={data.advisorEnabled === true}
                ref={(node) => { if (node) node.indeterminate = data.advisorEnabled === null }}
                disabled={disabled}
                onChange={(event) => void monitor.apply({ role: 'advisor', enabled: event.currentTarget.checked })}
              />
              {t('chat.subagentPanel.monitor.advisorToggle')}
            </label>
          ) : <p className="col-span-full text-muted">{t('chat.subagentPanel.monitor.advisorUnavailable')}</p>}
          <p role="status" className="col-span-full whitespace-pre-wrap text-accent-fg [overflow-wrap:anywhere] empty:hidden">{data.advisorStatus}</p>
          <button
            type="button"
            className={clsx('col-span-full mt-1 min-h-6 justify-self-start rounded text-accent-fg hover:underline', FOCUS_RING)}
            onClick={() => useAppStore.getState().setCurrentView('settings')}
          >
            {t('chat.subagentPanel.monitor.allProjects')}
          </button>
          <AdvisorDetails data={data} now={now} />
          {data.partial && <p className="col-span-full mt-1 text-warning">{t('chat.subagentPanel.monitor.partial')}</p>}
        </>
      )}
    </section>
  )
}

function AdvisorDetails({ data, now }: { data: AgentMonitor; now: number }): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <>
      {data.advisors.map((advisor) => (
        <div key={advisor.name} className="col-span-full grid grid-cols-subgrid items-baseline pt-1 pl-3">
          <span className="font-medium [overflow-wrap:anywhere]">{advisor.name}</span>
          <AgentUsageValues tokens={advisor.tokens} cost={advisor.cost} />
          <span className="col-span-full text-muted [overflow-wrap:anywhere]">
            {[advisor.model, advisor.lastUsed != null && formatRelativeTime(advisor.lastUsed, now)].filter(Boolean).join(' · ')}
          </span>
        </div>
      ))}
      {data.notes.length > 0 && (
        <details className="group col-span-full mt-1">
          <summary className={clsx('flex min-h-6 cursor-pointer list-none items-center gap-1 rounded font-medium hover:text-primary', FOCUS_RING)}>
            <ChevronDown size={12} className="shrink-0 -rotate-90 group-open:rotate-0" />
            {t('chat.subagentPanel.monitor.recommendations')}
            <span className="text-muted tabular-nums">{data.notes.length}</span>
            <span className="truncate font-normal text-muted group-open:hidden">{data.notes[0].text}</span>
          </summary>
          <ol className="space-y-2 py-1 pl-3 [overflow-wrap:anywhere]">
            {data.notes.map((note, index) => (
              <li key={index}>
                <div className="text-muted">
                  {[note.advisor, note.severity, note.timestamp != null && formatRelativeTime(note.timestamp, now)].filter(Boolean).join(' · ')}
                </div>
                <p className="select-text whitespace-pre-wrap text-xs leading-normal">{note.text}</p>
              </li>
            ))}
          </ol>
        </details>
      )}
    </>
  )
}
