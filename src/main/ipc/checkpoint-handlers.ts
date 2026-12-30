import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { IPC_CHANNELS } from '../../shared/ipc-contracts'
import type { CheckpointScope } from '../../shared/turn-checkpoint'
import { MAX_TURN_FILES } from '../../../resources/checkpoint-store'
import { createCheckpointApi } from '../turn-checkpoints'
import type { IpcContext } from './context'
import { isObject, isString } from './validation'

export function registerCheckpointHandlers(ctx: IpcContext): void {
  const service = createCheckpointApi(ctx.workspaceManager)
  function scopeFor(event: IpcMainInvokeEvent, input: unknown): CheckpointScope {
    ctx.assertMainSender(event)
    if (!isObject(input) || !isString(input.workspaceId) || !isString(input.runtimeId)) throw new Error('Invalid checkpoint scope')
    return { workspaceId: input.workspaceId, runtimeId: input.runtimeId }
  }
  ipcMain.handle(IPC_CHANNELS.CHECKPOINT_LIST, (event, input: unknown) => service.list(scopeFor(event, input)))
  ipcMain.handle(IPC_CHANNELS.CHECKPOINT_ENABLE, (event, input: unknown, enabled: unknown) => {
    const scope = scopeFor(event, input)
    if (typeof enabled !== 'boolean') throw new Error('Invalid checkpoint preference')
    return service.setEnabled(scope, enabled)
  })
  ipcMain.handle(IPC_CHANNELS.CHECKPOINT_PREVIEW, (event, input: unknown, id: unknown, path: unknown) => {
    const scope = scopeFor(event, input)
    if (!isString(id) || !isString(path)) throw new Error('Invalid checkpoint preview')
    return service.preview(scope, id, path)
  })
  ipcMain.handle(IPC_CHANNELS.CHECKPOINT_RESTORE, (event, input: unknown, id: unknown, paths: unknown) => {
    const scope = scopeFor(event, input)
    if (!isString(id) || !Array.isArray(paths) || !paths.length || paths.length > MAX_TURN_FILES || !paths.every(isString)) {
      throw new Error('Invalid checkpoint selection')
    }
    return service.restore(scope, id, paths)
  })
}
