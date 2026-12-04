import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fetchCommands, listMcpServers, requestCommandCatalog } from './skills-mcp-handlers'

// os.homedir() reads USERPROFILE on Windows and HOME elsewhere, so both move.
const HOME_ENV_KEYS = ['HOME', 'USERPROFILE'] as const
const ISOLATED_ENV_KEYS = [...HOME_ENV_KEYS, 'PI_CODING_AGENT_DIR', 'OMP_PROFILE', 'PI_PROFILE'] as const

/** Run `fn` with HOME at a fresh folder and Pi's agent directory moved out of it. */
async function withRelocatedPiAgentDir(fn: (paths: { home: string; agentDir: string }) => Promise<void>): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), 'pi-mcp-agent-dir-'))
  const saved = new Map(ISOLATED_ENV_KEYS.map((key) => [key, process.env[key]]))
  const home = join(base, 'home')
  const agentDir = join(base, 'relocated-agent')
  for (const key of HOME_ENV_KEYS) process.env[key] = home
  process.env.PI_CODING_AGENT_DIR = agentDir
  delete process.env.OMP_PROFILE
  delete process.env.PI_PROFILE
  try {
    await fn({ home, agentDir })
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(base, { recursive: true, force: true })
  }
}

async function writeMcpSettings(dir: string, serverName: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  const settings = { mcpServers: { [serverName]: { command: serverName } } }
  await writeFile(join(dir, 'settings.json'), JSON.stringify(settings), 'utf-8')
}

test('listMcpServers reads Pi global servers from PI_CODING_AGENT_DIR', async () => {
  await withRelocatedPiAgentDir(async ({ home, agentDir }) => {
    await writeMcpSettings(agentDir, 'relocated')
    await writeMcpSettings(join(home, '.pi', 'agent'), 'default-location')

    const names = (await listMcpServers(undefined, 'pi')).map((server) => server.name)

    assert.deepEqual(names, ['relocated'])
  })
})

test('listMcpServers under OMP still lists Pi servers from PI_CODING_AGENT_DIR', async () => {
  await withRelocatedPiAgentDir(async ({ home, agentDir }) => {
    await writeMcpSettings(agentDir, 'relocated')
    const ompAgentDir = join(home, '.omp', 'agent')
    await mkdir(ompAgentDir, { recursive: true })
    await writeFile(join(ompAgentDir, 'mcp.json'), JSON.stringify({ mcpServers: { omp: { command: 'omp' } } }), 'utf-8')

    const names = (await listMcpServers(undefined, 'omp')).map((server) => server.name)

    assert.deepEqual(names.sort(), ['omp', 'relocated'])
  })
})

function catalogEngine(engine: 'pi' | 'omp', response: unknown, sent: string[] = []) {
  return {
    getEngineKind: () => engine,
    sendCommand: async (command: Record<string, unknown>) => {
      sent.push(String(command.type))
      return response
    },
  }
}

test('requestCommandCatalog asks each engine by its own command name', async () => {
  const sent: string[] = []
  const commands = [{ name: 'skill:a', source: 'skill' }]
  const ok = { success: true, data: { commands } }
  assert.deepEqual(await requestCommandCatalog(catalogEngine('pi', ok, sent)), commands)
  assert.deepEqual(await requestCommandCatalog(catalogEngine('omp', ok, sent)), commands)
  assert.deepEqual(sent, ['get_commands', 'get_available_commands'])
})

test('requestCommandCatalog throws when the engine sends no list; fetchCommands gives []', async () => {
  const refused = catalogEngine('pi', { success: false, error: 'session not ready' })
  await assert.rejects(() => requestCommandCatalog(refused), /session not ready/)
  await assert.rejects(() => requestCommandCatalog(catalogEngine('pi', null)), /get_commands sent no command list/)
  assert.deepEqual(await fetchCommands(refused), [])
})
