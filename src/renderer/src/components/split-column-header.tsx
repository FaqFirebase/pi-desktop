import type { ReactNode } from 'react'
import { GripVertical } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { DirectionalText } from './directional-text'

/** While split panes are open, every chat column (main and panes) starts with this bar: its session name. */
export function SplitColumnHeader({ title, children }: { title: string; children?: ReactNode }): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-3 text-xs">
      <div
        data-split-grip
        draggable
        tabIndex={0}
        role="group"
        title={t('splitPane.move')}
        aria-label={`${title}. ${t('splitPane.move')}`}
        aria-keyshortcuts="ArrowLeft ArrowRight"
        className="flex h-full min-w-0 flex-1 cursor-grab select-none items-center gap-1.5 rounded text-secondary hover:text-primary focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-focus active:cursor-grabbing"
      >
        <GripVertical size={14} className="shrink-0 text-muted" aria-hidden />
        <DirectionalText text={title} className="truncate font-medium" title={title} />
      </div>
      {children}
    </div>
  )
}
