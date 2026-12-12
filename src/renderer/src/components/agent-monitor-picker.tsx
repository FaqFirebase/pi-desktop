import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ModelChoice } from '../../../shared/agent-monitor'
import type { ModelInfo } from '../../../shared/ipc-contracts'
import { useAppStore } from '../store'
import { isImeComposing } from '../utils/ime-composing'
import { readModelRecency } from '../utils/model-recency'
import { filterModels, sortModelsByRecency } from '../utils/model-search'

interface PickerProps {
  label: string
  current?: ModelChoice
  disabled: boolean
  onCancel: () => void
  onSelect: (model: ModelChoice) => void
  /** Where the catalog comes from; the active chat's by default. */
  loadModels?: () => Promise<ModelInfo[]>
}

/** Inline so the side pane can't clip a popup. Load the active chat's catalog only while editing. */
export function AgentMonitorPicker({ label, current, disabled, onCancel, onSelect, loadModels }: PickerProps): React.JSX.Element {
  const { t } = useTranslation()
  const [models, setModels] = useState<ModelInfo[] | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [query, setQuery] = useState('')
  const [choice, setChoice] = useState(current)

  useEffect(() => {
    let closed = false
    void (loadModels ?? useAppStore.getState().listModels)().then(
      (list) => { if (!closed) setModels(sortModelsByRecency(list, readModelRecency())) },
      () => { if (!closed) setLoadFailed(true) },
    )
    return () => { closed = true }
  }, [loadModels])

  const visible = useMemo(() => models && filterModels(models, query), [models, query])
  const selected = Math.max(0, visible?.findIndex((model) => model.id === choice?.id && model.provider === choice?.provider) ?? -1)
  const model = visible?.[selected]
  const search = t('models.selector.searchPlaceholder')
  return (
    <form
      className="col-span-full mb-1 grid min-w-0 gap-1.5 rounded bg-surface p-2"
      aria-label={label}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !isImeComposing(event.nativeEvent)) {
          event.preventDefault()
          event.stopPropagation()
          onCancel()
        }
      }}
      onSubmit={(event) => {
        event.preventDefault()
        // Keep only the two identifiers; the catalog entry also carries provider metadata.
        if (!disabled && model) onSelect({ provider: model.provider, id: model.id })
      }}
    >
      <input
        type="search"
        autoFocus
        aria-label={search}
        placeholder={search}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        className="h-7 min-w-0 rounded border border-border-strong bg-app px-2 text-xs text-primary placeholder:text-muted focus-visible:outline-2 focus-visible:outline-focus"
      />
      {model && visible ? (
        <select
          data-themed-select="true"
          aria-label={label}
          size={4}
          value={selected}
          onChange={(event) => setChoice(visible[event.currentTarget.selectedIndex])}
          className="w-full min-w-0 rounded border border-border-strong bg-app text-xs text-primary focus-visible:outline-2 focus-visible:outline-focus"
        >
          {visible.map((entry, index) => (
            <option key={JSON.stringify([entry.provider, entry.id])} value={index} title={entry.name} className="px-1 py-1">
              {entry.provider}/{entry.id}
            </option>
          ))}
        </select>
      ) : (
        <p role="status" className="text-muted">
          {loadFailed ? t('models.selector.loadFailed') : !models ? t('common.loading')
            : models.length ? t('models.selector.noModelsMatch') : t('chat.subagentPanel.monitor.noModels')}
        </p>
      )}
      {model && <p className="text-muted [overflow-wrap:anywhere]">{model.provider}/{model.id}</p>}
      <div className="flex flex-wrap justify-end gap-1.5">
        <button type="button" className="min-h-6 rounded px-2 text-secondary hover:bg-surface-hover" onClick={onCancel}>
          {t('common.cancel')}
        </button>
        <button
          type="submit"
          disabled={disabled || !model}
          className="min-h-6 rounded bg-accent px-2 text-white enabled:hover:bg-accent-hover disabled:opacity-50"
        >
          {t('models.selector.selectModel')}
        </button>
      </div>
    </form>
  )
}
