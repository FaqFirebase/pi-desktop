import type { AgentMonitor, ModelChoice } from '../shared/agent-monitor'
import type { PiResponseEvent } from '../shared/ipc-contracts'
import { modelChoice } from './agent-roles'

export interface MonitorRpc {
  sendCommand(command: Record<string, unknown>): Promise<PiResponseEvent | null>
}

type AdvisorAction = 'status' | 'on' | 'off'
const capturing = new WeakMap<MonitorRpc, string[]>()

/** Built-ins send command_output before their correlated response, without a request id.
 * Only consume the Advisor's own output and only during an internal command. */
export function captureAdvisorOutput(rpc: MonitorRpc, text: string): boolean {
  const lines = capturing.get(rpc)
  if (!lines || !/^advisors?\b/i.test(text.trimStart())) return false
  if (lines.length < 16) lines.push(text.slice(0, 2048))
  return true
}

export async function hasAdvisorCommand(rpc: MonitorRpc): Promise<boolean> {
  const response = await rpc.sendCommand({ type: 'get_available_commands' })
  const data = response?.data
  return !!response?.success && !!data && typeof data === 'object' && 'commands' in data && Array.isArray(data.commands) &&
    data.commands.some(item => item?.name === 'advisor' && item.source === 'builtin')
}

/** The caller checks the runtime is still idle and owns the built-in command before dispatch. */
export async function advisorCommand(rpc: MonitorRpc, action: AdvisorAction): Promise<string | null> {
  if (capturing.has(rpc)) return null
  const lines: string[] = []
  capturing.set(rpc, lines)
  try {
    const response = await rpc.sendCommand({ type: 'prompt', message: `/advisor ${action}` })
    const data = response?.data
    if (!response?.success || !data || typeof data !== 'object' || !('agentInvoked' in data) || data.agentInvoked !== false) return null
    return lines.join('\n').trim() || null
  } finally {
    capturing.delete(rpc)
  }
}

/** Some OMP builds still report a named roster entry as running immediately
 * after acknowledging 'Advisor disabled'. Do not undo an explicit off on that line. */
export function advisorEnabled(text: string, previous: boolean | null): boolean | null {
  if (/^advisor (?:is )?disabled\b/i.test(text)) return false
  if (/^advisor (?:is )?enabled\b/i.test(text)) return true
  if (previous === null && /^advisor .+ is running\b/im.test(text)) return true
  return previous
}

/** Roles on picker rows describe actual resolution, including fallbacks. set_model
 * with a role would switch the primary, not configure that workload. */
export function pickerRoles(data: unknown): AgentMonitor['models'] {
  const models: AgentMonitor['models'] = {}
  if (!data || typeof data !== 'object' || !('rows' in data) || !Array.isArray(data.rows)) return models
  for (const row of data.rows) {
    const choice = modelChoice(row)
    if (!choice) continue
    if (row.current === true) models.main = choice
    if (!Array.isArray(row.roles)) continue
    for (const item of row.roles) {
      const role: unknown = item?.role
      if (role === 'smol' || role === 'slow' || role === 'advisor') models[role] ??= choice
    }
  }
  return models
}

export async function modelAvailable(rpc: MonitorRpc, choice: ModelChoice): Promise<boolean> {
  const response = await rpc.sendCommand({ type: 'get_available_models' })
  const data = response?.data
  return !!response?.success && !!data && typeof data === 'object' && 'models' in data && Array.isArray(data.models) &&
    data.models.some(model => model?.provider === choice.provider && model.id === choice.id)
}

/** A yielded OMP turn may still have pending background tasks. Never restart it. */
export async function settledState(rpc: MonitorRpc): Promise<Record<string, unknown> | null> {
  const response = await rpc.sendCommand({ type: 'get_state' })
  if (!response?.success || !response.data || typeof response.data !== 'object') return null
  const state = response.data as Record<string, unknown>
  if (state.isStreaming !== false || state.isCompacting || state.isSettled !== true || state.hasPendingAsyncWork || state.queuedMessageCount) return null
  return state
}
