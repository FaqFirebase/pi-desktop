import { useEffect, useRef, useState } from 'react'
import type { ExtractState } from 'zustand'
import type { AgentChange, AgentMonitor, ModelChoice } from '../../../shared/agent-monitor'
import { isRuntimeBusy } from '../../../shared/ipc-contracts'
import { isChatVisible } from '../hooks'
import { useAppStore, type ConfirmOptions } from '../store'
import { recordModelUse } from '../utils/model-recency'
import { createSingleFlight } from '../utils/single-flight'

const POLL_MS = 2000

type Store = ExtractState<typeof useAppStore>
type Change = AgentChange | { role: 'main'; model: ModelChoice }

export interface MonitorState {
  data: AgentMonitor | null
  busy: boolean
  readFailed: boolean
  refreshing: boolean
  refresh: () => void
  saving: boolean
  changeFailed: boolean
  apply: (change: Change, confirmation?: ConfirmOptions) => Promise<boolean>
}

interface MonitorSession {
  latest: AgentMonitor | null
  changing: boolean
  refresh: () => Promise<void>
}

export function activeMonitorRuntime(state: Store): string | null {
  return isChatVisible(state) && state.piEngine === 'omp' && state.piStatus === 'running'
    ? state.activeSessionRuntimeId : null
}

function chatBusy(state: Store): boolean {
  const id = state.activeSessionRuntimeId
  return state.sessionLoading || state.isStreaming || !!state.sessionState?.isCompacting ||
    isRuntimeBusy(id ? state.sessionRuntimes[id]?.activity : null) || state.subagentTasks.some((task) => task.status === 'running')
}

/** The list is keyed by runtime and session, so even its first frame never shows the previous chat's usage. */
export function useAgentMonitor(runtimeId: string | null): MonitorState {
  const session = useRef<MonitorSession | null>(null)
  const [data, setData] = useState<AgentMonitor | null>(null)
  const [readFailed, setReadFailed] = useState(false)
  const [refreshing, setRefreshing] = useState(true)
  const [saving, setSaving] = useState(false)
  const [changeFailed, setChangeFailed] = useState(false)
  const busy = useAppStore((state) => runtimeId !== null && chatBusy(state)) || !!data?.busy || !!data?.reviewing

  useEffect(() => {
    if (!runtimeId) return
    let timer: number | undefined
    let force = true
    const read = createSingleFlight(async () => {
      if (session.current !== current) return
      clearTimeout(timer)
      const refresh = force
      force = false
      const result = await window.piDesktop.subagents.monitor(runtimeId, refresh).catch(() => null)
      // A manual refresh or a completed change supersedes an in-flight poll.
      if (session.current !== current || force) return
      current.latest = result
      if (result) setData(result)
      setReadFailed(!result)
      setRefreshing(false)
      timer = window.setTimeout(() => void read(), POLL_MS)
    })
    const current: MonitorSession = {
      latest: null,
      changing: false,
      refresh: () => {
        force = true
        setRefreshing(true)
        return read()
      },
    }
    session.current = current
    // StrictMode can clean up the first mount before any IPC needs to go out.
    queueMicrotask(() => void read())
    return () => {
      session.current = null
      clearTimeout(timer)
    }
  }, [runtimeId])

  const apply = async (change: Change, confirmation?: ConfirmOptions): Promise<boolean> => {
    const current = session.current
    if (!runtimeId || !current || current.changing || busy || readFailed) return false
    current.changing = true
    setSaving(true)
    setChangeFailed(false)
    try {
      if (confirmation && !(await useAppStore.getState().requestConfirm(confirmation))) return false
      // A dialog may outlive its panel, a tab switch, or the start of a new turn.
      const state = useAppStore.getState()
      if (session.current !== current || activeMonitorRuntime(state) !== runtimeId) return false
      const latest = current.latest
      if (!latest || latest.busy || latest.reviewing || chatBusy(state) || ('enabled' in change && !latest.controlsAvailable)) {
        setChangeFailed(true)
        return false
      }
      const ok = change.role === 'main'
        ? await state.setModel(change.model.provider, change.model.id)
        : await window.piDesktop.subagents.changeRole(runtimeId, change)
      if (ok && 'model' in change && change.model) recordModelUse(change.model)
      if (session.current === current) {
        setChangeFailed(!ok)
        await current.refresh()
      }
      return ok
    } catch {
      if (session.current === current) setChangeFailed(true)
      return false
    } finally {
      current.changing = false
      if (session.current === current) setSaving(false)
    }
  }

  const refresh = (): void => {
    setChangeFailed(false)
    void session.current?.refresh()
  }
  return { data, busy, readFailed, refreshing, refresh, saving, changeFailed, apply }
}
