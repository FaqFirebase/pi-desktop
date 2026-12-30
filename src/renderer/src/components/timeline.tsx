import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { useAppStore } from '../store'
import { getSessionTitle } from '../utils/session-title'
import type { TimelineEvent as StoreTimelineEvent } from '../../../shared/ipc-contracts'
import { clsx } from 'clsx'
import {
  Activity,
  MessageSquare,
  Wrench,
  Brain,
  RefreshCw,
  AlertCircle,
  CheckCircle2,
  Loader2,
  Trash2,
  Clock,
  GitFork,
  GitBranch,
  Copy,
} from 'lucide-react'
import type { LineageNode } from '../../../shared/session-lineage'
import { DirectionalText } from './directional-text'

export function Timeline(): React.JSX.Element {
  const { t } = useTranslation()
  const timelineEvents = useAppStore((state) => state.timelineEvents)
  const clearTimeline = useAppStore((state) => state.clearTimeline)
  const forkMessages = useAppStore((state) => state.forkMessages)
  const loadForkMessages = useAppStore((state) => state.loadForkMessages)
  const forkFrom = useAppStore((state) => state.forkFrom)
  const cloneBranch = useAppStore((state) => state.cloneBranch)
  const loadLineage = useAppStore((state) => state.loadLineage)
  const lineage = useAppStore((state) => state.lineage)
  const currentSessionFile = useAppStore((state) => state.sessionState?.sessionFile ?? null)
  const switchSession = useAppStore((state) => state.switchSession)
  const piEngine = useAppStore((state) => state.piEngine)

  useEffect(() => {
    loadForkMessages()
    loadLineage()
  }, [loadForkMessages, loadLineage])

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      {/* Branches */}
      <div className="border-b border-border px-4 py-3">
        <div className="mb-2 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <GitFork size={15} className="text-muted" />
            <h3 className="text-sm font-medium text-primary">{t('timeline.branchesHeading')}</h3>
          </div>
          {piEngine !== 'omp' && (
            <button
              onClick={() => cloneBranch()}
              className="flex items-center gap-1 rounded px-2 py-1 text-xs text-muted hover:bg-surface-hover hover:text-primary transition-colors"
              title={t('timeline.cloneBranchTitle')}
            >
              <Copy size={12} />
              {t('timeline.cloneBranchButton')}
            </button>
          )}
        </div>
        {forkMessages.length === 0 ? (
          <p className="text-xs text-faint">{t('timeline.noForkMessages')}</p>
        ) : (
          <div className="space-y-1">
            {forkMessages.map((fp) => (
              <div
                key={fp.entryId}
                className="group flex items-center gap-2 rounded px-2 py-1.5 hover:bg-surface-hover/50"
              >
                <span className="line-clamp-1 flex-1 text-xs text-muted">{fp.text}</span>
                <button
                  onClick={() => forkFrom(fp.entryId)}
                  className="flex shrink-0 items-center gap-1 rounded px-2 py-0.5 text-[11px] text-dim opacity-0 transition-opacity group-hover:opacity-100 hover:bg-elevated hover:text-primary"
                  title={t('timeline.forkFromTitle')}
                >
                  <GitFork size={11} />
                  {t('timeline.forkButton')}
                </button>
              </div>
            ))}
          </div>
        )}
        {lineage.length > 0 && (
          <div className="mt-3 border-t border-border pt-2">
            <div className="mb-1 text-[10px] uppercase tracking-wide text-faint">
              {t('timeline.sessionTreeHeading')}
            </div>
            <LineageTree nodes={lineage} currentPath={currentSessionFile} onSwitch={switchSession} />
          </div>
        )}
      </div>
      {/* Header */}
      <div className="flex items-center justify-between border-b border-border px-4 py-3">
        <div className="flex items-center gap-2">
          <Activity size={16} className="text-muted" />
          <h2 className="text-sm font-medium text-primary">{t('timeline.heading')}</h2>
          <span className="rounded-full bg-card px-2 py-0.5 text-xs text-dim">
            {timelineEvents.length}
          </span>
        </div>
        <button
          onClick={clearTimeline}
          className="flex items-center gap-1 rounded px-2 py-1 text-xs text-dim hover:bg-surface-hover hover:text-secondary transition-colors"
        >
          <Trash2 size={12} />
          {t('timeline.clearButton')}
        </button>
      </div>

      {/* Timeline */}
      <div className="flex-1 overflow-y-auto px-4 py-4">
        {timelineEvents.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-12 text-dim">
            <Activity size={32} className="mb-3 text-faint" />
            <p className="text-sm">{t('timeline.emptyTitle')}</p>
            <p className="mt-1 text-xs text-faint">{t('timeline.emptyHint')}</p>
          </div>
        ) : (
          <div className="relative">
            {/* Timeline line */}
            <div className="absolute left-4 top-0 bottom-0 w-px bg-card" />

            {/* Events */}
            <div className="space-y-1">
              {timelineEvents.map((event) => (
                <TimelineEntry key={event.id} event={event} />
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function TimelineEntry({ event }: { event: StoreTimelineEvent }): React.JSX.Element {
  const { i18n } = useTranslation()
  const icon = getEventIcon(event.type, event.status)
  const color = getEventColor(event.type, event.status)

  return (
    <div className="group relative flex items-start gap-3 py-2 pl-2 animate-fade-in">
      {/* Icon */}
      <div
        className={clsx(
          'relative z-10 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border',
          color
        )}
      >
        {icon}
      </div>

      {/* Content */}
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium text-primary">{event.title}</span>
          {event.status === 'running' && (
            <Loader2 size={12} className="animate-spin text-accent-fg" />
          )}
        </div>

        {event.detail && (
          <p className="mt-0.5 text-xs text-dim line-clamp-2">{event.detail}</p>
        )}

        <div className="mt-1 flex items-center gap-2 text-xs text-faint">
          <Clock size={10} />
          <span>{formatTimestamp(event.timestamp, i18n.language)}</span>
          {event.duration !== undefined && (
            <>
              <span className="text-ghost">·</span>
              <span>{formatDuration(event.duration)}</span>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

function getEventIcon(type: StoreTimelineEvent['type'], status?: string): React.ReactNode {
  const size = 14

  switch (type) {
    case 'user_message':
      return <MessageSquare size={size} />
    case 'assistant_message':
      return <MessageSquare size={size} />
    case 'tool_start':
    case 'tool_end':
      return <Wrench size={size} />
    case 'thinking':
      return <Brain size={size} />
    case 'compaction':
      return <RefreshCw size={size} />
    case 'retry':
      return <RefreshCw size={size} />
    case 'error':
      return <AlertCircle size={size} />
    case 'system':
      return status === 'success' ? <CheckCircle2 size={size} /> : <Activity size={size} />
    default:
      return <Activity size={size} />
  }
}

function getEventColor(type: StoreTimelineEvent['type'], status?: string): string {
  if (status === 'error') return 'border-error-bg bg-error-bg text-error'
  if (status === 'running') return 'border-accent-bg bg-accent-bg text-accent-fg'

  switch (type) {
    case 'user_message':
      return 'border-accent-bg bg-accent-bg text-accent-fg'
    case 'assistant_message':
      return 'border-success-bg bg-success-bg text-success'
    case 'tool_start':
    case 'tool_end':
      return 'border-warning-bg bg-warning-bg text-warning'
    case 'thinking':
      return 'border-special-bg bg-special-bg text-special'
    case 'compaction':
      return 'border-warning-bg bg-warning-bg text-warning'
    case 'retry':
      return 'border-warning-bg bg-warning-bg text-warning'
    default:
      return 'border-border-strong bg-card/50 text-muted'
  }
}

function formatTimestamp(timestamp: number, language: string): string {
  const date = new Date(timestamp)
  return date.toLocaleTimeString(language, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.floor(ms / 60_000)}m ${Math.floor((ms % 60_000) / 1000)}s`
}

function LineageTree({
  nodes,
  depth = 0,
  currentPath,
  onSwitch,
}: {
  nodes: LineageNode[]
  depth?: number
  currentPath: string | null
  onSwitch: (path: string) => void
}): React.JSX.Element {
  return (
    <div className="space-y-0.5">
      {nodes.map((node) => (
        <div key={node.path}>
          <button
            onClick={() => onSwitch(node.path)}
            style={{ paddingLeft: `${depth * 14 + 8}px` }}
            className={clsx(
              'flex w-full items-center gap-2 rounded py-1 pr-2 text-left text-xs transition-colors',
              node.path === currentPath
                ? 'bg-accent-bg text-accent-fg'
                : 'text-muted hover:bg-surface-hover/50'
            )}
          >
            <GitBranch size={11} className="shrink-0 text-faint" />
            <DirectionalText text={getSessionTitle(node.name, node.sessionId, node.preview)} className="truncate" />
          </button>
          {node.children.length > 0 && (
            <LineageTree
              nodes={node.children}
              depth={depth + 1}
              currentPath={currentPath}
              onSwitch={onSwitch}
            />
          )}
        </div>
      ))}
    </div>
  )
}
