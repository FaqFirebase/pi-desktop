import { stat } from 'fs/promises'
import type { SessionListItem, SessionSearchMatch } from '../shared/ipc-contracts'
import { findCaseInsensitiveMatches } from '../shared/case-insensitive-matches'
import { isHiddenUserMessage } from '../shared/continue-turn'
import { skillCommandText } from '../shared/expanded-commands'
import { stripInjectedPreamble } from '../shared/session-preview'
import { sessionSearchQuery } from '../shared/session-search-query'
import { streamJsonlRecords } from './session-jsonl'
import { mapWithConcurrency } from './map-concurrent'
import { contentText, isUserMessageRecord, userMessageText } from './session-metadata'

export const DEFAULT_SESSION_SEARCH_LIMIT = 40
export const MAX_SESSION_SEARCH_LIMIT = 100
export const MAX_SESSION_SEARCH_FILES = 500
export const MAX_SESSION_SEARCH_FILE_BYTES = 16 * 1024 * 1024
const SEARCH_CONCURRENCY = 8
const SNIPPET_BEFORE = 48
const SNIPPET_AFTER = 92

export interface SessionContentHit {
  role: 'user' | 'assistant'
  snippet: string
  matchStart: number
  matchLength: number
  matchCount: number
}

/** Options shared by the file and the multi-session search. */
export interface SessionSearchScanOptions {
  maxFileBytes?: number
  /** Aborted when a newer search replaces this one: the scan stops and finds nothing. */
  signal?: AbortSignal
}

/**
 * The searchable text of a Pi/OMP message record, as the chat shows it: only
 * text blocks of user and assistant messages (no thinking, tool calls or
 * images), no user message the chat hides, and a user message without the
 * text the engine or the GUI injected into it.
 */
export function extractConversationMessage(
  record: Record<string, unknown>
): { role: 'user' | 'assistant'; text: string } | null {
  if (isUserMessageRecord(record)) {
    const text = userMessageText(record)
    if (text === null || isHiddenUserMessage(record.message, text)) return null
    return { role: 'user', text: skillCommandText(text) ?? stripInjectedPreamble(text) }
  }
  if (record.type !== 'message') return null
  const message = record.message
  if (typeof message !== 'object' || message === null) return null
  const { role, content } = message as { role?: unknown; content?: unknown }
  if (role !== 'assistant') return null
  const text = contentText(content)
  return text ? { role, text } : null
}

/**
 * Build a single-line snippet centered around the match at `rawIndex`, with
 * normalized whitespace and exact UTF-16 `matchStart` / `matchLength` offsets
 * inside the returned snippet.
 */
export function buildSearchSnippet(
  text: string,
  rawIndex: number,
  queryLength: number
): { snippet: string; matchStart: number; matchLength: number } {
  const windowStart = Math.max(0, rawIndex - SNIPPET_BEFORE)
  const windowEnd = Math.min(text.length, rawIndex + queryLength + SNIPPET_AFTER)
  const beforeRaw = text.slice(windowStart, rawIndex)
  const matchedRaw = text.slice(rawIndex, rawIndex + queryLength)
  const afterRaw = text.slice(rawIndex + queryLength, windowEnd)

  const collapse = (s: string) => s.replace(/\s+/g, ' ')
  const before = (windowStart > 0 ? '…' : '') + collapse(beforeRaw).replace(/^\s+/, '')
  const matched = collapse(matchedRaw)
  const after = collapse(afterRaw).replace(/\s+$/, '') + (windowEnd < text.length ? '…' : '')

  return {
    snippet: before + matched + after,
    matchStart: before.length,
    matchLength: matched.length,
  }
}

/**
 * Stream a single session JSONL file and search its user/assistant messages for
 * `query` (trimmed). Uses `findCaseInsensitiveMatches` so characters whose
 * lowercased form changes length (e.g. 'İ') keep exact original UTF-16 offsets.
 * Returns null when there are no matches, the file is missing/unreadable, it
 * exceeds `maxFileBytes`, or `signal` aborts the scan.
 */
export async function searchSessionFile(
  filePath: string,
  query: string,
  { maxFileBytes = MAX_SESSION_SEARCH_FILE_BYTES, signal }: SessionSearchScanOptions = {}
): Promise<SessionContentHit | null> {
  const trimmed = sessionSearchQuery(query)
  if (trimmed === null) return null
  try {
    const fileStat = await stat(filePath)
    if (fileStat.size > maxFileBytes) return null
  } catch {
    return null
  }

  let firstHit: { role: 'user' | 'assistant'; snippet: string; matchStart: number; matchLength: number } | null = null
  let matchCount = 0

  try {
    for await (const { record } of streamJsonlRecords(filePath)) {
      if (signal?.aborted) return null
      const msg = extractConversationMessage(record)
      if (!msg) continue
      const matches = findCaseInsensitiveMatches(msg.text, trimmed)
      if (matches.length === 0) continue

      if (!firstHit) {
        const first = matches[0]
        firstHit = {
          role: msg.role,
          ...buildSearchSnippet(msg.text, first.start, first.end - first.start),
        }
      }

      matchCount += matches.length
    }
  } catch {
    return null
  }

  if (!firstHit) return null
  return { ...firstHit, matchCount }
}

/**
 * Search across a list of candidate sessions (expected sorted newest-first).
 * Stops scanning once `limit` matches are collected and preserves newest-first
 * ordering in the result. An aborted search returns no matches.
 */
export async function searchSessionsContent(
  candidates: readonly SessionListItem[],
  query: string,
  options: SessionSearchScanOptions & { limit?: number; maxFiles?: number } = {}
): Promise<SessionSearchMatch[]> {
  const trimmed = sessionSearchQuery(query)
  if (trimmed === null) return []

  const limit = Math.max(1, Math.min(options.limit ?? DEFAULT_SESSION_SEARCH_LIMIT, MAX_SESSION_SEARCH_LIMIT))
  const maxFiles = Math.max(1, options.maxFiles ?? MAX_SESSION_SEARCH_FILES)
  const { maxFileBytes, signal } = options
  const slice = candidates.slice(0, maxFiles)

  let foundCount = 0
  const hits = await mapWithConcurrency(slice, SEARCH_CONCURRENCY, async (session): Promise<SessionSearchMatch | null> => {
    if (foundCount >= limit || signal?.aborted) return null
    const hit = await searchSessionFile(session.path, trimmed, { maxFileBytes, signal })
    if (!hit) return null
    foundCount++
    return {
      session,
      role: hit.role,
      snippet: hit.snippet,
      matchStart: hit.matchStart,
      matchLength: hit.matchLength,
      matchCount: hit.matchCount,
    }
  })

  if (signal?.aborted) return []
  return hits.filter((item): item is SessionSearchMatch => item !== null).slice(0, limit)
}

/**
 * One search in flight per key (a renderer): starting a search aborts the
 * older one for the same key, so fast typing never stacks full scans.
 */
export function createLatestSearchSignals<Key>() {
  const controllers = new Map<Key, AbortController>()
  return {
    /** Abort the key's running search and return the signal of the new one. */
    begin(key: Key): AbortSignal {
      controllers.get(key)?.abort()
      const controller = new AbortController()
      controllers.set(key, controller)
      return controller.signal
    },
    /** Forget a finished search, unless a newer one for the key replaced it. */
    end(key: Key, signal: AbortSignal): void {
      if (controllers.get(key)?.signal === signal) controllers.delete(key)
    },
  }
}
