import { useTranslation } from 'react-i18next'
import { Play } from 'lucide-react'
import { useAppStore } from '../store'

/**
 * Offered under a turn the user stopped: the agent picks the turn up again
 * without a new user message. Sending `.` or `c` does the same.
 */
export function ContinueTurnButton(): React.JSX.Element {
  const { t } = useTranslation()
  return (
    // Indented past the assistant avatar (h-7 w-7 + gap-3) to line up with the reply.
    <div className="mb-4 ml-10">
      <button
        type="button"
        title={t('chat.continueTurn.hint')}
        onClick={() => void useAppStore.getState().continueTurn()}
        className="flex items-center gap-1.5 rounded-lg border border-border-strong px-3 py-1.5 text-xs text-muted transition-colors hover:border-border-strong-hover hover:text-secondary"
      >
        <Play size={11} aria-hidden="true" />
        {t('chat.continueTurn.label')}
      </button>
    </div>
  )
}
