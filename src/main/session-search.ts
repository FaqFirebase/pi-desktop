import { stat } from 'fs/promises'
import type { SessionListItem, SessionSearchMatch } from '../shared/ipc-contracts'
import { findCaseInsensitiveMatches } from '../shared/case-insensitive-matches'
import { streamJsonlRecords } from './session-jsonl'
import { mapWithConcurrency } from './map-concurrent'

export const MIN_SESSION_SEARCH_QUERY_LENGTH = 2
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

/**
 * Extract plain searchable text from a Pi/OMP message record's `content` field.
 * Only user and assistant text blocks are included (thinking, tool calls, and
 * binary/image payloads are skipped so matches stay relevant to conversation text).
 */
export function extractConversationMessage(
  record: Record<string, unknown>
): { role: 'user' | 'assistant'; text: string } | null {
  if (record.type !== 'message') return null
  const message = record.message
  if (!message || typeof message !== 'object' || Array.isArray(message)) return null
  const { role, content } = message as { role?: unknown; content?: unknown }
  if (role !== 'user' && role !== 'assistant') return null

  if (typeof content === 'string') {
    const trimmed = content.trim()
    return trimmed ? { role, text: trimmed } : null
  }
  if (!Array.isArray(content)) return null

  const parts: string[] = []
  for (const block of content) {
    if (!block || typeof block !== 'object' || Array.isArray(block)) continue
    const item = block as { type?: unknown; text?: unknown }
    if (item.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
      parts.push(item.text)
    }
  }
  if (parts.length === 0) return null
  return { role, text: parts.join('\n') }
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
 * Returns null when there are no matches, the file is missing/unreadable, or it
 * exceeds `maxFileBytes`.
 */
export async function searchSessionFile(
  filePath: string,
  query: string,
  maxFileBytes: number = MAX_SESSION_SEARCH_FILE_BYTES
): Promise<SessionContentHit | null> {
  const trimmed = query.trim()
  if (trimmed.length < MIN_SESSION_SEARCH_QUERY_LENGTH) return null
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
 * ordering in the result.
 */
export async function searchSessionsContent(
  candidates: readonly SessionListItem[],
  query: string,
  options: { limit?: number; maxFiles?: number; maxFileBytes?: number } = {}
): Promise<SessionSearchMatch[]> {
  const trimmed = query.trim()
  if (trimmed.length < MIN_SESSION_SEARCH_QUERY_LENGTH) return []

  const limit = Math.max(1, Math.min(options.limit ?? DEFAULT_SESSION_SEARCH_LIMIT, MAX_SESSION_SEARCH_LIMIT))
  const maxFiles = Math.max(1, options.maxFiles ?? MAX_SESSION_SEARCH_FILES)
  const maxFileBytes = options.maxFileBytes ?? MAX_SESSION_SEARCH_FILE_BYTES
  const slice = candidates.slice(0, maxFiles)

  let foundCount = 0
  const hits = await mapWithConcurrency(slice, SEARCH_CONCURRENCY, async (session): Promise<SessionSearchMatch | null> => {
    if (foundCount >= limit) return null
    const hit = await searchSessionFile(session.path, trimmed, maxFileBytes)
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

  return hits.filter((item): item is SessionSearchMatch => item !== null).slice(0, limit)
}
