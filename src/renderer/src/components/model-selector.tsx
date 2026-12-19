import { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback, useId } from 'react'
import { useTranslation } from 'react-i18next'
import { useChatSession } from '../chat-session-context'
import { DEFAULT_AGENT_ENGINE_LABEL, agentEngineLabel } from '../../../shared/agent-engine-label'
import { formatShortcut } from '../../../shared/keyboard-shortcuts'
import type { ModelInfo } from '../../../shared/ipc-contracts'
import { normalizeModelSearchText } from '../utils/model-search'
import { readModelRecency, recordModelUse } from '../utils/model-recency'
import { thinkingLevels, stepThinkingLevel } from '../utils/thinking-levels'
import { clsx } from 'clsx'
import { ArrowLeft, ArrowRight, Cpu, ChevronUp, ChevronRight, Check, Loader2, Search, Star, LayoutGrid, Image, SlidersHorizontal, X } from 'lucide-react'
import { isImeComposing } from '../utils/ime-composing'
import { modelCatalog, modelGroups, type ModelFilter } from './model-selector-groups'
import { MODEL_COLLAPSED_PROVIDERS_STORAGE_KEY, MODEL_FAVORITES_STORAGE_KEY, toggled, usePickerPreference } from './model-selector-preferences'
import { ProviderMark } from './model-selector-provider'

const NO_COLLAPSED_PROVIDERS: ReadonlySet<string> = new Set()
const FOCUS_RING = 'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus'
// Picker popup size and spacing, in CSS pixels.
const PANEL_MAX_WIDTH = 440
const PANEL_MAX_HEIGHT = 480
// Gap between the picker and its trigger, and between the picker and its column edges.
const PANEL_GAP = 8
// Room kept free past the picker's far edge, so it never touches the window edge.
const PANEL_EDGE_MARGIN = 16
const RAIL_BUTTON = `flex size-8 shrink-0 items-center justify-center rounded-lg text-secondary hover:bg-surface-hover aria-pressed:bg-accent-bg aria-pressed:text-accent aria-pressed:ring-1 aria-pressed:ring-inset aria-pressed:ring-accent ${FOCUS_RING}`

interface ModelSelectorProps {
  className?: string
  compact?: boolean
}

/** Searchable model and effort picker shared by every chat surface. */
export function ModelSelector(props: ModelSelectorProps): React.JSX.Element {
  const { models } = useChatSession()
  return <SessionModelSelector key={models.scopeKey} {...props} />
}

function SessionModelSelector({ className, compact = false }: ModelSelectorProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const { models: binding, engine, settings, composer } = useChatSession()
  const { open: isOpen, setOpen: setIsOpen } = binding
  const listModels = binding.list
  const engineLabel = agentEngineLabel(engine) ?? DEFAULT_AGENT_ENGINE_LABEL
  const modelSelectorShortcut = settings.shortcuts.modelSelector
  const pinLabel = t('contextMenu.pin')
  const unpinLabel = t('contextMenu.unpin')
  const [models, setModels] = useState<ModelInfo[]>([])
  const [loading, setLoading] = useState(false)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<ModelFilter>('all')
  const [reload, setReload] = useState(0)
  const panelRef = useRef<HTMLDivElement>(null)
  const [highlightedKey, setHighlightedKey] = useState<string | null>(null)
  const [favorites, toggleFavorite] = usePickerPreference(MODEL_FAVORITES_STORAGE_KEY)
  const [collapsed, toggleCollapsed] = usePickerPreference(MODEL_COLLAPSED_PROVIDERS_STORAGE_KEY)
  const [searchCollapsed, setSearchCollapsed] = useState(NO_COLLAPSED_PROVIDERS)
  const listId = useId()
  const [effortDraft, setEffortDraft] = useState<{ model: ModelInfo; level: string } | null>(null)
  const [recency, setRecency] = useState(readModelRecency)
  // Keep errors as data: switching language must not restart the load.
  const [loadError, setLoadError] = useState(false)
  const [selecting, setSelecting] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const selectionPending = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const ref = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const pending = binding.pendingModel
  const selectedProvider = pending?.provider ?? binding.model?.provider ?? (binding.useDefaults ? settings.defaultProvider : undefined)
  const selectedId = pending?.modelId ?? binding.model?.id ?? (binding.useDefaults ? settings.defaultModel : undefined)
  const currentModel = models.find((model) => model.id === selectedId && model.provider === selectedProvider)
    ?? (binding.model?.id === selectedId && binding.model?.provider === selectedProvider ? binding.model : null)
  const fallbackLabel = pending?.name ?? currentModel?.name
    ?? (selectedId ? selectedProvider ? `${selectedProvider}/${selectedId}` : selectedId : t('models.selector.selectModel'))
  const currentEffort = binding.pendingThinkingLevel ?? binding.thinkingLevel ?? (binding.useDefaults ? settings.defaultThinkingLevel : null) ?? 'medium'

  const close = useCallback((): void => {
    setIsOpen(false)
    setQuery('')
    setEffortDraft(null)
    setLoadError(false)
  }, [setIsOpen])

  const open = (): void => {
    if (binding.locked || selecting) return
    if (isOpen) {
      close()
      return
    }
    setIsOpen(true)
  }

  useEffect(() => {
    if (!isOpen) return
    let cancelled = false
    setEffortDraft(null)
    setQuery('')
    setHighlightedKey(null)
    setSearchCollapsed(NO_COLLAPSED_PROVIDERS)
    setFilter('all')
    setActionError(null)
    setModels([])
    setLoading(true)
    setLoadError(false)
    void listModels().then(
      (available) => {
        if (!cancelled) setModels(available)
      },
      () => {
        if (!cancelled) setLoadError(true)
      },
    ).finally(() => {
      if (!cancelled) setLoading(false)
    })
    // Never populate a different session's picker with an old RPC result.
    return () => { cancelled = true }
  }, [isOpen, binding.scopeKey, listModels, reload])

  // The top layer escapes composer clipping. Keep the picker inside its own split,
  // even when the trigger is near the left edge or the composer is centered.
  useLayoutEffect(() => {
    const panel = panelRef.current
    const anchor = ref.current
    if (!isOpen || !panel || !anchor) return
    const column = anchor.closest('[data-split-column]')
    const position = (): void => {
      const rect = anchor.getBoundingClientRect()
      const bounds = column?.getBoundingClientRect()
      const left = Math.max(0, bounds?.left ?? 0) + PANEL_GAP
      const right = Math.min(window.innerWidth, bounds?.right ?? window.innerWidth) - PANEL_GAP
      const above = rect.top >= window.innerHeight - rect.bottom
      const room = above ? rect.top : window.innerHeight - rect.bottom
      panel.style.width = `${Math.min(PANEL_MAX_WIDTH, Math.max(0, right - left))}px`
      panel.style.left = `${Math.max(left, Math.min(right, rect.right) - PANEL_MAX_WIDTH)}px`
      panel.style.maxHeight = `${Math.min(PANEL_MAX_HEIGHT, Math.max(0, room - PANEL_EDGE_MARGIN))}px`
      panel.style.top = above ? 'auto' : `${rect.bottom + PANEL_GAP}px`
      panel.style.bottom = above ? `${window.innerHeight - rect.top + PANEL_GAP}px` : 'auto'
    }
    position()
    panel.showPopover()
    const observer = new ResizeObserver(position)
    observer.observe(column ?? document.documentElement)
    observer.observe(anchor)
    window.addEventListener('resize', position)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', position)
      if (panel.matches(':popover-open')) panel.hidePopover()
    }
  }, [isOpen])

  useEffect(() => {
    if (!isOpen) return
    const id = requestAnimationFrame(() => searchRef.current?.focus())
    return () => cancelAnimationFrame(id)
  }, [isOpen])

  useEffect(() => {
    if (!isOpen) return
    const handleClick = (e: MouseEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        close()
      }
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [isOpen, close])

  const catalog = useMemo(() => modelCatalog(models, recency), [models, recency])
  // A new search reveals every hit without changing which providers the user folded.
  const searching = filter !== 'all' || !!normalizeModelSearchText(query)
  const folds = searching ? searchCollapsed : collapsed
  const { groups, visible } = useMemo(
    () => modelGroups(catalog, query, favorites, folds, filter),
    [catalog, query, favorites, folds, filter],
  )
  // Opening the picker and confirming without navigating must not switch to
  // an unrelated provider's first model. A search still starts at its first hit.
  const highlighted = useMemo(() => {
    if (highlightedKey !== null) return Math.max(0, visible.findIndex((row) => row.key === highlightedKey))
    if (searching || !selectedId) return 0
    return Math.max(0, visible.findIndex(({ model }) => model.id === selectedId && model.provider === selectedProvider))
  }, [highlightedKey, visible, searching, selectedId, selectedProvider])
  const highlightedModel = visible[highlighted]?.model
  const contextSize = useMemo(() => highlightedModel?.contextWindow > 0
    ? highlightedModel.contextWindow.toLocaleString(i18n.language) : null, [highlightedModel, i18n.language])

  useEffect(() => {
    const list = listRef.current
    // Keep a focused disclosure in place; otherwise reveal the active row even below many folded groups.
    if (!list || list.contains(document.activeElement)) return
    if (highlighted === 0) list.scrollTop = 0
    list.querySelector<HTMLElement>(`[data-model-index="${highlighted}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [highlighted, highlightedKey, visible])

  const toggleProvider = (provider: string): void => {
    if (searching) setSearchCollapsed(toggled(searchCollapsed, provider))
    else toggleCollapsed(provider)
    if (highlightedModel?.provider === provider && !favorites.has(visible[highlighted].key)) setHighlightedKey(null)
  }

  const draftFor = (model: ModelInfo | undefined): string | undefined =>
    model && effortDraft?.model.id === model.id && effortDraft.model.provider === model.provider
      ? effortDraft.level
      : undefined
  const levels = useMemo(() => highlightedModel ? thinkingLevels(highlightedModel) : [], [highlightedModel])
  // An effort the model does not list is still the engine's level: Confirm sends none.
  const displayedEffort = draftFor(highlightedModel) ?? currentEffort
  const stepEffort = (step: -1 | 1): void => {
    if (!highlightedModel || levels.length < 2 || selecting || binding.locked) return
    setEffortDraft({ model: highlightedModel, level: stepThinkingLevel(levels, displayedEffort, step) })
    searchRef.current?.focus({ preventScroll: true })
  }
  const changeFilter = (next: ModelFilter): void => {
    setFilter(next)
    setHighlightedKey(null)
    setSearchCollapsed(NO_COLLAPSED_PROVIDERS)
    searchRef.current?.focus({ preventScroll: true })
  }

  const handleSelect = async (model: ModelInfo): Promise<void> => {
    if (binding.locked || selectionPending.current) return
    selectionPending.current = true
    setSelecting(true)
    setActionError(null)
    const effort = draftFor(model)
    try {
      await binding.select(model)
      if (!mounted.current) return
      if (effort !== undefined) await binding.selectThinking(effort)
      if (!mounted.current) return
      setRecency(recordModelUse(model))
      close()
      composer.requestFocus()
    } catch (error) {
      if (mounted.current) setActionError(error instanceof Error ? error.message : String(error))
    } finally {
      selectionPending.current = false
      if (mounted.current) setSelecting(false)
    }
  }

  const handlePickerKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (isImeComposing(e.nativeEvent)) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      close()
      composer.requestFocus()
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      searchRef.current?.focus({ preventScroll: true })
      if (!visible.length) return
      const step = e.key === 'ArrowDown' ? 1 : -1
      setHighlightedKey(visible[(highlighted + step + visible.length) % visible.length].key)
    } else if (e.target !== searchRef.current) {
      // Enter/Space on a disclosure or a star are native button actions.
      return
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
      e.preventDefault()
      e.stopPropagation()
      stepEffort(e.key === 'ArrowRight' ? 1 : -1)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (highlightedModel && !loading && !binding.locked && !selecting) void handleSelect(highlightedModel)
    }
  }

  return (
    // flex: lets the trigger shrink with its wrapper (truncating the label)
    // instead of overflowing onto the thinking selector beside it.
    <div ref={ref} className={clsx('relative flex', className)}>
      <button
        type="button"
        disabled={binding.locked || selecting}
        onClick={() => void open()}
        className={clsx(
          'flex items-center gap-1 px-2 text-[11px] transition-colors', FOCUS_RING,
          isOpen ? 'bg-surface-hover text-primary' : 'text-secondary hover:bg-surface-hover hover:text-primary',
          // min-w-0: without it the button keeps its full label width and a
          // narrow toolbar draws it over the thinking selector.
          compact ? 'h-7 min-w-0 max-w-36 rounded-l-[7px] rounded-r-none' : 'h-6 max-w-52 rounded-md',
        )}
        // The label may be truncated, so the tooltip always names the model.
        title={t('models.selector.currentModelTitle', {
          model: fallbackLabel,
          hint: modelSelectorShortcut
            ? t('models.selector.selectModelWithShortcut', {
                agent: engineLabel,
                shortcut: formatShortcut(modelSelectorShortcut, /Mac|iPhone|iPad/.test(navigator.platform) ? 'darwin' : 'linux'),
              })
            : t('models.selector.selectModelCycleHint', { agent: engineLabel }),
        })}
        aria-label={t('models.selector.selectModel')}
        aria-expanded={isOpen}
      >
        {selectedProvider ? <ProviderMark provider={selectedProvider} /> : <Cpu size={12} className="shrink-0" />}
        <span className="min-w-0 truncate">{fallbackLabel}</span>
        <ChevronUp
          size={10}
          className={clsx('shrink-0 transition-transform', isOpen && 'rotate-180')}
        />
      </button>

      {isOpen && (
        <div
          ref={panelRef}
          popover="manual"
          role="dialog"
          aria-label={t('models.selector.selectModel')}
          onKeyDown={handlePickerKeyDown}
          className="fixed inset-auto m-0 flex flex-col overflow-hidden rounded-xl border border-border-strong bg-surface p-0 text-primary shadow-xl shadow-black/40 animate-fade-in motion-reduce:animate-none!"
        >
          {selectedId && (
            <div
              className="flex items-center gap-2 bg-card px-3 py-2 text-xs"
              title={selectedProvider ? `${selectedProvider}/${selectedId}` : selectedId}
            >
              <Check size={14} aria-hidden="true" className="shrink-0 text-primary" />
              <span className="text-secondary">{t('models.selector.current')}</span>
              <span className="min-w-0 flex-1 truncate font-medium text-primary">
                {pending?.name ?? currentModel?.name ?? selectedId}
              </span>
              <span className="max-w-[40%] truncate text-secondary">{selectedProvider}</span>
            </div>
          )}

          <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2 focus-within:border-accent">
            <Search size={15} aria-hidden="true" className="shrink-0 text-secondary" />
            <input
              ref={searchRef}
              type="text"
              aria-controls={listId}
              aria-label={t('models.selector.searchPlaceholder')}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value)
                setHighlightedKey(null)
                setSearchCollapsed(NO_COLLAPSED_PROVIDERS)
              }}
              placeholder={t('models.selector.searchPlaceholder')}
              className="h-6 min-w-0 flex-1 rounded-sm bg-transparent text-sm text-primary placeholder:text-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
            />
            {query && (
              <button type="button" aria-label={t('models.selector.clearSearch')} className={clsx('rounded p-1 text-muted hover:bg-surface-hover hover:text-primary', FOCUS_RING)}
                onClick={() => { setQuery(''); changeFilter(filter) }}>
                <X size={15} aria-hidden />
              </button>
            )}
          </div>
          <div className="flex min-h-0">
            {(catalog.providers.length > 1 || favorites.size > 0 || filter === 'pinned') && (
              <div className="flex w-11 shrink-0 flex-col items-center gap-1 overflow-y-auto overscroll-contain border-r border-border bg-card py-1.5">
                <button type="button" title={t('models.selector.allProviders')} aria-label={t('models.selector.allProviders')}
                  aria-pressed={filter === 'all'} onClick={() => changeFilter('all')} className={RAIL_BUTTON}>
                  <LayoutGrid size={16} aria-hidden />
                </button>
                {(favorites.size > 0 || filter === 'pinned') && (
                  <button type="button" title={t('sessions.pinnedBadge')} aria-label={t('sessions.pinnedBadge')}
                    aria-pressed={filter === 'pinned'} onClick={() => changeFilter('pinned')} className={RAIL_BUTTON}>
                    <Star size={16} fill="currentColor" aria-hidden />
                  </button>
                )}
                {catalog.providers.map((provider) => (
                  <button key={provider} type="button" title={provider} aria-label={provider}
                    aria-pressed={typeof filter === 'object' && filter.provider === provider}
                    onClick={() => changeFilter({ provider })} className={RAIL_BUTTON}>
                    <ProviderMark provider={provider} />
                  </button>
                ))}
              </div>
            )}
          <div id={listId} ref={listRef} className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain p-1">
            {actionError && (
              <div role="alert" className="px-3 py-2 text-xs text-error">{t('store.messages.error', { detail: actionError })}</div>
            )}
            {loading && (
              <div role="status" className="flex items-center gap-2 px-3 py-2 text-xs text-secondary">
                <Loader2 size={12} className="motion-safe:animate-spin" />
                {t('common.loading')}
              </div>
            )}
            {loadError && (
              <div role="alert" className="flex items-center justify-between gap-2 px-3 py-2 text-xs text-error">
                {t('models.selector.loadFailed')}
                <button type="button" className={clsx('rounded px-2 py-1 text-accent hover:bg-surface-hover', FOCUS_RING)} onClick={() => setReload((value) => value + 1)}>{t('common.retry')}</button>
              </div>
            )}
            {!loading && !loadError && groups.length === 0 && (
              <div role="status" className="px-3 py-2 text-xs text-secondary">{t('models.selector.noModelsMatch')}</div>
            )}
            {groups.map(({ provider, options, expanded, start }) => (
              <div key={provider === null ? 'favorites' : `provider:${provider}`} className="not-first:mt-1">
                {provider === null ? (
                  <div className="flex items-center gap-2 px-2 py-1.5 text-xs font-semibold text-primary">
                    <Star size={16} aria-hidden="true" fill="currentColor" />
                    <span>{t('sessions.pinnedBadge')}</span>
                    <span className="text-secondary tabular-nums">{options.length}</span>
                  </div>
                ) : (
                  <button
                    type="button"
                    aria-expanded={expanded}
                    aria-label={provider}
                    title={provider}
                    onClick={() => toggleProvider(provider)}
                    className={clsx(
                      'flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-start text-xs text-primary hover:bg-surface-hover',
                      FOCUS_RING,
                    )}
                  >
                    <ProviderMark provider={provider} />
                    <span className="min-w-0 flex-1 truncate font-semibold">{provider}</span>
                    <span className="text-secondary tabular-nums">{options.length}</span>
                    <ChevronRight size={14} aria-hidden="true" className={clsx(expanded && 'rotate-90')} />
                  </button>
                )}
                {expanded && options.map(({ model, key, showId }, offset) => {
                  const index = start + offset
                  const selected = selectedId === model.id && selectedProvider === model.provider
                  const favorite = provider === null
                  const favoriteAction = favorite ? unpinLabel : pinLabel
                  const name = showId ? `${model.name} · ${model.id}` : model.name
                  const label = `${model.provider} · ${name}`
                  return (
                    <div
                      key={key}
                      onFocus={() => setHighlightedKey(key)}
                      className={clsx(
                        'flex items-center rounded-lg pe-0.5',
                        index === highlighted ? 'bg-accent-bg' : selected ? 'bg-card' : 'hover:bg-surface-hover',
                      )}
                    >
                      <button
                        type="button"
                        data-model-index={index}
                        title={`${model.provider}/${model.id}`}
                        aria-label={label}
                        aria-pressed={selected}
                        onClick={() => void handleSelect(model)}
                        disabled={loading || selecting || binding.locked}
                        className={clsx(
                          'flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-start text-sm text-primary',
                          FOCUS_RING,
                        )}
                      >
                        {favorite && <ProviderMark provider={model.provider} />}
                        <span className="min-w-0 flex-1">
                          <span className="flex items-baseline gap-2">
                            <span className="min-w-0 flex-1 truncate">{model.name}</span>
                            {favorite && <span className="max-w-[45%] truncate text-xs text-secondary">{model.provider}</span>}
                          </span>
                          {showId && <span className="block break-all font-mono text-xs text-secondary">{model.id}</span>}
                        </span>
                        {selected && <Check size={15} aria-hidden="true" className="shrink-0" />}
                      </button>
                      <button
                        type="button"
                        aria-label={`${favoriteAction}: ${label}`}
                        title={favoriteAction}
                        aria-pressed={favorite}
                        onClick={() => {
                          toggleFavorite(key)
                          setHighlightedKey(key)
                          searchRef.current?.focus({ preventScroll: true })
                        }}
                        className={clsx(
                          'flex size-8 shrink-0 items-center justify-center rounded-md hover:bg-surface-hover',
                          favorite ? 'text-primary' : 'text-muted hover:text-primary', FOCUS_RING,
                        )}
                      >
                        <Star size={15} aria-hidden="true" fill={favorite ? 'currentColor' : 'none'} />
                      </button>
                      <button
                        type="button"
                        aria-label={`${t('thinking.effort')}: ${label}`}
                        aria-pressed={index === highlighted}
                        title={t('thinking.effort')}
                        className={clsx('flex size-8 shrink-0 items-center justify-center rounded-md hover:bg-surface-hover', index === highlighted ? 'text-accent-fg' : 'text-muted', FOCUS_RING)}
                        onClick={() => {
                          setHighlightedKey(key)
                          searchRef.current?.focus({ preventScroll: true })
                        }}
                      >
                        <SlidersHorizontal size={14} aria-hidden />
                      </button>
                    </div>
                  )
                })}
              </div>
            ))}
          </div>
          </div>
          {highlightedModel && (
            <div className="shrink-0 border-t border-border bg-card px-3 py-2 text-xs">
              <div className="flex items-center gap-2 text-secondary" aria-live="polite">
                <span className="min-w-0 flex-1 truncate" title={`${highlightedModel.provider}/${highlightedModel.id}`}>
                  {highlightedModel.provider} · {highlightedModel.name}
                </span>
                {highlightedModel.input?.includes('image') && <Image size={14} aria-label={t('customModels.visionLabel')} />}
                {contextSize && <span className="shrink-0 tabular-nums">{t('customModels.contextWindowLabel')} {contextSize}</span>}
              </div>
              <div className="mt-1.5 flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate">{t('thinking.effort')}</span>
                <div className="flex items-center rounded-lg border border-border bg-surface">
                  {([-1, 1] as const).map((step) => {
                    const next = stepThinkingLevel(levels, displayedEffort, step)
                    const Arrow = step === -1 ? ArrowLeft : ArrowRight
                    return (
                      <button key={step} type="button" aria-label={t('thinking.effortWithLevel', { level: next })}
                        disabled={next === displayedEffort || binding.locked || selecting}
                        className={clsx('rounded-md p-1.5 hover:bg-surface-hover disabled:opacity-40', step === 1 && 'order-last', FOCUS_RING)}
                        onClick={() => stepEffort(step)}><Arrow size={13} aria-hidden /></button>
                    )
                  })}
                  <span className="min-w-12 text-center font-medium" aria-live="polite">{displayedEffort}</span>
                </div>
                <button type="button" disabled={binding.locked || selecting} onClick={() => void handleSelect(highlightedModel)}
                  className={clsx('flex h-7 shrink-0 items-center gap-1 rounded-lg bg-accent px-2 text-white hover:bg-accent-hover disabled:opacity-50', FOCUS_RING)}>
                  {selecting ? <Loader2 size={13} className="motion-safe:animate-spin" /> : <Check size={13} aria-hidden />}
                  {t('common.confirm')}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
