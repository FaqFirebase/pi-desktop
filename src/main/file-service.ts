import { readdir, stat, lstat, readFile, writeFile, realpath } from 'fs/promises'
import { watch as fsWatch, type Dirent } from 'fs'
import { join, extname, basename, resolve, relative, isAbsolute, sep, dirname } from 'path'
import { execFile, type ExecFileOptions } from 'child_process'
import { promisify } from 'util'
import { homedir } from 'os'
import { describeWriteError } from './fs-errors'
import { appLog } from './app-log'
import { WHOLE_WORKSPACE_CHANGE_PATH, type FileChangeEvent, type FileTreeNode } from '../shared/ipc-contracts'
import { watchGitHead } from './git-head-watcher'
import { watchFolderTree } from './folder-tree-watcher'
import { parsePorcelainZEntries } from './git-conveyor'
import { gitProcessEnv } from './git-worktree'
import {
  GIT_DIFF_NEW_SIDE, GIT_DIFF_OLD_SIDE, canDiscardGitPatch, gitDiffArgs, gitDiffPaths, quoteGitPath, splitGitDiff,
  workspaceRelativeGitPath,
} from '../shared/git-diff'
import { i18n, t, tEnglish, type Translate } from '../shared/i18n'

const execFileAsync = promisify(execFile)

/** Run git with English messages, the wording `isBenignGitError` matches. */
function execGit(args: string[], options: ExecFileOptions): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', args, { ...options, encoding: 'utf8', env: gitProcessEnv() })
}

// execFile kills the child past 1 MiB of stdout by default, which a
// whole-worktree status or diff on a repo with many changes easily exceeds.
const GIT_OUTPUT_MAX_BUFFER_BYTES = 64 * 1024 * 1024

const PARENT_ESCAPE = '..'

const WORKSPACE_ESCAPE_KEYS = {
  read: 'errors.fileService.refusedRead',
  write: 'errors.fileService.refusedWrite',
} as const satisfies Record<'read' | 'write', string>

const NOT_GIT_REPO_RE = /not a git repository/i
// Bare repos: rev-parse succeeds but status/diff refuse to run.
const NO_WORK_TREE_RE = /must be run in a work tree/i

/** Status column of a `git status --porcelain` row: unchanged, or an untracked file. */
const STATUS_UNCHANGED = ' '
const STATUS_UNTRACKED = '?'

/** `git diff` reads paths as names, never as globs: `[id].tsx` is one file. */
const LITERAL_PATHSPECS = '--literal-pathspecs'
// The diff shows an untracked file's lines only while it stays small: a new
// repository without a .gitignore can hold a whole node_modules untracked.
const MAX_UNTRACKED_DIFF_FILE_BYTES = 512 * 1024
const MAX_UNTRACKED_DIFF_TOTAL_BYTES = 8 * 1024 * 1024
// Git's own test for a binary file: a NUL byte near the start.
const BINARY_SNIFF_BYTES = 8000
const NUL_BYTE = 0
// The code editor opens text files up to this size; a save writes the text back.
const MAX_EDITOR_FILE_BYTES = 16 * 1024 * 1024
const BYTES_PER_MEGABYTE = 1024 * 1024

function isBinaryContent(content: Buffer): boolean {
  return content.subarray(0, BINARY_SNIFF_BYTES).includes(NUL_BYTE)
}

/**
 * A file system error (it carries an errno code) on one entry of a folder, or
 * on the folder itself: a dangling symlink, an entry deleted since the folder
 * was read, one this user may not read, a locked file (Windows EBUSY), or a
 * stale network or FUSE mount (ENOTCONN, ESTALE, EIO). It costs that entry
 * only. Any other error is a bug and propagates.
 */
export function isUnlistableEntryError(error: unknown): boolean {
  return typeof (error as NodeJS.ErrnoException | null)?.code === 'string'
}

/**
 * True for git errors that just mean "no git information here": the workspace
 * is not a repo (or a bare one), or the machine has no git binary. All are
 * normal configurations and must keep producing empty results, not errors.
 */
export function isBenignGitError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const { code, stderr, message } = err as { code?: unknown; stderr?: unknown; message?: unknown }
  if (code === 'ENOENT') return true
  const text = `${typeof stderr === 'string' ? stderr : ''} ${typeof message === 'string' ? message : ''}`
  return NOT_GIT_REPO_RE.test(text) || NO_WORK_TREE_RE.test(text)
}

/**
 * Compact failure text for a git subcommand: first stderr line, else message.
 * `t` defaults to the interface language; the log passes `tEnglish`.
 */
export function describeGitError(operation: string, err: unknown, t: Translate = i18n.t): string {
  const { stderr, message } = (err ?? {}) as { stderr?: unknown; message?: unknown }
  const stderrLine = typeof stderr === 'string' ? stderr.trim().split('\n')[0] : ''
  const detail = stderrLine || (typeof message === 'string' ? message : String(err))
  return t('errors.git.commandFailedWithDetail', { command: `git ${operation}`, detail })
}

// One log entry per workspace+operation per run — git status is polled every
// few seconds, so an unguarded log would flood the file.
const gitErrorLogged = new Set<string>()

/**
 * True when `filePath` (absolute or workspace-relative) resolves to a location
 * strictly inside `workspacePath`. Pure and synchronous; covers parent-directory
 * traversal and Windows cross-drive paths. Symlink escapes are checked
 * separately via realpath in the read/write paths.
 */
export function isPathInsideWorkspace(workspacePath: string, filePath: string): boolean {
  const fullPath = isAbsolute(filePath) ? filePath : join(workspacePath, filePath)
  const rel = relative(resolve(workspacePath), resolve(fullPath))
  return (
    rel !== '' &&
    rel !== PARENT_ESCAPE &&
    !rel.startsWith(PARENT_ESCAPE + sep) &&
    !isAbsolute(rel)
  )
}

/**
 * Real path of the deepest existing ancestor of `p`, with the still-missing tail
 * re-appended. Lets us resolve symlinks even when the target file does not exist
 * yet (e.g. writing a new file into a real directory).
 */
async function realpathDeepest(p: string): Promise<string> {
  let current = resolve(p)
  const tail: string[] = []
  for (;;) {
    try {
      const real = await realpath(current)
      return tail.length ? resolve(real, ...tail.reverse()) : real
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      const parent = dirname(current)
      if (parent === current) return resolve(p)
      tail.push(basename(current))
      current = parent
    }
  }
}

/**
 * File system service for the workspace.
 * Provides: file tree, file search, git status, file watching.
 */

const IGNORED_DIRS = new Set([
  'node_modules', '.git', '.next', 'dist', 'build', 'out',
  '.cache', '__pycache__', '.venv', 'venv', '.tox',
  'target', 'coverage', '.nyc_output',
])

/**
 * Package caches and tool state that live under a home-directory workspace.
 * Each holds thousands of directories, so watching them exhausts file
 * watches long before `WATCH_MAX_FOLDER_DEPTH` bounds the walk.
 */
const HOME_TOOLING_IGNORED = new Set([
  '.npm', '.pnpm-store', '.yarn', '.bun', '.nvm', '.cargo', '.rustup',
  '.gradle', '.m2', '.local', '.docker', '.codex', '.gemini', '.Trash',
])

/**
 * macOS keeps application state in `~/Library`, the largest tree in a home
 * directory. Only applied on darwin so a project folder named `Library`
 * elsewhere is still watched.
 */
const DARWIN_HOME_IGNORED = new Set(['Library'])

/**
 * Windows user-profile folders that appear under a home-directory workspace.
 * Watching them hits junctions / protected reparse points (EPERM noise).
 * Only applied on win32 so other platforms are unaffected.
 */
const WIN32_PROFILE_IGNORED = new Set([
  'appdata',
  'application data',
  'local settings',
  'cookies',
  'recent',
  'sendto',
  'start menu',
  'templates',
  'nethood',
  'printhood',
  'my documents',
  'my music',
  'my pictures',
  'my videos',
])

/**
 * True when a directory name is skipped in every workspace by the watcher,
 * the tree view, and file search.
 */
export function isIgnoredDirName(name: string): boolean {
  return IGNORED_DIRS.has(name)
}

/**
 * True when a directory directly under a home-directory workspace is skipped.
 * Project folders can share these names (`.cargo`, `templates`), so the sets
 * never apply to other workspaces or to nested paths. Platform-specific sets
 * only apply on their own platform.
 */
export function isIgnoredHomeRootDirName(name: string, platform: NodeJS.Platform = process.platform): boolean {
  if (HOME_TOOLING_IGNORED.has(name)) return true
  if (platform === 'darwin') return DARWIN_HOME_IGNORED.has(name)
  if (platform !== 'win32') return false
  const lower = name.toLowerCase()
  return WIN32_PROFILE_IGNORED.has(lower) || lower.startsWith('ntuser.')
}

const WORKSPACE_ROOT_DEPTH = 0

/** Log each watch error path at most once to avoid console floods. */
const watchErrorLogged = new Set<string>()

// Watcher tuning. Burst writes (e.g. an agent editing several files) are
// coalesced into one refresh. On Linux, the walk stops at
// `WATCH_MAX_FOLDER_DEPTH` (the root is level 0), so it never recurses into
// deep subtrees of a home-directory workspace; changes deeper down reach the
// tree through its safety poll.
const WATCH_MAX_FOLDER_DEPTH = 5
const WATCH_DEBOUNCE_MS = 250

/**
 * Windows and macOS watch a whole tree with one native handle
 * (ReadDirectoryChangesW, FSEvents): no scan and no handle per entry. Linux has
 * no native recursive watch (Node walks the tree in JavaScript, with no ignore
 * list), so it uses `watchFolderTree`: one watch per folder, none per file.
 */
const NATIVE_RECURSIVE_WATCH = process.platform === 'win32' || process.platform === 'darwin'

export type FileChangeCallback = (event: FileChangeEvent) => void

const TEXT_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.json', '.md', '.mdx', '.txt',
  '.html', '.css', '.scss', '.less', '.yaml', '.yml', '.toml',
  '.xml', '.svg', '.py', '.rb', '.go', '.rs', '.java', '.c',
  '.cpp', '.h', '.hpp', '.cs', '.swift', '.kt', '.sh', '.bash',
  '.zsh', '.fish', '.env', '.gitignore', '.dockerignore',
  '.prettierrc', '.eslintrc', 'Makefile', 'Dockerfile',
])

/** Workspace-relative path with `/` separators, the form the tree view and change events use. */
function toTreePath(relativePath: string): string {
  return sep === '/' ? relativePath : relativePath.split(sep).join('/')
}

/** A folder entry's tree type, following a symlink; null when its target cannot be read (a dangling link). */
async function treeEntryType(folder: string, item: Dirent): Promise<FileTreeNode['type'] | null> {
  if (item.isDirectory()) return 'directory'
  if (!item.isSymbolicLink()) return 'file'
  try {
    return (await stat(join(folder, item.name))).isDirectory() ? 'directory' : 'file'
  } catch (error) {
    if (isUnlistableEntryError(error)) return null
    throw error
  }
}

export interface GitFileStatus {
  index: string // staged status (M, A, D, R, C, ?)
  worktree: string // working tree status
  isStaged: boolean
}

export interface SearchResult {
  path: string
  relativePath: string
  name: string
  matchType: 'filename' | 'content'
  line?: number
  snippet?: string
}

/** A new-file patch with its path quoted as Git quotes it, so `git apply` and `gitDiffPaths` read it back exactly. */
export function buildNewFileDiff(relativePath: string, content: string): string {
  const lines = content === '' ? [] : (content.endsWith('\n') ? content.slice(0, -1).split('\n') : content.split('\n'))
  const hunkSize = lines.length
  const oldPath = quoteGitPath(GIT_DIFF_OLD_SIDE + relativePath)
  const newPath = quoteGitPath(GIT_DIFF_NEW_SIDE + relativePath)

  return [
    `diff --git ${oldPath} ${newPath}`,
    'new file mode 100644',
    'index 0000000..0000000',
    ...(hunkSize ? [
      '--- /dev/null',
      `+++ ${newPath}`,
      `@@ -0,0 +1,${hunkSize} @@`,
      ...lines.map((line) => `+${line}`),
      ...(content.endsWith('\n') ? [] : ['\\ No newline at end of file']),
    ] : []),
    '',
  ].join('\n')
}

/**
 * A new-file patch that shows no lines: a binary, a symlink or a file too
 * large to show. Git marks such a patch this way, and discard refuses it.
 */
export function buildUnreadNewFileDiff(relativePath: string): string {
  const newPath = quoteGitPath(GIT_DIFF_NEW_SIDE + relativePath)
  return [
    `diff --git ${quoteGitPath(GIT_DIFF_OLD_SIDE + relativePath)} ${newPath}`,
    'new file mode 100644',
    'index 0000000..0000000',
    `Binary files /dev/null and ${newPath} differ`,
    '',
  ].join('\n')
}

export class FileService {
  private closeWatcher: (() => void) | null = null
  private stopGitHeadWatch: (() => void) | null = null
  private workspacePath: string
  private readonly isHomeWorkspace: boolean
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private pendingChangePath: string | null = null
  private discardingDiff = false

  constructor(workspacePath: string, homePath: string = homedir()) {
    this.workspacePath = workspacePath
    this.isHomeWorkspace = resolve(workspacePath) === resolve(homePath)
  }

  /** True when an entry at `depth` below the workspace root must be skipped. */
  private isIgnoredEntry(name: string, depth: number): boolean {
    if (isIgnoredDirName(name)) return true
    return this.isHomeWorkspace && depth === WORKSPACE_ROOT_DEPTH && isIgnoredHomeRootDirName(name)
  }

  /**
   * One folder of the tree view, in tree order (folders first, then files,
   * both alphabetical). `relativeDir` is workspace-relative with `/`
   * separators; '' is the workspace root. Throws when the folder cannot be
   * read; an entry whose link target cannot be read is left out. Only links
   * cost a `stat`: the folder listing already tells files from folders.
   */
  async listDirectory(relativeDir: string): Promise<FileTreeNode[]> {
    if (relativeDir && (isAbsolute(relativeDir) || !isPathInsideWorkspace(this.workspacePath, relativeDir))) {
      throw new Error(t(WORKSPACE_ESCAPE_KEYS.read))
    }
    const folder = relativeDir ? join(this.workspacePath, relativeDir) : this.workspacePath
    const depth = relativeDir ? relativeDir.split('/').length : WORKSPACE_ROOT_DEPTH
    const items = await readdir(folder, { withFileTypes: true })
    const nodes = await Promise.all(
      items
        .filter((item) => !this.isIgnoredEntry(item.name, depth))
        .map(async (item): Promise<FileTreeNode | null> => {
          const type = await treeEntryType(folder, item)
          if (!type) return null
          const relativePath = relativeDir ? `${relativeDir}/${item.name}` : item.name
          return { name: item.name, path: join(folder, item.name), relativePath, type }
        })
    )
    return nodes
      .filter((node): node is FileTreeNode => node !== null)
      .sort((a, b) => {
        if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
        return a.name.localeCompare(b.name)
      })
  }

  /**
   * Search for files by name pattern.
   */
  async searchFiles(query: string, maxResults = 50): Promise<SearchResult[]> {
    const results: SearchResult[] = []
    const lowerQuery = query.toLowerCase()
    await this.walkFiles(this.workspacePath, '', async (fullPath, relPath, name) => {
      if (results.length >= maxResults) return
      if (name.toLowerCase().includes(lowerQuery)) {
        results.push({
          path: fullPath,
          relativePath: relPath,
          name,
          matchType: 'filename',
        })
      }
    })
    return results
  }

  /**
   * Search file contents for a text pattern.
   */
  async searchContent(query: string, maxResults = 30): Promise<SearchResult[]> {
    const results: SearchResult[] = []
    const lowerQuery = query.toLowerCase()

    await this.walkFiles(this.workspacePath, '', async (fullPath, relPath, name) => {
      if (results.length >= maxResults) return

      const ext = extname(name).toLowerCase()
      if (!TEXT_EXTENSIONS.has(ext) && !name.startsWith('.')) return

      try {
        const content = await readFile(fullPath, 'utf-8')
        const lines = content.split('\n')

        for (let i = 0; i < lines.length; i++) {
          if (results.length >= maxResults) break
          if (lines[i].toLowerCase().includes(lowerQuery)) {
            results.push({
              path: fullPath,
              relativePath: relPath,
              name,
              matchType: 'content',
              line: i + 1,
              snippet: lines[i].trim().slice(0, 200),
            })
            break // One match per file
          }
        }
      } catch {
        // Skip binary or unreadable files
      }
    })

    return results
  }

  /**
   * Get git status for the workspace, keyed by the raw repository-root path
   * (a rename by its new path): the same strings `gitDiffPaths` reads from a
   * diff, whatever the file name holds. Empty for non-repos and machines
   * without git; throws on real git failures so callers can surface them.
   */
  async getGitStatus(): Promise<Map<string, GitFileStatus>> {
    const statusMap = new Map<string, GitFileStatus>()

    try {
      // Without -z, Git quotes a name with a space or a non-ASCII letter.
      const { stdout } = await execGit(['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
        cwd: this.workspacePath,
        timeout: 10_000,
        maxBuffer: GIT_OUTPUT_MAX_BUFFER_BYTES,
      })

      for (const { index, worktree, path } of parsePorcelainZEntries(stdout)) {
        statusMap.set(path, { index, worktree, isStaged: index !== STATUS_UNCHANGED && index !== STATUS_UNTRACKED })
      }
    } catch (err) {
      if (!isBenignGitError(err) && (await this.probeGitRepo()) !== 'outside') {
        throw this.describeAndLogGitError('status', err)
      }
    }

    return statusMap
  }

  private describeAndLogGitError(operation: string, err: unknown): Error {
    // The log stays English, so it (and its dedup key) uses the English text;
    // the returned error carries the interface-language text for the UI.
    const englishDescription = describeGitError(operation, err, tEnglish)
    // Dedup by error signature, not just operation, so a NEW failure mode for
    // the same command still reaches the log.
    const key = `${this.workspacePath}:${englishDescription}`
    if (!gitErrorLogged.has(key)) {
      gitErrorLogged.add(key)
      appLog.warn('git', `${englishDescription} (${this.workspacePath})`, err)
    }
    return new Error(describeGitError(operation, err))
  }

  // Some git subcommands fail outside a repo with errors that never mention
  // "not a git repository" (e.g. `diff --cached` becomes an unknown option in
  // no-index mode), so on the error path settle it definitively. Three-way:
  // a broken git (config errors, permissions) must NOT be mistaken for
  // "outside a repo" — that would silently mask real failures.
  private async probeGitRepo(): Promise<'inside' | 'outside' | 'broken'> {
    try {
      await execGit(['rev-parse', '--git-dir'], {
        cwd: this.workspacePath,
        timeout: 5_000,
      })
      return 'inside'
    } catch (err) {
      return isBenignGitError(err) ? 'outside' : 'broken'
    }
  }

  /**
   * Get the current git branch name.
   */
  async getGitBranch(): Promise<string | null> {
    try {
      const { stdout } = await execGit(['branch', '--show-current'], {
        cwd: this.workspacePath,
        timeout: 5_000,
      })
      return stdout.trim() || null
    } catch {
      return null
    }
  }

  /**
   * Get a diff for a specific file, or for the whole workspace (never the rest
   * of a monorepo). Empty for non-repos and machines without git; throws on
   * real git failures so callers can surface them.
   */
  async getFileDiff(filePath?: string): Promise<string> {
    try {
      // The stored content, not a textconv rendering: discard applies these patches in reverse.
      const args = [LITERAL_PATHSPECS, ...gitDiffArgs('--no-textconv', '--', filePath ?? '.')]
      const { stdout } = await execGit(args, {
        cwd: this.workspacePath,
        timeout: 10_000,
        maxBuffer: GIT_OUTPUT_MAX_BUFFER_BYTES,
      })
      const untrackedDiff = await this.getUntrackedFileDiff(filePath)
      return [stdout, untrackedDiff].filter((part) => part.trim()).join('\n')
    } catch (err) {
      if (isBenignGitError(err) || (await this.probeGitRepo()) === 'outside') return ''
      throw this.describeAndLogGitError('diff', err)
    }
  }

  /** Reverse only patches the user reviewed; never touch the index or commits. */
  async discardFileDiff(patches: string[]): Promise<void> {
    if (this.discardingDiff) throw new Error(t('diff.discard.busy'))
    this.discardingDiff = true
    try {
      if (!patches.length || new Set(patches).size !== patches.length) {
        throw new Error(t('diff.discard.stale'))
      }
      const current = new Set(splitGitDiff(await this.getFileDiff()))
      if (patches.some((patch) => !current.has(patch))) throw new Error(t('diff.discard.stale'))
      const { stdout } = await execGit(['rev-parse', '--show-toplevel'], { cwd: this.workspacePath })
      const root = await realpath(stdout.trim())
      const workspaceRoot = await realpath(this.workspacePath)
      for (const patch of patches) {
        if (!canDiscardGitPatch(patch)) throw new Error(t('diff.discard.unsupported'))
        const paths = gitDiffPaths(patch)!
        for (const path of [paths.oldPath, paths.newPath]) {
          if (isAbsolute(path) || path.split(/[\\/]/).some((part) => part === '..' || part.toLowerCase() === '.git')) {
            throw new Error(t('diff.discard.unsupported'))
          }
          await this.resolveInsideWorkspace(relative(workspaceRoot, resolve(root, path)), 'write')
        }
      }
      const patch = patches.join('')
      // Git preflights the entire batch without --reject; it does not apply a
      // subset when another selected patch cannot be reversed.
      await this.applyReversePatch(root, patch, true)
      await this.applyReversePatch(root, patch, false)
    } finally {
      this.discardingDiff = false
    }
  }

  private applyReversePatch(cwd: string, patch: string, check: boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = execFile('git', ['apply', '--reverse', ...(check ? ['--check'] : []), '--whitespace=nowarn', '-'], {
        cwd,
        env: gitProcessEnv(),
        timeout: 10_000,
        maxBuffer: GIT_OUTPUT_MAX_BUFFER_BYTES,
      }, (error) => {
        if (error) reject(new Error(t('diff.discard.failed')))
        else resolve()
      })
      // An early Git rejection can close stdin before the patch is written.
      child.stdin!.on('error', () => {})
      child.stdin!.end(patch)
    })
  }

  /**
   * The workspace's directory inside its repository (`pkg/app/`, '' at the
   * root or outside a repository). Git diff and status paths start from the
   * repository root, so this maps them onto workspace paths.
   */
  async getGitPrefix(): Promise<string> {
    try {
      const { stdout } = await execGit(['rev-parse', '--show-prefix'], {
        cwd: this.workspacePath,
        timeout: 5_000,
      })
      return stdout.trim()
    } catch (err) {
      if (isBenignGitError(err) || (await this.probeGitRepo()) === 'outside') return ''
      throw this.describeAndLogGitError('rev-parse', err)
    }
  }

  /** Untracked files inside the workspace, as new-file patches with repository-root paths. */
  private async getUntrackedFileDiff(filePath?: string): Promise<string> {
    const [statusMap, prefix] = await Promise.all([this.getGitStatus(), this.getGitPrefix()])
    const untrackedPaths = [...statusMap.entries()]
      .filter(([, status]) => status.index === STATUS_UNTRACKED && status.worktree === STATUS_UNTRACKED)
      .map(([path]) => ({ path, relativePath: workspaceRelativeGitPath(path, prefix) }))
      .filter(({ relativePath }) => !relativePath.startsWith('../') && (!filePath || relativePath === filePath))

    const diffs: string[] = []
    let bytesRead = 0
    for (const { path, relativePath } of untrackedPaths) {
      try {
        const fullPath = join(this.workspacePath, relativePath)
        const info = await lstat(fullPath)
        if (!info.isFile() || info.size > MAX_UNTRACKED_DIFF_FILE_BYTES || bytesRead + info.size > MAX_UNTRACKED_DIFF_TOTAL_BYTES) {
          diffs.push(buildUnreadNewFileDiff(path))
          continue
        }
        const content = await readFile(fullPath)
        bytesRead += content.length
        diffs.push(isBinaryContent(content)
          ? buildUnreadNewFileDiff(path)
          : buildNewFileDiff(path, content.toString('utf-8')))
      } catch {
        // Skip an untracked file that went away or cannot be read.
      }
    }

    return diffs.join('\n')
  }

  /**
   * Get the staged diff of a file or of the workspace. Empty for non-repos and machines without git;
   * throws on real git failures so callers can surface them.
   */
  async getStagedDiff(filePath?: string): Promise<string> {
    try {
      const args = [LITERAL_PATHSPECS, ...gitDiffArgs('--cached', '--', filePath ?? '.')]
      const { stdout } = await execGit(args, {
        cwd: this.workspacePath,
        timeout: 10_000,
        maxBuffer: GIT_OUTPUT_MAX_BUFFER_BYTES,
      })
      return stdout
    } catch (err) {
      if (isBenignGitError(err) || (await this.probeGitRepo()) === 'outside') return ''
      throw this.describeAndLogGitError('staged diff', err)
    }
  }

  /**
   * Read a text file's content for the code editor. Refuses a file over
   * MAX_EDITOR_FILE_BYTES and a binary one: as UTF-8 text in the editor, a
   * save would corrupt it.
   */
  async readFileContent(filePath: string): Promise<string> {
    const resolvedFile = await this.resolveInsideWorkspace(filePath, 'read')
    if ((await stat(resolvedFile)).size > MAX_EDITOR_FILE_BYTES) {
      throw new Error(t('errors.fileService.tooLargeToOpen', { limit: MAX_EDITOR_FILE_BYTES / BYTES_PER_MEGABYTE }))
    }
    const content = await readFile(resolvedFile)
    if (isBinaryContent(content)) throw new Error(t('errors.fileService.binaryFile'))
    return content.toString('utf-8')
  }

  async writeFileContent(filePath: string, content: string): Promise<void> {
    const resolvedFile = await this.resolveInsideWorkspace(filePath, 'write')
    try {
      await writeFile(resolvedFile, content, 'utf-8')
    } catch (err) {
      // Turn opaque EPERM/EACCES into a Controlled Folder Access hint on Windows.
      throw describeWriteError(err, resolvedFile)
    }
  }

  /**
   * Resolve a caller-supplied path and confirm it stays inside the workspace,
   * rejecting parent-directory traversal, cross-drive paths, and symlink escapes.
   * Returns the absolute path to use.
   */
  private async resolveInsideWorkspace(filePath: string, action: 'read' | 'write'): Promise<string> {
    if (!isPathInsideWorkspace(this.workspacePath, filePath)) {
      throw new Error(t(WORKSPACE_ESCAPE_KEYS[action]))
    }
    const fullPath = isAbsolute(filePath) ? filePath : join(this.workspacePath, filePath)
    const resolvedFile = resolve(fullPath)
    // Symlink hardening: compare real paths so a symlink inside the workspace
    // that points outside it cannot be used to escape.
    const realWorkspace = await realpath(this.workspacePath)
    const realTarget = await realpathDeepest(resolvedFile)
    if (!isPathInsideWorkspace(realWorkspace, realTarget)) {
      throw new Error(t(WORKSPACE_ESCAPE_KEYS[action]))
    }
    return resolvedFile
  }

  /**
   * Start watching the workspace for file changes and invoke `callback`
   * (debounced) when files are added, changed, or removed. Heavy and hidden
   * directories are ignored. Windows and macOS use one native recursive watch;
   * Linux watches each folder down to `WATCH_MAX_FOLDER_DEPTH`, so it stays
   * cheap even when the workspace is the user's home directory. `.git` is
   * skipped; `startGitWatching` covers HEAD and the branches. Resolves once
   * changes are reported (after the initial folder walk on Linux). Watch
   * failures are logged, never thrown: the tree's safety poll still keeps it
   * fresh. Idempotent per instance: a second call replaces the previous
   * watcher.
   */
  startWatching(callback: FileChangeCallback): Promise<void> {
    this.stopWatching()

    const emit = (relativePath: string): void => {
      this.pendingChangePath = relativePath
      if (this.debounceTimer) clearTimeout(this.debounceTimer)
      this.debounceTimer = setTimeout(() => {
        this.debounceTimer = null
        const changed = this.pendingChangePath
        this.pendingChangePath = null
        if (changed !== null) callback({ relativePath: changed })
      }, WATCH_DEBOUNCE_MS)
    }

    if (!NATIVE_RECURSIVE_WATCH) return this.watchEachFolder(emit)
    this.watchNatively(emit)
    return Promise.resolve()
  }

  private watchNatively(emit: (relativePath: string) => void): void {
    try {
      // Neither ReadDirectoryChangesW nor FSEvents follows symlinks or
      // junctions, so a link never fans the watch out of the workspace.
      const watcher = fsWatch(this.workspacePath, { recursive: true, persistent: true }, (_event, filename) => {
        // No name: the OS dropped events (a full change buffer), so anything may have changed.
        if (filename === null) {
          emit(WHOLE_WORKSPACE_CHANGE_PATH)
          return
        }
        const relativePath = toTreePath(filename)
        if (!this.isIgnoredRelativePath(relativePath)) emit(relativePath)
      })
      watcher.on('error', (err) => this.reportWatchError(err))
      this.closeWatcher = () => watcher.close()
    } catch (err) {
      // A missing or unreadable workspace folder fails at once.
      this.reportWatchError(err)
    }
  }

  private watchEachFolder(emit: (relativePath: string) => void): Promise<void> {
    const watch = watchFolderTree(this.workspacePath, {
      maxDepth: WATCH_MAX_FOLDER_DEPTH,
      isIgnored: (relativePath) => this.isIgnoredRelativePath(relativePath),
      onChange: emit,
      onError: (err) => this.reportWatchError(err),
    })
    this.closeWatcher = watch.close
    return watch.ready
  }

  /** Tolerate watch failures (EPERM on protected folders, ENOSPC on large trees): log each kind once. */
  private reportWatchError(err: unknown): void {
    const code =
      err && typeof err === 'object' && 'code' in err
        ? String((err as { code?: unknown }).code ?? '')
        : ''
    if (code === 'EPERM' || code === 'EACCES' || code === 'ENOENT') {
      const key = `${this.workspacePath}:${code}`
      if (!watchErrorLogged.has(key)) {
        watchErrorLogged.add(key)
        console.warn(`[FileService] watch ${code} under ${this.workspacePath} (further ${code} suppressed)`)
      }
      return
    }
    console.error('[FileService] watch error:', err)
  }

  /**
   * Stop watching and cancel any pending debounced change. Idempotent; callers
   * (workspace removal, app shutdown, re-watch) rely on it being safe to call
   * when no watcher is active.
   */
  stopWatching(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    this.pendingChangePath = null
    this.closeWatcher?.()
    this.closeWatcher = null
  }

  /**
   * Report a change of HEAD or of the local branches made outside the app (a
   * terminal, another tool) as a whole-worktree change. Separate from
   * `startWatching` because the branch shown in the status bar needs it while
   * no files pane is open; it watches only a few git directories, so it stays
   * cheap. Idempotent per instance: a second call replaces the previous watch.
   */
  startGitWatching(callback: FileChangeCallback): void {
    this.stopGitWatching()
    this.stopGitHeadWatch = watchGitHead(this.workspacePath, () => {
      callback({ relativePath: WHOLE_WORKSPACE_CHANGE_PATH })
    })
  }

  stopGitWatching(): void {
    this.stopGitHeadWatch?.()
    this.stopGitHeadWatch = null
  }

  /** True if any segment of a workspace-relative path is an ignored directory. */
  private isIgnoredRelativePath(relativePath: string): boolean {
    return relativePath.split(/[\\/]/).some((segment, depth) => this.isIgnoredEntry(segment, depth))
  }

  /**
   * Check if a file is a text file (can be previewed).
   */
  isTextFile(filePath: string): boolean {
    const ext = extname(filePath).toLowerCase()
    return TEXT_EXTENSIONS.has(ext)
  }

  // ─── Private ────────────────────────────────────────────────────────────

  private async walkFiles(
    dir: string,
    relBase: string,
    handler: (fullPath: string, relPath: string, name: string) => Promise<void>
  ): Promise<void> {
    try {
      const items = await readdir(dir, { withFileTypes: true })
      const depth = relBase ? relBase.split('/').length : WORKSPACE_ROOT_DEPTH

      for (const item of items) {
        if (this.isIgnoredEntry(item.name, depth)) continue

        const fullPath = join(dir, item.name)
        const relPath = relBase ? `${relBase}/${item.name}` : item.name

        if (item.isDirectory()) {
          await this.walkFiles(fullPath, relPath, handler)
        } else if (item.isFile()) {
          await handler(fullPath, relPath, item.name)
        }
      }
    } catch {
      // Permission denied or similar
    }
  }
}
