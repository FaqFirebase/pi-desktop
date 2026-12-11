export interface TextMatch {
  /** Offset of the first matched character in the original text. */
  start: number
  /** Offset just past the last matched character in the original text. */
  end: number
}

interface FoldedText {
  folded: string
  /** Original span of the character each folded code unit came from. */
  sourceStart: number[]
  sourceEnd: number[]
}

// Lowercase one character at a time: some characters change length when
// lowercased ('İ' becomes two code units), so offsets in a lowercased copy
// do not line up with the original text. Folding per character keeps a map
// back to the original offsets, and folds the query the same way.
function foldCase(text: string): FoldedText {
  let folded = ''
  const sourceStart: number[] = []
  const sourceEnd: number[] = []
  let start = 0
  for (const char of text) {
    const lower = char.toLowerCase()
    const end = start + char.length
    for (let unit = 0; unit < lower.length; unit++) {
      sourceStart.push(start)
      sourceEnd.push(end)
    }
    folded += lower
    start = end
  }
  return { folded, sourceStart, sourceEnd }
}

/** Every case-insensitive match of `query` in `text`, as offsets into `text`. */
export function findCaseInsensitiveMatches(text: string, query: string): TextMatch[] {
  const needle = foldCase(query).folded
  if (!needle) return []
  const { folded, sourceStart, sourceEnd } = foldCase(text)
  const matches: TextMatch[] = []
  for (let at = folded.indexOf(needle); at !== -1; at = folded.indexOf(needle, at + needle.length)) {
    matches.push({ start: sourceStart[at], end: sourceEnd[at + needle.length - 1] })
  }
  return matches
}
