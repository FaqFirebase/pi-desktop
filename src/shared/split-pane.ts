import type { QUICK_CHAT_CHANNELS, QuickChatUpdate } from './quick-chat'

/**
 * Split panes: extra chat columns beside the main chat, each bound to one
 * session runtime. Each slot runs the same bound-chat protocol as Quick Chat
 * on channels of its own, so one pane can never act on another's session.
 */
export const SPLIT_PANE_SLOTS = [1, 2, 3] as const
export type SplitPaneSlot = (typeof SPLIT_PANE_SLOTS)[number]

/** Main -> main window: one pane's update. An `event:` name, so SSH windows relay it. */
export const SPLIT_PANE_UPDATE = 'event:split-pane'
export interface SplitPaneUpdate {
  slot: SplitPaneSlot
  update: QuickChatUpdate
}

export type BoundChatChannel = Exclude<keyof typeof QUICK_CHAT_CHANNELS, 'update' | 'rendererError'>
export type BoundChatChannels = Record<BoundChatChannel, string>

// A record, so a channel added to Quick Chat fails to compile until panes name it too.
const CHANNEL_NAMES: Record<BoundChatChannel, true> = {
  context: true, select: true, snapshot: true, submit: true, respond: true, hide: true,
  openInMain: true, createSession: true, newDraft: true, pickWorkspace: true, stop: true,
  listModels: true, setRuntimeModel: true, setRuntimeThinking: true, setRuntimeFastMode: true, searchFiles: true,
  listCommands: true, voiceStatus: true, voiceTranscribe: true, openSettings: true, pickAttachment: true,
  stageDroppedAttachment: true, settleAttachment: true, attachmentStorage: true, cleanAttachmentStorage: true,
}

export function splitPaneChannels(slot: SplitPaneSlot): BoundChatChannels {
  return Object.fromEntries(Object.keys(CHANNEL_NAMES).map((name) => [name, `split-pane:${slot}:${name}`])) as BoundChatChannels
}

/** Every pane call channel, for the SSH relay's allow list. */
export const SPLIT_PANE_CALL_CHANNELS: readonly string[] = SPLIT_PANE_SLOTS.flatMap((slot) => Object.values(splitPaneChannels(slot)))
