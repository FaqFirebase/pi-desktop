import type { ReactNode } from 'react'

/** While split panes are open, every chat column (main and panes) starts with this bar: its session name. */
export function SplitColumnHeader({ title, children }: { title: string; children?: ReactNode }): React.JSX.Element {
  return (
    <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-3 text-xs">
      <span className="min-w-0 flex-1 truncate font-medium text-secondary" title={title}>{title}</span>
      {children}
    </div>
  )
}
