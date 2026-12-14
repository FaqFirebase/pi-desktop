import { Plus } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { openProject } from '../hooks'

export function OpenProjectButton({ compact = false }: { compact?: boolean }): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <button
      type="button"
      onClick={() => void openProject()}
      className="flex h-7 min-w-0 items-center justify-center gap-1 rounded-md px-2 text-xs font-medium text-accent-fg transition-colors hover:bg-accent-bg focus-visible:ring-1 focus-visible:ring-focus"
      title={t('sidebar.openProjectFolder.titleWithShortcut')}
      aria-label={t('sidebar.openProjectFolder.ariaLabel')}
    >
      <Plus size={15} className="shrink-0" aria-hidden="true" />
      {!compact && <span className="truncate">{t('sidebar.workspaceSwitcher.openProjectEllipsis')}</span>}
    </button>
  )
}
