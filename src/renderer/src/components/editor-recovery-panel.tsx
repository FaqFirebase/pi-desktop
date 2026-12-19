import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAppStore } from '../store'
import { EDITOR_COPY_LIST_CHANGED, recoveredPaths } from './editor-recovery'

export function EditorRecoveryList({ scope, root }: { scope: string; root: string }): React.JSX.Element | null {
  const { t } = useTranslation()
  const [paths, setPaths] = useState<string[] | null>([])
  useEffect(() => {
    const refresh = () => {
      try { setPaths(recoveredPaths(window.localStorage, scope)) }
      catch { setPaths(null) }
    }
    refresh()
    window.addEventListener(EDITOR_COPY_LIST_CHANGED, refresh)
    return () => window.removeEventListener(EDITOR_COPY_LIST_CHANGED, refresh)
  }, [scope])
  if (!paths) return <p role="alert" className="p-2 text-xs text-warning">{t('files.preview.recoveryError')}</p>
  if (!paths.length) return null
  return <section className="max-h-40 shrink-0 overflow-auto border-b border-border p-2 text-xs">
    <h3 className="text-secondary">{t('files.preview.recoveryList')}</h3>
    {paths.map(relativePath => <button key={relativePath} className="block w-full truncate py-1 text-left text-accent" title={relativePath}
      onClick={() => void useAppStore.getState().setPreviewTarget({ kind: 'code', relativePath,
        path: root.replace(/\/+$/, '') + '/' + relativePath, name: relativePath.split('/').pop()! })}>{relativePath}</button>)}
  </section>
}

export function EditorRecoveryCompare({ remote, recovered, changed, useCopy, discard }: {
  remote: string | null; recovered: string; changed: boolean; useCopy: () => void; discard: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  return <section className="flex min-h-0 flex-1 flex-col gap-2 p-3 text-xs">
    <h3 className="font-semibold">{t('files.preview.recoveryList')}</h3>
    <p className="text-secondary">{remote === null ? t('files.preview.recoveryMissing') : changed
      ? t('files.preview.recoveryChanged') : t('files.preview.recoveryHint')}</p>
    <div className="grid min-h-0 flex-1 grid-cols-2 gap-2">
      {remote !== null && <label className="flex min-w-0 flex-col gap-1">{t('files.preview.recoveryRemote')}
        <textarea className="min-h-24 flex-1 resize-none bg-surface p-2 font-mono" readOnly value={remote} /></label>}
      <label className="flex min-w-0 flex-col gap-1">{t('files.preview.recoveryCopy')}
        <textarea className="min-h-24 flex-1 resize-none bg-surface p-2 font-mono" readOnly value={recovered} /></label>
    </div>
    <div className="flex flex-wrap gap-3">
      {remote !== null && <button className="text-accent" onClick={useCopy}>{t('files.preview.recoveryUse')}</button>}
      <button className="text-secondary" onClick={discard}>{t('files.preview.recoveryDiscard')}</button>
    </div>
  </section>
}
