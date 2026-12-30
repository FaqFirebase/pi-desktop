import type { WorkspaceActivity } from '../../../shared/ipc-contracts'
import { t } from '../../../shared/i18n'

/**
 * Pure helpers mapping the main-process workspace-activity map to sidebar
 * indicators. Needs-approval deliberately yields no dot: the existing warning
 * count badge already covers held prompts, and a second marker for the same
 * fact would double-signal.
 */

export interface ActivityIndicator {
  /** Semantic background class for the dot. */
  colorClass: string
  /** Pulse animation for in-flight work. */
  pulse: boolean
  /** Tooltip text. */
  label: string
}

export function workspaceActivityIndicator(
  activity: WorkspaceActivity | undefined,
): ActivityIndicator | null {
  switch (activity?.state) {
    case 'working':
      return { colorClass: 'bg-accent', pulse: true, label: t('activity.working') }
    case 'completed':
      return { colorClass: 'bg-success', pulse: false, label: t('activity.completed') }
    case 'failed':
      return { colorClass: 'bg-error', pulse: false, label: t('activity.failed') }
    default:
      return null
  }
}
