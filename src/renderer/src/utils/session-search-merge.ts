import type { SessionListItem, SessionSearchMatch, SessionSearchOptions } from '../../../shared/ipc-contracts'
import { pathGroupKey } from '../../../shared/path-compare'
import { sessionSearchQuery } from '../../../shared/session-search-query'

/** Group key of a session whose project path is unknown. */
export const UNKNOWN_PROJECT_GROUP = 'unknown'

export type SessionGroup = [projectPath: string, sessions: SessionListItem[]]

export interface MergedSessionSearchResult {
  groups: SessionGroup[]
  matchByPath: Map<string, SessionSearchMatch>
}

/** A finished full-text search and the request it answered. */
export interface SessionContentSearch {
  request: SessionSearchOptions
  matches: SessionSearchMatch[]
}

/**
 * Group sessions by project, keeping input order inside a group and dropping a
 * session already seen. Groups are sorted by their newest session.
 */
export function groupSessionsByProject(sessions: Iterable<SessionListItem>): SessionGroup[] {
  const groups = new Map<string, { projectPath: string; sessions: SessionListItem[]; seenPaths: Set<string> }>()
  for (const session of sessions) {
    const projectPath = session.projectPath || UNKNOWN_PROJECT_GROUP
    const projectKey = pathGroupKey(projectPath)
    let group = groups.get(projectKey)
    if (!group) {
      group = { projectPath, sessions: [], seenPaths: new Set() }
      groups.set(projectKey, group)
    }
    const sessionKey = pathGroupKey(session.path)
    if (group.seenPaths.has(sessionKey)) continue
    group.seenPaths.add(sessionKey)
    group.sessions.push(session)
  }

  const latest = (rows: readonly SessionListItem[]): number => Math.max(...rows.map((s) => s.lastModified))
  return Array.from(groups.values(), ({ projectPath, sessions }): SessionGroup => [projectPath, sessions]).sort(
    (a, b) => latest(b[1]) - latest(a[1])
  )
}

/**
 * The full-text search the session panel runs, or null when it runs none: the
 * query is too short, or the Current scope has no workspace and lists nothing.
 */
export function sessionSearchRequest(input: {
  query: string
  scope: 'all' | 'current'
  workspacePath: string | undefined
  includeArchived: boolean
}): SessionSearchOptions | null {
  const query = sessionSearchQuery(input.query)
  if (query === null) return null
  if (input.scope === 'all') return { query, includeArchived: input.includeArchived }
  if (!input.workspacePath) return null
  return { query, projectPath: input.workspacePath, includeArchived: input.includeArchived }
}

/**
 * Matches for `request`: none when there is no request, null while the latest
 * finished search answered an older request (the new one is still running).
 */
export function currentSearchMatches(
  search: SessionContentSearch | null,
  request: SessionSearchOptions | null
): readonly SessionSearchMatch[] | null {
  if (!request) return []
  if (!search) return null
  const { request: answered } = search
  const current =
    answered.query === request.query &&
    answered.projectPath === request.projectPath &&
    answered.includeArchived === request.includeArchived
  return current ? search.matches : null
}

/**
 * Merge title/project-filtered session groups with full-text message matches.
 * Sessions that matched only by conversation content (including older sessions
 * outside the initial 100-row list) are added under their project group, and
 * every content match is indexed by normalized session path for snippet rendering.
 */
export function mergeSessionSearchGroups(
  titleGroups: readonly SessionGroup[],
  contentMatches: readonly SessionSearchMatch[]
): MergedSessionSearchResult {
  const matchByPath = new Map<string, SessionSearchMatch>()
  for (const match of contentMatches) {
    matchByPath.set(pathGroupKey(match.session.path), match)
  }

  if (contentMatches.length === 0) {
    return { groups: titleGroups.map(([project, rows]) => [project, rows]), matchByPath }
  }

  const titleSessions = titleGroups.flatMap(([, rows]) => rows)
  const groups = groupSessionsByProject([...titleSessions, ...contentMatches.map((match) => match.session)])
  for (const [, rows] of groups) rows.sort((a, b) => b.lastModified - a.lastModified)
  return { groups, matchByPath }
}
