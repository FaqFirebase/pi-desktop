import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { basename, join, resolve } from 'path'
import {
  LAUNCH_WORKSPACE_ENV_VAR,
  launchWorkspaceData,
  launchWorkspacePathFromData,
  resolveLaunchWorkspace,
} from './launch-workspace'

test('a second launch hands its folder to the running app as an absolute path', () => {
  const data = launchWorkspaceData({ [LAUNCH_WORKSPACE_ENV_VAR]: 'some/project' })
  assert.equal(launchWorkspacePathFromData(data), resolve('some/project'))
})

test('a launch without a folder hands nothing over', () => {
  assert.deepEqual(launchWorkspaceData({}), {})
  assert.equal(launchWorkspacePathFromData({}), undefined)
  assert.equal(launchWorkspacePathFromData(null), undefined)
  assert.equal(launchWorkspacePathFromData({ workspacePath: 42 }), undefined)
})

test('the launch workspace is the named folder when it exists', () => {
  const folder = mkdtempSync(join(tmpdir(), 'pi-launch-'))
  try {
    assert.deepEqual(resolveLaunchWorkspace(folder), { name: basename(folder), path: folder })
    assert.equal(resolveLaunchWorkspace(join(folder, 'missing')), null)
    assert.equal(resolveLaunchWorkspace(undefined), null)
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})
