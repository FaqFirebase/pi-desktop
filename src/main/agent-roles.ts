import { createHash } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { AgentChange, ModelChoice } from '../shared/agent-monitor'
import { AUXILIARY_ROLES, isRoleModel, normalizeRoleSelectors, type RoleSelectors } from '../shared/agent-roles'
import { getGuiDataDir } from './app-data-paths'
import { writeJsonFileAtomic } from './atomic-file-write'
import { currentOmpProfile, ompAgentDirIn } from './omp-paths'

export type RoleOverrides = RoleSelectors

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function modelChoice(value: unknown): ModelChoice | null {
  if (!record(value)) return null
  const { provider, id } = value
  if (typeof provider !== 'string' || typeof id !== 'string' || !provider || !id || provider.length + id.length > 1024) return null
  return { provider, id }
}

export function parseAgentChange(value: unknown): AgentChange | null {
  if (!record(value)) return null
  const role = AUXILIARY_ROLES.find(key => key === value.role)
  if (!role) return null
  if ('enabled' in value) {
    return role === 'advisor' && typeof value.enabled === 'boolean' && !('model' in value)
      ? { role, enabled: value.enabled } : null
  }
  if (value.model === null) return { role, model: null }
  const model = modelChoice(value.model)
  if (!model || !isRoleModel(model)) return null
  return { role, model }
}

/** The Settings choice for every project; a project's own choice wins over it. */
let roleDefaults: RoleSelectors = {}

export function setRoleDefaults(roles: unknown): void {
  roleDefaults = normalizeRoleSelectors(roles)
}

function workspaceHash(workspaceId: string): string {
  return createHash('sha256').update(workspaceId).digest('hex')
}

/** Desktop-owned files. Never write into the checkout or the CLI's config.yml. */
function roleFile(workspaceId: string): string {
  return join(getGuiDataDir(), 'agent-roles', `${workspaceHash(workspaceId)}.yml`)
}

function launchFile(workspaceId: string): string {
  return join(getGuiDataDir(), 'agent-roles', 'launch', `${workspaceHash(workspaceId)}.yml`)
}

/** One merged overlay, so the result does not depend on how OMP layers repeated --config flags. */
export async function roleArgs(workspaceId: string, args: string[] | undefined): Promise<string[] | undefined> {
  const modelRoles = { ...roleDefaults, ...await readRoleOverrides(workspaceId) }
  if (!Object.keys(modelRoles).length) return args
  const file = launchFile(workspaceId)
  await writeJsonFileAtomic(file, { modelRoles })
  const next = [...(args ?? [])]
  const end = next.indexOf('--')
  next.splice(end === -1 ? next.length : end, 0, '--config', file)
  return next
}

// a missing or damaged project file reads as no project choice; the Settings choice still applies
export async function readRoleOverrides(workspaceId: string): Promise<RoleOverrides> {
  let data: unknown
  try {
    data = JSON.parse(await readFile(roleFile(workspaceId), 'utf8'))
  } catch {
    return {}
  }
  return record(data) ? normalizeRoleSelectors(data.modelRoles) : {}
}

export async function saveRoleOverrides(workspaceId: string, modelRoles: RoleOverrides): Promise<void> {
  const file = roleFile(workspaceId)
  if (!Object.keys(modelRoles).length) await rm(file, { force: true })
  else await writeJsonFileAtomic(file, { modelRoles })
}

// a closed project leaves no role files behind
export async function removeRoleFiles(workspaceId: string): Promise<void> {
  await Promise.all([roleFile(workspaceId), launchFile(workspaceId)].map(file => rm(file, { force: true })))
}

const MAX_SHOWN_SELECTOR = 300

/** What OMP's own config.yml assigns, shown next to "OMP default". Read only. */
export async function readOmpRoleDefaults(home: string = homedir()): Promise<RoleSelectors> {
  const roles: RoleSelectors = {}
  let data: unknown
  try {
    data = parseYaml(await readFile(join(ompAgentDirIn(home, currentOmpProfile()), 'config.yml'), 'utf8'))
  } catch {
    return roles
  }
  const modelRoles = record(data) ? data.modelRoles : null
  if (!record(modelRoles)) return roles
  for (const role of AUXILIARY_ROLES) {
    const selector = modelRoles[role]
    if (typeof selector === 'string' && selector.trim()) roles[role] = selector.trim().slice(0, MAX_SHOWN_SELECTOR)
  }
  return roles
}
