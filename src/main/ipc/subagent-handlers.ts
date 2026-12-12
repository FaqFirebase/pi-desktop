import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { homedir } from 'node:os'
import { IPC_CHANNELS, type ModelInfo } from '../../shared/ipc-contracts'
import { parseTranscriptRef, type SubagentListResult, type SubagentTranscriptResult } from '../../shared/subagent-task'
import { activeManagerForRuntime, fetchSubagentTranscript, listSubagents } from '../subagent-transcripts'
import { assertTrustedSender, isObject, isString } from './validation'
import type { IpcContext } from './context'
import { createAgentMonitor } from '../agent-monitor'
import { parseAgentChange, readOmpRoleDefaults } from '../agent-roles'
import { queryModelCatalog } from './model-catalog-query'

export function registerSubagentHandlers(ctx: IpcContext): void {
  const monitor = createAgentMonitor(ctx.workspaceManager)
  ipcMain.handle(IPC_CHANNELS.AGENT_MONITOR_READ, async (event, runtimeId: unknown, refresh: unknown) => {
    ctx.assertMainSender(event)
    if (!isString(runtimeId) || typeof refresh !== 'boolean') throw new Error('Invalid agent monitor request')
    return monitor.read(runtimeId, refresh)
  })
  ipcMain.handle(IPC_CHANNELS.AGENT_MONITOR_CHANGE, async (event, runtimeId: unknown, value: unknown) => {
    ctx.assertMainSender(event)
    const change = parseAgentChange(value)
    if (!isString(runtimeId) || !change) throw new Error('Invalid agent role change')
    return monitor.change(runtimeId, change)
  })
  ipcMain.handle(IPC_CHANNELS.AGENT_ROLE_DEFAULTS, async (event) => {
    ctx.assertMainSender(event)
    return readOmpRoleDefaults()
  })
  // Settings may have no chat or project open: answer from a running OMP
  // chat when there is one, else from a one-off read-only catalog process.
  ipcMain.handle(IPC_CHANNELS.AGENT_ROLE_MODELS, async (event): Promise<ModelInfo[]> => {
    ctx.assertMainSender(event)
    const wm = ctx.workspaceManager
    const pi = wm.getActivePiManager()
    if (pi?.getEngineKind() === 'omp' && pi.getStatus().status === 'running') {
      const data = (await pi.sendCommand({ type: 'get_available_models' }))?.data
      if (isObject(data) && Array.isArray(data.models)) return data.models as ModelInfo[]
    }
    return queryModelCatalog(wm, { cwd: wm.getActiveWorkspace()?.path ?? homedir(), engine: 'omp' })
  })

  ipcMain.handle(IPC_CHANNELS.SUBAGENT_LIST, async (event: IpcMainInvokeEvent, runtimeId: unknown): Promise<SubagentListResult> => {
    assertTrustedSender(event)
    if (!isString(runtimeId)) throw new Error('runtimeId must be a string')
    const pi = activeManagerForRuntime(ctx.workspaceManager, runtimeId)
    return pi ? listSubagents(pi) : { supported: false, tasks: [] }
  })

  ipcMain.handle(
    IPC_CHANNELS.SUBAGENT_GET_TRANSCRIPT,
    async (event: IpcMainInvokeEvent, runtimeId: unknown, ref: unknown, cursor: unknown): Promise<SubagentTranscriptResult> => {
      assertTrustedSender(event)
      const parsed = parseTranscriptRef(ref)
      if (!isString(runtimeId) || !parsed || typeof cursor !== 'number' || !Number.isInteger(cursor) || cursor < 0) {
        throw new Error('A runtime id, a transcript ref and a non-negative integer cursor are required')
      }
      const pi = activeManagerForRuntime(ctx.workspaceManager, runtimeId)
      return pi ? fetchSubagentTranscript(pi, parsed, cursor) : { kind: 'error', code: 'unavailable' }
    }
  )
}
