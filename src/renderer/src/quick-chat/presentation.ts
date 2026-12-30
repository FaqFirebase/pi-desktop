import { t as defaultT } from '../../../shared/i18n'
import { matchesShortcut, type KeyboardShortcuts, type ShortcutAction, type ShortcutKeyEvent } from '../../../shared/keyboard-shortcuts'
import type { QuickChatBinding, QuickChatContext, QuickChatTarget } from '../../../shared/quick-chat'
import type { DisplayMessage } from '../message-parsing'

/** A live tool is shown by StreamingBubble until it settles into the transcript. */
export function transcriptMessages(messages: DisplayMessage[], liveTools: ReadonlyMap<string, unknown>): DisplayMessage[] {
  if (!liveTools.size) return messages
  return messages.flatMap((message) => {
    if (message.role === 'toolResult' && message.toolCallId && liveTools.has(message.toolCallId)) return []
    if (message.role !== 'assistant' || !message.toolCalls?.some((call) => liveTools.has(call.id))) return [message]
    const toolCalls = message.toolCalls.filter((call) => !liveTools.has(call.id))
    if (!toolCalls.length && !message.content && !message.thinking && !message.stopped) return []
    return [{ ...message, toolCalls: toolCalls.length ? toolCalls : undefined }]
  })
}

export type TargetStatus = 'working' | 'needs-approval' | 'completed' | 'failed' | 'starting' | 'stopped' | 'ready' | 'saved'
export interface TargetOption {
  key: string
  target: QuickChatTarget
  title: string
  workspace: string
  path: string
  status: TargetStatus
  updatedAt: number
}
function sameDirectory(a: string, b: string): boolean {
  const normalize = (value: string): string => value.replace(/\\/g, '/').replace(/\/+$/, '')
  const left = normalize(a)
  const right = normalize(b)
  return /^[a-z]:/i.test(left) ? left.toLowerCase() === right.toLowerCase() : left === right
}
type Runtime = QuickChatContext['runtimes'][number]
function processStatus(runtime: Runtime): TargetStatus {
  if (runtime.status === 'error') return 'failed'
  return runtime.status === 'starting' ? 'starting' : runtime.status === 'stopped' ? 'stopped' : 'ready'
}
function runtimeStatus(runtime: Runtime): TargetStatus {
  return runtime.status !== 'error' && runtime.activity ? runtime.activity : processStatus(runtime)
}
/** The bound session's status line: the popup's own turn state wins over the process state. */
export function boundStatus(input: { request: boolean; busy: boolean; runtime: Runtime | undefined }): TargetStatus {
  if (input.request) return 'needs-approval'
  if (input.busy) return 'working'
  return input.runtime ? processStatus(input.runtime) : 'ready'
}
export function targetStatusLabel(status: TargetStatus, t = defaultT): string {
  switch (status) {
    case 'working': return t('quickChat.working')
    case 'needs-approval': return t('quickChat.needsApproval')
    case 'completed': return t('quickChat.completed')
    case 'failed': return t('quickChat.failed')
    case 'starting': return t('quickChat.starting')
    case 'stopped': return t('quickChat.stopped')
    case 'ready': return t('quickChat.ready')
    case 'saved': return t('quickChat.savedSession')
  }
}
export function targetOptions(context: QuickChatContext, t = defaultT): TargetOption[] {
  const options: TargetOption[] = []
  const livePaths = new Set<string>()
  for (const runtime of context.runtimes) {
    if (runtime.closed) continue
    const workspace = context.workspaces.find((item) => item.id === runtime.workspaceId)
    if (!workspace) continue
    const session = context.sessions.find((item) => item.path === runtime.sessionPath)
    if (runtime.sessionPath) livePaths.add(runtime.sessionPath)
    options.push({
      key: `runtime:${runtime.runtimeId}`, target: { runtimeId: runtime.runtimeId },
      title: session?.name || session?.preview || t('quickChat.untitledSession'),
      workspace: workspace.name, path: workspace.path,
      status: runtimeStatus(runtime), updatedAt: context.runtimeUpdatedAt[runtime.runtimeId] ?? session?.lastModified ?? 0,
    })
  }
  for (const session of context.sessions) {
    if (livePaths.has(session.path)) continue
    // A saved session belongs to its own cwd, never whichever workspace main selected.
    const workspace = context.workspaces.find((item) => sameDirectory(item.path, session.projectPath))
    if (!workspace) continue
    options.push({
      key: `saved:${workspace.id}:${session.path}`, target: { workspaceId: workspace.id, sessionPath: session.path },
      title: session.name || session.preview || t('quickChat.untitledSession'),
      workspace: workspace.name, path: session.projectPath, status: 'saved', updatedAt: session.lastModified,
    })
  }
  return options.sort((a, b) => b.updatedAt - a.updatedAt)
}
/** A session another split pane already shows is left out, so one runtime has one pane and one approval dialog. */
export function withoutRuntimes(options: TargetOption[], runtimeIds: readonly string[]): TargetOption[] {
  return options.filter((option) => !('runtimeId' in option.target && runtimeIds.includes(option.target.runtimeId)))
}
export function selectedTarget(options: TargetOption[], binding: QuickChatBinding | null): TargetOption | undefined {
  return binding ? options.find((option) => 'runtimeId' in option.target && option.target.runtimeId === binding.runtime.runtimeId) : undefined
}

type QuickChatKeyAction = 'hide' | 'newTask' | 'models'

/** A split pane's root. Keys pressed inside it belong to that pane's session. */
export const CHAT_PANE_SELECTOR = '[data-chat-scope="pane"]'
/** App shortcuts a split pane runs for its own session (see quickChatKeyAction). */
export const PANE_SHORTCUT_ACTIONS: ReadonlySet<ShortcutAction> = new Set<ShortcutAction>(['newSession', 'modelSelector'])

/**
 * The popup command a key runs. The Quick Chat key hides the popup from inside it, as the
 * system-wide key does on desktops that deliver it; a Wayland portal without an app id never does.
 */
export function quickChatKeyAction(event: ShortcutKeyEvent, shortcuts: KeyboardShortcuts, platform: string): QuickChatKeyAction | null {
  if (matchesShortcut(event, shortcuts.quickChat, platform)) return 'hide'
  if (matchesShortcut(event, shortcuts.newSession, platform)) return 'newTask'
  if (matchesShortcut(event, shortcuts.modelSelector, platform)) return 'models'
  return null
}
