import { homedir } from 'node:os'
import { join, parse, resolve } from 'node:path'
import { readdir, unlink } from 'node:fs/promises'
import {
  belongsToSession, checkpointDirectory, checkpointRecords, checkpointSession, checkpointsEnabled,
  loadCheckpoint, MAX_TURN_FILES, setCheckpointsEnabled,
} from '../../resources/checkpoint-store'
import { checkpointPathAllowed } from '../../resources/checkpoint-path'
import { isPathWithin } from '../../resources/path-within'
import { isRuntimeBusy, type Workspace } from '../shared/ipc-contracts'
import type { CheckpointApi, CheckpointScope, TurnCheckpoint } from '../shared/turn-checkpoint'
import { getGuiDataPath } from './app-data-paths'
import { checkpointConflicts, restoreCheckpoint } from './checkpoint-restore'
import type { WorkspaceManager } from './workspace-manager'

const STORAGE = 'turn-checkpoints'

/** A changed workspace path must not inherit another checkout's opt-in or backups. */
export function workspaceCheckpoints(workspace: Pick<Workspace, 'id' | 'path'>): string {
  const root = resolve(workspace.path)
  return checkpointDirectory(getGuiDataPath(STORAGE), JSON.stringify([workspace.id, root]))
}

export function checkpointRootAllowed(root: string): boolean {
  const path = resolve(root)
  return path !== parse(path).root && !isPathWithin(path, homedir()) && !isPathWithin(path, getGuiDataPath(STORAGE))
}

/** Forget snapshots even when the session being deleted no longer has a live runtime. */
export async function forgetCheckpoints(sessionPath: string): Promise<void> {
  const base = getGuiDataPath(STORAGE)
  const key = checkpointSession(sessionPath, '')
  const dirs = await readdir(base, { withFileTypes: true }).catch(() => [])
  for (const entry of dirs) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue
    const dir = join(base, entry.name)
    for (const id of await checkpointRecords(dir).catch(() => [])) {
      if (belongsToSession(id, key)) await unlink(join(dir, id)).catch(() => undefined)
    }
  }
}

type CheckpointWorkspace = Pick<WorkspaceManager, 'getActiveWorkspace' | 'getActiveSessionRuntime' | 'getSessionRuntimes'>

/** Neither the storage directory nor a replacement file's bytes come from IPC. */
export function createCheckpointApi(manager: CheckpointWorkspace): CheckpointApi {
  const restoring = new Set<string>()
  function current(scope: CheckpointScope) {
    const workspace = manager.getActiveWorkspace()
    const runtime = manager.getActiveSessionRuntime()
    if (!workspace || !runtime || workspace.id !== scope.workspaceId || runtime.workspaceId !== workspace.id ||
        runtime.runtimeId !== scope.runtimeId || !checkpointRootAllowed(workspace.path)) return null
    return {
      dir: workspaceCheckpoints(workspace), root: workspace.path,
      session: checkpointSession(runtime.sessionPath, runtime.runtimeId),
    }
  }

  return {
    async list(scope) {
      const target = current(scope)
      if (!target) return { enabled: false, turns: [] }
      const { dir, session, root } = target
      const turns: TurnCheckpoint[] = []
      for (const id of await checkpointRecords(dir)) {
        if (!belongsToSession(id, session)) continue
        const turn = await loadCheckpoint(dir, session, id).catch(() => null)
        if (!turn) continue
        const conflicts = await checkpointConflicts(root, turn.files)
        turns.push({
          id, timestamp: Number(id.slice(0, 13)), partial: turn.partial, userEntryId: turn.userEntryId,
          files: turn.files.map(file => ({
            path: file.path, conflict: conflicts.has(file.path),
            change: file.before === null ? 'created' : file.after === null ? 'deleted' : 'modified',
          })),
        })
      }
      return { enabled: await checkpointsEnabled(dir), turns }
    },
    async setEnabled(scope, enabled) {
      const target = current(scope)
      if (!target) throw new Error('No active checkpoint workspace')
      await setCheckpointsEnabled(target.dir, enabled)
    },
    async preview(scope, id, path) {
      const target = current(scope)
      if (!target || !checkpointPathAllowed(path)) return null
      const turn = await loadCheckpoint(target.dir, target.session, id).catch(() => null)
      const file = turn?.files.find(entry => entry.path === path)
      if (!file || current(scope)?.session !== target.session) return null
      return { before: file.before, after: file.after }
    },
    async restore(scope, id, paths) {
      const target = current(scope)
      if (!target || !paths.length || paths.length > MAX_TURN_FILES || new Set(paths).size !== paths.length) return 'unavailable'
      const { dir, session, root } = target
      const canWrite = (): boolean => {
        const active = current(scope)
        return active?.session === session && active.dir === dir &&
          !manager.getSessionRuntimes(scope.workspaceId).some(item => isRuntimeBusy(item.activity) || item.status === 'starting')
      }
      if (restoring.has(dir) || !canWrite()) return 'busy'
      restoring.add(dir)
      try {
        const turn = await loadCheckpoint(dir, session, id)
        if (!turn) return 'unavailable'
        const files = turn.files.filter(file => paths.includes(file.path))
        if (files.length !== paths.length) return 'unavailable'
        return await restoreCheckpoint(root, files, canWrite)
      } catch { return 'failed' }
      finally { restoring.delete(dir) }
    },
  }
}
