import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { resolve } from 'node:path'
import { isNextStepsDeviceWrite } from './next-steps'
import { expandAgentPath, toolCallPaths } from './repo-set-map'
import { resolveRealPath } from './path-within'
import { readCheckpointFile, relativeCheckpointPath, type CheckpointImage } from './checkpoint-path'
import {
  CHECKPOINT_DIR_ENV, CHECKPOINT_ROOT_ENV, CHECKPOINT_RUNTIME_ENV, MAX_TURN_BYTES, MAX_TURN_FILES,
  checkpointSession, checkpointsEnabled, storeCheckpoint, type StoredFile,
} from './checkpoint-store'

const PREVIEW_TOOL = 'ast_edit'
const SHELL_TOOL = 'bash'
// OMP applies a preview with this shell command, and sends no event for the edit itself
const RESOLVE_COMMAND = /^\s*resolve\s/
const SHELL_CHAINING = /[;&|`$<>\n]/
const WRITE_TOOLS = ['edit', 'write', PREVIEW_TOOL]
const UNTRACKED_TOOLS = [SHELL_TOOL, 'shell', 'exec', 'eval', 'task', 'apply_patch', 'lsp']

interface PendingFile {
  path: string
  before: CheckpointImage
  after?: CheckpointImage
  owner?: string
  /** OMP only previews an ast_edit. The files change later, when the agent resolves it. */
  staged: boolean
}

function shellCommand(input: unknown): string {
  return input && typeof input === 'object' && 'command' in input && typeof input.command === 'string' ? input.command : ''
}

function sameImage(a: CheckpointImage, b: CheckpointImage): boolean {
  return a.text === b.text && a.mode === b.mode
}

function imageBytes(image: CheckpointImage | undefined): number {
  return Buffer.byteLength(image?.text ?? '')
}

/** The workspace path as given and its real path: the agent's cwd has symlinks resolved. */
function rootSpellings(root: string): string[] {
  const real = resolveRealPath(root)
  return real === null || real === root ? [root] : [root, real]
}

/** Tool boundaries, not filesystem watchers: never absorb a later edit into a turn. */
class Capture {
  private readonly tracked = new Map<string, PendingFile>()
  private readonly excluded = new Set<string>()
  private readonly roots: string[]
  private partial = false
  userEntryId: string | null = null

  constructor(private readonly root: string) {
    this.roots = rootSpellings(root)
  }

  private exclude(key: string): void {
    this.partial = true
    this.tracked.delete(key)
    this.excluded.add(key)
  }

  // counts what the record keeps, not every read, so many edits of one file fit
  private overBudget(): boolean {
    let bytes = 0
    for (const { before, after } of this.tracked.values()) bytes += imageBytes(before) + imageBytes(after)
    return bytes > MAX_TURN_BYTES
  }

  private relativePath(raw: string): string | null {
    const expanded = expandAgentPath(raw)
    if (!expanded) return null
    const target = resolve(process.cwd(), expanded)
    for (const root of this.roots) {
      const path = relativeCheckpointPath(root, target)
      if (path) return path
    }
    return null
  }

  private async claim(key: string, path: string, callId: string, staged: boolean): Promise<void> {
    const file = this.tracked.get(key)
    if (file?.owner || (!file && this.tracked.size >= MAX_TURN_FILES)) return this.exclude(key)
    // Reserve synchronously. Two overlapping writes to the same path have no safe ordering.
    const tracked: PendingFile = file ?? { path, before: { text: null, mode: null }, staged }
    tracked.owner = callId
    tracked.staged = staged
    this.tracked.set(key, tracked)
    try {
      const current = await readCheckpointFile(this.root, path)
      if (!file) tracked.before = current
      else if (!sameImage(file.after ?? file.before, current)) this.exclude(key)
      if (this.overBudget()) this.exclude(key)
    } catch { this.exclude(key) }
  }

  async before(tool: string, input: unknown, callId: string): Promise<void> {
    const command = tool === SHELL_TOOL ? shellCommand(input) : ''
    const resolvesPreview = RESOLVE_COMMAND.test(command)
    if (UNTRACKED_TOOLS.includes(tool) && !(resolvesPreview && !SHELL_CHAINING.test(command.trim()))) this.partial = true
    if (resolvesPreview && callId) {
      const staged = [...this.tracked].filter(([, file]) => file.staged)
      for (const [key, file] of staged) await this.claim(key, file.path, callId, true)
      return
    }
    if (!WRITE_TOOLS.includes(tool) || isNextStepsDeviceWrite(tool, input)) return
    const paths = toolCallPaths(tool, input)
    if (!callId || !paths?.length) { this.partial = true; return }
    const visited = new Set<string>()
    for (const raw of paths) {
      const path = this.relativePath(raw)
      if (!path || (tool === PREVIEW_TOOL && /[[\]{}]/.test(path))) { this.partial = true; continue }
      const key = process.platform === 'win32' ? path.toLowerCase() : path
      if (visited.has(key) || this.excluded.has(key)) continue
      visited.add(key)
      await this.claim(key, path, callId, tool === PREVIEW_TOOL)
    }
  }

  async after(callId: string, failed: boolean): Promise<void> {
    if (!callId) return
    for (const [key, file] of this.tracked) {
      if (file.owner !== callId) continue
      try {
        const current = await readCheckpointFile(this.root, file.path)
        const unchanged = sameImage(file.after ?? file.before, current)
        // a failed edit that wrote nothing must not drop the file, the agent often tries again
        if (failed && !unchanged) { this.exclude(key); continue }
        file.after = current
        file.owner = undefined
        file.staged &&= unchanged
        if (this.overBudget()) this.exclude(key)
      } catch { this.exclude(key) }
    }
  }

  async finish(dir: string, session: string): Promise<void> {
    const files: StoredFile[] = []
    for (const { path, before, after, owner } of this.tracked.values()) {
      if (!after || owner) { this.partial = true; continue }
      if (sameImage(before, after)) continue
      files.push({ path, before: before.text, beforeMode: before.mode, after: after.text, afterMode: after.mode })
    }
    // a turn with nothing to restore must not push a real one out of the bounded history
    if (files.length) await storeCheckpoint(dir, session, { files, partial: this.partial, userEntryId: this.userEntryId })
  }
}

/** Both engines load this resource. A failed snapshot must never block or retry a tool. */
export default function turnCheckpoints(pi: ExtensionAPI): void {
  const dir = process.env[CHECKPOINT_DIR_ENV]
  const root = process.env[CHECKPOINT_ROOT_ENV]
  const runtime = process.env[CHECKPOINT_RUNTIME_ENV]
  if (!dir || !root || !runtime) return
  let turn: Capture | undefined
  const begin = async (): Promise<Capture | undefined> =>
    await checkpointsEnabled(dir).catch(() => false) ? new Capture(root) : undefined
  const end = async (ctx: ExtensionContext): Promise<void> => {
    const finished = turn
    turn = undefined
    if (!finished) return
    const session = checkpointSession(ctx.sessionManager.getSessionFile?.(), runtime)
    await finished.finish(dir, session).catch(() => console.error('Pi Desktop: could not save turn checkpoint'))
  }
  pi.on('before_agent_start', async (_, ctx) => {
    await end(ctx)
    turn = await begin()
  })
  // an automatic retry, compaction or OMP pause ends the run and starts it again with no new prompt
  pi.on('agent_start', async () => {
    turn ??= await begin()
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
  pi.on('agent_end', (_, ctx) => end(ctx))
}
