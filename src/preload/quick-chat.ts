import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { QUICK_CHAT_CHANNELS, type QuickChatApi, type QuickChatUpdate } from '../shared/quick-chat'

const api: QuickChatApi = {
  getContext: () => ipcRenderer.invoke(QUICK_CHAT_CHANNELS.context),
  selectTarget: (target) => ipcRenderer.invoke(QUICK_CHAT_CHANNELS.select, target),
  createSession: (workspaceId) => ipcRenderer.invoke(QUICK_CHAT_CHANNELS.createSession, workspaceId),
  newDraft: () => ipcRenderer.invoke(QUICK_CHAT_CHANNELS.newDraft),
  pickWorkspace: (path) => ipcRenderer.invoke(QUICK_CHAT_CHANNELS.pickWorkspace, path),
  stop: (version) => ipcRenderer.invoke(QUICK_CHAT_CHANNELS.stop, version),
  getSnapshot: (version) => ipcRenderer.invoke(QUICK_CHAT_CHANNELS.snapshot, version),
  submitText: (input) => ipcRenderer.invoke(QUICK_CHAT_CHANNELS.submit, input),
  respond: (input) => ipcRenderer.invoke(QUICK_CHAT_CHANNELS.respond, input),
  listModels: (target) => ipcRenderer.invoke(QUICK_CHAT_CHANNELS.listModels, target),
  searchFiles: (input) => ipcRenderer.invoke(QUICK_CHAT_CHANNELS.searchFiles, input),
  listCommands: (target) => ipcRenderer.invoke(QUICK_CHAT_CHANNELS.listCommands, target),
  voiceStatus: () => ipcRenderer.invoke(QUICK_CHAT_CHANNELS.voiceStatus),
  voiceTranscribe: (audio) => ipcRenderer.invoke(QUICK_CHAT_CHANNELS.voiceTranscribe, audio),
  openSettings: () => ipcRenderer.invoke(QUICK_CHAT_CHANNELS.openSettings),
  setRuntimeModel: (input) => ipcRenderer.invoke(QUICK_CHAT_CHANNELS.setRuntimeModel, input),
  setRuntimeThinking: (input) => ipcRenderer.invoke(QUICK_CHAT_CHANNELS.setRuntimeThinking, input),
  setRuntimeFastMode: (input) => ipcRenderer.invoke(QUICK_CHAT_CHANNELS.setRuntimeFastMode, input),
  hide: () => ipcRenderer.invoke(QUICK_CHAT_CHANNELS.hide),
  pickAttachment: () => ipcRenderer.invoke(QUICK_CHAT_CHANNELS.pickAttachment),
  stageDroppedAttachment: (input) => ipcRenderer.invoke(QUICK_CHAT_CHANNELS.stageDroppedAttachment, input),
  settleAttachment: (id, action) => ipcRenderer.invoke(QUICK_CHAT_CHANNELS.settleAttachment, { id, action }),
  attachmentStorage: () => ipcRenderer.invoke(QUICK_CHAT_CHANNELS.attachmentStorage),
  cleanAttachmentStorage: () => ipcRenderer.invoke(QUICK_CHAT_CHANNELS.cleanAttachmentStorage),
  getPathForFile: (file) => webUtils.getPathForFile(file),
  openInMain: () => ipcRenderer.invoke(QUICK_CHAT_CHANNELS.openInMain),
  onUpdate: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, update: QuickChatUpdate): void => callback(update)
    ipcRenderer.on(QUICK_CHAT_CHANNELS.update, listener)
    return () => { ipcRenderer.removeListener(QUICK_CHAT_CHANNELS.update, listener) }
  },
  reportRendererError: (record) => ipcRenderer.invoke(QUICK_CHAT_CHANNELS.rendererError, record),
}

contextBridge.exposeInMainWorld('piQuickChat', api)
