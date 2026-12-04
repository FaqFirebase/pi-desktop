import { ipcMain } from 'electron'
import { IPC_CHANNELS, type AgentEngineKind, type InstalledSkill } from '../../shared/ipc-contracts'
import { isString } from './validation'
import { readFile } from 'fs/promises'
import { homedir } from 'os'
import { join } from 'path'
import { existsSync } from 'fs'
import type { IpcContext } from './context'
import { getConfiguredEngineKind, getPiCli } from '../pi-rpc-manager'
import { catalogSkills, listSkills, mergeRpcSkills, readListedSkillFile } from '../skills-discovery'
import { appLog } from '../app-log'
import { isPiBuiltInExtensionCommand } from '../../shared/pi-command'
import { currentOmpProfile, ompAgentDirIn } from '../omp-paths'
import { getPiAgentDir } from '../pi-paths'

export function registerSkillsMcpHandlers(ctx: IpcContext): void {
  const { workspaceManager } = ctx

  // ─── Skills ─────────────────────────────────────────────────────────────

  const listCurrentSkills = async (): Promise<InstalledSkill[]> => {
    const ws = workspaceManager.getActiveWorkspace()
    const cwd = ws?.path ?? process.cwd()
    const pi = workspaceManager.getActivePiManager()
    const engine = pi?.getEngineKind() ?? getPiCli().kind ?? 'pi'
    const running = pi !== null && pi.getStatus().status === 'running'
    // A running Pi's catalogue is the list the agent can use: it holds package
    // skills and leaves out the skills Pi settings turn off, which the disk
    // scan cannot know about.
    if (running && engine === 'pi') {
      try {
        return catalogSkills(await requestCommandCatalog(pi))
      } catch (err) {
        appLog.warn('skills', 'Could not read the skill list from the running Pi; showing the skills found on disk', err)
      }
    }
    const skills = await listSkills(cwd, engine)
    // The OMP disk scan cannot see plugin skills, but the running engine
    // reports them in its command catalogue, so merge those in.
    if (running) mergeRpcSkills(skills, await fetchCommands(pi))
    return skills
  }

  ipcMain.handle(IPC_CHANNELS.SKILLS_LIST, () => listCurrentSkills())

  // Checked against a fresh skill list, so only a file the panel lists is read.
  ipcMain.handle(IPC_CHANNELS.SKILLS_READ, async (_event, filePath: unknown) => {
    if (!isString(filePath)) throw new Error('filePath must be a string')
    return readListedSkillFile(await listCurrentSkills(), filePath)
  })

  ipcMain.handle(IPC_CHANNELS.COMMANDS_LIST, async () => {
    const pi = workspaceManager.getActivePiManager()
    if (!pi || pi.getStatus().status !== 'running') return []
    return fetchCommands(pi)
  })

  ipcMain.handle(IPC_CHANNELS.MCP_SERVERS_LIST, async () => {
    const ws = workspaceManager.getActiveWorkspace()
    return listMcpServers(ws?.path, getConfiguredEngineKind())
  })
}

// ─── Command Catalog ─────────────────────────────────────────────────────────

interface CommandCatalogSource {
  getEngineKind(): 'pi' | 'omp'
  sendCommand(command: Record<string, unknown>): Promise<unknown>
}

/**
 * Command catalog from the running engine (Pi and OMP name the request
 * differently). Throws when the engine refuses or sends no command list.
 */
export async function requestCommandCatalog(pi: CommandCatalogSource): Promise<unknown[]> {
  const command = pi.getEngineKind() === 'omp' ? 'get_available_commands' : 'get_commands'
  const response = (await pi.sendCommand({ type: command })) as {
    success?: boolean
    error?: unknown
    data?: { commands?: unknown[] }
  } | null
  if (!response?.success || !Array.isArray(response.data?.commands)) {
    throw new Error(typeof response?.error === 'string' ? response.error : `${command} sent no command list`)
  }
  return response.data.commands.filter((c) => !isPiBuiltInExtensionCommand(c))
}

/** The command catalog, or [] when the engine cannot send it. */
export async function fetchCommands(pi: CommandCatalogSource): Promise<unknown[]> {
  try {
    return await requestCommandCatalog(pi)
  } catch {
    return []
  }
}

// ─── MCP Server Discovery ────────────────────────────────────────────────────

interface McpServerInfo {
  name: string
  command: string
  args: string[]
  env: Record<string, string>
  source: 'global' | 'project'
  status: 'configured' | 'unknown'
}

/** The MCP servers `engine` loads, its own config files first. */
export async function listMcpServers(wsPath: string | undefined, engine: AgentEngineKind): Promise<McpServerInfo[]> {
  const servers: McpServerInfo[] = []
  const homeDir = homedir()
  const omp = engine === 'omp'
  // OMP's global MCP servers belong to the profile it runs under (see omp-paths.ts).
  const ompAgentDir = ompAgentDirIn(homeDir, currentOmpProfile())
  const piSettingsPath = join(getPiAgentDir(), 'settings.json')
  const globalSettingsPaths = omp
    ? [
        join(ompAgentDir, 'mcp.json'),
        join(ompAgentDir, '.mcp.json'),
        piSettingsPath,
      ]
    : [
        piSettingsPath,
        join(ompAgentDir, 'mcp.json'),
        join(ompAgentDir, '.mcp.json'),
      ]
  for (const settingsPath of globalSettingsPaths) {
    await collectMcpServers(settingsPath, servers, 'global')
  }

  if (wsPath) {
    const projectSettingsPaths = omp
      ? [
          join(wsPath, '.omp', 'mcp.json'),
          join(wsPath, '.omp', '.mcp.json'),
          join(wsPath, '.pi', 'settings.json'),
        ]
      : [
          join(wsPath, '.pi', 'settings.json'),
          join(wsPath, '.omp', 'mcp.json'),
          join(wsPath, '.omp', '.mcp.json'),
        ]
    for (const settingsPath of projectSettingsPaths) {
      await collectMcpServers(settingsPath, servers, 'project')
    }
  }

  const mcpConfigPaths = [
    join(homeDir, '.config', 'claude', 'claude_desktop_config.json'),
    join(homeDir, '.cursor', 'mcp.json'),
    join(homeDir, '.codeium', 'mcp.json'),
  ]
  for (const configPath of mcpConfigPaths) {
    await collectMcpServersFromConfig(configPath, servers)
  }

  const unique = new Map<string, McpServerInfo>()
  for (const server of servers) {
    const existing = unique.get(server.name)
    if (!existing || (existing.source === 'global' && server.source === 'project')) {
      unique.set(server.name, server)
    }
  }
  return [...unique.values()]
}

async function collectMcpServers(
  settingsPath: string,
  servers: McpServerInfo[],
  source: 'global' | 'project'
): Promise<void> {
  try {
    if (!existsSync(settingsPath)) return
    const content = await readFile(settingsPath, 'utf-8')
    const settings = JSON.parse(content)

    // Pi settings may have mcpServers under various keys
    const mcpServers = settings.mcpServers ?? settings.mcp?.servers ?? {}

    for (const [name, config] of Object.entries(mcpServers)) {
      if (typeof config === 'object' && config !== null) {
        const cfg = config as Record<string, unknown>
        servers.push({
          name,
          command: String(cfg.command ?? ''),
          args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
          env: typeof cfg.env === 'object' && cfg.env !== null ? cfg.env as Record<string, string> : {},
          source,
          status: 'configured',
        })
      }
    }
  } catch {
    // Skip unreadable files
  }
}

async function collectMcpServersFromConfig(
  configPath: string,
  servers: McpServerInfo[]
): Promise<void> {
  try {
    if (!existsSync(configPath)) return
    const content = await readFile(configPath, 'utf-8')
    const config = JSON.parse(content)

    // Claude Desktop format: { mcpServers: { name: { command, args } } }
    const mcpServers = config.mcpServers ?? {}

    for (const [name, serverConfig] of Object.entries(mcpServers)) {
      if (typeof serverConfig === 'object' && serverConfig !== null) {
        const cfg = serverConfig as Record<string, unknown>
        // Avoid duplicates
        if (!servers.some((s) => s.name === name)) {
          servers.push({
            name,
            command: String(cfg.command ?? ''),
            args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
            env: typeof cfg.env === 'object' && cfg.env !== null ? cfg.env as Record<string, string> : {},
            source: 'global',
            status: 'configured',
          })
        }
      }
    }
  } catch {
    // Skip unreadable files
  }
}
