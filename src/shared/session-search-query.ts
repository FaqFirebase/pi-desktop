/** Shorter queries match nearly every transcript, so they search nothing. */
export const MIN_SESSION_SEARCH_QUERY_LENGTH = 2

/** The trimmed query a full-text session search runs with, or null when it is too short. */
export function sessionSearchQuery(raw: string): string | null {
  const query = raw.trim()
  return query.length >= MIN_SESSION_SEARCH_QUERY_LENGTH ? query : null
}
