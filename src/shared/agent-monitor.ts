export type AuxiliaryRole = 'smol' | 'slow' | 'advisor'
export type MonitorRole = 'main' | AuxiliaryRole
export interface ModelChoice { provider: string; id: string }
export type AgentChange =
  | { role: AuxiliaryRole; model: ModelChoice | null }
  | { role: 'advisor'; enabled: boolean }

export interface AgentUsage {
  tokens: number | null
  cost: number | null
  model?: string
  lastUsed?: number
}
export interface AdvisorNote {
  text: string
  severity: string
  advisor?: string
  timestamp?: number
}
export interface AgentLedger {
  usage: Partial<Record<MonitorRole, AgentUsage>>
  advisors: Array<AgentUsage & { name: string }>
  tasks: Record<string, AgentUsage>
  notes: AdvisorNote[]
  partial: boolean
}
export interface AgentMonitor extends AgentLedger {
  models: Partial<Record<MonitorRole, ModelChoice>>
  overrides: AuxiliaryRole[]
  advisorEnabled: boolean | null
  advisorStatus: string | null
  reviewing: boolean
  controlsAvailable: boolean
  busy: boolean
}
