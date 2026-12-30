import { basename, join, resolve } from 'path'
import { readFile, copyFile, rm } from 'fs/promises'
import { existsSync } from 'fs'
import { homedir } from 'os'
import { PiRpcManager, getConfiguredEngineKind } from './pi-rpc-manager'
import { forceKillStoppingProcessTrees } from './process-tree-kill'
import { FileService } from './file-service'
import {
  WHOLE_WORKSPACE_CHANGE_PATH,
  promptRanWithoutAgent,
  promptRefusal,
  promptResultRefusal,
  reportsNoAgentRun,
  reportsPromptOutcome,
  BLOCKING_UI_METHODS,
  type FileChangeEvent,
  type PiExtensionUiRequest,
  type PiPromptResultEvent,
  type PiSessionInfoChangedEvent,
  type PiSessionInfoUpdateEvent,
  type AgentEngineKind,
  type PiResponseEvent,
  type LinkedRepoStatus,
  type LinkedTaskOptions,
  type LinkedTaskRepo,
  type PiStartOptions,
  type RepoSet,
  type Workspace,
  type WorkspaceRemoveResult,
  type WorkspaceTabOptions,
  type SessionRuntimeInfo,
  type PermissionMode,
  type PromptImage,
  type SessionRuntimeActivity,
  type SessionRuntimeCloseResult,
} from '../shared/ipc-contracts'
import { getGuiDataPath } from './app-data-paths'
import { checkpointRootAllowed, workspaceCheckpoints } from './turn-checkpoints'
import { CHECKPOINT_DIR_ENV, CHECKPOINT_ROOT_ENV, CHECKPOINT_RUNTIME_ENV } from '../../resources/checkpoint-store'
import { removeRoleFiles, roleArgs } from './agent-roles'
import { engineForBoundSession, isWithinSessionRoots } from './pi-paths'
import { JSONL_EXTENSION, pathsEqual, pathGroupKey } from './session-paths'
import { isPathWithin, resolveRealPath } from '../../resources/path-within'
import { appLog } from './app-log'
import { inspectSessionContent, readSessionMetadata } from './session-metadata'
import { moveToTrash, type TrashItem } from './session-trash'
import { streamJsonlRecords } from './session-jsonl'
import { claimSession, releaseSession } from './session-claims'
import {
  createGitWorktree,
  describeGitFailure,
  GitCommandError,
  inspectGitRepository,
  listGitWorktrees,
  removeGitWorktree,
  slugifyWorktreePart,
  worktreeBranchName,
  worktreeTargetPath,
} from './git-worktree'
import { extractGitHubPullRequestUrl, resolvePullRequestHeadBranch } from './git-conveyor'
import { t, tEnglish } from '../shared/i18n'
import { OMP_SUBAGENT_SUBSCRIPTION_LEVEL } from '../shared/subagent-task'
import { applyExtensionStatus } from '../shared/extension-status'
import { REPO_MAP_ENV, serializeRepoMap } from '../../resources/repo-set-map'
import { agentResourcePath } from './agent-resources'
import { workspaceTrustStore } from './workspace-trust'
import { inspectRepoFolder } from './repo-sets'
import { checkoutForLinkedTask, checkoutLinkedTask, removeLinkedTaskCheckouts } from './linked-worktrees'
import { readLinkedRepoStatuses } from './linked-task-status'
import { uniqueRepoName } from '../shared/repo-set-draft'
import { writeJsonFileAtomic, writeTextFileAtomic } from './atomic-file-write'
import { createSerialQueue } from './serial-queue'
import { sendContinue } from './continue-turn-command'

/**
 * Manages project workspaces and their independent Pi session runtimes.
 * Multiple runtimes may share one workspace directory; the workspace list is
 * persisted, while live runtime processes are intentionally in-memory.
 *
 * Persistence: workspace list stored in the Electron userData directory.
 */

const WORKSPACES_FILE = 'workspaces.json'

/**
 * Directory under the GUI data path holding every worktree this app creates.
 * It is also the only place a task may reuse a checkout from: everything
 * outside it — the user's clone above all — belongs to the user.
 */
const MANAGED_WORKTREES_DIR = 'worktrees'

/**
 * How many session runtimes may own a live Pi child process at the same time.
 * Every runtime is a full agent process, so without a bound the app leaks one
 * process per session the user ever opens, until it quits. The active session
 * plus a small recently-used set keeps tab switching instant while capping
 * memory; an evicted tab stays open and spawns a fresh process when selected
 * again, because its session lives on disk and not in the process.
 */
export const MAX_LIVE_SESSION_RUNTIMES = 6

/** Directory under the GUI data path holding one repo map file per linked task tab. */
const REPO_MAPS_DIR = 'repo-maps'
/** The agent extension that tells Pi and OMP which repositories a linked task spans. */
const REPO_SET_EXTENSION_FILE = 'pi-desktop-repo-set.ts'
const CHECKPOINT_EXTENSION_FILE = 'pi-desktop-checkpoints.ts'

interface WorkspaceState {
  workspaces: Workspace[]
  activeWorkspaceId: string | null
}

const WORKSPACE_COLORS = [
  '#3b82f6', '#ef4444', '#22c55e', '#eab308', '#a855f7',
  '#ec4899', '#06b6d4', '#f97316', '#6366f1', '#14b8a6',
]

export type PiManagerListener = (manager: PiRpcManager) => void
export type ActiveWorkspaceListener = (workspaceId: string | null) => void
export type FileChangeListener = (event: FileChangeEvent) => void
export type WorkspaceRemovedListener = (workspaceId: string) => void
export type SessionRuntimeListener = (runtime: SessionRuntimeInfo) => void

interface SessionRuntimeEntry {
  info: SessionRuntimeInfo
  manager: PiRpcManager
  /**
   * Wall clock of the last time this runtime was used (created, activated,
   * started, commanded, or changed activity). Drives least-recently-active
   * eviction; kept off SessionRuntimeInfo because the renderer never needs it.
   */
  lastActiveAt: number
  /**
   * True while every session file this runtime has ever pointed at was written
   * by the child process we spawned for it. Set when the tab is opened with no
   * session, cleared the moment a start binds it to a file that already exists
   * on disk. It is the one thing that makes a close-time delete safe — see
   * isDisposableSessionFile.
   */
  appCreated: boolean
  /** Agent runs this runtime's engine started, so a prompt can tell whether one followed it. */
  agentRunStarts: number
  /**
   * agentRunStarts when a task prompt went to an engine that reports how each
   * prompt ended (OMP); null otherwise. Its prompt_result settles the task when
   * no turn started (see promptSessionRuntime).
   */
  runlessPromptRuns: number | null
}

/** How long a resume reservation waits for its runtime to start. */
const RESUME_RESERVATION_MS = 30_000

/** The data of a get_state response, when it has one. */
function stateData(response: unknown): { sessionFile?: unknown; sessionId?: unknown } | undefined {
  return response && typeof response === 'object' && 'data' in response
    ? response.data as { sessionFile?: unknown; sessionId?: unknown }
    : undefined
}

/** The session file a get_state response reports the engine is writing. */
function reportedSessionFile(response: unknown): string | undefined {
  const sessionFile = stateData(response)?.sessionFile
  return typeof sessionFile === 'string' ? sessionFile : undefined
}

/**
 * The ONLY condition under which this app deletes a session file the user never
 * asked it to delete. Every clause has to hold:
 *
 *  - `appCreated`: the file was written by an agent this app spawned during
 *    this run, for a tab that started with no session. A file that already
 *    existed — opened from the list, forked, or resumed with --continue — is
 *    the user's conversation and is never auto-deleted, whatever it looks like
 *    on disk.
 *  - `empty`: the close-time read PROVED it header-only. `unknown` (an
 *    unreadable or partial read) is not empty and never reaches here.
 *  - inside a session store, and still present.
 *
 * Deletion is permanent when `trash` is missing, so reading as empty is on its
 * own never a reason to remove anything: leaving a junk file behind costs
 * nothing, losing a conversation cannot be undone.
 */
export function isDisposableSessionFile(
  result: SessionRuntimeCloseResult
): result is SessionRuntimeCloseResult & { sessionPath: string } {
  return (
    result.appCreated &&
    result.empty &&
    result.sessionPath !== null &&
    isWithinSessionRoots(result.sessionPath) &&
    existsSync(result.sessionPath)
  )
}

/**
 * True when `clonePath` is a continuation copy OMP wrote after finding
 * `requestedPath` locked by another live OMP process (`reason: "open-elsewhere"`).
 * Requires the requested file's own header id to be readable and match: when
 * the original is damaged or missing (`reason: "replaced"`), the clone may be
 * the only intact transcript and must not be discarded.
 */
async function isOmpContinuationClone(clonePath: string, requestedPath: string): Promise<boolean> {
  const cloneMeta = await readSessionMetadata(clonePath).catch(() => null)
  const continuationOf = cloneMeta?.header?.continuationOf
  if (!continuationOf) return false
  const requestedMeta = await readSessionMetadata(requestedPath).catch(() => null)
  return requestedMeta?.header?.id === continuationOf
}

/** Record type of the header line that opens every session file. */
const SESSION_HEADER_TYPE = 'session'

/** Ids of the entries after a session file's header; null when one entry has no id. */
async function sessionEntryIds(sessionPath: string): Promise<Set<string> | null> {
  const ids = new Set<string>()
  for await (const { record } of streamJsonlRecords(sessionPath)) {
    if (record.type === SESSION_HEADER_TYPE) continue
    if (typeof record.id !== 'string') return null
    ids.add(record.id)
  }
  return ids
}

/**
 * True when every entry of an OMP continuation clone is also in the original.
 * OMP copies the whole transcript into the clone, so only an entry added
 * after the copy (a prompt that reached the clone process) makes it new work.
 */
async function cloneAddsNoEntries(clonePath: string, originalPath: string): Promise<boolean> {
  try {
    const [cloneIds, originalIds] = await Promise.all([sessionEntryIds(clonePath), sessionEntryIds(originalPath)])
    if (!cloneIds || !originalIds) return false
    for (const id of cloneIds) if (!originalIds.has(id)) return false
    return true
  } catch {
    return false
  }
}

/**
 * Move an OMP `open-elsewhere` clone and its artifact folder to the trash
 * when it holds nothing the original lacks. Never deletes for good: a clone
 * with new entries, or one the trash refuses, stays on disk.
 */
async function discardContinuationClone(clonePath: string, originalPath: string, trashItem: TrashItem): Promise<void> {
  if (!isWithinSessionRoots(clonePath) || !clonePath.endsWith(JSONL_EXTENSION)) return
  if (!(await cloneAddsNoEntries(clonePath, originalPath))) {
    appLog.warn('workspaces', `Kept OMP clone ${clonePath}: it holds entries that ${originalPath} does not`)
    return
  }
  if (!(await moveToTrash(clonePath, trashItem))) {
    appLog.warn('workspaces', `Kept OMP clone ${clonePath}: the trash refused it`)
    return
  }
  const artifactDir = clonePath.slice(0, -JSONL_EXTENSION.length)
  if (isWithinSessionRoots(artifactDir) && existsSync(artifactDir)) await moveToTrash(artifactDir, trashItem)
}

export class WorkspaceManager {
  private workspaces: Workspace[] = []
  private activeWorkspaceId: string | null = null
  private piManagers = new Map<string, PiRpcManager>()
  private fileServices = new Map<string, FileService>()
  // A workspace is a project container. Each live session gets its own Pi
  // process, even when several sessions share the same workspace cwd.
  private sessionRuntimes = new Map<string, SessionRuntimeEntry>()
  private runtimeBySessionPath = new Map<string, string>()
  /**
   * The session file each live runtime claimed for this app (session-claims.ts),
   * so a Pi Desktop on another data folder does not run an agent on it too.
   */
  private claimedSessionByRuntime = new Map<string, string>()
  /** Sessions claimed for a resume that no runtime has started yet, by session key. */
  private resumeReservations = new Map<string, ReturnType<typeof setTimeout>>()
  private runtimeReferences = new Map<string, number>()
  private activeRuntimeByWorkspace = new Map<string, string>()
  private activeRuntimeId: string | null = null
  private sessionRuntimeStateListeners: Array<(runtimeId: string) => void> = []
  private sessionRuntimeListeners: SessionRuntimeListener[] = []
  private configPath: string
  private nextColorIndex = 0
  private piManagerListeners: PiManagerListener[] = []
  // Track which (manager, listener) pairs are already wired so we never call
  // the same listener twice for the same manager. Using a WeakSet keyed on
  // the manager alone (the old design) was buggy: a manager that was created
  // BEFORE any listeners were registered would be marked "wired" and never
  // get the listeners that arrived later — silently dropping every Pi event
  // for managers loaded from disk during `initialize()`.
  private wiredPairs = new WeakMap<PiRpcManager, Set<PiManagerListener>>()
  private activeWorkspaceListeners: ActiveWorkspaceListener[] = []
  private fileChangeListeners: FileChangeListener[] = []
  private workspaceRemovedListeners: WorkspaceRemovedListener[] = []
  private readonly runWorkspaceFileTask = createSerialQueue()
  private readonly removalsInFlight = new Map<string, Promise<WorkspaceRemoveResult>>()
  // Repository of a repo set tab the diff, file, and git panels show, by
  // name. In memory only: a reopened app shows the main repository again.
  private focusedRepoByWorkspace = new Map<string, string>()
  // The workspace whose FileService currently has an active disk watcher.
  // Only the active workspace is watched, mirroring how Pi events are
  // forwarded for the active workspace only — and only while the renderer
  // has declared a live consumer for change events (the Chat files panel).
  // Without demand there is no watcher, so cold start and the Home view pay
  // no watcher cost; the tree still loads on demand and the safety poll +
  // focus refresh keep it fresh.
  private watchingWorkspaceId: string | null = null
  private fileWatchDemanded = false
  // The workspace whose FileService watches HEAD and the branches. This is
  // always the active workspace, with or without demand: the status-bar
  // branch menu is on screen whenever a workspace is open.
  private gitWatchingWorkspaceId: string | null = null

  /**
   * @param resolveAgentResource finds an agent extension the app ships; tests
   * pass their own, so the manager never needs Electron to run.
   * @param trashSessionFile moves discarded session files to the OS trash;
   * production passes Electron's `shell.trashItem`.
   */
  constructor(
    private readonly resolveAgentResource: (fileName: string) => string = agentResourcePath,
    private readonly trashSessionFile: TrashItem = () => Promise.reject(new Error('Trash unavailable')),
  ) {
    this.configPath = getGuiDataPath(WORKSPACES_FILE)
  }

  onFileChange(listener: FileChangeListener): void {
    this.fileChangeListeners.push(listener)
  }

  /**
   * Declare whether any live UI currently consumes file-change events. The
   * watcher attaches to the active workspace only while demanded, so closing
   * the files panel (or leaving Chat) stops disk watching. Idempotent:
   * repeat calls with the same value are no-ops.
   */
  setFileWatchDemand(demanded: boolean): void {
    if (this.fileWatchDemanded === demanded) return
    this.fileWatchDemanded = demanded
    this.updateActiveWatcher()
  }

  /** The workspace currently watched, or null when no watcher is attached. */
  getWatchedWorkspaceId(): string | null {
    return this.watchingWorkspaceId
  }

  onWorkspaceRemoved(listener: WorkspaceRemovedListener): void {
    this.workspaceRemovedListeners.push(listener)
  }

  private emitFileChange(event: FileChangeEvent): void {
    for (const listener of this.fileChangeListeners) {
      listener(event)
    }
  }

  /**
   * Ensure the disk watcher is attached to the active workspace's FileService
   * (and detached from any previously-watched one) — but only while the
   * renderer demands change events. The git watcher follows the active
   * workspace with or without demand. Called on startup, on every
   * active-workspace change, and when demand flips.
   */
  private updateActiveWatcher(): void {
    this.updateGitWatcher()
    const target = this.fileWatchDemanded ? this.activeWorkspaceId : null
    if (this.watchingWorkspaceId === target) return

    if (this.watchingWorkspaceId) {
      this.fileServices.get(this.watchingWorkspaceId)?.stopWatching()
    }

    this.watchingWorkspaceId = target
    if (target) {
      // Resolves after the initial folder walk on Linux; nothing here waits for it.
      void this.fileServices.get(target)?.startWatching((event) => this.emitFileChange(event))
    }
  }

  private updateGitWatcher(): void {
    if (this.gitWatchingWorkspaceId === this.activeWorkspaceId) return
    if (this.gitWatchingWorkspaceId) {
      this.fileServices.get(this.gitWatchingWorkspaceId)?.stopGitWatching()
    }
    this.gitWatchingWorkspaceId = this.activeWorkspaceId
    if (this.activeWorkspaceId) {
      this.fileServices
        .get(this.activeWorkspaceId)
        ?.startGitWatching((event) => this.emitFileChange(event))
    }
  }

  onPiManager(listener: PiManagerListener): void {
    this.piManagerListeners.push(listener)
    // Attach this NEW listener to every existing manager (subject to the
    // per-pair dedup below). This is what makes late-registered listeners
    // (e.g. the IPC broadcaster, which registers after workspaces have been
    // loaded from disk) actually receive events.
    for (const manager of this.piManagers.values()) {
      this.attachListenerOnce(manager, listener)
    }
    for (const entry of this.sessionRuntimes.values()) {
      this.attachListenerOnce(entry.manager, listener)
    }
  }

  onActiveWorkspaceChanged(listener: ActiveWorkspaceListener): void {
    this.activeWorkspaceListeners.push(listener)
  }

  private emitActiveWorkspaceChanged(): void {
    this.updateActiveWatcher()
    for (const listener of this.activeWorkspaceListeners) {
      listener(this.activeWorkspaceId)
    }
  }

  /**
   * Wire all currently-registered listeners to a manager (called when a
   * new manager is created). Per-pair dedup ensures a listener doesn't
   * get attached twice if `wirePiManager` is called more than once for
   * the same manager (e.g. createWorkspace + later startPiForWorkspace).
   */
  private wirePiManager(manager: PiRpcManager): void {
    for (const listener of this.piManagerListeners) {
      this.attachListenerOnce(manager, listener)
    }
  }

  private attachListenerOnce(manager: PiRpcManager, listener: PiManagerListener): void {
    let attached = this.wiredPairs.get(manager)
    if (!attached) {
      attached = new Set()
      this.wiredPairs.set(manager, attached)
    }
    if (attached.has(listener)) return
    attached.add(listener)
    listener(manager)
  }

  onSessionRuntime(listener: SessionRuntimeListener): void {
    this.sessionRuntimeListeners.push(listener)
    for (const entry of this.sessionRuntimes.values()) listener(this.snapshotRuntime(entry))
  }

  onSessionRuntimeState(listener: (runtimeId: string) => void): () => void {
    this.sessionRuntimeStateListeners.push(listener)
    return () => {
      this.sessionRuntimeStateListeners = this.sessionRuntimeStateListeners.filter((l) => l !== listener)
    }
  }

  notifySessionRuntimeState(runtimeId: string): void {
    for (const listener of this.sessionRuntimeStateListeners) {
      try {
        listener(runtimeId)
      } catch (err) {
        console.error('[workspace-manager] Error in runtime state listener:', err)
      }
    }
  }

  getSessionRuntimePermissionMode(runtimeId: string): PermissionMode | null {
    return this.sessionRuntimes.get(runtimeId)?.info.permissionMode ?? null
  }

  private snapshotRuntime(entry: SessionRuntimeEntry): SessionRuntimeInfo {
    const status = entry.manager.getStatus()
    // Before a saved tab starts, the manager reports the default, not the file's owner.
    if (status.status === 'stopped' && entry.info.sessionPath) {
      status.engine = engineForBoundSession({ sessionPath: entry.info.sessionPath }) ?? status.engine
    }
    return {
      ...entry.info,
      ...status,
      active: entry.info.runtimeId === this.activeRuntimeId,
    }
  }

  private emitSessionRuntime(entry: SessionRuntimeEntry): void {
    const snapshot = this.snapshotRuntime(entry)
    entry.info = { ...entry.info, ...snapshot }
    for (const listener of this.sessionRuntimeListeners) listener(snapshot)
  }

  private emitRuntimeActivity(entry: SessionRuntimeEntry, activity: SessionRuntimeActivity | null): void {
    if (entry.info.activity === activity) return
    this.touchRuntime(entry)
    entry.info = { ...entry.info, activity }
    this.emitSessionRuntime(entry)
  }

  /** Record the name the engine accepted for a runtime's session. */
  setSessionRuntimeName(runtimeId: string, name: string): void {
    const entry = this.sessionRuntimes.get(runtimeId)
    if (!entry || entry.info.sessionName === name) return
    entry.info = { ...entry.info, sessionName: name }
    this.emitSessionRuntime(entry)
  }

  /** Mark a runtime as recently used so eviction picks a genuinely idle one. */
  private touchRuntime(entry: SessionRuntimeEntry): void {
    entry.lastActiveAt = Date.now()
  }

  /** A runtime owns a Pi child process only while it is starting or running. */
  private isRuntimeLive(entry: SessionRuntimeEntry): boolean {
    const { status } = entry.manager.getStatus()
    return status === 'starting' || status === 'running'
  }

  /** The open runtime that currently owns a session file, if there is one. */
  private runtimeOwningSessionPath(sessionPath: string): SessionRuntimeEntry | null {
    const ownerId = this.runtimeBySessionPath.get(pathGroupKey(sessionPath))
    if (!ownerId) return null
    return this.sessionRuntimes.get(ownerId) ?? null
  }

  /**
   * Claim `sessionPath` for a runtime that runs (or is about to run) an agent
   * on it, giving up the file it claimed before. False when another Pi Desktop
   * runs an agent on that file.
   */
  private claimSessionFor(entry: SessionRuntimeEntry, sessionPath: string): boolean {
    const runtimeId = entry.info.runtimeId
    const claimed = this.claimedSessionByRuntime.get(runtimeId)
    if (claimed !== undefined && pathsEqual(claimed, sessionPath)) return true
    if (!claimSession(sessionPath)) return false
    this.claimedSessionByRuntime.set(runtimeId, sessionPath)
    if (claimed !== undefined) this.releaseUnusedClaim(claimed)
    this.endResumeReservation(sessionPath)
    return true
  }

  /**
   * Give a session claim back once nothing in this app uses it: the store holds
   * one claim per file, while a second runtime here can map the same file for a
   * moment (a --continue that lands on another tab's session, then stops).
   */
  private releaseUnusedClaim(sessionPath: string): void {
    if (this.runtimeClaims(sessionPath) || this.resumeReservations.has(pathGroupKey(sessionPath))) return
    releaseSession(sessionPath)
  }

  /**
   * Claim the session a window is about to resume, before its runtime starts,
   * so two windows resuming on launch cannot both pick it. False when another
   * Pi Desktop holds it. A reservation no start takes over is given back after
   * RESUME_RESERVATION_MS.
   */
  reserveSessionForResume(sessionPath: string): boolean {
    if (!claimSession(sessionPath)) return false
    if (this.runtimeClaims(sessionPath)) return true
    const key = pathGroupKey(sessionPath)
    clearTimeout(this.resumeReservations.get(key))
    const timer = setTimeout(() => {
      this.resumeReservations.delete(key)
      this.releaseUnusedClaim(sessionPath)
    }, RESUME_RESERVATION_MS)
    timer.unref()
    this.resumeReservations.set(key, timer)
    return true
  }

  private endResumeReservation(sessionPath: string): void {
    const key = pathGroupKey(sessionPath)
    clearTimeout(this.resumeReservations.get(key))
    this.resumeReservations.delete(key)
  }

  private runtimeClaims(sessionPath: string): boolean {
    return [...this.claimedSessionByRuntime.values()].some((claimed) => pathsEqual(claimed, sessionPath))
  }

  private releaseSessionClaim(entry: SessionRuntimeEntry): void {
    const claimed = this.claimedSessionByRuntime.get(entry.info.runtimeId)
    if (claimed === undefined) return
    this.claimedSessionByRuntime.delete(entry.info.runtimeId)
    this.releaseUnusedClaim(claimed)
  }

  /** End a start that would put a second agent on a session another Pi Desktop runs. */
  private refuseClaimedSession(entry: SessionRuntimeEntry, sessionPath: string): SessionRuntimeInfo {
    appLog.warn('workspaces', `Session ${sessionPath} is open in another Pi Desktop; runtime ${entry.info.runtimeId} did not start on it`)
    if (this.isRuntimeLive(entry)) entry.manager.stop()
    entry.manager.failStart(t('errors.session.openInAnotherWindow'), tEnglish('errors.session.openInAnotherWindow'))
    entry.info = { ...entry.info, ...entry.manager.getStatus() }
    this.emitSessionRuntime(entry)
    return this.snapshotRuntime(entry)
  }

  /** End a start that OMP diverted into a continuation clone because another OMP process holds the file. */
  private refuseExternalSession(entry: SessionRuntimeEntry, sessionPath: string): SessionRuntimeInfo {
    appLog.warn('workspaces', `Session ${sessionPath} is open in another agent process; runtime ${entry.info.runtimeId} did not take it over`)
    entry.manager.failStart(t('errors.session.openInAnotherProcess'), tEnglish('errors.session.openInAnotherProcess'))
    entry.info = { ...entry.info, ...entry.manager.getStatus() }
    this.emitSessionRuntime(entry)
    return this.snapshotRuntime(entry)
  }

  /** Unbind a runtime's file path before falling back to a fresh session. */
  private detachRuntimeSessionPath(entry: SessionRuntimeEntry): void {
    if (entry.info.sessionPath && this.runtimeBySessionPath.get(pathGroupKey(entry.info.sessionPath)) === entry.info.runtimeId) {
      this.runtimeBySessionPath.delete(pathGroupKey(entry.info.sessionPath))
    }
    entry.info = { ...entry.info, sessionPath: null, sessionId: null }
  }

  /**
   * Stop background runtimes until one more live process fits within
   * MAX_LIVE_SESSION_RUNTIMES. Only the process is stopped: the tab stays open
   * and its session file stays on disk, so selecting the tab again starts a
   * fresh Pi on the same session.
   *
   * Never evicted: the incoming runtime, the active one, one that is still
   * starting, and one mid-turn ('working' or 'needs-approval'). When every
   * remaining runtime is protected the budget is deliberately exceeded —
   * killing a turn the user is waiting on is worse than one extra process.
   */
  private enforceLiveRuntimeBudget(incomingRuntimeId: string | null): void {
    const evictable = (entry: SessionRuntimeEntry): boolean =>
      entry.info.runtimeId !== incomingRuntimeId &&
      entry.info.runtimeId !== this.activeRuntimeId &&
      entry.info.activity !== 'working' &&
      entry.info.activity !== 'needs-approval' &&
      // 'running' rules out both a stopped runtime, which frees nothing, and a
      // starting one, whose caller is still awaiting readiness.
      entry.manager.getStatus().status === 'running'

    let live = [...this.sessionRuntimes.values()].filter(
      (entry) => entry.info.runtimeId !== incomingRuntimeId && this.isRuntimeLive(entry)
    ).length

    while (live >= MAX_LIVE_SESSION_RUNTIMES) {
      let victim: SessionRuntimeEntry | null = null
      for (const entry of this.sessionRuntimes.values()) {
        if (!evictable(entry)) continue
        // Map iteration follows creation order, so a strict `<` breaks
        // same-millisecond ties in favour of the longest-open tab.
        if (!victim || entry.lastActiveAt < victim.lastActiveAt) victim = entry
      }
      if (!victim) return
      appLog.info(
        'workspaces',
        `Stopped idle session runtime ${victim.info.runtimeId} to stay within ${MAX_LIVE_SESSION_RUNTIMES} live Pi processes`
      )
      // stopSessionRuntime emits the runtime snapshot, so the renderer marks
      // the tab stopped instead of showing a process that no longer exists.
      this.stopSessionRuntime(victim.info.runtimeId)
      live -= 1
    }
  }

  private attachSessionRuntime(entry: SessionRuntimeEntry): void {
    const { manager } = entry
    const pendingUi = new Set<string>()
    let activityBeforeApproval = entry.info.activity
    const settleUi = (id: string): void => {
      if (!pendingUi.delete(id) || pendingUi.size > 0) return
      if (entry.info.activity === 'needs-approval') this.emitRuntimeActivity(entry, activityBeforeApproval)
    }
    manager.on('status-change', () => {
      entry.info = { ...entry.info, ...manager.getStatus() }
      // Statuses belong to the process that set them. A stop, a failure or a
      // fresh start drops them; the next process's extensions set their own,
      // possibly while it is still starting, so reaching running keeps them.
      if (entry.info.status !== 'running') {
        const { extensionStatuses: _dropped, ...info } = entry.info
        entry.info = info
      }
      if (entry.info.status !== 'running' && entry.info.status !== 'starting') {
        pendingUi.clear()
        // The child can outlive its stopped status by the force-kill timeout,
        // so the claim waits for it. A start in the meantime keeps the claim.
        void manager.processExited().then(() => {
          if (!this.isRuntimeLive(entry)) this.releaseSessionClaim(entry)
        })
      }
      if (entry.info.status === 'running' && entry.info.activity === 'failed') {
        entry.info = { ...entry.info, activity: null }
      }
      this.emitSessionRuntime(entry)
    })
    // Same refresh for a startup-phase flip, which changes getStatus() output
    // without changing the status value (so no 'status-change' fires).
    manager.on('startup-phase', () => {
      entry.info = { ...entry.info, ...manager.getStatus() }
      this.emitSessionRuntime(entry)
    })
    manager.on('session_info_changed', ({ name }: PiSessionInfoChangedEvent) => {
      this.setSessionRuntimeName(entry.info.runtimeId, typeof name === 'string' ? name.trim() : '')
    })
    manager.on('session_info_update', ({ title }: PiSessionInfoUpdateEvent) => {
      this.setSessionRuntimeName(entry.info.runtimeId, typeof title === 'string' ? title.trim() : '')
    })
    manager.on('agent_start', () => {
      entry.agentRunStarts += 1
      // A turn ran, so a refusal of the prompt before it no longer describes the chat.
      const { promptRefusal: _settled, ...info } = entry.info
      entry.info = info
      activityBeforeApproval = 'working'
      this.emitRuntimeActivity(entry, pendingUi.size > 0 ? 'needs-approval' : 'working')
    })
    manager.on('agent_end', () => {
      pendingUi.clear()
      this.emitRuntimeActivity(entry, 'completed')
    })
    // OMP's report on a task prompt that ran no turn: refused after admission, or a command that finished.
    manager.on('prompt_result', (event: PiPromptResultEvent) => {
      if (entry.runlessPromptRuns === entry.agentRunStarts) this.settleRunlessPrompt(entry, promptResultRefusal(event)?.reason)
    })
    manager.on('extension_ui_request', (event: PiExtensionUiRequest) => {
      if (event.method === 'setStatus') {
        const extensionStatuses = applyExtensionStatus(entry.info.extensionStatuses, event.statusKey, event.statusText)
        if (extensionStatuses === entry.info.extensionStatuses) return
        const { extensionStatuses: _previous, ...info } = entry.info
        entry.info = extensionStatuses ? { ...info, extensionStatuses } : info
        this.emitSessionRuntime(entry)
      } else if (BLOCKING_UI_METHODS.has(event.method)) {
        if (pendingUi.size === 0) activityBeforeApproval = entry.info.activity
        pendingUi.add(event.id)
        this.emitRuntimeActivity(entry, 'needs-approval')
      } else if (event.method === 'cancel' && event.targetId) settleUi(event.targetId)
    })
    manager.on('extension-ui-response', settleUi)
    manager.on('exit', () => {
      // PiRpcManager only emits exit for an unexpected process death; deliberate
      // stop() detaches listeners first. Preserve a visible failure marker even
      // when the process died while idle.
      this.emitRuntimeActivity(entry, 'failed')
    })
  }

  private createSessionRuntime(workspaceId: string, sessionPath: string | null, enforceBudget = true): SessionRuntimeEntry {
    if (sessionPath && this.runtimeOwningSessionPath(sessionPath)) {
      throw new Error(t('errors.session.alreadyAttached'))
    }
    // A new tab is started right after it is created, so make room for its
    // process before the tab exists. A purely inactive creation (the Quick
    // Chat popup) spawns no process, so it must not evict a live one.
    if (enforceBudget) this.enforceLiveRuntimeBudget(null)
    const runtimeId = `rt-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
    const manager = new PiRpcManager()
    const entry: SessionRuntimeEntry = {
      manager,
      lastActiveAt: Date.now(),
      // A tab opened without a session file gets one written by the agent we
      // spawn for it. A tab opened ON a file adopts a conversation that was
      // already there, which this app never gets to discard.
      appCreated: sessionPath === null,
      agentRunStarts: 0,
      runlessPromptRuns: null,
      info: {
        runtimeId,
        workspaceId,
        sessionPath,
        sessionId: null,
        status: 'stopped',
        pid: null,
        error: null,
        activity: null,
        active: false,
        permissionMode: null,
      },
    }
    this.sessionRuntimes.set(runtimeId, entry)
    if (sessionPath) this.runtimeBySessionPath.set(pathGroupKey(sessionPath), runtimeId)
    this.wirePiManager(manager)
    this.attachSessionRuntime(entry)
    this.emitSessionRuntime(entry)
    return entry
  }

  private setActiveRuntime(workspaceId: string, runtimeId: string | null): void {
    const previous = this.activeRuntimeId
    if (runtimeId) this.activeRuntimeByWorkspace.set(workspaceId, runtimeId)
    else this.activeRuntimeByWorkspace.delete(workspaceId)
    this.activeRuntimeId = this.activeWorkspaceId === workspaceId ? runtimeId : this.activeRuntimeId
    if (previous && previous !== this.activeRuntimeId) {
      const old = this.sessionRuntimes.get(previous)
      if (old) this.emitSessionRuntime(old)
    }
    if (this.activeRuntimeId) {
      const next = this.sessionRuntimes.get(this.activeRuntimeId)
      if (next) {
        this.touchRuntime(next)
        this.emitSessionRuntime(next)
      }
    }
  }

  getSessionRuntimes(workspaceId?: string): SessionRuntimeInfo[] {
    return [...this.sessionRuntimes.values()]
      .filter((entry) => workspaceId === undefined || entry.info.workspaceId === workspaceId)
      .map((entry) => this.snapshotRuntime(entry))
  }

  /**
   * Create a stopped INACTIVE session runtime without a process and without
   * moving either main-window active pointer (workspace or runtime). The
   * popup's first send starts it through the same startup path every view
   * uses; until then it is only a retained empty tab.
   */
  createInactiveSessionRuntime(workspaceId: string): SessionRuntimeInfo {
    if (!this.workspaces.some((workspace) => workspace.id === workspaceId)) {
      throw new Error(t('errors.workspace.notFound', { workspaceId }))
    }
    // No process is spawned for an inactive tab, so no live-process budget
    // room is needed and none may be evicted.
    const entry = this.createSessionRuntime(workspaceId, null, false)
    return this.snapshotRuntime(entry)
  }

  /** Protect a view's tab from empty-tab pruning, but not the live-process budget. */
  retainSessionRuntime(runtimeId: string): () => void {
    if (!this.sessionRuntimes.has(runtimeId)) throw new Error(t('errors.session.runtimeNotFound', { runtimeId }))
    this.runtimeReferences.set(runtimeId, (this.runtimeReferences.get(runtimeId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const count = this.runtimeReferences.get(runtimeId) ?? 0
      if (count <= 1) this.runtimeReferences.delete(runtimeId)
      else this.runtimeReferences.set(runtimeId, count - 1)
    }
  }

  getSessionRuntimeManager(runtimeId: string): PiRpcManager | null {
    return this.sessionRuntimes.get(runtimeId)?.manager ?? null
  }

  /** Open a saved conversation without changing either main-window active pointer. */
  openSessionRuntime(workspaceId: string, sessionPath: string): SessionRuntimeInfo {
    if (!this.workspaces.some((workspace) => workspace.id === workspaceId)) {
      throw new Error(t('errors.workspace.notFound', { workspaceId }))
    }
    const existing = this.runtimeOwningSessionPath(sessionPath)
    if (existing && existing.info.workspaceId !== workspaceId) {
      throw new Error(t('errors.session.attachedToDifferentWorkspace'))
    }
    return this.snapshotRuntime(existing ?? this.createSessionRuntime(workspaceId, sessionPath, false))
  }

  /** Drop inactive header-only sessions so abandoned New Session tabs do not linger. */
  async pruneEmptySessionRuntimes(): Promise<SessionRuntimeCloseResult[]> {
    const candidates = [...this.sessionRuntimes.values()]
      .filter((entry) =>
        entry.info.runtimeId !== this.activeRuntimeId &&
        !this.runtimeReferences.has(entry.info.runtimeId) &&
        entry.info.sessionPath &&
        entry.info.activity === null &&
        entry.manager.getStatus().status !== 'starting'
      )
    const closed: SessionRuntimeCloseResult[] = []
    for (const entry of candidates) {
      if (await inspectSessionContent(entry.info.sessionPath!) !== 'empty') continue
      // A candidate may have become active or started work while the bounded
      // file scan was in flight. Re-check before stopping it.
      const current = this.sessionRuntimes.get(entry.info.runtimeId)
      if (
        !current ||
        current.info.runtimeId === this.activeRuntimeId ||
        this.runtimeReferences.has(current.info.runtimeId) ||
        current.info.activity !== null ||
        current.manager.getStatus().status === 'starting'
      ) continue
      const result = await this.closeSessionRuntime(entry.info.runtimeId)
      if (result) closed.push(result)
    }
    return closed
  }

  getActiveSessionRuntime(): SessionRuntimeInfo | null {
    if (!this.activeRuntimeId) return null
    const entry = this.sessionRuntimes.get(this.activeRuntimeId)
    return entry ? this.snapshotRuntime(entry) : null
  }

  /** The runtime a start for this workspace reuses (see startPiForWorkspace), if it has one. */
  getWorkspaceSessionRuntime(workspaceId: string): SessionRuntimeInfo | null {
    const runtimeId = this.activeRuntimeByWorkspace.get(workspaceId)
    const entry = runtimeId ? this.sessionRuntimes.get(runtimeId) : undefined
    return entry ? this.snapshotRuntime(entry) : null
  }

  getSessionRuntime(runtimeId: string): SessionRuntimeInfo | null {
    const entry = this.sessionRuntimes.get(runtimeId)
    return entry ? this.snapshotRuntime(entry) : null
  }

  getSessionRuntimeForPath(sessionPath: string): SessionRuntimeInfo | null {
    const runtimeId = this.runtimeBySessionPath.get(pathGroupKey(sessionPath))
    return runtimeId ? this.getSessionRuntime(runtimeId) : null
  }

  runtimeIdFor(manager: PiRpcManager): string | null {
    for (const [runtimeId, entry] of this.sessionRuntimes) {
      if (entry.manager === manager) return runtimeId
    }
    return this.workspaceIdFor(manager)
  }
  setSessionRuntimeActivity(runtimeId: string, activity: SessionRuntimeActivity | null): void {
    const entry = this.sessionRuntimes.get(runtimeId)
    if (entry) this.emitRuntimeActivity(entry, activity)
  }

  sessionPathFor(manager: PiRpcManager): string | null {
    for (const entry of this.sessionRuntimes.values()) {
      if (entry.manager === manager) return entry.info.sessionPath
    }
    return null
  }

  /** Activate a session without waiting for Pi startup. */
  async activateSession(workspaceId: string, sessionPath: string): Promise<SessionRuntimeInfo> {
    const workspace = this.workspaces.find((item) => item.id === workspaceId)
    if (!workspace) throw new Error(t('errors.workspace.notFound', { workspaceId }))
    if (this.activeWorkspaceId !== workspaceId) await this.setActiveWorkspace(workspaceId)
    const key = pathGroupKey(sessionPath)
    let runtimeId = this.runtimeBySessionPath.get(key)
    let entry = runtimeId ? this.sessionRuntimes.get(runtimeId) : undefined
    if (entry && entry.info.workspaceId !== workspaceId) {
      throw new Error(t('errors.session.attachedToDifferentWorkspace'))
    }
    if (!entry) entry = this.createSessionRuntime(workspaceId, sessionPath)
    runtimeId = entry.info.runtimeId
    this.setActiveRuntime(workspaceId, runtimeId)
    this.emitSessionRuntime(entry)
    return this.snapshotRuntime(entry)
  }

  /**
   * Activate a specific runtime without touching its session file. The only
   * path for a target that owns no file (a New Session tab, or a live tab
   * whose file was deleted): every path-keyed switch would otherwise fall back
   * to the workspace's remembered runtime or reopen the file under a new tab.
   */
  async activateRuntime(workspaceId: string, runtimeId: string): Promise<SessionRuntimeInfo> {
    const workspace = this.workspaces.find((item) => item.id === workspaceId)
    if (!workspace) throw new Error(t('errors.workspace.notFound', { workspaceId }))
    const entry = this.sessionRuntimes.get(runtimeId)
    if (!entry) throw new Error(t('errors.session.runtimeNotFound', { runtimeId }))
    if (entry.info.workspaceId !== workspaceId) {
      throw new Error(t('errors.session.attachedToDifferentWorkspace'))
    }
    if (this.activeWorkspaceId !== workspaceId) await this.setActiveWorkspace(workspaceId)
    this.setActiveRuntime(workspaceId, runtimeId)
    this.emitSessionRuntime(entry)
    return this.snapshotRuntime(entry)
  }

  /** Create an empty session runtime and make it active immediately. */
  async createNewSessionRuntime(workspaceId: string): Promise<SessionRuntimeInfo> {
    const workspace = this.workspaces.find((item) => item.id === workspaceId)
    if (!workspace) throw new Error(t('errors.workspace.notFound', { workspaceId }))
    if (this.activeWorkspaceId !== workspaceId) await this.setActiveWorkspace(workspaceId)
    const entry = this.createSessionRuntime(workspaceId, null)
    this.setActiveRuntime(workspaceId, entry.info.runtimeId)
    return this.snapshotRuntime(entry)
  }

  async startSessionRuntime(runtimeId: string, options: PiStartOptions = {}): Promise<SessionRuntimeInfo> {
    const entry = this.sessionRuntimes.get(runtimeId)
    if (!entry) throw new Error(t('errors.session.runtimeNotFound', { runtimeId }))
    const workspace = this.workspaces.find((item) => item.id === entry.info.workspaceId)
    if (!workspace) throw new Error(t('errors.workspace.notFound', { workspaceId: entry.info.workspaceId }))
    // A start that binds this runtime to a file it did not write hands it a
    // conversation that predates us, so the file stops being ours to discard.
    // Read the caller's own options, not the merged ones: the merge re-supplies
    // the path this runtime already owns, which is still its own creation.
    const bindsExistingFile =
      options.sessionPath !== undefined ||
      options.forkSessionPath !== undefined ||
      // --continue opens "the most recent session for this cwd", which is some
      // earlier conversation. It only reaches the engine while this runtime has
      // no file of its own; once it has one, the merged --session outranks it
      // (see buildPiArgs) and the runtime re-opens what it created.
      (options.continueSession === true && entry.info.sessionPath === null)
    const appCreatedBefore = entry.appCreated
    if (bindsExistingFile) entry.appCreated = false
    // The engine names a new session's file at once but writes it only after
    // its first answer. A restart before then (a permission mode change)
    // starts a new session: OMP refuses a --session file that does not exist,
    // and --continue would open an earlier conversation in this empty tab.
    const ownPath = options.sessionPath || options.forkSessionPath ? null : entry.info.sessionPath
    const ownFileWritten = ownPath !== null && existsSync(ownPath)
    const startOptions: PiStartOptions = {
      cwd: workspace.path,
      ...(ownPath !== null && ownFileWritten ? { sessionPath: ownPath } : {}),
      ...options,
      ...(ownPath !== null && !ownFileWritten ? { continueSession: false } : {}),
    }
    // Start the engine that owns the session file rather than the configured
    // default: the stores are separate, so only the engine that wrote a session
    // can resume it. An engine the caller named explicitly still wins.
    const ownerEngine = engineForBoundSession(startOptions)
    if (!startOptions.engine && ownerEngine) startOptions.engine = ownerEngine
    // OMP refuses to run with the home directory as cwd — it silently switches
    // to a temp dir, the session header then records /tmp, and the session no
    // longer belongs to the Home workspace that created it (invisible in every
    // project-scoped list). Starting from HOME is exactly what a "No project"
    // session means, so OMP gets the explicit opt-in. Pi has no such guard.
    // The engine that actually runs is what matters: a brand-new task names no
    // engine at all, so the configured default decides and must be resolved
    // here rather than checked on the caller's field.
    const actualEngine = startOptions.engine ?? getConfiguredEngineKind()
    if (actualEngine === 'omp') {
      startOptions.args = await roleArgs(workspace.id, startOptions.args)
      if (pathsEqual(startOptions.cwd ?? workspace.path, homedir()) &&
        !startOptions.args?.includes('--allow-home')) {
        startOptions.args = [...(startOptions.args ?? []), '--allow-home']
      }
    }
    // Every start path converges here, so a linked task always hands the
    // agent its repositories, whichever engine runs it.
    if (workspace.linkedTask) {
      startOptions.args = [...(startOptions.args ?? []), '-e', this.resolveAgentResource(REPO_SET_EXTENSION_FILE)]
      startOptions.env = { ...startOptions.env, [REPO_MAP_ENV]: await this.writeRepoMap(workspace) }
    }
    // Load after permissions so the before image is read only after approval.
    // The agent checks the per-project opt-in at the start of each turn.
    if (checkpointRootAllowed(workspace.path)) {
      const extension = this.resolveAgentResource(CHECKPOINT_EXTENSION_FILE)
      if (existsSync(extension)) {
        startOptions.args = [...(startOptions.args ?? []), '-e', extension]
        startOptions.env = {
          ...startOptions.env,
          [CHECKPOINT_DIR_ENV]: workspaceCheckpoints(workspace),
          [CHECKPOINT_ROOT_ENV]: workspace.path,
          [CHECKPOINT_RUNTIME_ENV]: runtimeId,
        }
      }
    }
    const requestedSessionPath = startOptions.sessionPath && !startOptions.forkSessionPath
      ? startOptions.sessionPath
      : null
    const fromResumeReservation = requestedSessionPath !== null &&
      this.resumeReservations.has(pathGroupKey(requestedSessionPath))
    // The file the agent resumes is known now, and a refused start must not
    // stop another tab for room; a new or forked session's file
    // is named by the engine and claimed once it reports it (applySessionRuntimeState).
    if (startOptions.sessionPath && !this.claimSessionFor(entry, startOptions.sessionPath)) {
      return this.refuseClaimedSession(entry, startOptions.sessionPath)
    }
    // Re-activating an evicted tab spawns a process again, so the budget has to
    // hold here too; an already-live runtime spawns nothing and needs no room.
    if (!this.isRuntimeLive(entry)) this.enforceLiveRuntimeBudget(runtimeId)
    this.touchRuntime(entry)
    // Every start path converges here, so this is where secondary views
    // learn the mode the process actually started with — including main's
    // new-session and restart paths that never go through a secondary view's own
    // start helper.
    entry.info = {
      ...entry.info,
      permissionMode: (startOptions.env?.PI_DESKTOP_PERMISSION_MODE as PermissionMode | undefined) ?? null,
    }
    await entry.manager.start(startOptions)
    // closeSessionRuntime() can win while startup is waiting for Pi. Do not
    // emit the now-detached entry after the closed marker was broadcast.
    if (this.sessionRuntimes.get(runtimeId) !== entry) {
      return { ...entry.info, ...entry.manager.getStatus(), active: false, closed: true }
    }
    // OMP pushes subagent lifecycle and progress only after this; an OMP build
    // without the command answers with an error, which is ignored here.
    if (entry.manager.getEngineKind() === 'omp') {
      await entry.manager
        .sendCommand({ type: 'set_subagent_subscription', level: OMP_SUBAGENT_SUBSCRIPTION_LEVEL })
        .catch(() => null)
    }
    const response = await entry.manager.sendCommand({ type: 'get_state' }).catch(() => null)
    if (this.sessionRuntimes.get(runtimeId) !== entry) {
      return { ...entry.info, ...entry.manager.getStatus(), active: false, closed: true }
    }
    const reportedPath = reportedSessionFile(response)
    // Opening `--session` on a file locked by another live OMP process (such
    // as a terminal or Maestri session) makes OMP copy the transcript into a
    // new `continuationOf` file (`reason: "open-elsewhere"`). Stop that agent
    // and trash the copy: auto-resume falls back to a new session, while an
    // explicit open fails with a clear error instead of duplicating the chat.
    if (
      requestedSessionPath &&
      reportedPath &&
      !pathsEqual(reportedPath, requestedSessionPath) &&
      this.isRuntimeLive(entry) &&
      await isOmpContinuationClone(reportedPath, requestedSessionPath)
    ) {
      appLog.warn(
        'workspaces',
        `OMP cloned locked session ${requestedSessionPath} to ${reportedPath}; discarding clone for runtime ${runtimeId}`
      )
      await entry.manager.stopAndWait()
      await discardContinuationClone(reportedPath, requestedSessionPath, this.trashSessionFile)
      this.releaseSessionClaim(entry)
      if (this.sessionRuntimes.get(runtimeId) !== entry) {
        return { ...entry.info, ...entry.manager.getStatus(), active: false, closed: true }
      }
      if (fromResumeReservation) return this.restartAsNewSession(entry, options, true)
      return this.refuseExternalSession(entry, requestedSessionPath)
    }
    // --continue picks "the latest session", not one the user chose. When
    // another Pi Desktop (or another tab here) runs that one, start a new
    // session here instead of ending on an error.
    const resumedLatest = startOptions.continueSession === true && !startOptions.sessionPath && !startOptions.forkSessionPath
    const ownedHere = reportedPath ? this.runtimeOwningSessionPath(reportedPath) : null
    const takenHere = ownedHere !== null && ownedHere.info.runtimeId !== entry.info.runtimeId
    if (resumedLatest && reportedPath && this.isRuntimeLive(entry) && (takenHere || !this.claimSessionFor(entry, reportedPath))) {
      appLog.info('workspaces', `The latest session ${reportedPath} is already open; runtime ${runtimeId} starts a new session`)
      await entry.manager.stopAndWait()
      if (this.sessionRuntimes.get(runtimeId) !== entry) {
        return { ...entry.info, ...entry.manager.getStatus(), active: false, closed: true }
      }
      return this.restartAsNewSession(entry, options, appCreatedBefore)
    }
    return this.applySessionRuntimeState(entry, response)
  }

  /** Start a stopped runtime again on a new session when the file it asked for is taken. */
  private restartAsNewSession(
    entry: SessionRuntimeEntry,
    options: PiStartOptions,
    appCreated: boolean,
  ): Promise<SessionRuntimeInfo> {
    this.detachRuntimeSessionPath(entry)
    entry.appCreated = appCreated
    const { sessionPath: _takenPath, ...newSessionOptions } = options
    return this.startSessionRuntime(entry.info.runtimeId, { ...newSessionOptions, continueSession: false })
  }

  private applySessionRuntimeState(entry: SessionRuntimeEntry, response: unknown): SessionRuntimeInfo {
    const data = stateData(response)
    const sessionPath = reportedSessionFile(response) ?? entry.info.sessionPath
    if (sessionPath && sessionPath !== entry.info.sessionPath) {
      const owner = this.runtimeOwningSessionPath(sessionPath)
      if (owner && owner.info.runtimeId !== entry.info.runtimeId) {
        // The incumbent keeps the file — the same invariant createSessionRuntime
        // enforces up front with 'Session file is already attached to a live
        // runtime'. Leaving the mapping alone is not enough on its own: the map
        // is only an index, and two Pi processes appending to one session JSONL
        // corrupt it. Stopping the newcomer is what removes the second writer,
        // and it is the safe side to stop because the incumbent may be mid-turn.
        appLog.warn(
          'workspaces',
          `Session ${sessionPath} already belongs to runtime ${owner.info.runtimeId}; stopped runtime ${entry.info.runtimeId} instead of taking the session over`
        )
        this.stopSessionRuntime(entry.info.runtimeId)
        this.emitRuntimeActivity(entry, 'failed')
        return this.snapshotRuntime(entry)
      }
    }
    // The same rule across Pi Desktop instances, whose runtimes this index cannot see.
    if (sessionPath && this.isRuntimeLive(entry) && !this.claimSessionFor(entry, sessionPath)) {
      return this.refuseClaimedSession(entry, sessionPath)
    }
    // a fork or clone moves the runtime to a new file; the old name is not its name
    const { sessionName, ...info } = entry.info
    const keepsName = sessionName !== undefined && (entry.info.sessionPath === null || sessionPath === entry.info.sessionPath)
    if (sessionPath && sessionPath !== entry.info.sessionPath) {
      if (entry.info.sessionPath) this.runtimeBySessionPath.delete(pathGroupKey(entry.info.sessionPath))
      this.runtimeBySessionPath.set(pathGroupKey(sessionPath), entry.info.runtimeId)
    }
    entry.info = {
      ...info,
      ...(keepsName ? { sessionName } : {}),
      sessionPath: sessionPath ?? null,
      sessionId: typeof data?.sessionId === 'string' ? data.sessionId : entry.info.sessionId,
      ...entry.manager.getStatus(),
    }
    this.emitSessionRuntime(entry)
    return this.snapshotRuntime(entry)
  }
  async restartSessionRuntime(runtimeId: string, options: PiStartOptions = {}): Promise<SessionRuntimeInfo> {
    const entry = this.sessionRuntimes.get(runtimeId)
    if (!entry) throw new Error(t('errors.session.runtimeNotFound', { runtimeId }))
    // Wait for the old process to exit so OMP releases its session lease before
    // the replacement spawns on the same file.
    await this.stopRuntimeEntry(entry)
    if (this.sessionRuntimes.get(runtimeId) !== entry) {
      return { ...entry.info, ...entry.manager.getStatus(), active: false, closed: true }
    }
    return this.startSessionRuntime(runtimeId, options)
  }

  async refreshSessionRuntime(runtimeId: string): Promise<SessionRuntimeInfo | null> {
    const entry = this.sessionRuntimes.get(runtimeId)
    if (!entry) return null
    const response = await entry.manager.sendCommand({ type: 'get_state' })
    return this.applySessionRuntimeState(entry, response)
  }

  stopSessionRuntime(runtimeId: string): void {
    const entry = this.sessionRuntimes.get(runtimeId)
    if (entry) void this.stopRuntimeEntry(entry)
  }

  /**
   * Stop a runtime's process; resolves once it exited. A turn in progress ends
   * with the process, so its 'working' mark must not carry over, or a new idle
   * process looks mid-turn until it ends a turn.
   */
  private async stopRuntimeEntry(entry: SessionRuntimeEntry): Promise<void> {
    entry.info = { ...entry.info, activity: null }
    this.emitSessionRuntime(entry)
    await entry.manager.stopAndWait()
  }

  /** Close a session tab without deleting a non-empty session from disk. */
  async closeSessionRuntime(runtimeId: string): Promise<SessionRuntimeCloseResult | null> {
    const entry = this.sessionRuntimes.get(runtimeId)
    if (!entry) return null

    const { workspaceId, sessionPath } = entry.info
    const contentState = sessionPath ? await inspectSessionContent(sessionPath) : 'empty'
    // Unknown is treated as non-empty. A failed/partial metadata read must
    // never turn a real conversation into a destructive delete.
    const empty = contentState === 'empty'
    const wasActive = this.activeRuntimeId === runtimeId
    const replacementCandidates = wasActive
      ? [...this.sessionRuntimes.values()]
        .filter((candidate) => candidate.info.workspaceId === workspaceId && candidate.info.runtimeId !== runtimeId)
        .reverse()
      : []
    const replacement = replacementCandidates.find((candidate) => candidate.info.sessionPath) ?? replacementCandidates[0]

    entry.info = { ...entry.info, activity: null }
    entry.manager.stop()
    if (sessionPath) this.runtimeBySessionPath.delete(pathGroupKey(sessionPath))
    this.sessionRuntimes.delete(runtimeId)
    this.runtimeReferences.delete(runtimeId)

    if (this.activeRuntimeByWorkspace.get(workspaceId) === runtimeId) {
      if (replacement) this.activeRuntimeByWorkspace.set(workspaceId, replacement.info.runtimeId)
      else this.activeRuntimeByWorkspace.delete(workspaceId)
    }
    if (wasActive) this.activeRuntimeId = replacement?.info.runtimeId ?? null

    const closed: SessionRuntimeInfo = {
      ...entry.info,
      ...entry.manager.getStatus(),
      active: false,
      activity: null,
      closed: true,
    }
    for (const listener of this.sessionRuntimeListeners) listener(closed)
    if (replacement && wasActive) this.emitSessionRuntime(replacement)

    return {
      runtimeId,
      workspaceId,
      sessionPath,
      replacementSessionPath: replacement?.info.sessionPath ?? null,
      empty,
      appCreated: entry.appCreated,
      deleted: false,
    }
  }

  /**
   * Send the prompt a New Task starts with. The task shows as working until a
   * turn ends it, so an answer that starts no turn settles it here: a refused
   * prompt (no API key, an expired login, no model) fails the task and keeps
   * the engine's reason for its chat; a prompt that ran without an agent run,
   * such as an extension or a local command, completes it.
   */
  async promptSessionRuntime(runtimeId: string, message: string, options?: { images?: PromptImage[] }): Promise<PiResponseEvent | null> {
    const cmd: Record<string, unknown> = { type: 'prompt', message }
    if (options?.images && options.images.length > 0) cmd.images = options.images
    return this.runTurnCommand(runtimeId, (manager) => manager.sendCommand(cmd), reportsPromptOutcome)
  }

  /** Continue the runtime's previous turn without a new user message. */
  async continueSessionRuntime(runtimeId: string): Promise<PiResponseEvent | null> {
    // OMP sends no prompt_result for resume, and Pi none at all.
    return this.runTurnCommand(runtimeId, sendContinue, () => false)
  }

  /**
   * Send a command that starts a turn of the runtime and settle its task when
   * the answer says no turn runs. `reportsOutcomeFor`: the engine settles
   * the command with a prompt_result event instead.
   */
  private async runTurnCommand(
    runtimeId: string,
    send: (manager: PiRpcManager) => Promise<PiResponseEvent | null>,
    reportsOutcomeFor: (engine: AgentEngineKind) => boolean
  ): Promise<PiResponseEvent | null> {
    const entry = this.sessionRuntimes.get(runtimeId)
    if (!entry) throw new Error(t('errors.session.runtimeNotFound', { runtimeId }))
    this.touchRuntime(entry)
    const runsAtSend = entry.agentRunStarts
    // A closed tab is gone from the renderer; a snapshot of it would bring it back.
    const isOpen = (): boolean => this.sessionRuntimes.get(runtimeId) === entry
    // Armed before the command goes out: OMP can report the outcome before its answer.
    const reportsOutcome = reportsOutcomeFor(entry.manager.getEngineKind())
    if (reportsOutcome) entry.runlessPromptRuns = runsAtSend
    const response = await send(entry.manager)
    // Gone, or already settled by its prompt_result.
    if (!isOpen() || (reportsOutcome && entry.runlessPromptRuns === null)) return response
    const refusal = promptRefusal(response)
    if (refusal) {
      this.settleRunlessPrompt(entry, refusal.reason)
      return response
    }
    // A turn that started ends the task with its own agent_end.
    if (entry.agentRunStarts !== runsAtSend) return response
    if (promptRanWithoutAgent(response)) {
      this.settleRunlessPrompt(entry)
      return response
    }
    // Its prompt_result settles a prompt that runs no turn.
    if (reportsOutcome) return response
    const state = await entry.manager.sendCommand({ type: 'get_state' })
    if (isOpen() && entry.agentRunStarts === runsAtSend && reportsNoAgentRun(state)) {
      this.settleRunlessPrompt(entry)
    }
    return response
  }

  /**
   * A task prompt that ran no turn: a refusal fails the task and keeps the
   * engine's reason for its chat; anything else (an extension or a local
   * command) completes it.
   */
  private settleRunlessPrompt(entry: SessionRuntimeEntry, refusal?: string): void {
    entry.runlessPromptRuns = null
    if (refusal === undefined) {
      this.emitRuntimeActivity(entry, 'completed')
      return
    }
    entry.info = { ...entry.info, activity: 'failed', promptRefusal: refusal }
    this.touchRuntime(entry)
    this.emitSessionRuntime(entry)
  }

  async initialize(): Promise<void> {
    await this.loadWorkspaces()

    // No workspace is auto-created. On a fresh install (or empty state) the app
    // opens to the home screen with no active workspace; the user opens a folder
    // or resumes a session, each of which creates + activates a workspace on
    // demand. This avoids fabricating a "Home" workspace pointed at the entire
    // home directory — unnecessary setup the user may never use, and a costly
    // recursive file watcher over the home tree (which also trips over
    // permission-protected Windows system paths).

    // Workspaces loaded from disk don't go through emitActiveWorkspaceChanged,
    // so reconcile the watcher against the active workspace explicitly here
    // (a no-op until the renderer demands change events).
    this.updateActiveWatcher()
  }

  getWorkspaces(): Workspace[] {
    return [...this.workspaces].sort((a, b) => b.lastActiveAt - a.lastActiveAt)
  }

  getActiveWorkspace(): Workspace | null {
    if (!this.activeWorkspaceId) return null
    return this.workspaces.find((w) => w.id === this.activeWorkspaceId) ?? null
  }

  getActiveWorkspaceId(): string | null {
    return this.activeWorkspaceId
  }

  getPiManager(workspaceId: string): PiRpcManager | null {
    const runtimeId = this.activeRuntimeByWorkspace.get(workspaceId)
    if (runtimeId) return this.sessionRuntimes.get(runtimeId)?.manager ?? null
    return this.piManagers.get(workspaceId) ?? null
  }

  getActivePiManager(): PiRpcManager | null {
    if (!this.activeWorkspaceId) return null
    return this.getPiManager(this.activeWorkspaceId)
  }

  getPiManagerForSession(workspaceId: string, sessionId: string): PiRpcManager | null {
    for (const entry of this.sessionRuntimes.values()) {
      if (entry.info.workspaceId === workspaceId && entry.info.sessionId === sessionId) return entry.manager
    }
    return null
  }

  /** Reverse lookup: the workspace id owning a given Pi manager, if any. */
  workspaceIdFor(manager: PiRpcManager): string | null {
    for (const [workspaceId, candidate] of this.piManagers) {
      if (candidate === manager) return workspaceId
    }
    for (const entry of this.sessionRuntimes.values()) {
      if (entry.manager === manager) return entry.info.workspaceId
    }
    return null
  }

  getFileService(workspaceId: string): FileService | null {
    return this.fileServices.get(workspaceId) ?? null
  }

  getActiveFileService(): FileService | null {
    if (!this.activeWorkspaceId) return null
    return this.fileServices.get(this.activeWorkspaceId) ?? null
  }

  async createWorkspace(name: string, path: string, options: { activate?: boolean } = {}): Promise<Workspace> {
    // Check for duplicate path (case-insensitive on Windows, so "Documents"
    // and "documents" resolve to the same workspace instead of duplicating).
    const existing = this.workspaces.find((w) => pathsEqual(w.path, path))
    if (existing) {
      // Popup folder selection must not change the main window's active project.
      return options.activate === false ? existing : this.setActiveWorkspace(existing.id)
    }

    const workspace: Workspace = {
      id: `ws-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name,
      path,
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      color: WORKSPACE_COLORS[this.nextColorIndex % WORKSPACE_COLORS.length],
      kind: 'folder',
    }

    this.nextColorIndex++
    this.workspaces.push(workspace)

    // Create Pi manager and file service for this workspace
    const piManager = new PiRpcManager()
    this.piManagers.set(workspace.id, piManager)
    this.wirePiManager(piManager)
    const fileService = new FileService(path)
    this.fileServices.set(workspace.id, fileService)

    // Auto-set as active if it's the first workspace — unless the caller
    // explicitly opted out (the Quick Chat picker), which must not move the
    // main window's active pointer even when it creates the very first folder.
    const becameActive = !this.activeWorkspaceId && options.activate !== false
    if (becameActive) {
      this.activeWorkspaceId = workspace.id
    }

    await this.saveWorkspaces()
    if (becameActive) this.emitActiveWorkspaceChanged()
    return workspace
  }

  async setActiveWorkspace(workspaceId: string): Promise<Workspace> {
    const workspace = this.workspaces.find((w) => w.id === workspaceId)
    if (!workspace) throw new Error(t('errors.workspace.notFound', { workspaceId }))

    const changed = this.activeWorkspaceId !== workspaceId
    workspace.lastActiveAt = Date.now()
    const previousRuntimeId = this.activeRuntimeId
    this.activeWorkspaceId = workspaceId
    this.activeRuntimeId = this.activeRuntimeByWorkspace.get(workspaceId) ?? null

    await this.saveWorkspaces()
    if (changed) this.emitActiveWorkspaceChanged()
    if (previousRuntimeId && previousRuntimeId !== this.activeRuntimeId) {
      const previous = this.sessionRuntimes.get(previousRuntimeId)
      if (previous) this.emitSessionRuntime(previous)
    }
    if (this.activeRuntimeId) {
      const active = this.sessionRuntimes.get(this.activeRuntimeId)
      if (active) this.emitSessionRuntime(active)
    }
    return workspace
  }

  /**
   * Close a tab. A second close of the same tab while the first still runs
   * joins it and gets the same result, so the worktree is removed once and a
   * racing second `git worktree remove` cannot report a false preserved path.
   */
  removeWorkspace(workspaceId: string): Promise<WorkspaceRemoveResult> {
    const inFlight = this.removalsInFlight.get(workspaceId)
    if (inFlight) return inFlight
    const removal = this.runWorkspaceRemoval(workspaceId)
      .finally(() => this.removalsInFlight.delete(workspaceId))
    this.removalsInFlight.set(workspaceId, removal)
    return removal
  }

  private async runWorkspaceRemoval(workspaceId: string): Promise<WorkspaceRemoveResult> {
    const workspace = this.workspaces.find((w) => w.id === workspaceId)
    if (!workspace) throw new Error(t('errors.workspace.notFound', { workspaceId }))
    let worktreeRemoved: boolean | undefined
    const preservedWorktreePaths: string[] = []

    // Stop Pi process and file watcher for this workspace before touching a
    // managed worktree. Git refuses dirty worktree removal, which is exactly
    // the protection we want when a tab is closed with edits still present.
    const piManager = this.piManagers.get(workspaceId)
    if (piManager) {
      await piManager.stopAndWait()
      this.piManagers.delete(workspaceId)
    }
    for (const [runtimeId, entry] of this.sessionRuntimes) {
      if (entry.info.workspaceId !== workspaceId) continue
      if (this.activeRuntimeId === runtimeId) this.activeRuntimeId = null
      await entry.manager.stopAndWait()
      if (entry.info.sessionPath) this.runtimeBySessionPath.delete(pathGroupKey(entry.info.sessionPath))
      this.sessionRuntimes.delete(runtimeId)
      this.runtimeReferences.delete(runtimeId)
    }
    this.activeRuntimeByWorkspace.delete(workspaceId)
    const fileService = this.fileServices.get(workspaceId)
    if (fileService) {
      fileService.stopWatching()
      fileService.stopGitWatching()
      this.fileServices.delete(workspaceId)
    }
    if (workspace.kind === 'worktree' && workspace.managed !== false && workspace.repoRoot) {
      try {
        await removeGitWorktree(workspace.repoRoot, workspace.path)
        worktreeRemoved = true
      } catch (err) {
        // Keep dirty/missing worktrees on disk instead of forcing deletion.
        preservedWorktreePaths.push(workspace.path)
        const detail = err instanceof GitCommandError
          ? describeGitFailure(err.args, err.stdout, err.stderr, tEnglish)
          : err
        appLog.warn('workspaces', 'Preserved managed worktree while closing tab', detail)
      }
    }
    if (workspace.linkedTask) {
      preservedWorktreePaths.push(...await removeLinkedTaskCheckouts(workspace.linkedTask.repos))
      worktreeRemoved = workspace.linkedTask.repos.some((repo) => repo.managed && !preservedWorktreePaths.includes(repo.workPath))
      this.focusedRepoByWorkspace.delete(workspaceId)
      await rm(this.repoMapPath(workspaceId), { force: true })
    }
    await removeRoleFiles(workspaceId)
    await rm(workspaceCheckpoints(workspace), { recursive: true, force: true }).catch(() => {
      appLog.warn('workspaces', 'Could not remove workspace checkpoints')
    })

    const result: WorkspaceRemoveResult = {
      worktreeRemoved,
      ...(preservedWorktreePaths.length > 0 ? { preservedWorktreePaths } : {}),
    }
    // The awaits above let other tabs open or close, so the index is read
    // only now.
    const currentIndex = this.workspaces.findIndex((w) => w.id === workspaceId)
    if (currentIndex === -1) return result
    this.workspaces.splice(currentIndex, 1)

    // If removed workspace was active, switch to first available
    let activeChanged = false
    if (this.activeWorkspaceId === workspaceId) {
      this.activeWorkspaceId = this.workspaces.length > 0 ? this.workspaces[0].id : null
      this.activeRuntimeId = this.activeWorkspaceId
        ? this.activeRuntimeByWorkspace.get(this.activeWorkspaceId) ?? null
        : null
      activeChanged = true
    }

    await this.saveWorkspaces()
    if (activeChanged) this.emitActiveWorkspaceChanged()
    if (activeChanged && this.activeRuntimeId) {
      const active = this.sessionRuntimes.get(this.activeRuntimeId)
      if (active) this.emitSessionRuntime(active)
    }
    for (const listener of this.workspaceRemovedListeners) {
      listener(workspaceId)
    }
    return result
  }

  async renameWorkspace(workspaceId: string, name: string): Promise<void> {
    const workspace = this.workspaces.find((w) => w.id === workspaceId)
    if (!workspace) throw new Error(t('errors.workspace.notFound', { workspaceId }))

    workspace.name = name
    await this.saveWorkspaces()
  }

  /**
   * Repoint a workspace at a different folder. Replaces its FileService (which
   * binds the path at construction), stops the workspace's Pi (its cwd is
   * bound at spawn), and re-arms watching if it's the active one. The renderer
   * restarts the active workspace's Pi after this commits.
   */
  async changeWorkspacePath(workspaceId: string, newPath: string): Promise<void> {
    const workspace = this.workspaces.find((w) => w.id === workspaceId)
    if (!workspace) throw new Error(t('errors.workspace.notFound', { workspaceId }))
    if (workspace.kind === 'worktree') {
      throw new Error(t('errors.workspace.managedWorktreeCannotChangeFolder'))
    }
    if (workspace.kind === 'repoSet') {
      throw new Error(t('errors.workspace.repoSetCannotChangeFolder'))
    }
    if (!existsSync(newPath)) throw new Error(t('errors.workspace.folderMissing', { path: newPath }))

    workspace.path = newPath
    // Pi's working directory is bound at spawn, so every session runtime must
    // stop before the project path changes. The renderer restarts the active
    // runtime after this commits; inactive sessions restart when selected.
    this.piManagers.get(workspaceId)?.stop()
    for (const entry of this.sessionRuntimes.values()) {
      if (entry.info.workspaceId === workspaceId) this.stopSessionRuntime(entry.info.runtimeId)
    }
    const oldFs = this.fileServices.get(workspaceId)
    oldFs?.stopWatching()
    oldFs?.stopGitWatching()
    this.fileServices.set(workspaceId, new FileService(newPath))
    await this.saveWorkspaces()
    // Re-arm the watcher if this is the active workspace.
    if (this.activeWorkspaceId === workspaceId) {
      this.watchingWorkspaceId = null
      this.gitWatchingWorkspaceId = null
      this.updateActiveWatcher()
    }
  }

  /** Whether the active workspace's folder currently exists on disk. */
  activeWorkspacePathExists(): boolean {
    const ws = this.getActiveWorkspace()
    return ws ? existsSync(ws.path) : false
  }

  private async adoptExistingWorktree(
    repoRoot: string,
    entry: { path: string; head: string | null; branch: string | null },
    taskPrompt: string,
  ): Promise<Workspace> {
    const existing = this.workspaces.find((workspace) => pathsEqual(workspace.path, entry.path))
    if (existing) return existing

    const id = `ws-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const branchLabel = entry.branch?.split('/').pop() || basename(entry.path) || 'Existing worktree'
    const workspace: Workspace = {
      id,
      name: branchLabel,
      path: entry.path,
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      color: WORKSPACE_COLORS[this.nextColorIndex % WORKSPACE_COLORS.length],
      kind: 'worktree',
      repoRoot,
      ...(entry.branch ? { branch: entry.branch } : {}),
      ...(entry.head ? { baseRef: entry.head } : {}),
      managed: false,
      taskPrompt,
    }
    this.nextColorIndex++
    this.workspaces.push(workspace)
    const piManager = new PiRpcManager()
    this.piManagers.set(workspace.id, piManager)
    this.wirePiManager(piManager)
    this.fileServices.set(workspace.id, new FileService(entry.path))
    await this.saveWorkspaces()
    return workspace
  }

  /**
   * The real location of a checkout. Git prints worktree paths with symlinks
   * resolved, while saved tabs keep the data-directory path they were made
   * under, so the same checkout can be spelled two ways. Fall back to the
   * plain path when the real one cannot be known.
   */
  private physicalPath(path: string): string {
    const absolute = resolve(path)
    return resolveRealPath(absolute) ?? absolute
  }

  /** Whether a checkout lives inside the worktree root this app owns. */
  private isManagedWorktreePath(path: string): boolean {
    const root = resolveRealPath(getGuiDataPath(MANAGED_WORKTREES_DIR))
    const candidate = resolveRealPath(path)
    return root !== null && candidate !== null && isPathWithin(root, candidate)
  }

  /**
   * Reuse an existing checkout when the task identifies it safely. Exact task
   * metadata and a GitHub PR head branch are deterministic; a branch named in
   * the task is also accepted, but ambiguous matches are ignored.
   *
   * Only worktrees this app created are ever reusable. The UI promises that the
   * source project stays untouched, so the user's own clone — and any worktree
   * they made themselves — must never be handed to an agent, no matter which
   * branch a task names.
   */
  private async findRelatedWorktree(sourcePath: string, repoRoot: string, taskPrompt: string): Promise<Workspace | null> {
    const sourceResolved = this.physicalPath(sourcePath)
    const repoRootResolved = this.physicalPath(repoRoot)
    const normalizedTask = taskPrompt.trim().replace(/\s+/g, ' ').toLowerCase()
    if (!normalizedTask) return null

    const savedMatch = this.workspaces.find((workspace) =>
      workspace.kind === 'worktree' &&
      this.isManagedWorktreePath(workspace.path) &&
      !pathsEqual(this.physicalPath(workspace.path), sourceResolved) &&
      workspace.taskPrompt?.trim().replace(/\s+/g, ' ').toLowerCase() === normalizedTask &&
      !!workspace.repoRoot &&
      pathsEqual(workspace.repoRoot, repoRoot) &&
      existsSync(workspace.path)
    )
    if (savedMatch) return savedMatch

    let pullRequestBranch: string | null = null
    const pullRequestUrl = extractGitHubPullRequestUrl(taskPrompt)
    if (pullRequestUrl) {
      pullRequestBranch = await resolvePullRequestHeadBranch(sourcePath, pullRequestUrl).catch(() => null)
    }

    const entries = await listGitWorktrees(sourcePath).catch(() => [])
    const candidates = entries
      .map((entry) => ({ ...entry, path: this.physicalPath(entry.path) }))
      .filter((entry, index) =>
        // `git worktree list` prints the main working tree first. That is the
        // user's primary checkout, so drop it by position and by path.
        index > 0 &&
        !pathsEqual(entry.path, repoRootResolved) &&
        !entry.bare &&
        !pathsEqual(entry.path, sourceResolved) &&
        // Reuse is limited to the app's own worktree root; a checkout anywhere
        // else is the user's, not ours to hand over.
        this.isManagedWorktreePath(entry.path) &&
        existsSync(entry.path) &&
        entry.branch
      )
    const matches = candidates.filter((entry) => {
      const branch = entry.branch!
      if (pullRequestBranch) return branch === pullRequestBranch
      // Generated Pi task branches carry the slug of the first task line. A
      // branch explicitly written in the prompt is also safe when it is not a
      // generic default branch; never guess from arbitrary short words.
      const firstLineSlug = taskPrompt.split(/\r?\n/, 1)[0]?.trim().slice(0, 60)
      const generatedPrefix = firstLineSlug ? `pi/${slugifyWorktreePart(firstLineSlug)}-` : ''
      return (generatedPrefix && branch.toLowerCase().startsWith(generatedPrefix.toLowerCase())) ||
        (branch.includes('/') && normalizedTask.includes(branch.toLowerCase()))
    })
    if (matches.length !== 1) return null

    const match = matches[0]
    // A tab already open on this checkout owns it; a second tab would let the
    // first one's close remove the folder from under it.
    const existing = this.workspaces.find((workspace) => pathsEqual(this.physicalPath(workspace.path), match.path))
    return existing ?? this.adoptExistingWorktree(repoRoot, match, taskPrompt.trim())
  }

  /**
   * Create an app-owned Git worktree that becomes an independent tab, unless
   * the task already points at a related local worktree. New worktrees start
   * from HEAD; source-tab edits stay in the source tab. The workspace is not
   * activated here; the renderer performs the normal guarded tab switch.
   */
  async createWorktreeWorkspace(options: WorkspaceTabOptions = {}): Promise<Workspace> {
    const source = options.sourceWorkspaceId
      ? this.workspaces.find((w) => w.id === options.sourceWorkspaceId)
      : this.getActiveWorkspace()
    if (!source) throw new Error(t('errors.workspace.noSourceForNewTab'))
    if (!existsSync(source.path)) throw new Error(t('errors.workspace.sourceFolderMissing', { path: source.path }))

    const git = await inspectGitRepository(source.path)
    const taskPrompt = options.taskPrompt?.trim() || ''
    const pullRequestUrl = extractGitHubPullRequestUrl(taskPrompt)
    if (taskPrompt) {
      const related = await this.findRelatedWorktree(source.path, git.repoRoot, taskPrompt)
      if (related) return related
    }
    if (pullRequestUrl) {
      throw new Error(t('errors.workspace.pullRequestNotCheckedOut'))
    }
    const sourceWasDirty = git.status.trim().length > 0
    const id = `ws-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const label = options.name?.trim() || `${source.name}-tab`
    const branch = worktreeBranchName(label, id)
    const targetPath = worktreeTargetPath(getGuiDataPath(MANAGED_WORKTREES_DIR), git.repoRoot, id)
    await createGitWorktree({ sourceCwd: source.path, targetPath, branch })

    const workspace: Workspace = {
      id,
      name: options.name?.trim() || `${source.name} · tab`,
      path: targetPath,
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      color: WORKSPACE_COLORS[this.nextColorIndex % WORKSPACE_COLORS.length],
      kind: 'worktree',
      repoRoot: git.repoRoot,
      branch,
      baseRef: git.head,
      sourceWasDirty,
      managed: true,
      ...(taskPrompt ? { taskPrompt } : {}),
    }
    this.nextColorIndex++
    this.workspaces.push(workspace)
    const piManager = new PiRpcManager()
    this.piManagers.set(workspace.id, piManager)
    this.wirePiManager(piManager)
    this.fileServices.set(workspace.id, new FileService(targetPath))
    await this.saveWorkspaces()
    return workspace
  }

  /**
   * Open a linked task from a saved repo set as a new `repoSet` tab: one
   * checkout per repository (new worktrees on one shared branch, or the
   * user's own checkouts in place). The agent starts in the main repository.
   * Like a worktree tab, the tab is not activated here.
   */
  async createLinkedTaskWorkspace(set: RepoSet, options: LinkedTaskOptions): Promise<Workspace> {
    const id = `ws-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const name = options.name?.trim() || set.name
    const repos = await checkoutLinkedTask(set.members, {
      mode: options.mode,
      taskId: id,
      branch: worktreeBranchName(name, id),
      worktreesDir: getGuiDataPath(MANAGED_WORKTREES_DIR),
    })
    const main = repos.find((repo) => repo.role === 'main')!
    const workspace: Workspace = {
      id,
      name,
      path: main.workPath,
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      color: WORKSPACE_COLORS[this.nextColorIndex % WORKSPACE_COLORS.length],
      kind: 'repoSet',
      linkedTask: { setId: set.id, setName: set.name, mode: options.mode, repos },
    }
    this.nextColorIndex++
    this.workspaces.push(workspace)
    const piManager = new PiRpcManager()
    this.piManagers.set(workspace.id, piManager)
    this.wirePiManager(piManager)
    this.fileServices.set(workspace.id, new FileService(main.workPath))
    await this.saveWorkspaces()
    return workspace
  }

  private linkedTaskWorkspace(workspaceId: string): Workspace & { linkedTask: NonNullable<Workspace['linkedTask']> } {
    const workspace = this.workspaces.find((item) => item.id === workspaceId)
    if (!workspace) throw new Error(t('errors.workspace.notFound', { workspaceId }))
    if (!workspace.linkedTask) throw new Error(t('repoSets.errors.notLinkedTask'))
    return workspace as Workspace & { linkedTask: NonNullable<Workspace['linkedTask']> }
  }

  /**
   * Add a repository to a running linked task. It gets a checkout the same
   * way the others did, and the repo map is rewritten so the agent sees it
   * on its next turn. The saved repo set does not change.
   */
  async addRepoToLinkedTask(workspaceId: string, folderPath: string): Promise<Workspace> {
    const workspace = this.linkedTaskWorkspace(workspaceId)
    const task = workspace.linkedTask
    const folder = await inspectRepoFolder(folderPath)
    const { repoRoot } = await inspectGitRepository(folder.path)
    if (task.repos.some((repo) => pathsEqual(resolve(repo.repoRoot), resolve(repoRoot)))) {
      throw new Error(t('repoSets.errors.alreadyInTask', { path: folder.path }))
    }
    const main = task.repos.find((repo) => repo.role === 'main')!
    const repo = await checkoutForLinkedTask(
      { name: uniqueRepoName(folder.name, task.repos.map((item) => item.name)), sourcePath: folder.path, role: 'linked' },
      {
        mode: task.mode,
        taskId: workspace.id,
        branch: main.branch ?? worktreeBranchName(workspace.name, workspace.id),
        worktreesDir: getGuiDataPath(MANAGED_WORKTREES_DIR),
      },
    )
    task.repos = [...task.repos, repo]
    await this.saveWorkspaces()
    await this.writeRepoMap(workspace)
    return workspace
  }

  private focusedRepo(workspace: Workspace): LinkedTaskRepo | null {
    const repos = workspace.linkedTask?.repos
    if (!repos) return null
    const name = this.focusedRepoByWorkspace.get(workspace.id)
    return repos.find((repo) => repo.name === name) ?? repos.find((repo) => repo.role === 'main') ?? null
  }

  /**
   * Show one repository of a linked task in the diff, file, and git panels.
   * Those panels read the workspace's FileService and git folder, so this
   * swaps both and tells every view that the whole tree changed.
   */
  focusLinkedRepo(workspaceId: string, name: string): void {
    const workspace = this.linkedTaskWorkspace(workspaceId)
    const repo = workspace.linkedTask.repos.find((item) => item.name === name)
    if (!repo) throw new Error(t('repoSets.errors.repositoryNotInTask', { name }))
    if (this.focusedRepo(workspace)?.name === name) return
    this.focusedRepoByWorkspace.set(workspaceId, name)
    const previous = this.fileServices.get(workspaceId)
    previous?.stopWatching()
    previous?.stopGitWatching()
    this.fileServices.set(workspaceId, new FileService(repo.workPath))
    if (this.activeWorkspaceId === workspaceId) {
      this.watchingWorkspaceId = null
      this.gitWatchingWorkspaceId = null
      this.updateActiveWatcher()
      this.emitFileChange({ relativePath: WHOLE_WORKSPACE_CHANGE_PATH })
    }
  }

  /**
   * The folder the file, diff, and git panels show: the focused repository
   * of a linked task, else the workspace folder.
   */
  getPanelRoot(workspaceId: string): string | null {
    const workspace = this.workspaces.find((item) => item.id === workspaceId)
    if (!workspace) return null
    return this.focusedRepo(workspace)?.workPath ?? workspace.path
  }

  getActivePanelRoot(): string | null {
    return this.activeWorkspaceId ? this.getPanelRoot(this.activeWorkspaceId) : null
  }

  async getLinkedTaskStatus(workspaceId: string): Promise<LinkedRepoStatus[]> {
    const workspace = this.linkedTaskWorkspace(workspaceId)
    return readLinkedRepoStatuses(workspace.linkedTask.repos, this.focusedRepo(workspace)?.name ?? '')
  }

  private repoMapPath(workspaceId: string): string {
    return getGuiDataPath(join(REPO_MAPS_DIR, `${workspaceId}.json`))
  }

  /**
   * Write the task's repo map for the agent extensions, with the current
   * trust of every checkout. Atomic, so an agent turn never reads half a file.
   */
  private async writeRepoMap(workspace: Workspace): Promise<string> {
    const task = workspace.linkedTask!
    const path = this.repoMapPath(workspace.id)
    await writeTextFileAtomic(path, serializeRepoMap({
      setName: task.setName,
      mode: task.mode,
      repos: task.repos.map((repo) => ({
        name: repo.name,
        role: repo.role,
        workPath: repo.workPath,
        branch: repo.branch,
        trusted: workspaceTrustStore.isTrusted(repo.workPath),
      })),
    }))
    return path
  }

  async startPiForWorkspace(workspaceId: string, options?: PiStartOptions): Promise<void> {
    const workspace = this.workspaces.find((w) => w.id === workspaceId)
    if (!workspace) throw new Error(t('errors.workspace.notFound', { workspaceId }))

    const runtimeId = this.activeRuntimeByWorkspace.get(workspaceId)
    let runtime = runtimeId ? this.sessionRuntimes.get(runtimeId) : undefined
    if (!runtime) {
      runtime = this.createSessionRuntime(workspaceId, options?.sessionPath ?? null)
      this.activeRuntimeByWorkspace.set(workspaceId, runtime.info.runtimeId)
      if (this.activeWorkspaceId === workspaceId) this.activeRuntimeId = runtime.info.runtimeId
    }

    await this.startSessionRuntime(runtime.info.runtimeId, {
      cwd: workspace.path,
      ...options,
    })
  }

  stopPiForWorkspace(workspaceId: string): void {
    const runtimeId = this.activeRuntimeByWorkspace.get(workspaceId)
    const runtime = runtimeId ? this.sessionRuntimes.get(runtimeId) : undefined
    if (runtime) this.stopSessionRuntime(runtimeId!)
    else this.piManagers.get(workspaceId)?.stop()
  }

  /**
   * Stop every agent process for a quit. Each wait is bounded by stopAndWait
   * (the stops run side by side, so the whole wait is one such bound), and
   * then every stopped process tree still alive, from these managers or from
   * ones dropped earlier, gets the forced kill at once instead of when its
   * timer would fire after the app has exited.
   */
  async stopAll(): Promise<void> {
    const managers = [
      ...this.piManagers.values(),
      ...[...this.sessionRuntimes.values()].map((entry) => entry.manager),
    ]
    const stopped = Promise.all(managers.map((manager) => manager.stopAndWait()))
    for (const [, fs] of this.fileServices) {
      fs.stopWatching()
      fs.stopGitWatching()
    }
    this.watchingWorkspaceId = null
    this.gitWatchingWorkspaceId = null
    this.fileWatchDemanded = false
    this.piManagers.clear()
    this.sessionRuntimes.clear()
    this.runtimeBySessionPath.clear()
    this.runtimeReferences.clear()
    this.activeRuntimeByWorkspace.clear()
    this.activeRuntimeId = null
    this.fileServices.clear()
    await stopped
    forceKillStoppingProcessTrees()
  }

  private async loadWorkspaces(): Promise<void> {
    // Prefer the live file; fall back to the .bak if the live file is missing
    // or unparseable (e.g. an external tool corrupted it).
    const state =
      (await this.readWorkspaceState(this.configPath)) ??
      (await this.readWorkspaceState(`${this.configPath}.bak`))
    if (!state) {
      this.workspaces = []
      this.activeWorkspaceId = null
      return
    }

    this.workspaces = (state.workspaces ?? []).map((workspace) => ({
      ...workspace,
      kind: workspace.kind ?? 'folder',
    }))
    this.activeWorkspaceId = state.activeWorkspaceId ?? null

    // Create file services and Pi managers for loaded workspaces
    for (const ws of this.workspaces) {
      if (!this.piManagers.has(ws.id)) {
        const manager = new PiRpcManager()
        this.piManagers.set(ws.id, manager)
        this.wirePiManager(manager)
      }
      if (!this.fileServices.has(ws.id)) {
        this.fileServices.set(ws.id, new FileService(ws.path))
      }
    }
  }

  /** Read + parse a workspace-state file, or null if missing/unparseable. */
  private async readWorkspaceState(path: string): Promise<WorkspaceState | null> {
    try {
      if (!existsSync(path)) return null
      const parsed = JSON.parse(await readFile(path, 'utf-8')) as WorkspaceState
      if (!parsed || !Array.isArray(parsed.workspaces)) return null
      return parsed
    } catch {
      return null
    }
  }

  /**
   * Saves run one at a time, and each writes the state as it is when its turn
   * comes, so the last save always leaves the latest state on disk.
   */
  private saveWorkspaces(): Promise<void> {
    return this.runWorkspaceFileTask(() => this.writeWorkspaceState())
  }

  private async writeWorkspaceState(): Promise<void> {
    try {
      const state: WorkspaceState = {
        workspaces: this.workspaces,
        activeWorkspaceId: this.activeWorkspaceId,
      }

      // Keep a backup of the last good file before overwriting.
      if (existsSync(this.configPath)) {
        await copyFile(this.configPath, `${this.configPath}.bak`)
      }
      // Atomic, so a crash or partial write never leaves a half-written config.
      await writeJsonFileAtomic(this.configPath, state)
    } catch (err) {
      console.error('Failed to save workspaces:', err)
      appLog.error('workspaces', 'Failed to save workspaces.json', err)
    }
  }
}
