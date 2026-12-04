import assert from 'node:assert/strict'
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { RPC_SKILL_PATH_PREFIX, type InstalledSkill } from '../shared/ipc-contracts'
import { catalogSkills, listSkills, mergeRpcSkills, parseSkillFrontmatter, readListedSkillFile } from './skills-discovery'

const skillMd = (name: string): string => `---\nname: ${name}\ndescription: ${name} does things\n---\n\nBody.\n`

async function writeSkill(root: string, dirName: string, name = dirName): Promise<void> {
  const dir = join(root, dirName)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), skillMd(name), 'utf-8')
}

/**
 * A fixture tree holding skills in every per-engine root:
 *   home/.pi/agent/skills:  alpha, group/nested (recursive), note.md (bare)
 *   home/.omp/agent/skills: omp-global, group/omp-nested (must stay hidden)
 *   home/.claude/skills:    claude-global
 *   home/.agents/skills:    shared
 *   cwd/.pi/skills:         proj-pi
 *   cwd/.omp/skills:        proj-omp, claude-global (name collision)
 *   cwd/.claude/skills:     proj-claude
 */
async function withSkillTree<T>(fn: (home: string, cwd: string) => Promise<T>): Promise<T> {
  const base = await mkdtemp(join(tmpdir(), 'skills-discovery-'))
  try {
    const home = join(base, 'home')
    const cwd = join(base, 'proj')

    const piGlobal = join(home, '.pi', 'agent', 'skills')
    await writeSkill(piGlobal, 'alpha')
    await writeSkill(join(piGlobal, 'group'), 'nested')
    await mkdir(piGlobal, { recursive: true })
    await writeFile(join(piGlobal, 'note.md'), skillMd('note'), 'utf-8')

    const ompGlobal = join(home, '.omp', 'agent', 'skills')
    await writeSkill(ompGlobal, 'omp-global')
    await writeSkill(join(ompGlobal, 'group'), 'omp-nested')

    await writeSkill(join(home, '.claude', 'skills'), 'claude-global')
    await writeSkill(join(home, '.agents', 'skills'), 'shared')

    await writeSkill(join(cwd, '.pi', 'skills'), 'proj-pi')
    await writeSkill(join(cwd, '.omp', 'skills'), 'proj-omp')
    await writeSkill(join(cwd, '.omp', 'skills'), 'claude-global-dir', 'claude-global')
    await writeSkill(join(cwd, '.claude', 'skills'), 'proj-claude')

    return await fn(home, cwd)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
}

const names = (skills: InstalledSkill[]): string[] => skills.map((s) => s.name).sort()

test('readListedSkillFile reads a listed global skill outside the project', async () => {
  await withSkillTree(async (home, cwd) => {
    const skills = await listSkills(cwd, 'pi', home)
    const alpha = skills.find((s) => s.name === 'alpha')!
    assert.equal(await readListedSkillFile(skills, alpha.path), skillMd('alpha'))
  })
})

test('readListedSkillFile refuses any path the skill list does not hold', async () => {
  await withSkillTree(async (home, cwd) => {
    const skills = await listSkills(cwd, 'pi', home)
    // A real skill file the current engine does not list (OMP-only root).
    const hidden = join(home, '.omp', 'agent', 'skills', 'omp-global', 'SKILL.md')
    const alpha = skills.find((s) => s.name === 'alpha')!
    // Same file as alpha, spelled with `..`: only the exact listed path is accepted.
    const traversal = alpha.path.replace(/SKILL\.md$/, '../alpha/SKILL.md')
    for (const path of [hidden, traversal, join(home, '.pi', '.env'), '/etc/passwd']) {
      await assert.rejects(() => readListedSkillFile(skills, path), /not a listed skill file/i, path)
    }
  })
})

test('readListedSkillFile refuses catalog skills with no file and non-markdown paths', async () => {
  const skills: InstalledSkill[] = [
    { name: 'plugin-only', description: '', path: `${RPC_SKILL_PATH_PREFIX}plugin-only`, source: 'package', enabled: true },
    { name: 'odd', description: '', path: '/pkg/odd/skill.json', source: 'package', enabled: true },
  ]
  for (const skill of skills) {
    await assert.rejects(() => readListedSkillFile(skills, skill.path), /not a listed skill file/i)
  }
})

test('listSkills for Pi sees only Pi and .agents roots, recursively', async () => {
  await withSkillTree(async (home, cwd) => {
    const skills = await listSkills(cwd, 'pi', home)
    assert.deepEqual(names(skills), ['alpha', 'nested', 'note', 'proj-pi', 'shared'])
  })
})

test('listSkills for Pi follows Pi rules for skill folders, bare files and skipped folders', async () => {
  const base = await mkdtemp(join(tmpdir(), 'skills-discovery-rules-'))
  try {
    const home = join(base, 'home')
    const cwd = join(base, 'proj')
    const root = join(home, '.pi', 'agent', 'skills')
    await writeSkill(root, 'docs-skill')
    // Markdown inside a skill folder is the skill's own reference, not a skill.
    await writeFile(join(root, 'docs-skill', 'reference.md'), skillMd('reference'), 'utf-8')
    await writeSkill(join(root, 'docs-skill', 'examples'), 'inner')
    // A bare markdown file counts only at the root, not in a nested folder.
    await mkdir(join(root, 'group'), { recursive: true })
    await writeFile(join(root, 'group', 'notes.md'), skillMd('notes'), 'utf-8')
    await writeSkill(join(root, 'group'), 'grouped')
    await writeSkill(join(root, '.hidden'), 'hidden')
    await writeSkill(join(root, 'node_modules'), 'dependency')

    const skills = await listSkills(cwd, 'pi', home)

    assert.deepEqual(names(skills), ['docs-skill', 'grouped'])
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('listSkills for OMP sees .omp, .claude and .agents roots, one level deep', async () => {
  await withSkillTree(async (home, cwd) => {
    const skills = await listSkills(cwd, 'omp', home)
    assert.deepEqual(names(skills), [
      'claude-global',
      'omp-global',
      'proj-claude',
      'proj-omp',
      'shared',
    ])
    // Nested groups are not discovered by OMP.
    assert.equal(skills.some((s) => s.name === 'omp-nested'), false)
    // The project copy wins the claude-global name collision.
    const collision = skills.find((s) => s.name === 'claude-global')
    assert.equal(collision?.source, 'project')
  })
})

test('listSkills for Pi reads global skills from PI_CODING_AGENT_DIR', async () => {
  await withSkillTree(async (home, cwd) => {
    const agentDir = join(home, 'relocated-pi-agent')
    await writeSkill(join(agentDir, 'skills'), 'relocated')
    const saved = process.env.PI_CODING_AGENT_DIR
    process.env.PI_CODING_AGENT_DIR = agentDir
    try {
      // ~/.pi/agent/skills is no longer Pi's global root; the relocated one is.
      assert.deepEqual(names(await listSkills(cwd, 'pi', home)), ['proj-pi', 'relocated', 'shared'])
      // OMP keeps its own global root.
      assert.equal((await listSkills(cwd, 'omp', home)).some((s) => s.name === 'omp-global'), true)
    } finally {
      if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = saved
    }
  })
})

test('listSkills returns [] when no roots exist', async () => {
  const base = await mkdtemp(join(tmpdir(), 'skills-discovery-empty-'))
  try {
    assert.deepEqual(await listSkills(join(base, 'proj'), 'pi', join(base, 'home')), [])
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

// ─── parseSkillFrontmatter ───────────────────────────────────────────────────

test('parseSkillFrontmatter extracts name and description', () => {
  assert.deepEqual(parseSkillFrontmatter(skillMd('demo')), {
    name: 'demo',
    description: 'demo does things',
  })
})

test('parseSkillFrontmatter rejects files without both fields', () => {
  assert.equal(parseSkillFrontmatter('no frontmatter'), null)
  assert.equal(parseSkillFrontmatter('---\nname: only-name\n---\n'), null)
})

// ─── mergeRpcSkills ──────────────────────────────────────────────────────────

const diskSkill: InstalledSkill = {
  name: 'on-disk',
  description: 'found by scan',
  path: '/tmp/on-disk/SKILL.md',
  source: 'global',
  enabled: true,
}

test('mergeRpcSkills adds catalog-only skills with an rpc pseudo-path', () => {
  const skills = [diskSkill]
  mergeRpcSkills(skills, [
    { name: 'skill:plugin-only', description: 'from a plugin', source: 'skill' },
    { name: 'pi-style-name', description: 'pi catalog entry', source: 'skill', path: '/pkg/SKILL.md' },
    { name: 'skill:on-disk', description: 'already scanned', source: 'skill' },
    { name: 'not-a-skill', description: 'extension command', source: 'extension' },
    'garbage',
    null,
  ])
  assert.deepEqual(skills.map((s) => ({ name: s.name, path: s.path, source: s.source })), [
    { name: 'on-disk', path: '/tmp/on-disk/SKILL.md', source: 'global' },
    { name: 'plugin-only', path: `${RPC_SKILL_PATH_PREFIX}plugin-only`, source: 'package' },
    { name: 'pi-style-name', path: '/pkg/SKILL.md', source: 'package' },
  ])
})

test('mergeRpcSkills leaves the list unchanged for an empty catalog', () => {
  const skills = [diskSkill]
  mergeRpcSkills(skills, [])
  assert.deepEqual(skills, [diskSkill])
})

test('parseSkillFrontmatter accepts CRLF endings and a UTF-8 BOM', () => {
  assert.deepEqual(parseSkillFrontmatter('---\r\nname: win\r\ndescription: crlf file\r\n---\r\n\r\nBody\r\n'), {
    name: 'win',
    description: 'crlf file',
  })
  assert.deepEqual(parseSkillFrontmatter('﻿---\nname: bom\ndescription: bom file\n---\n'), {
    name: 'bom',
    description: 'bom file',
  })
})

test('OMP global skills come from the profile OMP runs under (OMP_PROFILE)', async (t) => {
  const saved = { OMP_PROFILE: process.env.OMP_PROFILE, PI_PROFILE: process.env.PI_PROFILE }
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  process.env.OMP_PROFILE = 'work'
  delete process.env.PI_PROFILE
  await withSkillTree(async (home, cwd) => {
    await writeSkill(join(home, '.omp', 'profiles', 'work', 'agent', 'skills'), 'work-only')
    const skills = (await listSkills(cwd, 'omp', home)).map((skill) => skill.name)
    assert.equal(skills.includes('work-only'), true)
    assert.equal(skills.includes('omp-global'), false, "the default profile's global skills are another account's")
    // Project, .claude and .agents roots are shared by every profile.
    assert.equal(skills.includes('proj-omp'), true)
    assert.equal(skills.includes('shared'), true)
  })
})

// ─── catalogSkills ───────────────────────────────────────────────────────────

test('catalogSkills reads Pi sourceInfo for the file, the group and the name', () => {
  const skills = catalogSkills([
    { name: 'skill:user-skill', description: 'u', source: 'skill', sourceInfo: { path: '/home/me/.pi/agent/skills/user-skill/SKILL.md', scope: 'user', origin: 'top-level' } },
    { name: 'skill:proj-skill', description: 'p', source: 'skill', sourceInfo: { path: '/proj/.pi/skills/proj-skill/SKILL.md', scope: 'project', origin: 'top-level' } },
    { name: 'skill:pkg-skill', description: 'k', source: 'skill', sourceInfo: { path: '/pkgs/x/skills/pkg-skill/SKILL.md', scope: 'user', origin: 'package' } },
    { name: 'skill:flag-skill', description: 'f', source: 'skill', sourceInfo: { path: '/tmp/flag/SKILL.md', scope: 'temporary', origin: 'top-level' } },
    { name: 'skill:inline', description: 'i', source: 'skill', sourceInfo: { path: '<inline:inline>', scope: 'temporary', origin: 'top-level' } },
    { name: 'skill:user-skill', description: 'duplicate', source: 'skill' },
    { name: 'review', description: 'prompt', source: 'prompt' },
  ])
  assert.deepEqual(skills.map((s) => ({ name: s.name, path: s.path, source: s.source })), [
    { name: 'user-skill', path: '/home/me/.pi/agent/skills/user-skill/SKILL.md', source: 'global' },
    { name: 'proj-skill', path: '/proj/.pi/skills/proj-skill/SKILL.md', source: 'project' },
    { name: 'pkg-skill', path: '/pkgs/x/skills/pkg-skill/SKILL.md', source: 'package' },
    { name: 'flag-skill', path: '/tmp/flag/SKILL.md', source: 'cli' },
    { name: 'inline', path: `${RPC_SKILL_PATH_PREFIX}inline`, source: 'cli' },
  ])
})

test('catalogSkills lists only what the catalogue holds, so a skill turned off in Pi is gone', async () => {
  await withSkillTree(async (home, cwd) => {
    const onDisk = await listSkills(cwd, 'pi', home)
    assert.ok(onDisk.some((skill) => skill.name === 'alpha'))
    const fromCatalogue = catalogSkills([
      { name: 'skill:shared', description: 'shared', source: 'skill', sourceInfo: { path: join(home, '.agents', 'skills', 'shared', 'SKILL.md'), scope: 'user', origin: 'top-level' } },
    ])
    assert.deepEqual(names(fromCatalogue), ['shared'])
  })
})
