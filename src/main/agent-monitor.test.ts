import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import type { WorkspaceManager } from './workspace-manager'
import type { PiStartOptions, SessionRuntimeInfo } from '../shared/ipc-contracts'
import { configureGuiDataDir } from './app-data-paths'
import { makeTempDir } from '../shared/temp-dir.test-helper'
import { captureAdvisorOutput, pickerRoles } from './agent-advisor'
import { normalizeRoleSelectors, parseRoleSelector, roleSelector } from '../shared/agent-roles'
import { parseAgentChange, roleArgs, readRoleOverrides, saveRoleOverrides, setRoleDefaults } from './agent-roles'

const model = { provider: 'test', id: 'fast' }
const role = { role: 'smol', model } as const

test('the active conversation is not the default role, and shared role models stay distinct', () => {
  const primary = { provider: 'test', id: 'selected' }
  assert.deepEqual(pickerRoles({ rows: [
    { ...model, roles: [{ role: 'default' }, { role: 'smol' }, { role: 'advisor' }] },
    { ...primary, current: true },
  ] }), { main: primary, smol: model, advisor: model })
})

test('only supported roles and single catalog selectors can reach OMP', () => {
  for (const value of [null, { role: 'main', model }, { role: 'slow', enabled: true },
    { role: 'advisor', enabled: false, model }, { ...role, model: { ...model, id: 'x,y' } },
    { role: '__proto__', model }, { ...role, model: { ...model, provider: 'bad/name' } }]) {
    assert.equal(parseAgentChange(value), null)
  }
  assert.deepEqual(parseAgentChange(role), role)
  assert.deepEqual(parseAgentChange({ role: 'advisor', model: null }), { role: 'advisor', model: null })
})

test('a role selector keeps a model id with a colon and splits only a known thinking level', () => {
  assert.deepEqual(parseRoleSelector('ollama/llama3:8b'), { model: { provider: 'ollama', id: 'llama3:8b' }, thinking: null })
  assert.deepEqual(parseRoleSelector('a/b:8b:high'), { model: { provider: 'a', id: 'b:8b' }, thinking: 'high' })
  assert.equal(roleSelector({ provider: 'a', id: 'b:8b' }, 'high'), 'a/b:8b:high')
  for (const bad of ['no-provider', '/id', 'a/', 'a/:high', 'a/b c', 'a/b,c', 'a/b/c d']) assert.equal(parseRoleSelector(bad), null, bad)
  assert.deepEqual(normalizeRoleSelectors({ smol: 'a/b', slow: 7, advisor: 'x y', main: 'a/b' }), { smol: 'a/b' })
})

test('an OMP monitor stays bound to one process and cannot restart a live turn', async t => {
  const require = createRequire(import.meta.url)
  const path = require.resolve('electron')
  require('electron')
  const entry = require.cache[path]!
  const original = entry.exports
  entry.exports = { app: { isPackaged: false, getAppPath: () => process.cwd() } }
  t.after(() => { entry.exports = original })
  // Settings resolves packaged resource paths on import, after the Electron test boundary above.
  const { createAgentMonitor } = await import('./agent-monitor')
  const { saveAppSettings } = await import('./ipc/settings')
  const root = makeTempDir('pi-monitor-')
  configureGuiDataDir(root)
  const runtime: SessionRuntimeInfo = { runtimeId: 'A', sessionId: 'one', sessionPath: null, active: true,
    workspaceId: 'workspace', pid: 123, status: 'running', activity: null, error: null, engine: 'omp' }
  let enabled = true
  let settled = true
  let builtin = true
  let onLookup: (() => void) | undefined
  const commands: unknown[] = []
  const pi = Object.assign(new EventEmitter(), {
    getEngineKind: () => 'omp', getStatus: () => runtime,
    async sendCommand(command: Record<string, unknown>) {
      const response = (data: unknown) => ({ type: 'response' as const, command: String(command.type), data, success: true })
      switch (command.type) {
        case 'get_available_commands': return response({ commands: [{ name: 'advisor', source: builtin ? 'builtin' : 'extension' }] })
        case 'get_state': return response({ isStreaming: false, isSettled: settled, messageCount: 0, model })
        case 'get_model_picker': return response({ rows: [{ ...model, roles: [{ role: 'slow' }] }] })
        case 'get_available_models': onLookup?.(); return response({ models: [model] })
        case 'prompt': {
          commands.push(command.message)
          if (command.message === '/advisor off') enabled = false
          if (command.message === '/advisor on') enabled = true
          assert.equal(captureAdvisorOutput(pi, 'Another command'), false)
          const output = enabled ? 'Advisor is enabled (test/fast).' : 'Advisor disabled.'
          assert.equal(captureAdvisorOutput(pi, output), true)
          return response({ agentInvoked: false })
        }
        default: throw new Error(`Unexpected command ${command.type}`)
      }
    },
  })
  const restarts: PiStartOptions[] = []
  const workspaces = {
    onPiManager: (listen: (manager: typeof pi) => void) => listen(pi),
    getActiveWorkspace: () => ({ id: 'workspace', path: root }),
    getActiveSessionRuntime: () => ({ ...runtime }),
    getActivePiManager: () => pi,
    restartSessionRuntime: async (id: string, options: PiStartOptions) => {
      assert.equal(id, runtime.runtimeId)
      restarts.push(options)
      pi.emit('status-change', 'starting')
      return runtime
    },
  } as unknown as WorkspaceManager
  const service = createAgentMonitor(workspaces)
  assert.equal(await service.read('other', true), null)
  const initial = await service.read('A', true)
  assert.equal(initial?.advisorEnabled, true)
  assert.equal(initial?.partial, false, 'a new session has not written its first record yet')
  assert.equal(initial?.usage.main, undefined, 'no usage reported is not measured zero')
  assert.equal((await service.read('A', false))?.controlsAvailable, true)
  assert.deepEqual(commands, ['/advisor status'], 'polling must not post repeated slash commands')
  assert.equal(await service.change('A', { role: 'advisor', enabled: false }), true)
  assert.equal((await service.read('A', false))?.advisorEnabled, false)
  assert.equal(captureAdvisorOutput(pi, 'Advisor disabled.'), false)
  builtin = false
  assert.equal(await service.change('A', { role: 'advisor', enabled: true }), false)
  assert.deepEqual(commands, ['/advisor status', '/advisor off'])
  pi.emit('event', { type: 'advisor_catchup_start' })
  assert.equal((await service.read('A', false))?.reviewing, true)
  assert.equal(await service.change('A', role), false)
  pi.emit('event', { type: 'advisor_catchup_end' })
  runtime.activity = 'needs-approval'
  assert.equal(await service.change('A', role), false)
  runtime.activity = null
  settled = false
  assert.equal(await service.change('A', role), false)
  settled = true
  onLookup = () => { runtime.sessionId = 'two' }
  assert.equal(await service.change('A', role), false)
  onLookup = undefined
  assert.equal(await service.change('A', { ...role, model: { ...model, id: 'unknown' } }), false)
  assert.equal(restarts.length, 0)
  assert.equal(await service.change('A', role), true)
  assert.equal(restarts[0].engine, 'omp')
  assert.equal(restarts[0].continueSession, false)
  const args = (await roleArgs('workspace', ['--', 'text']))!
  assert.deepEqual([args[0], args[2]], ['--config', '--'])
  assert.deepEqual(JSON.parse(await readFile(args[1], 'utf8')), { modelRoles: { smol: 'test/fast' } })
  assert.deepEqual(await readRoleOverrides('another'), {})
  // Settings apply to every project; the project's own choice wins over them.
  setRoleDefaults({ smol: 'test/global:high', slow: 'test/deep', advisor: 'bad selector' })
  const merged = (await roleArgs('workspace', undefined))!
  assert.deepEqual(JSON.parse(await readFile(merged[1], 'utf8')), { modelRoles: { smol: 'test/fast', slow: 'test/deep' } })
  assert.equal(await service.change('A', { role: 'smol', model: null }), true)
  const fallback = (await roleArgs('workspace', undefined))!
  assert.deepEqual(JSON.parse(await readFile(fallback[1], 'utf8')), { modelRoles: { smol: 'test/global:high', slow: 'test/deep' } })
  setRoleDefaults({})
  assert.equal(await roleArgs('workspace', undefined), undefined)

  // a project pick keeps the level of the project choice, else of the Settings choice
  await saveAppSettings({ ompModelRoles: { smol: 'test/global:high' } })
  assert.equal(await service.change('A', role), true)
  assert.deepEqual(await readRoleOverrides('workspace'), { smol: 'test/fast:high' })
  await saveRoleOverrides('workspace', { smol: 'test/other:low' })
  assert.equal(await service.change('A', role), true)
  assert.deepEqual(await readRoleOverrides('workspace'), { smol: 'test/fast:low' })

  // a damaged project file reads as no project choice and a change replaces it
  const [projectFile] = (await readdir(join(root, 'agent-roles'))).filter(name => name.endsWith('.yml'))
  await writeFile(join(root, 'agent-roles', projectFile), '{ damaged')
  assert.deepEqual(await readRoleOverrides('workspace'), {})
  assert.deepEqual((await service.read('A', true))?.overrides, [])
  assert.equal(await roleArgs('workspace', undefined), undefined)
  assert.equal(await service.change('A', role), true)
  assert.deepEqual(await readRoleOverrides('workspace'), { smol: 'test/fast:high' })
})
