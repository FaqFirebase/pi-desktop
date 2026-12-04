import { readdir, readFile } from 'fs/promises'
import { homedir } from 'os'
import { extname, join } from 'path'
import { existsSync } from 'fs'
import { RPC_SKILL_PATH_PREFIX, isRpcSkillPath, type InstalledSkill } from '../shared/ipc-contracts'
import { skillDisplayName } from '../shared/pi-command'
import { currentOmpProfile, ompAgentDirIn } from './omp-paths'
import { getPiAgentDir } from './pi-paths'

/**
 * Per-engine skill discovery for the Skills panel.
 *
 * Each engine only lists skills it actually loads, so a skill visible under
 * OMP (e.g. from `~/.claude/skills`) is not offered while Pi runs, and
 * Pi-only skills stay hidden under OMP:
 *
 *  - Pi reads `~/.pi/agent/skills` (under `PI_CODING_AGENT_DIR` when set),
 *    `~/.agents/skills` and the project's `.pi/skills` / `.agents/skills`.
 *    It follows Pi's own rules: bare `<name>.md` files count only at a root,
 *    a folder with SKILL.md is one skill (its other files are not skills),
 *    and other folders are searched further, except hidden ones and
 *    node_modules. While Pi runs, the panel uses Pi's own catalogue instead
 *    (see catalogSkills), which also drops the skills Pi settings turn off.
 *  - OMP reads its native `.omp` roots plus Claude Code and `.agents` roots,
 *    one directory level deep (`<root>/<skill>/SKILL.md` only — OMP does not
 *    discover nested skill groups or bare root markdown files).
 */

/**
 * The `.agents/skills` root under a project or home folder. Both engines read
 * it, which makes it the one place a skill can go to reach Pi and OMP alike.
 */
export function agentsSkillsDir(root: string): string {
  return join(root, '.agents', 'skills')
}

interface SkillScanPlan {
  dirs: { dir: string; source: 'global' | 'project' }[]
  recursive: boolean
  rootMdFiles: boolean
}

function skillScanPlan(cwd: string, homeDir: string, engine: 'pi' | 'omp'): SkillScanPlan {
  if (engine === 'omp') {
    return {
      dirs: [
        { dir: join(cwd, '.omp', 'skills'), source: 'project' },
        // The global skills of the profile OMP runs under (see omp-paths.ts).
        { dir: join(ompAgentDirIn(homeDir, currentOmpProfile()), 'skills'), source: 'global' },
        { dir: join(cwd, '.claude', 'skills'), source: 'project' },
        { dir: join(homeDir, '.claude', 'skills'), source: 'global' },
        { dir: agentsSkillsDir(cwd), source: 'project' },
        { dir: agentsSkillsDir(homeDir), source: 'global' },
      ],
      recursive: false,
      rootMdFiles: false,
    }
  }
  return {
    dirs: [
      { dir: join(cwd, '.pi', 'skills'), source: 'project' },
      { dir: join(getPiAgentDir(homeDir), 'skills'), source: 'global' },
      { dir: agentsSkillsDir(cwd), source: 'project' },
      { dir: agentsSkillsDir(homeDir), source: 'global' },
    ],
    recursive: true,
    rootMdFiles: true,
  }
}

export async function listSkills(
  cwd: string,
  engine: 'pi' | 'omp',
  homeDir: string = homedir()
): Promise<InstalledSkill[]> {
  const { dirs, recursive, rootMdFiles } = skillScanPlan(cwd, homeDir, engine)

  const skills: InstalledSkill[] = []
  for (const { dir, source } of dirs) {
    await collectSkills(dir, skills, source, { recursive, rootMdFiles })
  }

  // Both engines resolve name collisions across roots first-wins, in the same
  // precedence order the scan above uses.
  const seen = new Set<string>()
  return skills.filter((skill) => {
    if (seen.has(skill.name)) return false
    seen.add(skill.name)
    return true
  })
}

const SKILL_FILE_EXTENSION = '.md'
const SKILL_FILE_NAME = 'SKILL.md'
const DEPENDENCIES_DIR_NAME = 'node_modules'

/**
 * Read a skill's markdown for the Skills panel. Global skills live outside the
 * workspace, where the general file read refuses to go, so this read is
 * allowed only for the exact path of a skill file in the current skill list.
 */
export async function readListedSkillFile(skills: readonly InstalledSkill[], filePath: string): Promise<string> {
  const listed = skills.some((skill) => skill.path === filePath && !isRpcSkillPath(skill.path))
  if (!listed || extname(filePath).toLowerCase() !== SKILL_FILE_EXTENSION) {
    throw new Error('Not a listed skill file')
  }
  return readFile(filePath, 'utf-8')
}

interface CollectOptions {
  recursive: boolean
  rootMdFiles: boolean
}

async function collectSkills(
  dir: string,
  skills: InstalledSkill[],
  source: 'global' | 'project',
  options: CollectOptions,
  isScanRoot = true
): Promise<void> {
  try {
    if (!existsSync(dir)) return

    const items = await readdir(dir, { withFileTypes: true })

    for (const item of items) {
      const fullPath = join(dir, item.name)

      if (item.isFile() && item.name.endsWith(SKILL_FILE_EXTENSION) && item.name !== SKILL_FILE_NAME) {
        if (options.rootMdFiles && isScanRoot) await pushSkillFile(fullPath, skills, source)
      } else if (item.isDirectory()) {
        const skillFile = join(fullPath, SKILL_FILE_NAME)
        if (existsSync(skillFile)) {
          // A skill folder: its other markdown files are the skill's own references.
          await pushSkillFile(skillFile, skills, source)
        } else if (options.recursive && !item.name.startsWith('.') && item.name !== DEPENDENCIES_DIR_NAME) {
          await collectSkills(fullPath, skills, source, options, false)
        }
      }
    }
  } catch {
    // Directory doesn't exist or isn't readable
  }
}

async function pushSkillFile(
  filePath: string,
  skills: InstalledSkill[],
  source: 'global' | 'project'
): Promise<void> {
  try {
    const content = await readFile(filePath, 'utf-8')
    const parsed = parseSkillFrontmatter(content)
    if (parsed) {
      skills.push({
        name: parsed.name,
        description: parsed.description,
        path: filePath,
        source,
        enabled: true,
      })
    }
  } catch {
    // Skip unreadable files
  }
}

export function parseSkillFrontmatter(content: string): { name: string; description: string } | null {
  // Windows-authored files carry CRLF endings and sometimes a UTF-8 BOM; both
  // engines still load them, so the panel must too.
  const frontmatterMatch = content.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/)
  if (!frontmatterMatch) return null

  const frontmatter = frontmatterMatch[1]
  const nameMatch = frontmatter.match(/^name:\s*(.+)$/m)
  const descMatch = frontmatter.match(/^description:\s*(.+)$/m)

  if (!nameMatch || !descMatch) return null

  return {
    name: nameMatch[1].trim(),
    description: descMatch[1].trim(),
  }
}

interface CatalogSourceInfo {
  path?: unknown
  scope?: unknown
  origin?: unknown
}

interface CatalogCommand {
  name?: unknown
  description?: unknown
  source?: unknown
  path?: unknown
  sourceInfo?: unknown
}

/**
 * Panel group of a catalogue skill. Pi sends `sourceInfo` with the scope
 * (`user`, `project`, `temporary` for a `--skill` flag) and the origin
 * (`package` or `top-level`); OMP sends neither, and its catalogue-only
 * skills come from plugins.
 */
function catalogSkillSource(info: CatalogSourceInfo): InstalledSkill['source'] {
  if (info.origin === 'package') return 'package'
  if (info.scope === 'project') return 'project'
  if (info.scope === 'user') return 'global'
  if (info.scope === 'temporary') return 'cli'
  return 'package'
}

function catalogSkill(entry: unknown): InstalledSkill | null {
  if (typeof entry !== 'object' || entry === null) return null
  const cmd = entry as CatalogCommand
  if (cmd.source !== 'skill' || typeof cmd.name !== 'string') return null
  const name = skillDisplayName(cmd.name)
  if (!name) return null
  const info: CatalogSourceInfo = typeof cmd.sourceInfo === 'object' && cmd.sourceInfo !== null ? cmd.sourceInfo : {}
  // OMP puts the file at the top level, Pi in sourceInfo. A path that names
  // no markdown file (a built-in or inline skill) cannot be previewed.
  const filePath = [cmd.path, info.path].find(
    (path): path is string => typeof path === 'string' && extname(path).toLowerCase() === SKILL_FILE_EXTENSION
  )
  return {
    name,
    description: typeof cmd.description === 'string' ? cmd.description : '',
    path: filePath ?? `${RPC_SKILL_PATH_PREFIX}${name}`,
    source: catalogSkillSource(info),
    enabled: true,
  }
}

/**
 * The skills in a running engine's command catalogue, first entry wins on a
 * name clash. For Pi this is the list the agent can use: skills that Pi
 * settings turn off are not in it.
 */
export function catalogSkills(commands: readonly unknown[]): InstalledSkill[] {
  const seen = new Set<string>()
  const skills: InstalledSkill[] = []
  for (const entry of commands) {
    const skill = catalogSkill(entry)
    if (!skill || seen.has(skill.name)) continue
    seen.add(skill.name)
    skills.push(skill)
  }
  return skills
}

/**
 * Merge catalog skills the disk scan missed (plugin and marketplace skills).
 * Entries carrying a real SKILL.md path stay readable; the rest get an
 * `rpc:`-prefixed pseudo-path the panel renders from the description.
 */
export function mergeRpcSkills(skills: InstalledSkill[], commands: readonly unknown[]): void {
  const seen = new Set(skills.map((skill) => skill.name))
  for (const skill of catalogSkills(commands)) {
    if (!seen.has(skill.name)) skills.push(skill)
  }
}
