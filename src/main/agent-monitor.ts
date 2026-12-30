import type { AgentChange, AgentMonitor, AuxiliaryRole } from '../shared/agent-monitor'
import { isRuntimeBusy, type PiRpcEvent, type SessionRuntimeInfo } from '../shared/ipc-contracts'
import type { WorkspaceManager } from './workspace-manager'
import type { PiRpcManager } from './pi-rpc-manager'
import { createAgentLedgerReader } from './agent-ledger'
import { engineForSessionPath } from './pi-paths'
import { advisorCommand, advisorEnabled, hasAdvisorCommand, modelAvailable, pickerRoles, settledState } from './agent-advisor'
import { modelChoice, readRoleOverrides, saveRoleOverrides } from './agent-roles'
import { reselectRoleModel } from '../shared/agent-roles'
import { createBackgroundSubagentRuns } from './background-subagent-runs'
import { applyDefaultArgs, applyModelDefaults, applyPermissionModeToStartOptions } from './ipc/pi-start-options'
import { loadAppSettings } from './ipc/settings'
import { createSerialQueue } from './serial-queue'

class ProcessMonitor {
  readonly runs = createBackgroundSubagentRuns()
  readonly ledger = createAgentLedgerReader()
  readonly serial = createSerialQueue()
  models: AgentMonitor['models'] = {}
  advisorStatus: string | null = null
  enabled: boolean | null = null
  supported = false
  reviewing = false
  compacting = false
  refresh = true
  statusDue = true
  emptySession = false

  observe(event: PiRpcEvent): void {
    // OMP sends additional events outside Pi's shared discriminated union.
    const type: string = event.type
    if (type === 'subagent_lifecycle' || type === 'subagent_progress') this.runs.handleEvent(event)
    if (type === 'agent_start' || type === 'message_start') this.emptySession = false
    if (type === 'advisor_catchup_start') this.reviewing = true
    if (type === 'advisor_catchup_end' || type === 'agent_end') this.reviewing = false
    if (type === 'compaction_start') this.compacting = true
    if (type === 'compaction_end') this.compacting = false
    if (type === 'agent_end' || type === 'advisor_cost_changed' || type === 'advisor_yielded') this.statusDue = true
    if (type === 'config_update' || type === 'model_changed' || type === 'available_commands_update') this.refresh = true
    if (event.type === 'command_output' && /^advisor (?:enabled|disabled)\./i.test(event.text)) {
      this.enabled = advisorEnabled(event.text, this.enabled)
      this.advisorStatus = event.text
    }
  }

  busy(runtime: SessionRuntimeInfo): boolean {
    return isRuntimeBusy(runtime.activity) || this.compacting || this.reviewing || this.runs.runningCount() > 0
  }
}

/** Each live OMP process has its own event state and incremental accounting cursor. */
export function createAgentMonitor(workspaces: WorkspaceManager) {
  const monitors = new WeakMap<PiRpcManager, ProcessMonitor>()
  workspaces.onPiManager(manager => {
    manager.on('status-change', () => monitors.delete(manager))
    manager.on('event', (event: PiRpcEvent) => {
      let monitor = monitors.get(manager)
      if (!monitor && manager.getEngineKind() === 'omp' && manager.getStatus().status === 'running') {
        monitor = new ProcessMonitor()
        monitors.set(manager, monitor)
      }
      monitor?.observe(event)
    })
  })

  function active(runtimeId: string) {
    const runtime = workspaces.getActiveSessionRuntime()
    const pi = workspaces.getActivePiManager()
    if (!pi || !runtime || runtime.runtimeId !== runtimeId || runtime.status !== 'running' || pi.getEngineKind() !== 'omp') return null
    const monitor = monitors.get(pi) ?? new ProcessMonitor()
    monitors.set(pi, monitor)
    // Guard async catalog requests and clicks that cross a tab switch, fork or restart.
    const current = (): SessionRuntimeInfo | null => {
      const next = workspaces.getActiveSessionRuntime()
      return next?.runtimeId === runtimeId && next.sessionId === runtime.sessionId && monitors.get(pi) === monitor ? next : null
    }
    const idle = (): boolean => {
      const next = current()
      return !!next && !monitor.busy(next)
    }
    return { runtime, pi, monitor, current, idle }
  }

  async function read(runtimeId: string, refresh: boolean): Promise<AgentMonitor | null> {
    const binding = active(runtimeId)
    if (!binding) return null
    const { pi, monitor, current, idle, runtime } = binding
    return monitor.serial(async () => {
      if (!current()) return null
      if (refresh || monitor.refresh) {
        monitor.refresh = false
        monitor.statusDue = true
        const [picker, supported] = await Promise.all([
          pi.sendCommand({ type: 'get_model_picker', limit: 64 }), hasAdvisorCommand(pi),
        ])
        monitor.models = pickerRoles(picker?.data)
        monitor.supported = supported
      }
      if (monitor.statusDue && monitor.supported && idle()) {
        const state = await settledState(pi)
        if (state && idle()) {
          monitor.statusDue = false
          monitor.emptySession = state.messageCount === 0
          const primary = modelChoice(state.model)
          if (primary) monitor.models.main = primary
          const status = await advisorCommand(pi, 'status')
          if (status) {
            monitor.enabled = advisorEnabled(status, monitor.enabled)
            // A disabled advisor can still have a retained, named transcript.
            if (monitor.enabled !== false || /disabled/i.test(status)) monitor.advisorStatus = status
          }
        }
      }
      if (!current()) return null
      const path = runtime.sessionPath && engineForSessionPath(runtime.sessionPath) === 'omp' ? runtime.sessionPath : null
      const [ledger, overrides] = await Promise.all([monitor.ledger(path), readRoleOverrides(runtime.workspaceId)])
      const latest = current()
      if (!latest) return null
      // OMP assigns a path before the first turn writes its journal. A new
      // empty chat has no bill yet, not a partially lost history.
      const waitingForFirstTurn = monitor.emptySession && !Object.keys(ledger.usage).length &&
        !ledger.advisors.length && !ledger.notes.length && !Object.keys(ledger.tasks).length
      return {
        ...ledger, partial: ledger.partial && !waitingForFirstTurn,
        models: monitor.models, overrides: Object.keys(overrides) as AuxiliaryRole[],
        advisorEnabled: monitor.enabled, advisorStatus: monitor.advisorStatus,
        controlsAvailable: monitor.supported, reviewing: monitor.reviewing, busy: monitor.busy(latest),
      }
    })
  }

  async function change(runtimeId: string, change: AgentChange): Promise<boolean> {
    const binding = active(runtimeId)
    if (!binding || !binding.idle()) return false
    const { pi, monitor, idle, runtime } = binding
    return monitor.serial(async () => {
      if (!idle()) return false
      if ('enabled' in change) {
        if (!await hasAdvisorCommand(pi) || !idle() || !await settledState(pi) || !idle()) return false
        const result = await advisorCommand(pi, change.enabled ? 'on' : 'off')
        if (!result || advisorEnabled(result, null) !== change.enabled) return false
        monitor.enabled = change.enabled
        monitor.advisorStatus = result
        monitor.statusDue = change.enabled
        return true
      }
      if (change.model && !await modelAvailable(pi, change.model)) return false
      const workspace = workspaces.getActiveWorkspace()
      if (!workspace || workspace.id !== runtime.workspaceId || !idle()) return false
      const [previous, settings] = await Promise.all([readRoleOverrides(workspace.id), loadAppSettings(workspaces)])
      const next = { ...previous }
      if (change.model) next[change.role] = reselectRoleModel(change.model, previous[change.role] ?? settings.ompModelRoles[change.role])
      else delete next[change.role]
      if (previous[change.role] === next[change.role]) return idle()
      if (!idle()) return false
      const state = await settledState(pi)
      if (!state || !idle() || (!runtime.sessionPath && Number(state.messageCount) > 0)) return false
      const primary = modelChoice(state.model)
      const options = applyPermissionModeToStartOptions(applyDefaultArgs(applyModelDefaults({
        cwd: workspace.path, engine: 'omp', continueSession: false, provider: primary?.provider, model: primary?.id,
      }, settings), settings), settings)
      await saveRoleOverrides(workspace.id, next)
      let committed = false
      try {
        if (!idle()) return false
        const updated = await workspaces.restartSessionRuntime(runtimeId, options)
        committed = updated.status === 'running' && !updated.closed
        return committed
      } finally {
        if (!committed) await saveRoleOverrides(workspace.id, previous)
      }
    })
  }
  return { read, change }
}
