import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import type { AdvisorNote, AgentLedger, AgentUsage, MonitorRole } from '../shared/agent-monitor'
import { totalTokenUsage } from '../shared/token-usage'
import { isObject } from './ipc/validation'
import { createSerialQueue } from './serial-queue'
import { JSONL_STREAM_YIELD_LINES } from './session-jsonl'
import { isSessionArtifactDir, JSONL_EXTENSION, pathsEqual, sessionIdFromPath } from './session-paths'

// Catch up over multiple polls, rather than letting one long session monopolize Electron.
const FILE_WINDOW = 8 * 1024 * 1024
const POLL_BYTES = 16 * 1024 * 1024
const MAX_ARTIFACTS = 96
const MAX_DIRECTORY_ENTRIES = 2048
const MAX_NOTES = 32
const MAX_NOTE_CHARS = 4000
const MAX_ENTRY_IDS = 16_384
const OVERLAP = 512
const ADVISOR_FILE = /^__advisor(?:\.([a-zA-Z0-9_-]{1,100}))?\.jsonl$/
const TASK_FILE = /^([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})\.jsonl$/
const TRAVERSAL = /(?:^|[\\/])\.\.(?:[\\/]|$)/

type Row = Record<string, unknown>
type Source = { kind: 'main' | 'advisor' | 'task'; path: string; name: string }
interface Owner { path: string; id: string }
interface Journal {
  stat: BigIntStats
  id: string
  /** First unconsumed byte; an incomplete final record is reread after an append. */
  offset: number
  scanned: number
  boundary: string
  skipping: boolean
  partial: boolean
  entries: Set<string>
  own?: AgentUsage
  roles: AgentLedger['usage']
  notes: AdvisorNote[]
}

function emptyUsage(): AgentUsage {
  return { tokens: null, cost: null }
}

function amount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function components(value: Row): number | null {
  const input = amount(value.input)
  const output = amount(value.output)
  const cacheRead = amount(value.cacheRead)
  const cacheWrite = amount(value.cacheWrite)
  if (input === null && output === null && cacheRead === null && cacheWrite === null) return null
  return totalTokenUsage({ input: input ?? 0, output: output ?? 0, cacheRead: cacheRead ?? 0, cacheWrite: cacheWrite ?? 0 })
}

function time(value: unknown): number | undefined {
  return amount(typeof value === 'string' ? Date.parse(value) : value) ?? undefined
}

function modelName(row: Row): string | undefined {
  const { model, provider } = row
  if (typeof model !== 'string' || !/^[^\s<>]{1,256}$/.test(model)) return undefined
  return typeof provider === 'string' && /^[\w.-]{1,80}$/.test(provider) && !model.startsWith(`${provider}/`)
    ? `${provider}/${model}` : model
}

function add(target: AgentUsage, source: AgentUsage): void {
  if (source.tokens !== null) target.tokens = (target.tokens ?? 0) + source.tokens
  if (source.cost !== null) target.cost = (target.cost ?? 0) + source.cost
  if ((source.lastUsed ?? 0) >= (target.lastUsed ?? 0)) {
    if (source.model) target.model = source.model
    if (source.lastUsed !== undefined) target.lastUsed = source.lastUsed
  }
}

function recordUsage(journal: Journal, target: AgentUsage, row: Row, timestamp: unknown): void {
  const usage = isObject(row.usage) ? row.usage : {}
  const tokens = amount(usage.totalTokens) ?? components(usage)
  const cost = isObject(usage.cost) ? amount(usage.cost.total) ?? components(usage.cost) : amount(usage.cost)
  if (tokens === null || cost === null) journal.partial = true
  add(target, { tokens, cost, model: modelName(row), lastUsed: time(row.timestamp) ?? time(timestamp) })
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'" }
function decodeXml(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos|#39);/g, (_, entity: string) => XML_ENTITIES[entity])
}

/** Only the primary's delivered advisor events are authoritative. The advisor's own
 * prompts, reasoning and even advise tool calls can include rejected or displaced notes. */
function recordAdvice(journal: Journal, row: Row, timestamp: unknown): void {
  if ((row.attribution !== undefined && row.attribution !== 'agent') || row.accepted === false) return
  const when = time(row.timestamp) ?? time(timestamp)
  function keep(text: unknown, severity: unknown = 'nit', advisor?: unknown): void {
    if (severity !== 'nit' && severity !== 'concern' && severity !== 'blocker') return
    const body = typeof text === 'string' ? text.trim() : ''
    if (!body) return
    const note: AdvisorNote = { text: body.slice(0, MAX_NOTE_CHARS), severity }
    if (typeof advisor === 'string' && advisor.trim()) note.advisor = advisor.trim().slice(0, 120)
    if (when !== undefined) note.timestamp = when
    if (journal.notes.length === MAX_NOTES) journal.notes.shift()
    journal.notes.push(note)
  }

  // Current OMP writes both details.notes and an XML rendering of the same batch.
  const details = isObject(row.details) ? row.details : isObject(row.data) ? row.data : undefined
  if (details?.accepted === false) return
  if (details && (Array.isArray(details.notes) || typeof details.note === 'string')) {
    for (const item of Array.isArray(details.notes) ? details.notes : [details]) {
      if (isObject(item) && item.accepted !== false) keep(item.note, item.severity, item.advisor ?? item.advisorName)
    }
    return
  }
  function fromXml(content: string): void {
    for (const match of content.matchAll(/<advisory((?:\s[^<>]*)?)>([^<]*)<\/advisory>/g)) {
      if (/\saccepted=["']false["']/.test(match[1])) continue
      const severity = /\sseverity=["']([^"']+)["']/.exec(match[1])?.[1]
      const advisor = /\sadvisor=["']([^"']+)["']/.exec(match[1])?.[1]
      keep(decodeXml(match[2]), severity, advisor && decodeXml(advisor))
    }
  }
  if (typeof row.content === 'string') fromXml(row.content)
  else if (Array.isArray(row.content)) {
    for (const block of row.content) {
      if (isObject(block) && block.type === 'text' && typeof block.text === 'string') fromXml(block.text)
    }
  }
}

function consume(journal: Journal, source: Source, row: Row): void {
  const message = row.type === 'message' && isObject(row.message) ? row.message : undefined
  const custom = row.type === 'custom_message' || row.type === 'custom' ? row : message?.role === 'custom' ? message : undefined
  const advice = source.kind === 'main' && custom?.customType === 'advisor'
  const role = row.type === 'model_usage' ? row.role : undefined
  const sideRole = role === 'smol' || role === 'slow' || role === 'advisor' ? role : undefined
  const assistant = message?.role === 'assistant'
  const ownerCall = role === 'main' || role === 'default' || (source.kind === 'task' && role === 'task')
  if (!advice && !assistant && !sideRole && !ownerCall) return

  if (typeof row.id === 'string' && row.id.length <= 128) {
    if (journal.entries.has(row.id)) return
    if (journal.entries.size === MAX_ENTRY_IDS) journal.entries.delete(journal.entries.values().next().value!)
    journal.entries.add(row.id)
  }
  if (advice) {
    recordAdvice(journal, custom, row.timestamp)
    return
  }
  // A model id alone never implies a role. In particular, reusing the main model
  // for a task or advisor doesn't move its assistant messages into the main total.
  const target = sideRole && !(sideRole === 'advisor' && source.kind === 'advisor')
    ? journal.roles[sideRole] ??= emptyUsage()
    : journal.own ??= emptyUsage()
  recordUsage(journal, target, assistant ? message : row, row.timestamp)
}

function validHeader(row: Row, source: Source, owner?: Owner): row is Row & { id: string } {
  if (row.type !== 'session' || typeof row.id !== 'string' || !row.id || row.id.length > 256) return false
  if (!owner) return !isSessionArtifactDir(source.name) || source.name.endsWith(`_${row.id}`)
  if (row.id === owner.id) return false
  // Task headers point to the parent by path or id. Never follow an on-disk path.
  const parent = row.parentSession
  if (parent !== undefined && parent !== owner.id && !(typeof parent === 'string' && isAbsolute(parent)
    && !TRAVERSAL.test(parent) && pathsEqual(resolve(parent), owner.path))) return false
  if (source.kind === 'task') return parent !== undefined && (row.forkTrigger === 'task' || row.forkTrigger === undefined)
  return row.forkTrigger === undefined
}

function fingerprint(bytes: Buffer, end: number): string {
  return createHash('sha256').update(bytes.subarray(Math.max(0, end - OVERLAP), end)).digest('hex')
}

/** Consume a bounded window, retaining only counters, accepted advice and a boundary
 * digest. Neither a split UTF-8 code point nor an unfinished object advances offset. */
async function parseWindow(journal: Journal, source: Source, owner: Owner | undefined, bytes: Buffer, overlap: number): Promise<boolean> {
  const end = journal.offset + bytes.length - overlap
  const eof = end === Number(journal.stat.size)
  let start = overlap
  let rows = 0
  while (start < bytes.length) {
    if (++rows % JSONL_STREAM_YIELD_LINES === 0) await yieldToEventLoop()
    const newline = bytes.indexOf(10, start)
    if (newline < 0 && (!eof || journal.skipping)) {
      // Discard a record that cannot fit even in a fresh window, then resync at LF.
      if (journal.skipping || bytes.length - start >= FILE_WINDOW) {
        journal.partial = journal.skipping = true
        start = bytes.length
      }
      break
    }
    const next = newline < 0 ? bytes.length : newline + 1
    if (journal.skipping) journal.skipping = false
    else {
      const line = bytes.toString('utf8', start, newline < 0 ? next : newline)
      if (line.trim()) {
        let row: unknown
        try { row = JSON.parse(line) } catch {
          if (newline < 0) break
        }
        if (!journal.id) {
          if (!isObject(row)) return false
          if (row.type !== 'title') {
            if (!validHeader(row, source, owner)) return false
            journal.id = row.id
          }
        } else if (!isObject(row)) journal.partial = true
        else if (row.type === 'session') return false
        else consume(journal, source, row)
      }
    }
    start = next
  }
  journal.offset += start - overlap
  journal.scanned = end
  journal.boundary = fingerprint(bytes, start)
  return Boolean(journal.id)
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs
}

// the entry itself is no link; linked parent folders (/home -> /var/home, a linked ~/.omp) are fine
async function isOwnEntry(path: string): Promise<boolean> {
  const [target, parent] = await Promise.all([realpath(path), realpath(dirname(path))])
  return pathsEqual(target, join(parent, basename(path)))
}

interface Budget { remaining: number; deferred: boolean }
async function readJournal(source: Source, owner: Owner | undefined, cached: Journal | undefined, budget: Budget): Promise<Journal | undefined> {
  const stat = await lstat(source.path, { bigint: true })
  if (!stat.isFile() || stat.nlink !== 1n || !await isOwnEntry(source.path)) return
  const size = Number(stat.size)
  if (cached) {
    const same = sameFile(cached.stat, stat)
    const unchanged = same && cached.stat.size === stat.size
      && cached.stat.mtimeNs === stat.mtimeNs && cached.stat.ctimeNs === stat.ctimeNs
    if (unchanged && cached.scanned === size) return cached
    if (!same || (!unchanged && stat.size <= cached.stat.size)) cached = undefined
  }
  if (budget.remaining === 0) {
    budget.deferred = true
    return cached
  }

  const handle = await open(source.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = await handle.stat({ bigint: true })
    if (!sameFile(opened, stat) || opened.nlink !== 1n || !opened.isFile()) return
    // A truncate + rewrite can grow the very same inode between polls. Recheck
    // the consumed boundary before adding the new bytes to its previous totals.
    while (budget.remaining > 0) {
      const journal: Journal = cached ?? {
        stat, id: '', offset: 0, scanned: 0, boundary: '', partial: false, skipping: false,
        entries: new Set(), roles: {}, notes: [],
      }
      const overlap = Math.min(OVERLAP, journal.offset)
      const count = Math.min(size - journal.offset, FILE_WINDOW, budget.remaining)
      const bytes = Buffer.allocUnsafe(overlap + count)
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, journal.offset - overlap)
      budget.remaining -= count
      if (bytesRead !== bytes.length) return
      if (overlap && fingerprint(bytes, overlap) !== journal.boundary) {
        cached = undefined
        continue
      }
      journal.stat = stat
      return await parseWindow(journal, source, owner, bytes, overlap) ? journal : undefined
    }
  } finally {
    await handle.close()
  }
}

async function artifacts(path: string, ledger: AgentLedger): Promise<Source[]> {
  const directory = path.slice(0, -JSONL_EXTENSION.length)
  const items: Source[] = []
  try {
    if (!(await lstat(directory)).isDirectory() || !await isOwnEntry(directory)) {
      ledger.partial = true
      return items
    }
    let visited = 0
    for await (const entry of await opendir(directory)) {
      if (++visited > MAX_DIRECTORY_ENTRIES) { ledger.partial = true; break }
      if (entry.name === 'changes.jsonl') continue // OMP's file-change journal, not a subagent.
      const advisor = ADVISOR_FILE.exec(entry.name)
      const task = TASK_FILE.exec(entry.name)?.[1]
      if (!advisor && (!task || isSessionArtifactDir(task))) continue
      if (!entry.isFile()) { ledger.partial = true; continue }
      items.push({ kind: advisor ? 'advisor' : 'task', name: advisor ? advisor[1] ?? 'Advisor' : task!, path: join(directory, entry.name) })
    }
  } catch (error) {
    // The artifacts directory is optional until the first task/advisor run.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') ledger.partial = true
  }
  items.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name))
  if (items.length > MAX_ARTIFACTS) { ledger.partial = true; items.length = MAX_ARTIFACTS }
  return items
}

function merge(ledger: AgentLedger, source: Source, journal: Journal): void {
  if (journal.partial || journal.offset < Number(journal.stat.size)) ledger.partial = true
  for (const role of Object.keys(journal.roles) as MonitorRole[]) {
    add(ledger.usage[role] ??= emptyUsage(), journal.roles[role]!)
  }
  const own = journal.own ?? emptyUsage()
  if (source.kind === 'task') ledger.tasks[source.name] = { ...own }
  else if (source.kind === 'advisor') {
    ledger.advisors.push({ name: source.name, ...own })
    if (journal.own) add(ledger.usage.advisor ??= emptyUsage(), own)
  } else {
    if (journal.own) ledger.usage.main = { ...own }
    ledger.notes = journal.notes.map(note => ({ ...note }))
  }
}

/** One reader per RPC manager. Its main session path is manager-owned, never a
 * renderer argument. A switch drops every cursor, including those of absent files. */
export function createAgentLedgerReader(): (sessionPath: string | null) => Promise<AgentLedger> {
  const serialize = createSerialQueue()
  let cache = new Map<string, Journal>()
  let active: string | null = null
  return sessionPath => serialize(async () => {
    const ledger: AgentLedger = { usage: {}, advisors: [], tasks: {}, notes: [], partial: false }
    const previous = cache
    cache = new Map()
    if (active !== sessionPath) previous.clear()
    active = sessionPath
    const name = sessionPath && sessionIdFromPath(sessionPath)
    if (!sessionPath || !name || !isAbsolute(sessionPath) || TRAVERSAL.test(sessionPath)
      || !sessionPath.endsWith(JSONL_EXTENSION) || /[:\\/]|[. ]$/.test(name)) return { ...ledger, partial: true }
    const path = resolve(sessionPath)
    const budget = { remaining: POLL_BYTES, deferred: false }
    const seen = new Set<string>()
    async function read(source: Source, owner?: Owner): Promise<Journal | undefined> {
      let journal: Journal | undefined
      try { journal = await readJournal(source, owner, previous.get(source.path), budget) } catch (error) {
        if (!(error as NodeJS.ErrnoException).code) throw error
      }
      if (!journal || seen.has(journal.id)) { ledger.partial = true; return }
      cache.set(source.path, journal)
      seen.add(journal.id)
      merge(ledger, source, journal)
      return journal
    }
    const main = await read({ kind: 'main', path, name })
    if (!main) return ledger
    if (previous.get(path)?.id !== main.id) previous.clear()
    const owner = { path, id: main.id }
    for (const item of await artifacts(path, ledger)) await read(item, owner)
    if (budget.deferred) ledger.partial = true
    for (const file of previous.keys()) if (!cache.has(file)) ledger.partial = true
    return ledger
  })
}
