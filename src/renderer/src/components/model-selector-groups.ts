import type { ModelInfo } from '../../../shared/ipc-contracts'
import type { ModelRecency } from '../utils/model-recency'
import { filterModels, normalizeModelSearchText, sortModelsByRecency } from '../utils/model-search'

interface ModelOption {
  model: ModelInfo
  key: string
  showId: boolean
}

export type ModelFilter = 'all' | 'pinned' | { provider: string }

interface ModelCatalog {
  providers: string[]
  ordered: ModelInfo[]
  options: Map<ModelInfo, ModelOption>
}

interface ModelGroup {
  /** The pinned section is not a provider, including one literally named "favorites". */
  provider: string | null
  options: ModelOption[]
  expanded: boolean
  start: number
}

/** Resolve ambiguous names against the whole catalog, even when a search hides one variant. */
export function modelCatalog(models: ModelInfo[], recency: ModelRecency): ModelCatalog {
  const options = new Map<ModelInfo, ModelOption>()
  const names = new Map<string, ModelOption>()
  for (const model of models) {
    const name = normalizeModelSearchText(model.name)
    const nameKey = JSON.stringify([model.provider, name])
    const other = names.get(nameKey)
    const option = {
      model,
      // Custom providers and model IDs can both contain slashes.
      key: JSON.stringify([model.provider, model.id]),
      showId: model.name !== model.id && (!!other || name !== normalizeModelSearchText(model.id)),
    }
    if (other && other.model.name !== other.model.id) other.showId = true
    names.set(nameKey, option)
    options.set(model, option)
  }
  const ordered = sortModelsByRecency(models, recency)
  const providers = new Set<string>()
  for (const model of ordered) providers.add(model.provider)
  return { ordered, providers: [...providers], options }
}

/** Render and navigate the same rows. A favorite moves to the top instead of appearing twice. */
export function modelGroups(
  catalog: ModelCatalog, query: string,
  favorites: ReadonlySet<string>, collapsed: ReadonlySet<string>,
  filter: ModelFilter,
): { groups: ModelGroup[]; visible: ModelOption[] } {
  const sections = new Map<string | null, ModelOption[]>([[null, []]])
  for (const model of filterModels(catalog.ordered, query)) {
    if (typeof filter === 'object' && model.provider !== filter.provider) continue
    const option = catalog.options.get(model)!
    const provider = favorites.has(option.key) ? null : model.provider
    if (filter === 'pinned' && provider !== null) continue
    const section = sections.get(provider)
    if (section) section.push(option)
    else sections.set(provider, [option])
  }
  const groups: ModelGroup[] = []
  const visible: ModelOption[] = []
  for (const [provider, options] of sections) {
    if (!options.length) continue
    const expanded = provider === null || !collapsed.has(provider)
    groups.push({ provider, options, expanded, start: visible.length })
    if (expanded) visible.push(...options)
  }
  return { groups, visible }
}
