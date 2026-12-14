import type { AuxiliaryRole, ModelChoice } from './agent-monitor'

/** OMP workloads the desktop can assign a model to, in display order. */
export const AUXILIARY_ROLES: readonly AuxiliaryRole[] = ['smol', 'slow', 'advisor']
/** Suffixes OMP reads from a role selector (`provider/id:level`). */
export const ROLE_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

export type RoleSelectors = Partial<Record<AuxiliaryRole, string>>

const MAX_SELECTOR = 1024

/** One catalog model as OMP expects it: no separators that would split the selector. */
export function isRoleModel(model: ModelChoice): boolean {
  return !!model.provider && !!model.id && model.provider.length + model.id.length <= MAX_SELECTOR &&
    !/[\s,\0]/.test(model.provider + model.id) && !model.provider.includes('/')
}

/** A model id may itself hold ':' (`llama3:8b`); only a known level is a suffix. */
export function parseRoleSelector(selector: string): { model: ModelChoice; thinking: string | null } | null {
  const slash = selector.indexOf('/')
  if (slash <= 0) return null
  let id = selector.slice(slash + 1)
  let thinking: string | null = null
  const colon = id.lastIndexOf(':')
  if (colon >= 0 && (ROLE_THINKING_LEVELS as readonly string[]).includes(id.slice(colon + 1))) {
    thinking = id.slice(colon + 1)
    id = id.slice(0, colon)
  }
  const model = { provider: selector.slice(0, slash), id }
  return isRoleModel(model) ? { model, thinking } : null
}

export function roleSelector(model: ModelChoice, thinking: string | null): string {
  return `${model.provider}/${model.id}${thinking ? `:${thinking}` : ''}`
}

// a new model keeps the thinking level of the role's current selector
export function reselectRoleModel(model: ModelChoice, current: string | undefined): string {
  return roleSelector(model, current ? parseRoleSelector(current)?.thinking ?? null : null)
}

/** Keep only the roles a desktop build writes; a hand edit cannot reach OMP's argv malformed. */
export function normalizeRoleSelectors(value: unknown): RoleSelectors {
  const roles: RoleSelectors = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return roles
  for (const role of AUXILIARY_ROLES) {
    const selector: unknown = (value as Record<string, unknown>)[role]
    if (typeof selector === 'string' && parseRoleSelector(selector)) roles[role] = selector
  }
  return roles
}
