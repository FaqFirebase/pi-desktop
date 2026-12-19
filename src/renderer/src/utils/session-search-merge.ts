import type { SessionListItem, SessionSearchMatch } from '../../../shared/ipc-contracts'
import { pathGroupKey } from '../../../shared/path-compare'

export interface MergedSessionSearchResult {
  groups: [string, SessionListItem[]][]
  matchByPath: Map<string, SessionSearchMatch>
}

/**
 * Merge title/project-filtered session groups with full-text message matches.
 * Sessions that matched only by conversation content (including older sessions
 * outside the initial 100-row list) are added under their project group, and
 * every content match is indexed by normalized session path for snippet rendering.
 */
export function mergeSessionSearchGroups(
  titleGroups: readonly [string, SessionListItem[]][],
  contentMatches: readonly SessionSearchMatch[]
): MergedSessionSearchResult {
  const matchByPath = new Map<string, SessionSearchMatch>()
  for (const match of contentMatches) {
    matchByPath.set(pathGroupKey(match.session.path), match)
  }

  if (contentMatches.length === 0) {
    return { groups: titleGroups.map(([project, rows]) => [project, rows]), matchByPath }
  }

  const groupMap = new Map<string, { projectPath: string; sessions: SessionListItem[]; seenPaths: Set<string> }>()

  const addSession = (projectPath: string, session: SessionListItem): void => {
    const projectKey = pathGroupKey(projectPath || 'unknown')
    let bucket = groupMap.get(projectKey)
    if (!bucket) {
      bucket = { projectPath: projectPath || 'unknown', sessions: [], seenPaths: new Set() }
      groupMap.set(projectKey, bucket)
    }
    const sessionKey = pathGroupKey(session.path)
    if (bucket.seenPaths.has(sessionKey)) return
    bucket.seenPaths.add(sessionKey)
    bucket.sessions.push(session)
  }

  for (const [projectPath, sessions] of titleGroups) {
    for (const session of sessions) addSession(projectPath, session)
  }
  for (const match of contentMatches) {
    addSession(match.session.projectPath || 'unknown', match.session)
  }

  const groups: [string, SessionListItem[]][] = Array.from(groupMap.values())
    .map(({ projectPath, sessions }) => {
      sessions.sort((a, b) => b.lastModified - a.lastModified)
      return [projectPath, sessions] as [string, SessionListItem[]]
    })
    .sort((a, b) => {
      const aLatest = Math.max(...a[1].map((s) => s.lastModified))
      const bLatest = Math.max(...b[1].map((s) => s.lastModified))
      return bLatest - aLatest
    })

  return { groups, matchByPath }
}
