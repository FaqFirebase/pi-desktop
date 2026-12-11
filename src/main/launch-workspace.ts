import { existsSync } from 'fs'
import { basename, resolve } from 'path'

/** Set by `pi-desktop <path>` on the app process it starts. */
export const LAUNCH_WORKSPACE_ENV_VAR = 'PI_DESKTOP_WORKSPACE'
// Key of the folder in the data a second launch hands to the running app.
const LAUNCH_DATA_WORKSPACE_KEY = 'workspacePath'

export interface LaunchWorkspace {
  name: string
  path: string
}

/**
 * Data a second launch sends to the running app through the single-instance
 * lock. The path is made absolute here, against the second launch's own
 * working folder, because the running app has a different one.
 */
export function launchWorkspaceData(env: NodeJS.ProcessEnv): Record<string, string> {
  const raw = env[LAUNCH_WORKSPACE_ENV_VAR]
  return raw ? { [LAUNCH_DATA_WORKSPACE_KEY]: resolve(raw) } : {}
}

/** The folder path in a second launch's data, or undefined when it names none. */
export function launchWorkspacePathFromData(data: unknown): string | undefined {
  if (typeof data !== 'object' || data === null) return undefined
  const path = (data as Record<string, unknown>)[LAUNCH_DATA_WORKSPACE_KEY]
  return typeof path === 'string' && path ? path : undefined
}

/** The workspace a launch asks to open, or null when it names no existing folder. */
export function resolveLaunchWorkspace(raw: string | undefined): LaunchWorkspace | null {
  if (!raw) return null
  const path = resolve(raw)
  if (!existsSync(path)) {
    console.warn(`[Pi Desktop] Launch workspace ${raw} does not exist; ignoring`)
    return null
  }
  return { name: basename(path) || path, path }
}
