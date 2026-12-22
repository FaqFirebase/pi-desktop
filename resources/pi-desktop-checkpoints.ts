import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { resolve } from 'node:path'
import { isNextStepsDeviceWrite } from './next-steps'
import { expandAgentPath, toolCallPaths } from './repo-set-map'
import { readCheckpointFile, relativeCheckpointPath, type CheckpointImage } from './checkpoint-path'
import {
  CHECKPOINT_DIR_ENV, CHECKPOINT_ROOT_ENV, CHECKPOINT_RUNTIME_ENV, MAX_TURN_BYTES, MAX_TURN_FILES,
  checkpointSession, checkpointsEnabled, storeCheckpoint, type StoredFile,
} from './checkpoint-store'

const WRITE_TOOLS = ['edit', 'write', 'ast_edit']
const UNTRACKED_TOOLS = ['bash', 'shell', 'exec', 'eval', 'task', 'apply_patch', 'lsp']

interface PendingFile {
  path: string
  before: CheckpointImage
  after?: CheckpointImage
  owner?: string
}

/** Tool boundaries, not filesystem watchers: never absorb a later edit into a turn. */
class Capture {
  private readonly tracked = new Map<string, PendingFile>()
  private readonly excluded = new Set<string>()
  private bytes = 0
  private partial = false
  userEntryId: string | null = null

  constructor(private readonly root: string) {}

  private exclude(key: string): void {
    this.partial = true
    this.tracked.delete(key)
    this.excluded.add(key)
  }

  private async read(path: string): Promise<CheckpointImage> {
    const image = await readCheckpointFile(this.root, path)
    this.bytes += Buffer.byteLength(image.text ?? '')
    if (this.bytes > MAX_TURN_BYTES) throw new Error('Checkpoint budget reached')
    return image
  }

  async before(tool: string, input: unknown, callId: string): Promise<void> {
    if (UNTRACKED_TOOLS.includes(tool)) this.partial = true
    if (!WRITE_TOOLS.includes(tool) || isNextStepsDeviceWrite(tool, input)) return
    const paths = toolCallPaths(tool, input)
    if (!callId || !paths?.length) { this.partial = true; return }
    const visited = new Set<string>()
    for (const raw of paths) {
      const expanded = expandAgentPath(raw)
      const path = expanded && relativeCheckpointPath(this.root, resolve(process.cwd(), expanded))
      if (!path || (tool === 'ast_edit' && /[[\]{}]/.test(path))) { this.partial = true; continue }
      const key = process.platform === 'win32' ? path.toLowerCase() : path
      if (visited.has(key) || this.excluded.has(key)) continue
      visited.add(key)
      const file = this.tracked.get(key)
      if (file?.owner || (!file && this.tracked.size >= MAX_TURN_FILES) || this.bytes >= MAX_TURN_BYTES) {
        this.exclude(key)
        continue
      }
      // Reserve synchronously. Two overlapping writes to the same path have no safe ordering.
      const tracked: PendingFile = file ?? { path, before: { text: null, mode: null } }
      tracked.owner = callId
      this.tracked.set(key, tracked)
      try {
        const current = await readCheckpointFile(this.root, path)
        if (file) {
          if (file.after?.text !== current.text || file.after.mode !== current.mode) this.exclude(key)
        } else {
          this.bytes += Buffer.byteLength(current.text ?? '')
          if (this.bytes > MAX_TURN_BYTES) this.exclude(key)
          else tracked.before = current
        }
      } catch { this.exclude(key) }
    }
  }

  async after(callId: string, failed: boolean): Promise<void> {
    if (!callId) return
    for (const [key, file] of this.tracked) {
      if (file.owner !== callId) continue
      if (failed) { this.exclude(key); continue }
      try {
        file.after = await this.read(file.path)
        file.owner = undefined
      } catch { this.exclude(key) }
    }
  }

  async finish(dir: string, session: string): Promise<void> {
    const files: StoredFile[] = []
    for (const { path, before, after, owner } of this.tracked.values()) {
      if (!after || owner) { this.partial = true; continue }
      if (before.text === after.text && before.mode === after.mode) continue
      files.push({ path, before: before.text, beforeMode: before.mode, after: after.text, afterMode: after.mode })
    }
    if (files.length || this.partial) await storeCheckpoint(dir, session, { files, partial: this.partial, userEntryId: this.userEntryId })
  }
}

/** Both engines load this resource. A failed snapshot must never block or retry a tool. */
export default function turnCheckpoints(pi: ExtensionAPI): void {
  const dir = process.env[CHECKPOINT_DIR_ENV]
  const root = process.env[CHECKPOINT_ROOT_ENV]
  const runtime = process.env[CHECKPOINT_RUNTIME_ENV]
  if (!dir || !root || !runtime) return
  let turn: Capture | undefined
  pi.on('before_agent_start', async () => {
    turn = await checkpointsEnabled(dir).catch(() => false) ? new Capture(root) : undefined
  })
  pi.on('tool_call', async (event, ctx) => {
    if (!turn) return
    if (!turn.userEntryId) {
      const entry = ctx.sessionManager.getBranch?.().findLast(item => item.type === 'message' && item.message.role === 'user')
      if (entry?.id) turn.userEntryId = entry.id
    }
    await turn.before(event.toolName, event.input, event.toolCallId)
  })
  pi.on('tool_result', async (event) => {
    await turn?.after(event.toolCallId, event.isError)
  })
  pi.on('agent_end', async (_, ctx) => {
    const finished = turn
    turn = undefined
    if (!finished) return
    const session = checkpointSession(ctx.sessionManager.getSessionFile?.(), runtime)
    await finished.finish(dir, session).catch(() => console.error('Pi Desktop: could not save turn checkpoint'))
  })
}
