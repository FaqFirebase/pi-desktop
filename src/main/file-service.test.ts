import assert from 'node:assert/strict'
import { test } from 'node:test'
import { writeFile, mkdir, readFile, symlink, truncate } from 'fs/promises'
import { join } from 'path'
import { execFileSync } from 'child_process'
import {
  buildNewFileDiff,
  describeGitError,
  FileService,
  isBenignGitError,
  isIgnoredDirName,
  isIgnoredHomeRootDirName,
  isPathInsideWorkspace,
  isUnlistableEntryError,
} from './file-service'
import { commitAll } from './git-conveyor'
import { canDiscardGitPatch, gitDiffPaths, splitGitDiff } from '../shared/git-diff'
import type { FileChangeEvent, FileTreeNode } from '../shared/ipc-contracts'
import { i18n, tEnglish } from '../shared/i18n'
import { PSEUDO_LANGUAGE, SOURCE_LANGUAGE } from '../shared/i18n/languages'
import { makeTempDir } from '../shared/temp-dir.test-helper'

// ─── Path-boundary guard ──────────────────────────────────────────────────

test('isPathInsideWorkspace allows in-workspace relative and absolute paths', () => {
  assert.equal(isPathInsideWorkspace('/work', 'src/a.ts'), true)
  assert.equal(isPathInsideWorkspace('/work', '/work/src/a.ts'), true)
})

test('isPathInsideWorkspace rejects traversal and outside-absolute paths', () => {
  assert.equal(isPathInsideWorkspace('/work', '../secret'), false)
  assert.equal(isPathInsideWorkspace('/work', 'src/../../secret'), false)
  assert.equal(isPathInsideWorkspace('/work', '/etc/passwd'), false)
  assert.equal(isPathInsideWorkspace('/work', '/work'), false) // the root itself
})

test('readFileContent reads inside the workspace but refuses traversal', async () => {
  const dir = makeTempDir('pi-fs-read-')
  await writeFile(join(dir, 'ok.txt'), 'inside')
  const service = new FileService(dir)
  assert.equal(await service.readFileContent('ok.txt'), 'inside')
  await assert.rejects(() => service.readFileContent('../../../etc/passwd'), /outside the active workspace/)
  await assert.rejects(() => service.readFileContent('/etc/passwd'), /outside the active workspace/)
})

// One byte past the code editor's 16 MiB cap.
const OVER_EDITOR_CAP_BYTES = 16 * 1024 * 1024 + 1

test('readFileContent refuses a binary file and one too large for the editor', async () => {
  const dir = makeTempDir('pi-fs-read-binary-')
  await writeFile(join(dir, 'setup.exe'), Buffer.from([0x4d, 0x5a, 0x00, 0x01]))
  await writeFile(join(dir, 'huge.log'), '')
  await truncate(join(dir, 'huge.log'), OVER_EDITOR_CAP_BYTES)
  await writeFile(join(dir, 'notes.txt'), 'plain ü text')
  const service = new FileService(dir)
  await assert.rejects(() => service.readFileContent('setup.exe'), /binary/)
  await assert.rejects(() => service.readFileContent('huge.log'), /too large for the code editor/)
  assert.equal(await service.readFileContent('notes.txt'), 'plain ü text')
})

test('writeFileContent writes inside the workspace but refuses traversal', async () => {
  const dir = makeTempDir('pi-fs-write-')
  const service = new FileService(dir)
  await service.writeFileContent('out.txt', 'data')
  assert.equal(await readFile(join(dir, 'out.txt'), 'utf-8'), 'data')
  await assert.rejects(() => service.writeFileContent('../escape.txt', 'x'), /outside the active workspace/)
})

const diff = buildNewFileDiff('TEST.md', '# Test\n\nHello\n')

assert.equal(
  diff,
  [
    'diff --git a/TEST.md b/TEST.md',
    'new file mode 100644',
    'index 0000000..0000000',
    '--- /dev/null',
    '+++ b/TEST.md',
    '@@ -0,0 +1,3 @@',
    '+# Test',
    '+',
    '+Hello',
    '',
  ].join('\n')
)

// ─── startWatching ────────────────────────────────────────────────────────

function waitForChange(timeoutMs: number, matches: (event: FileChangeEvent) => boolean = () => true): {
  promise: Promise<FileChangeEvent[]>
  onChange: (event: FileChangeEvent) => void
} {
  const events: FileChangeEvent[] = []
  let resolve!: (value: FileChangeEvent[]) => void
  const promise = new Promise<FileChangeEvent[]>((res) => {
    resolve = res
  })
  const onChange = (event: FileChangeEvent): void => {
    events.push(event)
    if (matches(event)) resolve(events)
  }
  setTimeout(() => resolve(events), timeoutMs)
  return { promise, onChange }
}

async function testWatcherEmitsOnChange(): Promise<void> {
  const dir = makeTempDir('pi-fs-watch-')
  const service = new FileService(dir)
  const { promise, onChange } = waitForChange(3000)

  await service.startWatching(onChange)
  await writeFile(join(dir, 'hello.txt'), 'hi')

  const events = await promise
  service.stopWatching()

  assert.ok(events.length > 0, 'expected at least one debounced file-change event')
  assert.equal(events[events.length - 1].relativePath, 'hello.txt')
}

async function testWatcherIgnoresHeavyDirs(): Promise<void> {
  const dir = makeTempDir('pi-fs-ignore-')
  await mkdir(join(dir, 'node_modules'), { recursive: true })
  const service = new FileService(dir)
  const { promise, onChange } = waitForChange(1500)

  await service.startWatching(onChange)
  await writeFile(join(dir, 'node_modules', 'ignored.js'), 'x')

  const events = await promise
  service.stopWatching()

  // FSEvents can also report the folder setup made just before the watch
  // started, so only paths under node_modules are checked.
  const reported = events.map((event) => event.relativePath)
  assert.deepEqual(
    reported.filter((path) => path.split('/').includes('node_modules')),
    [],
    'changes under node_modules must not emit events'
  )
}

async function testWatcherDoesNotFollowSymlinks(): Promise<void> {
  const dir = makeTempDir('pi-fs-symlink-')
  const target = makeTempDir('pi-fs-symlink-target-')
  // A junction needs no elevation on Windows; other platforms ignore the type.
  await symlink(target, join(dir, 'alias'), 'junction')
  const service = new FileService(dir)
  const { promise, onChange } = waitForChange(1500)

  await service.startWatching(onChange)
  await writeFile(join(target, 'inside-target.txt'), 'x')

  const events = await promise
  service.stopWatching()

  const reported = events.map((event) => event.relativePath)
  assert.ok(
    reported.every((path) => !path.includes('inside-target.txt')),
    `files behind a symlinked directory must not be reported, got: ${reported.join(', ')}`
  )
}

test('watcher emits a debounced change event', testWatcherEmitsOnChange)
test('watcher ignores heavy dirs like node_modules', testWatcherIgnoresHeavyDirs)
test('watcher does not descend into symlinked directories', testWatcherDoesNotFollowSymlinks)

// ─── Ignored directory names ──────────────────────────────────────────────

test('isIgnoredDirName ignores build artifacts but not project tooling folders', () => {
  assert.equal(isIgnoredDirName('node_modules'), true)
  assert.equal(isIgnoredDirName('src'), false)
  assert.equal(isIgnoredDirName('.cargo'), false)
  assert.equal(isIgnoredDirName('.yarn'), false)
  assert.equal(isIgnoredDirName('templates'), false)
})

test('isIgnoredHomeRootDirName ignores home tooling stores on every platform', () => {
  for (const platform of ['linux', 'darwin', 'win32'] as const) {
    assert.equal(isIgnoredHomeRootDirName('.npm', platform), true)
    assert.equal(isIgnoredHomeRootDirName('.cargo', platform), true)
    assert.equal(isIgnoredHomeRootDirName('.codex', platform), true)
    assert.equal(isIgnoredHomeRootDirName('.local', platform), true)
    assert.equal(isIgnoredHomeRootDirName('Projects', platform), false)
  }
})

test('isIgnoredHomeRootDirName ignores the macOS Library folder only on darwin', () => {
  assert.equal(isIgnoredHomeRootDirName('Library', 'darwin'), true)
  assert.equal(isIgnoredHomeRootDirName('Library', 'linux'), false)
  assert.equal(isIgnoredHomeRootDirName('Library', 'win32'), false)
})

test('isIgnoredHomeRootDirName ignores Windows profile folders only on win32', () => {
  assert.equal(isIgnoredHomeRootDirName('AppData', 'win32'), true)
  assert.equal(isIgnoredHomeRootDirName('ntuser.dat', 'win32'), true)
  assert.equal(isIgnoredHomeRootDirName('Templates', 'win32'), true)
  assert.equal(isIgnoredHomeRootDirName('AppData', 'linux'), false)
  assert.equal(isIgnoredHomeRootDirName('AppData', 'darwin'), false)
})

async function makeToolingWorkspace(): Promise<string> {
  const dir = makeTempDir('pi-fs-tooling-')
  await mkdir(join(dir, '.cargo'), { recursive: true })
  await writeFile(join(dir, '.cargo', 'config.toml'), '[build]')
  await mkdir(join(dir, 'Projects', 'app', '.cargo'), { recursive: true })
  await writeFile(join(dir, 'Projects', 'app', '.cargo', 'config.toml'), '[build]')
  return dir
}

function names(entries: FileTreeNode[]): string[] {
  return entries.map((entry) => entry.name)
}

test('project workspaces keep tooling folders in the tree and in search', async () => {
  const dir = await makeToolingWorkspace()
  const service = new FileService(dir, join(dir, 'not-home'))
  assert.ok(names(await service.listDirectory('')).includes('.cargo'))
  const found = await service.searchFiles('config.toml')
  assert.deepEqual(found.map((hit) => hit.relativePath).sort(), ['.cargo/config.toml', 'Projects/app/.cargo/config.toml'])
})

test('a home workspace hides tooling stores only at its root', async () => {
  const dir = await makeToolingWorkspace()
  const service = new FileService(dir, dir)
  assert.equal(names(await service.listDirectory('')).includes('.cargo'), false)
  assert.deepEqual(names(await service.listDirectory('Projects/app')), ['.cargo'])
  const found = await service.searchFiles('config.toml')
  assert.deepEqual(found.map((hit) => hit.relativePath), ['Projects/app/.cargo/config.toml'])
})

test('an entry that cannot be listed hides only itself, not the rest of its folder', async (t) => {
  const dir = makeTempDir('pi-fs-dangling-')
  await mkdir(join(dir, 'folder'))
  for (const name of ['b.txt', 'c.txt']) {
    await writeFile(join(dir, name), name)
    await writeFile(join(dir, 'folder', name), name)
  }
  try {
    // Sorted before the files, so its failed stat used to end the listing.
    await symlink(join(dir, 'missing-target'), join(dir, 'a-dangling'))
    await symlink(join(dir, 'missing-target'), join(dir, 'folder', 'a-dangling'))
  } catch (error) {
    // Windows needs elevation for symlinks; the listing itself stays POSIX-tested.
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    t.skip('creating a symlink requires elevation on this platform')
    return
  }
  const service = new FileService(dir, join(dir, 'not-home'))
  assert.deepEqual(names(await service.listDirectory('')), ['folder', 'b.txt', 'c.txt'])
  assert.deepEqual(names(await service.listDirectory('folder')), ['b.txt', 'c.txt'])
})

test('a folder lists its entries with workspace paths, folders first', async () => {
  const dir = makeTempDir('pi-fs-list-')
  await mkdir(join(dir, 'src', 'b-folder'), { recursive: true })
  await writeFile(join(dir, 'src', 'a.ts'), 'a')
  const entries = await new FileService(dir, join(dir, 'not-home')).listDirectory('src')
  assert.deepEqual(entries, [
    { name: 'b-folder', path: join(dir, 'src', 'b-folder'), relativePath: 'src/b-folder', type: 'directory' },
    { name: 'a.ts', path: join(dir, 'src', 'a.ts'), relativePath: 'src/a.ts', type: 'file' },
  ])
})

test('listing refuses folders outside the workspace and fails for a missing folder', async () => {
  const dir = makeTempDir('pi-fs-list-escape-')
  const service = new FileService(join(dir, 'workspace'), join(dir, 'not-home'))
  await mkdir(join(dir, 'workspace'))
  for (const outside of ['..', '../other', dir]) {
    await assert.rejects(service.listDirectory(outside), /outside/i, outside)
  }
  await assert.rejects(service.listDirectory('missing'), { code: 'ENOENT' })
})

// A stale network or FUSE mount (ENOTCONN, ESTALE), a disk error (EIO) or an
// odd Windows code must cost one entry, not the whole tree.
test('any file system error leaves out only its entry; a program error is not hidden', () => {
  for (const code of ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM', 'EBUSY', 'ENOTCONN', 'ESTALE', 'EIO', 'EINVAL', 'UNKNOWN']) {
    assert.equal(isUnlistableEntryError(Object.assign(new Error(code), { code })), true, code)
  }
  assert.equal(isUnlistableEntryError(new TypeError('a bug')), false)
  assert.equal(isUnlistableEntryError(null), false)
})

test('Git config files show in the tree and in search, the .git folder does not', async () => {
  const dir = makeTempDir('pi-fs-git-files-')
  execFileSync('git', ['init', '-q'], { cwd: dir })
  await writeFile(join(dir, '.gitignore'), 'out\n')
  await mkdir(join(dir, '.github', 'workflows'), { recursive: true })
  await writeFile(join(dir, '.github', 'workflows', 'ci.yml'), 'on: push\n')
  const service = new FileService(dir, join(dir, 'not-home'))
  assert.deepEqual(names(await service.listDirectory('')).sort(), ['.github', '.gitignore'])
  const found = await service.searchFiles('i')
  assert.deepEqual(found.map((hit) => hit.relativePath).sort(), ['.github/workflows/ci.yml', '.gitignore'])
})

async function testHomeWatcherIgnoresRootToolingOnly(): Promise<void> {
  const dir = await makeToolingWorkspace()
  const service = new FileService(dir, dir)
  const nestedFile = 'Projects/app/.cargo/seen.toml'
  const { promise, onChange } = waitForChange(3000, (event) => event.relativePath === nestedFile)

  await service.startWatching(onChange)
  await writeFile(join(dir, '.cargo', 'ignored.toml'), 'x')
  // Exercise the real watcher/debounce window before the nested write; fake
  // timers cannot advance operating-system file events.
  await new Promise((r) => setTimeout(r, 800))
  await writeFile(join(dir, 'Projects', 'app', '.cargo', 'seen.toml'), 'x')

  const events = await promise
  service.stopWatching()

  const paths = events.map((event) => event.relativePath)
  assert.ok(paths.includes(nestedFile), 'the nested tooling directory remains watched')
  assert.equal(paths.some((path) => path === '.cargo' || path.startsWith('.cargo/')), false)
}

test('home watcher ignores root tooling stores but watches nested ones', testHomeWatcherIgnoresRootToolingOnly)

// ─── Git error classification ─────────────────────────────────────────────

test('isBenignGitError accepts not-a-repo stderr and missing git binary', () => {
  assert.equal(
    isBenignGitError({ stderr: 'fatal: not a git repository (or any of the parent directories): .git\n' }),
    true,
  )
  assert.equal(isBenignGitError({ code: 'ENOENT', message: 'spawn git ENOENT' }), true)
  assert.equal(isBenignGitError({ message: 'fatal: Not a git repository' }), true)
})

test('isBenignGitError rejects real git failures', () => {
  assert.equal(isBenignGitError({ code: 128, stderr: 'fatal: bad object HEAD\n' }), false)
  assert.equal(isBenignGitError({ killed: true, signal: 'SIGTERM', message: 'timeout' }), false)
  assert.equal(isBenignGitError(null), false)
  assert.equal(isBenignGitError('string error'), false)
})

test('describeGitError prefers the first stderr line over the message', () => {
  assert.equal(
    describeGitError('status', { stderr: 'fatal: bad object HEAD\nmore context\n', message: 'exited 128' }),
    'git status failed: fatal: bad object HEAD',
  )
  assert.equal(describeGitError('diff', { message: 'timed out' }), 'git diff failed: timed out')
})

test('describeGitError renders English for the log and marked text for the UI', async () => {
  const err = { stderr: 'fatal: bad object HEAD\n' }
  await i18n.changeLanguage(PSEUDO_LANGUAGE)
  try {
    assert.equal(describeGitError('status', err, tEnglish), 'git status failed: fatal: bad object HEAD')
    // Only the app's own words are marked; the command and Git's text are not.
    assert.match(describeGitError('status', err), /^\[git status ƒáîļéð: fatal: bad object HEAD ~+\]$/)
  } finally {
    await i18n.changeLanguage(SOURCE_LANGUAGE)
  }
})

test('getGitStatus returns empty for a non-repo directory', async () => {
  const dir = makeTempDir('fs-nonrepo-')
  const service = new FileService(dir)
  const status = await service.getGitStatus()
  assert.equal(status.size, 0)
})

test('getFileDiff and getStagedDiff return empty for a non-repo directory', async () => {
  const dir = makeTempDir('fs-nonrepo-')
  const service = new FileService(dir)
  assert.equal(await service.getFileDiff(), '')
  assert.equal(await service.getStagedDiff(), '')
})

// Issue #132. On a machine without the German catalog Git writes English
// anyway, so this guards the fix only where the catalog is installed.
test('a non-repo directory stays empty under a translated locale', async () => {
  const translatedLocale = { LANGUAGE: 'de', LC_ALL: 'de_DE.UTF-8', LANG: 'de_DE.UTF-8' }
  const saved = Object.fromEntries(Object.keys(translatedLocale).map((key) => [key, process.env[key]]))
  Object.assign(process.env, translatedLocale)
  try {
    const service = new FileService(makeTempDir('fs-nonrepo-'))
    assert.equal((await service.getGitStatus()).size, 0)
    assert.equal(await service.getFileDiff(), '')
    assert.equal(await service.getStagedDiff(), '')
    assert.equal(await service.getGitPrefix(), '')
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('getGitPrefix reports the workspace directory inside its repository', async () => {
  const repo = makeTempDir('fs-prefix-')
  execFileSync('git', ['init', '-q'], { cwd: repo })
  const subfolder = join(repo, 'pkg', 'app')
  await mkdir(subfolder, { recursive: true })
  assert.equal(await new FileService(repo).getGitPrefix(), '')
  assert.equal(await new FileService(subfolder).getGitPrefix(), 'pkg/app/')
  assert.equal(await new FileService(makeTempDir('fs-nonrepo-')).getGitPrefix(), '')
})

// Node's execFile default maxBuffer; a diff above it used to fail (#70).
const EXEC_FILE_DEFAULT_MAX_BUFFER_BYTES = 1024 * 1024

test('getFileDiff and getStagedDiff return diffs larger than the execFile default buffer', async () => {
  const dir = makeTempDir('fs-bigdiff-')
  const git = (...args: string[]): void => {
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd: dir })
  }
  git('init', '-q')
  await writeFile(join(dir, 'big.txt'), 'original\n')
  git('add', 'big.txt')
  git('commit', '-q', '-m', 'init')

  const bigContent = 'changed line of text\n'.repeat(EXEC_FILE_DEFAULT_MAX_BUFFER_BYTES / 10)
  await writeFile(join(dir, 'big.txt'), bigContent)
  const service = new FileService(dir)

  const workingDiff = await service.getFileDiff()
  assert.ok(workingDiff.length > EXEC_FILE_DEFAULT_MAX_BUFFER_BYTES)

  git('add', 'big.txt')
  const stagedDiff = await service.getStagedDiff()
  assert.ok(stagedDiff.length > EXEC_FILE_DEFAULT_MAX_BUFFER_BYTES)
})

test('a monorepo subfolder workspace reports its Git prefix and diffs only its own files', async () => {
  const dir = makeTempDir('fs-monorepo-')
  const git = (...args: string[]): void => {
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd: dir })
  }
  git('init', '-q')
  await writeFile(join(dir, 'tracked.ts'), 'original\n')
  git('add', 'tracked.ts')
  git('commit', '-q', '-m', 'init')
  const workspace = join(dir, 'pkg', 'app')
  await mkdir(join(workspace, 'src'), { recursive: true })
  await writeFile(join(workspace, 'src', 'new.ts'), 'inside\n')
  await writeFile(join(dir, 'root.ts'), 'outside\n')
  await writeFile(join(dir, 'tracked.ts'), 'changed outside\n')
  git('add', 'tracked.ts')
  await writeFile(join(dir, 'tracked.ts'), 'changed again outside\n')
  const service = new FileService(workspace)

  assert.equal(await service.getGitPrefix(), 'pkg/app/')
  const diff = await service.getFileDiff()
  assert.match(diff, /^diff --git a\/pkg\/app\/src\/new\.ts b\/pkg\/app\/src\/new\.ts$/m)
  assert.match(diff, /^\+inside$/m)
  assert.doesNotMatch(diff, /root\.ts|tracked\.ts/)
  assert.equal(await service.getStagedDiff(), '')
  assert.match(await service.getFileDiff('src/new.ts'), /pkg\/app\/src\/new\.ts/)
})

test('the diff shows small untracked text files and marks binary and large ones unread', async () => {
  const dir = makeTempDir('fs-untracked-')
  execFileSync('git', ['init', '-q'], { cwd: dir })
  await writeFile(join(dir, 'note.txt'), 'hello\n')
  await writeFile(join(dir, 'image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))
  await writeFile(join(dir, 'big.log'), 'x'.repeat(600 * 1024))
  await symlink('/etc/hostname', join(dir, 'link.txt'))
  const service = new FileService(dir)

  const patches = new Map(splitGitDiff(await service.getFileDiff()).map((patch) => [gitDiffPaths(patch)?.newPath, patch]))
  assert.match(patches.get('note.txt') ?? '', /^\+hello$/m)
  for (const unread of ['image.png', 'big.log', 'link.txt']) {
    const patch = patches.get(unread) ?? ''
    assert.match(patch, /^Binary files \/dev\/null and b\//m, unread)
    assert.equal(canDiscardGitPatch(patch), false, unread)
  }
  assert.doesNotMatch(patches.get('big.log') ?? '', /xxxx/)
})

/**
 * Names Git quotes in a diff header (non-ASCII, `"`, `\`, control
 * characters), in a status row (space), or that make `a/X b/X` ambiguous
 * (` b/`). Windows file names cannot hold `"`, `\`, or control characters.
 */
const UNUSUAL_NAMES = [
  'Meeting notes.md', 'grüße.txt', 'x b/y.txt',
  ...(process.platform === 'win32' ? [] : ['say "hi".txt', 'back\\slash.txt', 'tab\there.txt', 'new\nline.txt', 'bell\u0007.txt']),
]
const UNUSUAL_NEW_FILE = 'neue Datei ü.txt'

async function unusualNamesRepo(): Promise<{ dir: string; git: (...args: string[]) => string; service: FileService }> {
  const dir = makeTempDir('fs-unusual-names-')
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8' })
  git('init', '-q')
  // A local identity, so the app's own commit works on a machine with no global one.
  git('config', 'user.email', 'pi-desktop@example.test')
  git('config', 'user.name', 'Pi Desktop Tests')
  // Pinned locally so a global setting cannot turn rename detection off.
  git('config', 'diff.renames', 'true')
  git('config', 'status.renames', 'true')
  await mkdir(join(dir, 'x b'))
  for (const name of UNUSUAL_NAMES) await writeFile(join(dir, name), 'one\n')
  git('add', '.')
  git('commit', '-q', '-m', 'init')
  for (const name of UNUSUAL_NAMES) await writeFile(join(dir, name), 'one\ntwo\n')
  await writeFile(join(dir, UNUSUAL_NEW_FILE), 'new\n')
  return { dir, git, service: new FileService(dir) }
}

test('status keys and diff paths are the same raw repository paths for any file name', async () => {
  const { git, service } = await unusualNamesRepo()
  const status = await service.getGitStatus()
  assert.deepEqual([...status.keys()].sort(), [...UNUSUAL_NAMES, UNUSUAL_NEW_FILE].sort())
  assert.deepEqual(status.get(UNUSUAL_NEW_FILE), { index: '?', worktree: '?', isStaged: false })
  const working = splitGitDiff(await service.getFileDiff()).map(gitDiffPaths)
  assert.deepEqual(working.map((paths) => paths?.newPath).sort(), [...status.keys()].sort())

  git('mv', 'Meeting notes.md', 'Notizen ü.md')
  assert.deepEqual(splitGitDiff(await service.getStagedDiff()).map(gitDiffPaths), [
    { oldPath: 'Meeting notes.md', newPath: 'Notizen ü.md' },
  ])
  assert.equal((await service.getGitStatus()).get('Notizen ü.md')?.index, 'R')
})

test('a commit from the path list of the Diff view takes every file, whatever its name', async () => {
  const { dir, git, service } = await unusualNamesRepo()
  const selection = splitGitDiff(await service.getFileDiff())
    .map((patch) => gitDiffPaths(patch) ?? assert.fail(`no paths read from ${patch.split('\n', 1)[0]}`))
  const paths = [...new Set(selection.flatMap(({ oldPath, newPath }) => [oldPath, newPath]))]
  const newFiles = [...(await service.getGitStatus())].filter(([, status]) => status.index === '?').map(([path]) => path)
  assert.deepEqual(newFiles, [UNUSUAL_NEW_FILE])

  await commitAll(dir, { message: 'unusual names', paths, newFiles })
  assert.deepEqual(git('show', '--format=', '--name-only', '-z', 'HEAD').split('\0').filter(Boolean).sort(),
    [...UNUSUAL_NAMES, UNUSUAL_NEW_FILE].sort())
  assert.equal(git('status', '--porcelain'), '')
})

test('user Git diff settings do not change the form of the diffs the Diff view reads', async () => {
  const dir = makeTempDir('fs-diff-config-')
  const git = (...args: string[]): void => {
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd: dir })
  }
  git('init', '-q')
  const workspace = join(dir, 'pkg', 'app')
  await mkdir(workspace, { recursive: true })
  await writeFile(join(workspace, 'a.ts'), 'one\n\nthree\n')
  await writeFile(join(workspace, 'b.ts'), 'b\n')
  git('add', '.')
  git('commit', '-q', '-m', 'init')
  for (const [key, value] of [
    ['diff.noprefix', 'true'], ['diff.mnemonicPrefix', 'true'], ['diff.relative', 'true'], ['color.ui', 'always'],
    ['diff.external', 'echo'], ['diff.submodule', 'log'], ['diff.suppressBlankEmpty', 'true'],
  ]) git('config', key, value)
  await writeFile(join(workspace, 'a.ts'), 'one\n\nthree\nfour\n')
  await writeFile(join(workspace, 'b.ts'), 'b changed\n')
  git('add', 'pkg/app/b.ts')
  const service = new FileService(workspace)

  const working = await service.getFileDiff()
  assert.match(working, /^diff --git a\/pkg\/app\/a\.ts b\/pkg\/app\/a\.ts\n/)
  assert.match(working, /^ one\n \n three\n\+four$/m, 'a blank context line keeps its leading space')
  const staged = await service.getStagedDiff()
  assert.match(staged, /^diff --git a\/pkg\/app\/b\.ts b\/pkg\/app\/b\.ts\n/)
  for (const diff of [working, staged]) assert.equal(diff.includes(ANSI_ESCAPE), false)
})

const ANSI_ESCAPE = String.fromCharCode(0x1b)

test('a file diff names its file literally, never as a glob', async () => {
  const dir = makeTempDir('fs-literal-path-')
  const git = (...args: string[]): void => {
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd: dir })
  }
  git('init', '-q')
  for (const name of ['[id].ts', 'd.ts', 'i.ts']) await writeFile(join(dir, name), 'one\n')
  git('add', '.')
  git('commit', '-q', '-m', 'init')
  for (const name of ['[id].ts', 'd.ts', 'i.ts']) await writeFile(join(dir, name), 'two\n')
  const patches = splitGitDiff(await new FileService(dir).getFileDiff('[id].ts'))
  assert.deepEqual(patches.map((patch) => gitDiffPaths(patch)?.newPath), ['[id].ts'])
})

test('a new-file patch quotes its path exactly the way Git does', () => {
  assert.match(buildNewFileDiff('grüße.txt', 'x\n'), /^diff --git "a\/gr\\303\\274\\303\\237e\.txt" "b\/gr\\303\\274\\303\\237e\.txt"\n/)
  assert.match(buildNewFileDiff('say "hi".txt', 'x\n'), /^\+\+\+ "b\/say \\"hi\\"\.txt"$/m)
  assert.match(buildNewFileDiff('plain name.txt', 'x\n'), /^diff --git a\/plain name\.txt b\/plain name\.txt\n/)
  for (const name of [...UNUSUAL_NAMES, UNUSUAL_NEW_FILE]) {
    assert.deepEqual(gitDiffPaths(buildNewFileDiff(name, 'x\n')), { oldPath: name, newPath: name }, name)
  }
})
