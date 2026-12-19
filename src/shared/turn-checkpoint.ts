export type CheckpointChange = 'created' | 'modified' | 'deleted'

export interface CheckpointFile {
  path: string
  change: CheckpointChange
  conflict: boolean
}

export interface TurnCheckpoint {
  id: string
  timestamp: number
  files: CheckpointFile[]
  partial: boolean
  userEntryId: string | null
}

export interface CheckpointScope {
  workspaceId: string
  runtimeId: string
}

export interface CheckpointPreview {
  before: string | null
  after: string | null
}

export type CheckpointRestoreResult = 'restored' | 'conflict' | 'busy' | 'unavailable' | 'failed'

export interface CheckpointApi {
  list(scope: CheckpointScope): Promise<{ enabled: boolean; turns: TurnCheckpoint[] }>
  setEnabled(scope: CheckpointScope, enabled: boolean): Promise<void>
  preview(scope: CheckpointScope, id: string, path: string): Promise<CheckpointPreview | null>
  restore(scope: CheckpointScope, id: string, paths: string[]): Promise<CheckpointRestoreResult>
}
