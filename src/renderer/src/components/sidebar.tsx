import { useTranslation } from 'react-i18next'
import { useAppStore, formatPromptsWaiting } from '../store'
import { DEFAULT_AGENT_ENGINE_LABEL, agentEngineLabel } from '../../../shared/agent-engine-label'
import { workspaceActivityIndicator } from './sidebar-activity'
import { pathGroupKey, pathsEqual } from '../../../shared/path-compare'
import { PI_DESKTOP_PRODUCT_NAME } from '../../../shared/product-name'
import { clsx } from 'clsx'
import {
  Home,
  MessageSquare,
  Settings,
  FolderOpen,
  Plus,
  PanelLeftClose,
  Activity,
  LayoutDashboard,
  Package,
  Layers,
  ChevronDown,
  Trash2,
  StickyNote,
  Archive,
  Sparkles,
  Stethoscope,
  Pencil,
  Workflow as WorkflowIcon,
  Zap,
} from 'lucide-react'
import { useMemo, useState, useRef } from 'react'
import { StatusPopover } from './status-popover'
import { useContextMenu, isFocusMovingIntoMenu, buildOpenPathMenuItems, buildSessionContextMenu, useSessionOpenBeside, useSessionPinActions } from './context-menu'
import { SessionRowIcon, SessionUnreadDot } from './session-row-markers'
import { SessionNameInput } from './session-name-input'
import { orderSessionsPinnedFirst } from '../utils/session-pin-order'
import { getSessionEngineLabel, getSessionRowLabels, hasMixedSessionEngines } from './sidebar-session-labels'
import { ResizeHandle } from './resize-handle'
import { formatRelativeTime } from '../utils/format-relative-time'
import { SessionRuntimeIndicator } from './session-runtime-indicator'
import { resolveRunSessionId } from '../utils/workflow-runs'
import { useGlobalWorkflowOpen } from '../hooks'
import { OpenProjectButton } from './open-project-button'
import { clampSidebarWidth, resolveSidebarWidth } from '../../../shared/sidebar-width'
import type { SessionListItem } from '../../../shared/ipc-contracts'
import { isImeComposing } from '../utils/ime-composing'
import { claimEscape } from '../utils/escape-key'
import { quickChatEntryTitle } from './sidebar-quick-chat'
import { SshConnect } from './ssh-connect'
import { DirectionalText } from './directional-text'

/** Views reachable from the sidebar's Tools group. */
type ToolView = 'packages' | 'notes' | 'skills' | 'diagnostics' | 'settings'

/** Cap how many workspace groups appear in the Recent list. */
const MAX_RECENT_GROUPS = 12
/** Cap sessions shown inside an expanded workspace group. */
const MAX_SESSIONS_PER_GROUP = 12

interface RecentSessionGroup {
  projectPath: string
  projectName: string
  sessions: SessionListItem[]
  latest: SessionListItem
}

// Group path of sessions whose project folder is not known.
const UNKNOWN_PROJECT_PATH = 'unknown'
const SIDEBAR_SECTION_STORAGE_PREFIX = 'pi-desktop.sidebar.'
const COLLAPSED_STORAGE_SUFFIX = '.collapsed'

function SidebarSection({ section, label, action, children }: {
  section: 'project' | 'workspace' | 'activity' | 'recent' | 'archived' | 'tools'
  label: string
  action?: React.ReactNode
  children: React.ReactNode
}): React.JSX.Element {
  const { t } = useTranslation()
  const key = SIDEBAR_SECTION_STORAGE_PREFIX + section + COLLAPSED_STORAGE_SUFFIX
  const [open, setOpen] = useState(() => {
    const defaultOpen = section !== 'archived'
    try {
      const saved = localStorage.getItem(key)
      return saved === null ? defaultOpen : saved !== 'true'
    } catch { return defaultOpen }
  })
  const toggle = (): void => {
    const nextOpen = !open
    setOpen(nextOpen)
    try { localStorage.setItem(key, String(!nextOpen)) } catch { /* Storage is optional. */ }
  }
  return (
    <section className={clsx(
      'flex flex-col px-2 py-1',
      // The project section sits above the nav and shares the New session block's border.
      section !== 'project' && 'border-b border-border',
      !open && section !== 'project' && 'order-last',
      section === 'recent' && open ? 'min-h-24 flex-1' : 'shrink-0',
    )}>
      <div className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          aria-expanded={open}
          title={section === 'archived'
            ? open ? t('sidebar.archived.collapseTitle') : t('sidebar.archived.expandTitle')
            : label}
          onClick={toggle}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-2 py-2 text-left text-[10px] font-semibold uppercase tracking-[0.14em] text-muted hover:bg-surface-hover hover:text-primary focus-visible:ring-1 focus-visible:ring-focus"
        >
          <ChevronDown size={12} aria-hidden="true" className={clsx('shrink-0 transition-transform', !open && '-rotate-90')} />
          {section === 'archived' && <Archive size={12} aria-hidden="true" className="shrink-0" />}
          <span className="truncate">{label}</span>
        </button>
        {action}
      </div>
      {open && <div className="min-h-0 overflow-y-auto">{children}</div>}
    </section>
  )
}

export function Sidebar(): React.JSX.Element {
  const { t } = useTranslation()
  const activeEngineLabel = useAppStore((state) => agentEngineLabel(state.piEngine) ?? DEFAULT_AGENT_ENGINE_LABEL)
  const currentView = useAppStore((state) => state.currentView)
  const setCurrentView = useAppStore((state) => state.setCurrentView)
  const toggleSidebar = useAppStore((state) => state.toggleSidebar)
  const sessionState = useAppStore((state) => state.sessionState)
  const sessionList = useAppStore((state) => state.sessionList)
  const sessionRuntimes = useAppStore((state) => state.sessionRuntimes)
  const activeSessionRuntimeId = useAppStore((state) => state.activeSessionRuntimeId)
  const createNewSession = useAppStore((state) => state.createNewSession)
  const setTaskLauncherOpen = useAppStore((state) => state.setTaskLauncherOpen)
  const openWorkflowRunsForSession = useAppStore((state) => state.openWorkflowRunsForSession)
  const openWorkflowRunsForWorkspace = useAppStore((state) => state.openWorkflowRunsForWorkspace)
  const setWorkflowPanelOpen = useAppStore((state) => state.setWorkflowPanelOpen)
  const workflowPanelOpen = useAppStore((state) => state.workflowPanelOpen)
  const workflowPanelWorkspaceId = useAppStore((state) => state.workflowPanelWorkspaceId)
  const workflowPanelFilter = useAppStore((state) => state.workflowPanelFilter)
  const globalWorkflowOpen = useGlobalWorkflowOpen()
  const setSessionsScope = useAppStore((state) => state.setSessionsScope)
  const activeWorkspace = useAppStore((state) => state.activeWorkspace)
  const archivedSessions = useAppStore((state) => state.archivedSessions)
  const pinnedSessions = useAppStore((state) => state.pinnedSessions)
  const unreadSessions = useAppStore((state) => state.unreadSessions)
  const sessionPinActions = useSessionPinActions()
  const sessionOpenBeside = useSessionOpenBeside()
  const archiveSession = useAppStore((state) => state.archiveSession)
  const unarchiveSession = useAppStore((state) => state.unarchiveSession)
  const deleteSession = useAppStore((state) => state.deleteSession)
  const setSessionName = useAppStore((state) => state.setSessionName)
  const persistedWidth = useAppStore((state) => state.settings?.sidebarWidth)
  const quickChatShortcut = useAppStore((state) => state.settings?.shortcuts.quickChat ?? null)
  const saveSidebarWidth = useAppStore((state) => state.saveSidebarWidth)

  const { show: showMenu, ContextMenuComponent: SessionMenu } = useContextMenu()


  // The live width during a drag. Kept local so dragging never writes
  // settings.json; the draft outlives the drag so the row does not jump while the
  // save round-trips, and a remount falls back to the saved value.
  const [widthDraft, setWidthDraft] = useState<number | null>(null)
  const sidebarWidth = resolveSidebarWidth(widthDraft, persistedWidth)
  const savedWidth = resolveSidebarWidth(null, persistedWidth)
  // The handle registers its mousemove listener once per drag, so its callback
  // closes over a single render. Deltas must therefore accumulate through the
  // state updater — reading the width off a render-scoped value (or a ref written
  // during render) drops every event that lands before React re-renders.
  const widthRef = useRef(sidebarWidth)

  const applyResizeDelta = (delta: number): void => {
    setWidthDraft((current) => {
      const next = clampSidebarWidth((current ?? savedWidth) + delta)
      // Mirrored for onResizeEnd, which has no access to the updated state.
      widthRef.current = next
      return next
    })
  }

  // Pi's rename targets the active session, exposed through its Recent row.
  const [renamingWhere, setRenamingWhere] = useState<'recent' | null>(null)

  const startSessionRename = (where: 'recent'): void => {
    setRenamingWhere(where)
  }

  const finishSessionRename = (name: string | null): void => {
    setRenamingWhere(null)
    if (name) void setSessionName(name)
  }

  // Archived sessions live in their own collapsible section; Recent excludes them.
  const activeSessions = useMemo(
    () => sessionList.filter((s) => !(s.sessionId in archivedSessions)),
    [sessionList, archivedSessions]
  )
  const archivedList = useMemo(
    () => sessionList.filter((s) => s.sessionId in archivedSessions),
    [sessionList, archivedSessions]
  )

  // Group recents by project folder (path). Display name = folder basename.
  const recentGroups = useMemo((): RecentSessionGroup[] => {
    // Group key is case-fold only on win32 (shared path-compare helper).
    const byProject = new Map<string, { displayPath: string; sessions: SessionListItem[] }>()
    for (const session of activeSessions) {
      const displayPath = session.projectPath || UNKNOWN_PROJECT_PATH
      const key = pathGroupKey(displayPath)
      const existing = byProject.get(key)
      if (existing) existing.sessions.push(session)
      else byProject.set(key, { displayPath, sessions: [session] })
    }

    const groups: RecentSessionGroup[] = []
    for (const { displayPath, sessions } of byProject.values()) {
      // The newest session names the folder and orders the groups; pins only
      // order the rows inside the group.
      const sorted = [...sessions].sort((a, b) => b.lastModified - a.lastModified)
      const latest = sorted[0]
      if (!latest) continue
      const folderName =
        latest.projectName?.trim() ||
        displayPath.split(/[\\/]/).filter(Boolean).pop() ||
        displayPath
      groups.push({
        projectPath: displayPath,
        projectName: folderName,
        sessions: orderSessionsPinnedFirst(sorted, pinnedSessions).slice(0, MAX_SESSIONS_PER_GROUP),
        latest,
      })
    }

    groups.sort((a, b) => b.latest.lastModified - a.latest.lastModified)
    return groups.slice(0, MAX_RECENT_GROUPS)
  }, [activeSessions, pinnedSessions])

  // Explicit expand/collapse overrides. Folders default to collapsed except the
  // one that contains the active session (until the user toggles).
  const [expandOverride, setExpandOverride] = useState<Record<string, boolean>>({})

  const activeProjectKey = useMemo(() => {
    if (!sessionState?.sessionFile) return null
    const active = activeSessions.find((s) => s.path === sessionState.sessionFile)
    return active ? pathGroupKey(active.projectPath || UNKNOWN_PROJECT_PATH) : null
  }, [activeSessions, sessionState?.sessionFile])

  const isGroupExpanded = (projectPath: string): boolean => {
    const key = pathGroupKey(projectPath)
    if (Object.prototype.hasOwnProperty.call(expandOverride, key)) {
      return expandOverride[key]
    }
    return activeProjectKey === key
  }

  const toggleGroup = (projectPath: string): void => {
    const key = pathGroupKey(projectPath)
    setExpandOverride((prev) => ({
      ...prev,
      [key]: !isGroupExpanded(projectPath),
    }))
  }

  // Gated on every known session, not on one section's slice, so the same chat
  // carries the same tag in Recent, in a folder group and under Archived.
  const showEngineTags = useMemo(() => hasMixedSessionEngines(sessionList), [sessionList])

  const recentSessionsForWorkspace = useMemo(() => {
    if (!activeWorkspace?.path) return []
    const projectSessions = activeSessions.filter((session) => pathsEqual(session.projectPath, activeWorkspace.path))
    return orderSessionsPinnedFirst(projectSessions, pinnedSessions).slice(0, MAX_SESSIONS_PER_GROUP)
  }, [activeSessions, activeWorkspace?.path, pinnedSessions])

  const startNewSession = async (): Promise<void> => {
    if (!activeWorkspace) {
      setCurrentView('home')
      return
    }
    setCurrentView('chat')
    await createNewSession()
  }

  // A tool view is only "showing" when nothing covers it — the global workflow
  // surface replaces the main pane while currentView stays put behind it.
  const toolViewShowing = (view: ToolView): boolean => currentView === view && !globalWorkflowOpen

  // Tool entries are toggles, like every other tab-like control here: clicking
  // the one already on screen returns to Chat (what the Tools tab's close
  // button does), while a covered one is revealed rather than dismissed.
  const openToolView = (view: ToolView): void => {
    const showing = toolViewShowing(view)
    setWorkflowPanelOpen(false)
    setCurrentView(showing ? 'chat' : view)
  }

  // Workspace auto-switch/create + session switch + show Chat, shared with the
  // session panel and the quick switcher.
  const openSession = useAppStore((state) => state.openSessionItem)

  const handleSessionRightClick = (e: React.MouseEvent, session: SessionListItem): void => {
    // Prevent the app-level document-level contextmenu handler from also
    // firing (which would build & show a *default* menu on top of ours).
    // React's synthetic stopPropagation isn't enough — that handler is
    // attached to `document` and fires on native bubbling.
    e.nativeEvent.stopPropagation()
    const isActive = sessionState?.sessionFile === session.path
    showMenu(
      e,
      buildSessionContextMenu(session, session.sessionId in archivedSessions, {
        onOpen: (s) => { openSession(s) },
        onArchive: (id) => archiveSession(id),
        onUnarchive: (id) => unarchiveSession(id),
        onDelete: (s) => { deleteSession(s) },
        // Rename only offered for the active session (Pi renames the active one).
        onRename: isActive ? () => startSessionRename('recent') : undefined,
        onRuns: (s) => openWorkflowRunsForSession(resolveRunSessionId(s.piSessionId, s.sessionId) ?? s.sessionId),
        pin: sessionPinActions(session.sessionId),
        // The main chat already shows the active session.
        openBeside: isActive ? undefined : sessionOpenBeside(session),
      })
    )
  }

  const renderSessionRow = (
    session: SessionListItem,
    options?: { nested?: boolean }
  ): React.JSX.Element => {
    const labels = getSessionRowLabels(session)
    // Runs are keyed by Pi's header UUID, never the filename stem (the
    // tags/archive registry key). The stem suffix IS the UUID, so it is a
    // safe fallback when a row's header is unreadable.
    const workflowSessionId = resolveRunSessionId(session.piSessionId, session.sessionId) ?? session.sessionId
    const runtime = Object.values(sessionRuntimes).find((item) => item.sessionPath && pathsEqual(item.sessionPath, session.path))
    const isActive = sessionState?.sessionFile === session.path || runtime?.runtimeId === activeSessionRuntimeId
    const nested = options?.nested ?? false
    const engineLabel = showEngineTags ? getSessionEngineLabel(session) : null
    const pinned = session.sessionId in pinnedSessions

    // Inline rename for the active row.
    if (isActive && renamingWhere === 'recent') {
      return (
        <div
          key={session.path}
          className={clsx(
            'flex w-full items-center gap-2 rounded bg-card px-2 py-1.5',
            nested && 'pl-2'
          )}
        >
          <SessionRowIcon pinned={pinned} className="text-muted" />
          <SessionNameInput
            initialName={sessionState?.sessionName ?? ''}
            onDone={finishSessionRename}
            className="flex-1 px-2 py-0.5 text-sm"
          />
        </div>
      )
    }

    return (
      <div key={session.path} className="group relative">
        <button
          onClick={() => openSession(session)}
          onDoubleClick={() => { if (isActive) startSessionRename('recent') }}
          onContextMenu={(e) => handleSessionRightClick(e, session)}
          // The full title leads, so a preview too long for the current width is
          // still readable on hover.
          title={
            isActive
              ? t('sidebar.sessionRow.tooltipActive', { title: labels.title })
              : t('sidebar.sessionRow.tooltipInactive', { title: labels.title })
          }
          className={clsx(
            'flex w-full items-center gap-2 rounded px-2 py-1.5 pr-7 text-left text-sm transition-colors',
            nested && 'pl-2',
            isActive
              ? 'bg-card text-primary'
              : 'hover:bg-highlight text-muted hover:text-secondary'
          )}
        >
          <SessionRowIcon pinned={pinned} />
          <div className="min-w-0 flex-1">
            <DirectionalText as="div" text={labels.title} className="truncate" />
            {/* The title is now the session's name or first message, so the time it
                displaced moves here. Recent rows are already grouped by workspace,
                which makes the project name the less useful of the two subtitles —
                the home screen, which is not grouped, shows the project instead.
                The engine leads the line only when both engines are present. */}
            <div className="truncate text-[11px] text-faint">
              {engineLabel && `${engineLabel} · `}
              {formatRelativeTime(session.lastModified, Date.now())}
            </div>
          </div>
          {session.sessionId in unreadSessions && <SessionUnreadDot />}
          {runtime && <SessionRuntimeIndicator runtime={runtime} />}
        </button>
        {/* Sibling (not child) of the row button, so no nested interactive
            elements: the row's click/double-click/context-menu never fire for
            this icon. Shows an empty filtered state when the session has no runs. */}
        <button
          type="button"
          onClick={() => openWorkflowRunsForSession(workflowSessionId)}
          className="absolute right-1 top-1/2 -translate-y-1/2 rounded p-1 text-faint opacity-0 transition-opacity hover:bg-highlight hover:text-accent-fg focus-visible:opacity-100 group-hover:opacity-100"
          title={t('sidebar.workflowRunsForSession')}
          aria-label={t('sidebar.workflowRunsForSession')}
        >
          <WorkflowIcon size={12} />
        </button>
      </div>
    )
  }

  const renderRecentGroup = (group: RecentSessionGroup): React.JSX.Element => {
    const expanded = isGroupExpanded(group.projectPath)
    const isCurrentFolder =
      !!activeWorkspace?.path && pathsEqual(activeWorkspace.path, group.projectPath)
    const count = group.sessions.length

    return (
      <div key={pathGroupKey(group.projectPath)} className="mb-1">
        {/* Folder header — primary grouping unit */}
        <button
          type="button"
          onClick={() => toggleGroup(group.projectPath)}
          onContextMenu={group.projectPath === UNKNOWN_PROJECT_PATH ? undefined : (e) => {
            showMenu(e, buildOpenPathMenuItems(async () => group.projectPath))
          }}
          title={group.projectPath}
          aria-expanded={expanded}
          className={clsx(
            'flex w-full items-center gap-1.5 rounded px-2 py-1.5 text-left transition-colors',
            isCurrentFolder
              ? 'bg-accent-bg/40 text-primary'
              : 'text-secondary hover:bg-highlight hover:text-primary'
          )}
        >
          <ChevronDown
            size={12}
            className={clsx(
              'shrink-0 text-dim transition-transform',
              !expanded && '-rotate-90'
            )}
          />
          <FolderOpen
            size={12}
            className={clsx('shrink-0', isCurrentFolder ? 'text-accent-fg' : 'text-dim')}
          />
          <span className="min-w-0 flex-1 truncate text-xs font-medium">
            {group.projectName}
          </span>
          <span className="shrink-0 text-[10px] text-faint">
            {count}
          </span>
        </button>

        {expanded && (
          <div className="mt-0.5 space-y-0.5 border-l border-border/70 ml-3 pl-1">
            {group.sessions.map((session) =>
              renderSessionRow(session, { nested: true })
            )}
          </div>
        )}
      </div>
    )
  }

  return (
    <>
    <aside
      className="flex shrink-0 flex-col border-r border-border bg-app"
      style={{ width: sidebarWidth }}
    >
      {/* Header */}
      <div className="flex h-12 items-center justify-between border-b border-border px-3">
        <div className="flex items-center gap-2">
          <StatusPopover />
          {/* Compact Home replaces the duplicate Pi-activity popover: workspace
              activity already lives in the switcher row, tab icons, and switcher
              dropdown, so the header keeps only system status + Home. */}
          <button
            type="button"
            onClick={() => setCurrentView('home')}
            className={clsx(
              'rounded p-1.5 transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus',
              currentView === 'home'
                ? 'bg-card text-accent-fg'
                : 'text-muted hover:bg-surface-hover hover:text-primary'
            )}
            title={t('sidebar.header.homeTitle')}
            aria-label={t('sidebar.header.homeAriaLabel')}
          >
            <Home size={16} />
          </button>
          <span className="text-sm font-medium text-primary">{PI_DESKTOP_PRODUCT_NAME}</span>
        </div>
        <button
          onClick={toggleSidebar}
          className="rounded p-1 text-muted hover:bg-surface-hover hover:text-primary"
          title={t('sidebar.header.closeSidebar')}
          aria-label={t('sidebar.header.closeSidebar')}
        >
          <PanelLeftClose size={16} />
        </button>
      </div>

      {/* Project + primary action */}
      <div className="border-b border-border pb-3">
        <SidebarSection section="project" label={t('common.project')} action={<OpenProjectButton />}>
          <div className="px-1"><SshConnect variant="sidebar" /></div>
          <WorkspaceSwitcher />
        </SidebarSection>
        <div className="px-3">
          <button
            type="button"
            onClick={() => void startNewSession()}
            disabled={!activeWorkspace}
            className="group flex w-full items-center gap-2 rounded-lg bg-accent px-3 py-2.5 text-sm font-medium text-white shadow-sm shadow-accent/20 transition-colors hover:bg-accent-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-50"
            title={
              activeWorkspace
                ? t('sidebar.newSessionButton.titleWithShortcut')
                : t('sidebar.newSessionButton.titleNoProject')
            }
          >
            <Plus size={15} className="shrink-0 transition-transform group-hover:rotate-90" />
            <span className="flex-1 text-left">{t('sidebar.newSessionButton.label')}</span>
            <kbd className="rounded border border-white/20 bg-white/10 px-1.5 py-0.5 text-[10px] font-medium text-white/75">{t('sidebar.newSessionButton.shortcutKbd')}</kbd>
          </button>
          <div className="mt-1.5 px-1 text-[11px] text-faint">
            {activeWorkspace
              ? t('sidebar.newSessionButton.startsIn', { project: activeWorkspace.name })
              : t('sidebar.newSessionButton.openProjectToBegin')}
          </div>
        </div>
      </div>

      <nav className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <SidebarSection section="workspace" label={t('sidebar.nav.workspaceSection')}>
          <div className="space-y-0.5">
            <SidebarItem
              icon={<MessageSquare size={14} />}
              label={t('sidebar.nav.chat')}
              active={currentView === 'chat'}
              onClick={() => setCurrentView('chat')}
            />
            <SidebarItem
              icon={<FolderOpen size={14} />}
              label={t('sidebar.nav.sessions')}
              active={currentView === 'sessions'}
              onClick={() => {
                setSessionsScope('current')
                setCurrentView('sessions')
              }}
              title={t('sidebar.nav.sessionsTitle')}
            />
            <SidebarItem
              icon={<Plus size={14} />}
              label={t('missionControl.newTask')}
              active={false}
              onClick={() => setTaskLauncherOpen(true)}
              title={t('sidebar.nav.newTaskTitle', { agent: activeEngineLabel })}
            />
          </div>
        </SidebarSection>
        <SidebarSection
          section="activity"
          label={activeWorkspace ? `${t('sidebar.nav.activitySection')} · ${activeWorkspace.name}` : t('sidebar.nav.activitySection')}
        >
          <div className="space-y-0.5">
            <SidebarItem
              icon={<LayoutDashboard size={14} />}
              label={t('sidebar.nav.missionControl')}
              active={currentView === 'mission-control'}
              onClick={() => {
                setWorkflowPanelOpen(false)
                setCurrentView('mission-control')
              }}
              title={t('sidebar.nav.missionControlTitle')}
            />
            <SidebarItem
              icon={<WorkflowIcon size={14} />}
              label={t('sidebar.nav.workflows')}
              // Only highlighted when THIS project's scope is open, so it never
              // fights the Tools' global "All Workflows" entry. With no project
              // open the entry falls back to the global list (same as the old
              // behavior) but stays unhighlighted.
              active={
                !!activeWorkspace &&
                workflowPanelOpen &&
                !workflowPanelFilter &&
                workflowPanelWorkspaceId === activeWorkspace.id
              }
              onClick={() => openWorkflowRunsForWorkspace(activeWorkspace?.id ?? null)}
              title={
                activeWorkspace
                  ? t('sidebar.nav.workflowsTitleWithProject', { project: activeWorkspace.name })
                  : t('sidebar.nav.workflowsTitleNoProject')
              }
            />
            <SidebarItem
              icon={<Activity size={14} />}
              label={t('sidebar.nav.timeline')}
              active={currentView === 'timeline'}
              onClick={() => setCurrentView('timeline')}
              title={
                activeWorkspace
                  ? t('sidebar.nav.timelineTitleWithProject', { project: activeWorkspace.name })
                  : t('sidebar.nav.timeline')
              }
            />
          </div>
        </SidebarSection>

      {/* Recent sessions for the active project. Cross-project history stays in Sessions. */}
      <SidebarSection
        section="recent"
        label={activeWorkspace
          ? t('sidebar.recentSessions.headingWithProject', { project: activeWorkspace.name })
          : t('sidebar.recentSessions.headingNoProject')}
        action={(
          <button
            type="button"
            onClick={() => {
              setSessionsScope('all')
              setCurrentView('sessions')
            }}
            className="shrink-0 px-2 py-1 text-[11px] text-muted transition-colors hover:text-accent-fg focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus"
          >
            {t('sidebar.recentSessions.viewAll')}
          </button>
        )}
      >
        {activeWorkspace ? (
          recentSessionsForWorkspace.length === 0 ? (
            <div className="mx-2 mt-2 rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-faint">
              {t('sidebar.recentSessions.emptyInProject')}
              <button
                type="button"
                onClick={() => void startNewSession()}
                className="mt-1 block w-full text-accent-fg transition-colors hover:text-accent"
              >
                {t('sidebar.recentSessions.startOneNow')}
              </button>
            </div>
          ) : (
            <div className="space-y-0.5">
              {recentSessionsForWorkspace.map((session) => renderSessionRow(session))}
            </div>
          )
        ) : recentGroups.length === 0 ? (
          <div className="mx-2 mt-2 rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-faint">
            {t('sidebar.recentSessions.emptyNoProject')}
          </div>
        ) : (
          recentGroups.map(renderRecentGroup)
        )}
      </SidebarSection>

      {archivedList.length > 0 && (
        <SidebarSection section="archived" label={t('sidebar.archived.heading', { count: archivedList.length })}>
          <div className="max-h-48 overflow-y-auto pb-1">
            {archivedList.map((session) => renderSessionRow(session))}
          </div>
        </SidebarSection>
      )}

      {/* Secondary tools stay available without competing with project/session work. */}
      <SidebarSection section="tools" label={t('sidebar.tools.sectionLabel')}>
        <div className="grid grid-cols-2 gap-0.5">
          <SidebarItem
            compact
            icon={<Zap size={13} />}
            label={t('quickChat.title')}
            active={false}
            onClick={() => { void window.piDesktop.settings.openQuickChat() }}
            title={quickChatEntryTitle(quickChatShortcut, window.piDesktop.system.platform)}
          />
          <SidebarItem
            compact
            icon={<Package size={13} />}
            label={t('sidebar.tools.packages')}
            active={toolViewShowing('packages')}
            onClick={() => openToolView('packages')}
          />
          <SidebarItem
            compact
            icon={<StickyNote size={13} />}
            label={t('sidebar.tools.notes')}
            active={toolViewShowing('notes')}
            onClick={() => openToolView('notes')}
          />
          <SidebarItem
            compact
            icon={<Sparkles size={13} />}
            label={t('common.skills')}
            active={toolViewShowing('skills')}
            onClick={() => openToolView('skills')}
          />
          <SidebarItem
            compact
            icon={<Stethoscope size={13} />}
            label={t('sidebar.tools.diagnostics')}
            active={toolViewShowing('diagnostics')}
            onClick={() => openToolView('diagnostics')}
          />
          {/* Global workflow list lives here — "browse everything" territory —
              so the Activity section stays scoped to the current project. */}
          <SidebarItem
            compact
            icon={<WorkflowIcon size={13} />}
            label={t('sidebar.tools.allWorkflows')}
            // Highlighted only when the global scope is open (never alongside
            // the Activity entry, whose active state requires a workspace id).
            active={globalWorkflowOpen}
            onClick={() => openWorkflowRunsForWorkspace(null)}
            title={t('sidebar.tools.allWorkflowsTitle')}
          />
          <SidebarItem
            compact
            icon={<Settings size={13} />}
            label={t('common.settings')}
            active={toolViewShowing('settings')}
            onClick={() => openToolView('settings')}
          />
        </div>
      </SidebarSection>
      {/* Auto margin takes only unused space; Recent keeps its full scroll area when open. */}
      <div aria-hidden="true" className="mt-auto" />
      </nav>
      {SessionMenu}
    </aside>
    <ResizeHandle
      onResize={applyResizeDelta}
      onResizeEnd={() => void saveSidebarWidth(widthRef.current)}
    />
    </>
  )
}

// ─── Workspace Switcher ──────────────────────────────────────────────────────

function WorkspaceSwitcher(): React.JSX.Element {
  const { t } = useTranslation()
  const workspaces = useAppStore((state) => state.workspaces)
  const activeWorkspace = useAppStore((state) => state.activeWorkspace)
  const activateWorkspace = useAppStore((state) => state.activateWorkspace)
  const removeWorkspace = useAppStore((state) => state.removeWorkspace)
  const renameWorkspace = useAppStore((state) => state.renameWorkspace)
  const changeWorkspaceFolder = useAppStore((state) => state.changeWorkspaceFolder)
  const pendingPromptCounts = useAppStore((state) => state.pendingPromptCounts)
  const workspaceActivity = useAppStore((state) => state.workspaceActivity)
  const hiddenProjectTabIds = useAppStore((state) => state.hiddenProjectTabIds)
  const { show: showContextMenu, ContextMenuComponent: WorkspaceContextMenu } = useContextMenu()

  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [newName, setNewName] = useState('')
  const renameCancelRef = useRef(false)

  // Single commit path (both Enter and Escape blur the input, which lands here).
  const finishRenaming = (): void => {
    const cancelled = renameCancelRef.current
    renameCancelRef.current = false
    const workspaceId = renamingId
    setRenamingId(null)
    const trimmed = newName.trim()
    if (!cancelled && workspaceId && trimmed) void renameWorkspace(workspaceId, trimmed)
  }

  const startRenaming = (workspaceId: string, name: string): void => {
    renameCancelRef.current = false
    setNewName(name)
    setRenamingId(workspaceId)
  }

  const handleChangeFolder = async (workspaceId: string): Promise<void> => {
    const path = await window.piDesktop.system.openDialog({ title: t('dialogs.selectWorkspaceFolder.title') })
    if (path) await changeWorkspaceFolder(workspaceId, path)
  }

  const handleWorkspaceContextMenu = (
    e: React.MouseEvent,
    workspace: { id: string; name: string; path: string }
  ): void => {
    e.preventDefault()
    e.stopPropagation()
    showContextMenu(e, [
      {
        id: 'rename',
        label: t('sidebar.workspaceMenu.rename'),
        icon: <Pencil size={14} />,
        action: () => startRenaming(workspace.id, workspace.name),
      },
      {
        id: 'change-folder',
        label: t('sidebar.workspaceMenu.changeFolder'),
        icon: <FolderOpen size={14} />,
        action: () => {
          void handleChangeFolder(workspace.id)
        },
      },
      { id: 'open-path-divider', label: '', divider: true, action: () => {} },
      ...buildOpenPathMenuItems(async () => workspace.path),
    ])
  }

  if (workspaces.length === 0) {
    return (
      <div className="px-4 py-2 text-sm text-faint">{t('sidebar.workspaceSwitcher.noWorkspace')}</div>
    )
  }

  return (
    <div className="px-1 py-2">
      {/* Every project stays listed; the list scrolls once it outgrows the panel. */}
      <div className="max-h-[40vh] space-y-0.5 overflow-y-auto">
        {workspaces.map((ws) => {
          const isActive = ws.id === activeWorkspace?.id
          const tabClosed = hiddenProjectTabIds.includes(ws.id)
          const promptsWaiting = isActive ? 0 : (pendingPromptCounts[ws.id] ?? 0)
          const indicator = workspaceActivityIndicator(workspaceActivity[ws.id])

          if (ws.id === renamingId) {
            return (
              <div key={ws.id} className="flex items-center gap-2 rounded-md bg-surface px-3 py-2">
                <Layers size={14} className="shrink-0" style={{ color: ws.color }} />
                <input
                  type="text"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeComposing(e.nativeEvent)) return
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      e.currentTarget.blur()
                    } else if (claimEscape(e.nativeEvent)) {
                      renameCancelRef.current = true
                      e.currentTarget.blur()
                    }
                  }}
                  onBlur={(e) => { if (!isFocusMovingIntoMenu(e)) finishRenaming() }}
                  placeholder={t('sidebar.workspaceSwitcher.namePlaceholder')}
                  className="min-w-0 flex-1 rounded border border-border-strong bg-card px-2 py-1 text-sm text-primary placeholder:text-faint focus:border-focus focus:outline-none"
                  autoFocus
                />
              </div>
            )
          }

          return (
            <div
              key={ws.id}
              className={clsx(
                'group flex items-center rounded-md transition-colors',
                isActive ? 'bg-card' : 'hover:bg-surface-hover'
              )}
            >
              <button
                type="button"
                onClick={() => void activateWorkspace(ws.id)}
                onDoubleClick={() => startRenaming(ws.id, ws.name)}
                onContextMenu={(e) => handleWorkspaceContextMenu(e, ws)}
                title={tabClosed ? t('sidebar.workspaceSwitcher.tabClosedTitle') : t('sidebar.workspaceSwitcher.triggerTitle')}
                aria-current={isActive ? 'true' : undefined}
                className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-3 py-1.5 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus"
              >
                <Layers size={14} className="shrink-0" style={{ color: ws.color }} />
                <div className="min-w-0 flex-1">
                  <div
                    className={clsx(
                      'truncate text-sm',
                      isActive ? 'text-primary' : tabClosed ? 'text-faint' : 'text-secondary'
                    )}
                  >
                    {ws.name}
                  </div>
                  {isActive && <div className="truncate text-[10px] text-faint">{ws.path}</div>}
                </div>
                {promptsWaiting > 0 && (
                  <span
                    className="shrink-0 rounded bg-warning-bg px-1.5 py-0.5 text-[10px] text-warning"
                    title={formatPromptsWaiting(promptsWaiting)}
                  >
                    {promptsWaiting}
                  </span>
                )}
                {indicator && (
                  <span
                    className={clsx(
                      'h-2 w-2 shrink-0 rounded-full',
                      indicator.colorClass,
                      indicator.pulse && 'animate-pulse'
                    )}
                    title={indicator.label}
                  />
                )}
              </button>
              {workspaces.length > 1 && (
                <button
                  type="button"
                  onClick={() => removeWorkspace(ws.id)}
                  className="mr-1 shrink-0 rounded p-1 text-faint opacity-0 transition-all hover:text-error focus-visible:opacity-100 group-hover:opacity-100"
                  title={t('store.confirm.removeWorkspaceTitle')}
                  aria-label={t('store.confirm.removeWorkspaceTitle')}
                >
                  <Trash2 size={12} />
                </button>
              )}
            </div>
          )
        })}
      </div>
      {WorkspaceContextMenu}
    </div>
  )
}

// ─── Sidebar Item ────────────────────────────────────────────────────────────

function SidebarItem({
  icon,
  label,
  active,
  onClick,
  compact = false,
  title,
}: {
  icon: React.ReactNode
  label: string
  active: boolean
  onClick: () => void
  compact?: boolean
  title?: string
}): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className={clsx(
        'flex w-full items-center gap-2 rounded-md transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus',
        compact ? 'px-2 py-1.5 text-xs' : 'px-3 py-2 text-sm',
        active
          ? 'bg-card text-primary'
          : 'text-muted hover:bg-highlight hover:text-secondary'
      )}
    >
      {icon}
      <span className="truncate">{label}</span>
    </button>
  )
}
