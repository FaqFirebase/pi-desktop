import { useAppStore } from '../store'
import { getSessionTitle } from '../utils/session-title'
import { FolderOpen, Plus, Search, ChevronRight, ChevronDown, FolderTree, Tag, X, MoreVertical, Archive, ArchiveRestore, Trash2, Sparkles, Workflow as WorkflowIcon } from 'lucide-react'
import { useState, useMemo, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { clsx } from 'clsx'
import type { SessionListItem, SessionSearchMatch } from '../../../shared/ipc-contracts'
import { pathGroupKey, pathsEqual } from '../../../shared/path-compare'
import { useContextMenu, buildSessionContextMenu, findEditableField, useSessionOpenBeside, useSessionPinActions } from './context-menu'
import { SessionRowIcon, SessionUnreadDot } from './session-row-markers'
import { orderSessionsPinnedFirst } from '../utils/session-pin-order'
import {
  currentSearchMatches,
  groupSessionsByProject,
  mergeSessionSearchGroups,
  sessionSearchRequest,
  type SessionContentSearch,
} from '../utils/session-search-merge'
import { createStaleGuard } from '../utils/stale-guard'
import { getSessionMenuPosition, type MenuPosition } from './session-menu-position'
import { resolveRunSessionId } from '../utils/workflow-runs'
import { SessionRuntimeIndicator } from './session-runtime-indicator'
import { getSessionEngineLabel, hasMixedSessionEngines } from './sidebar-session-labels'
import type { Translate } from '../../../shared/i18n'
import { isImeComposing } from '../utils/ime-composing'
import { claimEscape } from '../utils/escape-key'
import { DirectionalText } from './directional-text'

/** Typing pause before a full-text search starts. */
const SESSION_SEARCH_DEBOUNCE_MS = 220
const NO_MATCHES: readonly SessionSearchMatch[] = []

export function SessionPanel(): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const sessionList = useAppStore((state) => state.sessionList)
  const sessionState = useAppStore((state) => state.sessionState)
  const activeWorkspace = useAppStore((state) => state.activeWorkspace)
  const activeSessionRuntimeId = useAppStore((state) => state.activeSessionRuntimeId)
  const sessionRuntimes = useAppStore((state) => state.sessionRuntimes)
  const createNewSession = useAppStore((state) => state.createNewSession)
  const refreshSessionList = useAppStore((state) => state.refreshSessionList)
  const archivedSessions = useAppStore((state) => state.archivedSessions)
  const pinnedSessions = useAppStore((state) => state.pinnedSessions)
  const showArchived = useAppStore((state) => state.showArchived)
  const toggleShowArchived = useAppStore((state) => state.toggleShowArchived)
  const sessionsScope = useAppStore((state) => state.sessionsScope)
  const setSessionsScope = useAppStore((state) => state.setSessionsScope)
  const ensureAutoTags = useAppStore((state) => state.ensureAutoTags)
  const settings = useAppStore((state) => state.settings)
  const toggleSessionGroupCollapsed = useAppStore((state) => state.toggleSessionGroupCollapsed)

  // Auto-assign a context tag to any session the user hasn't tagged. The main
  // process skips already-processed sessions, so this is idempotent and only
  // reads session files the first time each session is seen.
  useEffect(() => {
    if (sessionList.length === 0) return
    void ensureAutoTags(
      sessionList.map((s) => ({ sessionId: s.sessionId, path: s.path }))
    )
  }, [sessionList, ensureAutoTags])

  const [searchQuery, setSearchQuery] = useState('')
  const [contentSearch, setContentSearch] = useState<SessionContentSearch | null>(null)
  const searchGuard = useMemo(() => createStaleGuard(), [])
  const searchRequest = useMemo(
    () =>
      sessionSearchRequest({
        query: searchQuery,
        scope: sessionsScope,
        workspacePath: activeWorkspace?.path,
        includeArchived: showArchived,
      }),
    [searchQuery, sessionsScope, activeWorkspace?.path, showArchived]
  )
  // Matches of an older query or scope never show: null until this request is answered.
  const currentMatches = currentSearchMatches(contentSearch, searchRequest)
  const searchingContent = currentMatches === null
  const contentMatches = currentMatches ?? NO_MATCHES

  // Debounced full-text search across session transcripts (Pi and OMP).
  useEffect(() => {
    if (!searchRequest) return
    const isCurrent = searchGuard.begin()
    const timer = setTimeout(() => {
      void window.piDesktop.session
        .search(searchRequest)
        .catch((): SessionSearchMatch[] => [])
        .then((matches) => {
          if (isCurrent()) setContentSearch({ request: searchRequest, matches })
        })
    }, SESSION_SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [searchRequest, searchGuard])

  // Collapsed project groups are persisted in settings so the layout survives
  // navigating away and app restarts.
  const collapsedGroups = useMemo(
    () => new Set(settings?.collapsedSessionGroups ?? []),
    [settings?.collapsedSessionGroups]
  )

  const archivedCount = useMemo(() => {
    return sessionList.filter((s) => s.sessionId in archivedSessions).length
  }, [sessionList, archivedSessions])

  // Group sessions by project (after filtering by archive state and the
  // All Sessions / Current Only scope). The scope lives in the store so it
  // survives panel remounts and can be set by sidebar entry points.
  const groupedSessions = useMemo(() => {
    const scopedToCurrent = sessionsScope === 'current'
    const activePath = activeWorkspace?.path
    return groupSessionsByProject(
      sessionList.filter((session) => {
        if (session.sessionId in archivedSessions && !showArchived) return false
        return !scopedToCurrent || (activePath !== undefined && pathsEqual(session.projectPath, activePath))
      })
    )
  }, [sessionList, archivedSessions, showArchived, sessionsScope, activeWorkspace?.path])

  // Filter by title/project and merge with full-text message matches.
  const { groups: filteredGroups, matchByPath: searchMatchByPath } = useMemo(() => {
    if (!searchQuery.trim()) {
      return { groups: groupedSessions, matchByPath: new Map<string, SessionSearchMatch>() }
    }

    const q = searchQuery.toLowerCase()
    const titleGroups = groupedSessions
      .map(([project, sessions]) => [
        project,
        sessions.filter(
          (s) =>
            s.name?.toLowerCase().includes(q) ||
            s.sessionId.toLowerCase().includes(q) ||
            s.projectName.toLowerCase().includes(q) ||
            s.projectPath.toLowerCase().includes(q)
        ),
      ])
      .filter(([_, sessions]) => (sessions as SessionListItem[]).length > 0) as [string, SessionListItem[]][]

    return mergeSessionSearchGroups(titleGroups, contentMatches)
  }, [groupedSessions, searchQuery, contentMatches])

  // Engine tags are gated on the whole known list, not on the filtered groups,
  // so a row keeps the same tag while the user searches or changes scope.
  const showEngineTags = useMemo(() => hasMixedSessionEngines(sessionList), [sessionList])

  // Workspace auto-switch/create + session switch + show Chat, shared with the
  // sidebar and the quick switcher.
  const handleSwitchSession = useAppStore((state) => state.openSessionItem)

  const toggleProject = (project: string) => {
    void toggleSessionGroupCollapsed(project)
  }

  const totalSessions = groupedSessions.reduce((total, [, sessions]) => total + sessions.length, 0)
  const totalProjects = groupedSessions.length
  // Built outside JSX (each half fully translated, joined by a plain
  // separator) so the lint's concatenation check sees one rendered value.
  const totalsSummary = [
    t('sessions.header.sessionCount', { count: totalSessions }),
    t('sessions.header.projectCount', { count: totalProjects }),
  ].join(' · ')

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto max-w-3xl px-6 py-8">
        {/* Header */}
        <div className="mb-6 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <FolderOpen size={20} className="text-muted" />
            <h1 className="text-lg font-semibold text-primary">{t('sessions.title')}</h1>
            <span className="rounded-full bg-card px-2 py-0.5 text-xs text-dim">
              {totalsSummary}
            </span>
          </div>
          <div className="flex gap-2">
            <button
              onClick={refreshSessionList}
              className="rounded-md px-3 py-1.5 text-sm text-muted hover:text-primary transition-colors"
            >
              {t('common.refresh')}
            </button>
            <button
              onClick={createNewSession}
              className="flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-sm text-white hover:bg-accent-hover transition-colors"
            >
              <Plus size={14} />
              {t('common.newSession')}
            </button>
          </div>
        </div>

        {/* Filter controls */}
        <div className="mb-4 flex items-center gap-3">
          <div className="relative flex-1">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-dim" />
            <input
              type="text"
              dir="auto"
              placeholder={t('sessions.searchPlaceholder')}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full rounded-lg border border-border-strong bg-surface py-2 pl-9 pr-8 text-sm text-primary placeholder:text-faint focus:border-focus focus:outline-none"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label={t('sessions.search.clear')}
                title={t('sessions.search.clear')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-dim hover:text-primary transition-colors"
              >
                <X size={13} />
              </button>
            )}
          </div>
          <button
            onClick={() => setSessionsScope(sessionsScope === 'current' ? 'all' : 'current')}
            aria-pressed={sessionsScope === 'current'}
            title={
              sessionsScope === 'current'
                ? t('sessions.scopeToggle.showEveryProject')
                : t('sessions.scopeToggle.showCurrentProjectOnly')
            }
            className={clsx(
              'rounded-md px-3 py-2 text-xs transition-colors',
              sessionsScope === 'all'
                ? 'bg-accent-bg text-accent-fg'
                : 'bg-card text-muted hover:text-secondary'
            )}
          >
            {sessionsScope === 'all' ? t('sessions.scopeToggle.allSessions') : t('sessions.scopeToggle.currentOnly')}
          </button>
          <button
            onClick={toggleShowArchived}
            title={showArchived ? t('sessions.archivedToggle.hideTitle') : t('sessions.archivedToggle.showTitle')}
            className={clsx(
              'flex items-center gap-1.5 rounded-md px-3 py-2 text-xs transition-colors',
              showArchived
                ? 'bg-warning-bg text-warning'
                : 'bg-card text-muted hover:text-secondary'
            )}
          >
            <Archive size={12} />
            {showArchived ? t('sessions.archivedToggle.hidingNone') : t('sidebar.archived.heading', { count: archivedCount })}
          </button>
        </div>

        {/* Current workspace indicator */}
        {activeWorkspace && (
          <div className="mb-4 flex items-center gap-2 rounded-lg bg-surface border border-border px-4 py-2">
            <FolderTree size={14} className="shrink-0 text-dim" />
            <span className="shrink-0 whitespace-nowrap text-xs text-muted">{t('sessions.currentWorkspaceLabel')}</span>
            {/* The name keeps one line: it truncates before the path, which gives way first. */}
            <span className="min-w-0 max-w-[50%] shrink truncate whitespace-nowrap text-sm text-primary font-medium" title={activeWorkspace.name}>
              {activeWorkspace.name}
            </span>
            <span className="min-w-0 flex-1 truncate text-xs text-dim" title={activeWorkspace.path}>{activeWorkspace.path}</span>
          </div>
        )}

        {searchingContent && (
          <div className="mb-3 text-xs text-dim">
            {t('sessions.search.searching')}
          </div>
        )}

        {/* Sessions grouped by project. Current Only is intentionally a flat,
            non-collapsible project view; grouping remains useful in All Sessions. */}
        {filteredGroups.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-12 text-dim">
            <FolderOpen size={32} className="mb-3 text-faint" />
            <p className="text-sm">
              {searchQuery
                ? searchingContent
                  ? t('sessions.search.searching')
                  : t('sessions.empty.noMatch')
                : sessionsScope === 'current' && activeWorkspace
                  ? t('sessions.empty.noneInProject')
                  : sessionsScope === 'current'
                    ? t('sessions.empty.openProjectToSee')
                    : t('sessions.empty.noneYet')}
            </p>
            {!searchQuery && sessionsScope !== 'current' && (
              <button
                onClick={createNewSession}
                className="mt-3 text-sm text-accent-fg/80 hover:text-accent-fg"
              >
                {t('sessions.empty.createFirst')}
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-2">
            {filteredGroups.map(([projectPath, sessions]) => {
              const projectScoped = sessionsScope === 'current'
              // Current Only always shows its sessions. All Sessions keeps the
              // persisted collapse preference and expands search matches.
              const isExpanded = projectScoped || searchQuery.trim() !== '' || !collapsedGroups.has(projectPath)
              const projectName = sessions[0]?.projectName ?? t('sessions.unknownProject')
              const latestSession = sessions[0]
              const isCurrentProject = !!activeWorkspace && pathsEqual(projectPath, activeWorkspace.path)

              return (
                <div
                  key={projectPath}
                  className={clsx(
                    'overflow-hidden rounded-lg border',
                    isCurrentProject
                      ? 'border-accent-bg bg-accent-bg'
                      : 'border-border bg-surface/30'
                  )}
                >
                  {/* Project header */}
                  {projectScoped ? (
                    <div className="flex items-center gap-2 px-4 py-2.5">
                      <FolderTree
                        size={14}
                        className={clsx(
                          'shrink-0',
                          isCurrentProject ? 'text-accent-fg' : 'text-dim'
                        )}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-medium text-primary">
                            {projectName}
                          </span>
                          {isCurrentProject && (
                            <span className="rounded bg-accent-bg px-1.5 py-0.5 text-[10px] text-accent-fg">
                              {t('sessions.currentProjectBadge')}
                            </span>
                          )}
                          <span className="text-xs text-faint">
                            {t('sessions.header.sessionCount', { count: sessions.length })}
                          </span>
                        </div>
                        <div className="truncate text-[11px] text-faint">
                          {projectPath}
                        </div>
                      </div>
                      <div className="shrink-0 text-[10px] text-faint">
                        {formatRelativeTime(latestSession.lastModified, t, i18n.language)}
                      </div>
                    </div>
                  ) : (
                    <button
                      onClick={() => void toggleProject(projectPath)}
                      className="flex w-full items-center gap-2 px-4 py-2.5 transition-colors hover:bg-surface-hover/30"
                      aria-expanded={isExpanded}
                    >
                      {isExpanded ? (
                        <ChevronDown size={14} className="shrink-0 text-dim" />
                      ) : (
                        <ChevronRight size={14} className="shrink-0 text-dim" />
                      )}
                      <FolderTree
                        size={14}
                        className={clsx(
                          'shrink-0',
                          isCurrentProject ? 'text-accent-fg' : 'text-dim'
                        )}
                      />
                      <div className="min-w-0 flex-1 text-left">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-medium text-primary">
                            {projectName}
                          </span>
                          {isCurrentProject && (
                            <span className="rounded bg-accent-bg px-1.5 py-0.5 text-[10px] text-accent-fg">
                              {t('sessions.currentProjectBadge')}
                            </span>
                          )}
                          <span className="text-xs text-faint">
                            {t('sessions.header.sessionCount', { count: sessions.length })}
                          </span>
                        </div>
                        <div className="truncate text-[11px] text-faint">
                          {projectPath}
                        </div>
                      </div>
                      <div className="shrink-0 text-[10px] text-faint">
                        {formatRelativeTime(latestSession.lastModified, t, i18n.language)}
                      </div>
                    </button>
                  )}

                  {isExpanded && (
                    <div className="border-t border-border/50">
                      {/* Pins order the rows only; the header keeps the newest session (sessions[0]). */}
                      {orderSessionsPinnedFirst(sessions, pinnedSessions).map((session) => {
                        const rowMatch = searchMatchByPath.get(pathGroupKey(session.path))
                        const jumpQuery = rowMatch && pathsEqual(rowMatch.session.path, session.path)
                          ? searchRequest?.query : undefined
                        return (
                          <SessionEntry
                            key={session.path}
                            session={session}
                            isActive={sessionState?.sessionFile === session.path || sessionRuntimes[activeSessionRuntimeId ?? '']?.sessionPath === session.path}
                            showEngineTag={showEngineTags}
                            searchMatch={rowMatch}
                            onSelect={() => void handleSwitchSession(session, jumpQuery ? { searchQuery: jumpQuery } : undefined)}
                          />
                        )
                      })}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

// Kept in its compact "5m ago" form (not the shared verbose relative-time
// helper) — this list packs many rows, where the shared format runs too wide.
function formatRelativeTime(timestamp: number, t: Translate, language: string): string {
  const now = Date.now()
  const diff = now - timestamp

  const seconds = Math.floor(diff / 1000)
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)

  if (seconds < 60) return t('time.justNow')
  if (minutes < 60) return t('sessions.time.minutes', { count: minutes })
  if (hours < 24) return t('sessions.time.hours', { count: hours })
  if (days < 7) return t('sessions.time.days', { count: days })

  return new Date(timestamp).toLocaleDateString(language)
}

// ─── Session Entry with Tags ─────────────────────────────────────────────────

function SessionEntry({
  session,
  isActive,
  showEngineTag,
  searchMatch,
  onSelect,
}: {
  session: SessionListItem
  isActive: boolean
  showEngineTag: boolean
  searchMatch?: SessionSearchMatch
  onSelect: () => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const sessionTags = useAppStore((state) => state.sessionTags)
  const autoTags = useAppStore((state) => state.autoTags)
  const addSessionTag = useAppStore((state) => state.addSessionTag)
  const removeSessionTag = useAppStore((state) => state.removeSessionTag)
  const removeAutoTag = useAppStore((state) => state.removeAutoTag)
  const archivedSessions = useAppStore((state) => state.archivedSessions)
  const pinnedSessions = useAppStore((state) => state.pinnedSessions)
  const unreadSessions = useAppStore((state) => state.unreadSessions)
  const sessionPinActions = useSessionPinActions()
  const sessionOpenBeside = useSessionOpenBeside()
  const archiveSession = useAppStore((state) => state.archiveSession)
  const unarchiveSession = useAppStore((state) => state.unarchiveSession)
  const deleteSession = useAppStore((state) => state.deleteSession)
  const openWorkflowRunsForSession = useAppStore((state) => state.openWorkflowRunsForSession)
  const sessionRuntimes = useAppStore((state) => state.sessionRuntimes)

  const tags = sessionTags[session.sessionId] ?? []
  const autoTag = autoTags[session.sessionId]
  const isArchived = session.sessionId in archivedSessions
  const engineLabel = showEngineTag ? getSessionEngineLabel(session) : null
  const [showTagInput, setShowTagInput] = useState(false)
  const [tagInput, setTagInput] = useState('')
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuPosition, setMenuPosition] = useState<MenuPosition | null>(null)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [busy, setBusy] = useState(false)
  const menuButtonRef = useRef<HTMLButtonElement>(null)
  const menuPopupRef = useRef<HTMLDivElement>(null)

  // Close kebab menu on outside click
  useEffect(() => {
    if (!menuOpen) return
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as Node
      if (
        !menuButtonRef.current?.contains(target) &&
        !menuPopupRef.current?.contains(target)
      ) {
        setMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [menuOpen])

  useEffect(() => {
    if (!menuOpen) return
    const closeMenu = () => setMenuOpen(false)
    window.addEventListener('resize', closeMenu)
    window.addEventListener('scroll', closeMenu, true)
    return () => {
      window.removeEventListener('resize', closeMenu)
      window.removeEventListener('scroll', closeMenu, true)
    }
  }, [menuOpen])

  const toggleMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation()

    if (menuOpen) {
      setMenuOpen(false)
      return
    }

    const rect = e.currentTarget.getBoundingClientRect()
    setMenuPosition(getSessionMenuPosition({
      triggerRect: rect,
      menuWidth: 150,
      menuHeight: 112,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    }))
    setMenuOpen(true)
  }

  const handleAddTag = async () => {
    if (tagInput.trim()) {
      await addSessionTag(session.sessionId, tagInput.trim())
      setTagInput('')
      setShowTagInput(false)
    }
  }

  const handleArchive = async () => {
    setMenuOpen(false)
    setBusy(true)
    try {
      if (isArchived) await unarchiveSession(session.sessionId)
      else await archiveSession(session.sessionId)
    } finally {
      setBusy(false)
    }
  }

  const handleDelete = async () => {
    setBusy(true)
    try {
      await deleteSession(session)
    } finally {
      setBusy(false)
      setConfirmingDelete(false)
    }
  }

  const { show: showCtx, ContextMenuComponent: RowMenu } = useContextMenu()
  const handleRightClick = (e: React.MouseEvent): void => {
    // The tag field gets the app's edit menu, not the session menu.
    if (findEditableField(e.target)) return
    // Stop the document-level default menu from also firing
    e.nativeEvent.stopPropagation()
    showCtx(
      e,
      buildSessionContextMenu(session, isArchived, {
        onOpen: () => onSelect(),
        onArchive: (id) => { archiveSession(id) },
        onUnarchive: (id) => { unarchiveSession(id) },
        // Use the inline confirmation row in this surface (UX matches the
        // existing flow) instead of a window.confirm.
        onDelete: () => setConfirmingDelete(true),
        onRuns: (s) => openWorkflowRunsForSession(resolveRunSessionId(s.piSessionId, s.sessionId) ?? s.sessionId),
        pin: sessionPinActions(session.sessionId),
        openBeside: isActive ? undefined : sessionOpenBeside(session),
      })
    )
  }

  return (
    <div
      onContextMenu={handleRightClick}
      className={clsx(
        'group py-2 pl-10 pr-10 transition-colors relative',
        isActive
          ? 'bg-accent-bg'
          : isArchived
            ? 'bg-surface/40 opacity-60 hover:opacity-100 hover:bg-surface-hover/30'
            : 'hover:bg-surface-hover/30',
        busy && 'pointer-events-none opacity-40'
      )}
    >
      <div
        role="button"
        tabIndex={0}
        onClick={onSelect}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onSelect()
          }
        }}
        className="flex w-full cursor-pointer items-center gap-3 text-left"
      >
        <SessionRowIcon pinned={session.sessionId in pinnedSessions} className="text-faint" />
        <div className="min-w-0 flex-1">
          <DirectionalText
            as="div"
            text={getSessionTitle(session.name, session.sessionId, session.preview)}
            className={clsx('text-sm truncate', isActive ? 'text-accent-fg' : 'text-muted')}
          />
          {searchMatch && (
            <div className="mt-1 flex items-baseline gap-1.5 text-xs text-dim">
              <span className="shrink-0 rounded bg-card px-1 py-0.5 text-[10px] text-muted">
                {searchMatch.role === 'user'
                  ? t('sessions.search.roleUser')
                  : t('sessions.search.roleAssistant')}
              </span>
              <span className="min-w-0 flex-1 truncate">
                {searchMatch.snippet.slice(0, searchMatch.matchStart)}
                <mark className="rounded bg-accent-bg px-0.5 text-accent-fg">
                  {searchMatch.snippet.slice(searchMatch.matchStart, searchMatch.matchStart + searchMatch.matchLength)}
                </mark>
                {searchMatch.snippet.slice(searchMatch.matchStart + searchMatch.matchLength)}
              </span>
              {searchMatch.matchCount > 1 && (
                <span className="shrink-0 text-[10px] text-faint">
                  {t('sessions.search.matchCount', { count: searchMatch.matchCount })}
                </span>
              )}
            </div>
          )}
          {(tags.length > 0 || autoTag) && (
            <div className="flex flex-wrap gap-1 mt-1">
              {tags.map((tag) => (
                <span
                  key={tag}
                  className="inline-flex items-center gap-0.5 rounded bg-card px-1.5 py-0.5 text-[10px] text-muted"
                >
                  <Tag size={8} />
                  {tag}
                  <button
                    onClick={(e) => {
                      e.stopPropagation()
                      removeSessionTag(session.sessionId, tag)
                    }}
                    title={t('sessions.tags.removeTag', { tag })}
                    aria-label={t('sessions.tags.removeTag', { tag })}
                    className="ml-0.5 hover:text-primary"
                  >
                    <X size={8} />
                  </button>
                </span>
              ))}
              {autoTag && (
                <span
                  title={t('sessions.tags.autoTagHint')}
                  className="inline-flex items-center gap-0.5 rounded border border-dashed border-border-strong px-1.5 py-0.5 text-[10px] text-dim"
                >
                  <Sparkles size={8} />
                  {autoTag}
                  <button
                    onClick={(e) => {
                      e.stopPropagation()
                      removeAutoTag(session.sessionId)
                    }}
                    title={t('sessions.tags.removeAutoTag', { tag: autoTag })}
                    aria-label={t('sessions.tags.removeAutoTag', { tag: autoTag })}
                    className="ml-0.5 hover:text-secondary"
                  >
                    <X size={8} />
                  </button>
                </span>
              )}
            </div>
          )}
        </div>
        {/* Which agent CLI owns this chat. Sized like the timestamp beside it —
            the two engines are not interchangeable, but the list is scanned. */}
        {engineLabel && (
          <span className="shrink-0 text-[10px] text-faint" title={t('sessions.engineSession', { engine: engineLabel })}>
            {engineLabel}
          </span>
        )}
        <div className="text-[10px] text-faint shrink-0">
          {formatRelativeTime(session.lastModified, t, i18n.language)}
        </div>
        {session.sessionId in unreadSessions && <SessionUnreadDot />}
        {isArchived && (
          <span className="rounded bg-warning-bg px-1.5 py-0.5 text-[10px] text-warning">
            {t('sessions.archivedBadge')}
          </span>
        )}
        {isActive && (
          <span className="rounded bg-accent-bg px-1.5 py-0.5 text-[10px] text-accent-fg">
            {t('sessions.activeBadge')}
          </span>
        )}
        {(() => {
          const runtime = Object.values(sessionRuntimes).find((item) => item.sessionPath && pathsEqual(item.sessionPath, session.path))
          return runtime ? <SessionRuntimeIndicator runtime={runtime} /> : null
        })()}
      </div>

      {/* Kebab menu trigger — always visible so the actions are discoverable.
          The row also honors right-click for the same actions (see onContextMenu
          on the wrapping div). */}
      <div className="absolute right-2 top-1.5 transition-opacity">
        <button
          ref={menuButtonRef}
          onClick={toggleMenu}
          className="rounded p-1 text-muted hover:bg-elevated/60 hover:text-primary"
          aria-label={t('sessions.sessionActions.ariaLabel')}
          aria-expanded={menuOpen}
          title={t('sessions.sessionActions.title')}
        >
          <MoreVertical size={14} />
        </button>
      </div>
      {menuOpen && menuPosition && createPortal(
        <div
          ref={menuPopupRef}
          className="fixed z-[9999] min-w-[150px] rounded-md border border-border-strong bg-surface py-1 text-sm shadow-xl shadow-black/40"
          style={{ left: menuPosition.x, top: menuPosition.y }}
        >
          <button
            onClick={() => {
              setMenuOpen(false)
              openWorkflowRunsForSession(resolveRunSessionId(session.piSessionId, session.sessionId) ?? session.sessionId)
            }}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-secondary hover:bg-surface-hover"
          >
            <WorkflowIcon size={13} /> {t('common.workflowRuns')}
          </button>
          <button
            onClick={handleArchive}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-secondary hover:bg-surface-hover"
          >
            {isArchived ? <><ArchiveRestore size={13} /> {t('contextMenu.unarchive')}</> : <><Archive size={13} /> {t('contextMenu.archive')}</>}
          </button>
          <button
            onClick={() => {
              setMenuOpen(false)
              setConfirmingDelete(true)
            }}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-error hover:bg-error-bg"
          >
            <Trash2 size={13} /> {t('sessions.deleteEllipsis')}
          </button>
        </div>,
        document.body
      )}

      {/* Inline delete confirmation */}
      {confirmingDelete && (
        <div className="mt-2 flex items-center gap-2 rounded border border-error-bg bg-error-bg px-2 py-1.5 text-[11px] text-error">
          <Trash2 size={12} className="shrink-0" />
          <span className="flex-1">
            {t('sessions.deleteConfirm.message')}
          </span>
          <button
            onClick={() => setConfirmingDelete(false)}
            className="rounded px-2 py-0.5 text-muted hover:text-primary"
          >
            {t('common.cancel')}
          </button>
          <button
            onClick={handleDelete}
            className="rounded bg-error px-2 py-0.5 text-white hover:bg-error-hover"
          >
            {t('common.delete')}
          </button>
        </div>
      )}

      {/* Tag input (shown on hover, hidden during delete confirm) */}
      {!confirmingDelete && (
        <div className="mt-1 opacity-0 group-hover:opacity-100 transition-opacity">
          {showTagInput ? (
            <div className="flex items-center gap-1">
              <input
                type="text"
                dir="auto"
                value={tagInput}
                onChange={(e) => setTagInput(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e.nativeEvent)) return
                  if (e.key === 'Enter') handleAddTag()
                  if (claimEscape(e.nativeEvent)) setShowTagInput(false)
                }}
                placeholder={t('sessions.tags.addPlaceholder')}
                className="flex-1 rounded border border-border-strong bg-card px-2 py-0.5 text-[10px] text-secondary placeholder:text-faint focus:border-focus focus:outline-none"
                autoFocus
              />
              <button
                onClick={handleAddTag}
                className="rounded bg-accent px-1.5 py-0.5 text-[10px] text-white"
              >
                {t('sessions.tags.add')}
              </button>
            </div>
          ) : (
            <button
              onClick={() => setShowTagInput(true)}
              className="flex items-center gap-1 text-[10px] text-faint hover:text-muted"
            >
              <Tag size={10} />
              {t('sessions.tags.addTag')}
            </button>
          )}
        </div>
      )}
      {RowMenu}
    </div>
  )
}
