import type { ModelInfo } from '../../../shared/ipc-contracts'

const OPENAI_FAMILY = 'openai'
const PRIORITY_TIER = 'priority'
const DEVIN_API = 'devin-agent'
const ANTHROPIC_API = 'anthropic-messages'
const CODEX_API = 'openai-codex-responses'
const OPENROUTER_PROVIDER = 'openrouter'
const OPENAI_PROVIDERS = new Set(['openai', 'openai-codex'])
const GOOGLE_PROVIDERS = new Set(['google', 'google-vertex'])
const OPENROUTER_FAMILIES = new Set(['anthropic', 'gemini', OPENAI_FAMILY])
/** Providers OMP never treats as OpenAI, whatever their API. */
const NON_OPENAI_PROXIES = new Set(['fireworks', 'github-copilot'])
const OPENAI_APIS = new Set(['openai-completions', 'openai-responses', CODEX_API])

/**
 * Whether OMP's Fast mode (a priority service tier) can apply to the model.
 * Follows OMP's own service-tier rules, which accept /fast only for models
 * with a service-tier family. Without `identity` (another engine or an older
 * OMP) the answer is unknown, so the toggle stays.
 */
export function fastModeSupported(model: ModelInfo | null | undefined): boolean {
  if (!model?.identity) return true
  if (model.api === DEVIN_API) return Boolean(model.priorityLane)
  const family = model.identity.class
  if (model.provider === OPENROUTER_PROVIDER) return family !== undefined && OPENROUTER_FAMILIES.has(family)
  if (model.api === ANTHROPIC_API || GOOGLE_PROVIDERS.has(model.provider)) return true
  const openai = OPENAI_PROVIDERS.has(model.provider) ||
    (!NON_OPENAI_PROXIES.has(model.provider) && OPENAI_APIS.has(model.api) && family === OPENAI_FAMILY)
  if (!openai) return false
  const tiers = model.api === CODEX_API ? model.serviceTiers : undefined
  return !tiers?.length || tiers.includes(PRIORITY_TIER)
}
