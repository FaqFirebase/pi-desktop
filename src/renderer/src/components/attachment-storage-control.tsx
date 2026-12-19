import { useState } from 'react'
import { HardDrive } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { AttachmentStorage } from '../../../shared/ipc-contracts'
import { ORPHANED_DRAFT_AGE_DAYS } from '../../../shared/attachment-rules'
import { formatFileSize } from '../utils/format-file-size'

type Operation = () => Promise<AttachmentStorage>

export function AttachmentStorageControl({ inspect, clean }: { inspect: Operation; clean: Operation }): React.JSX.Element {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [stats, setStats] = useState<AttachmentStorage | null>(null)
  const [failed, setFailed] = useState(false)
  async function run(operation: Operation): Promise<void> {
    setBusy(true)
    setConfirming(false)
    setFailed(false)
    setStats(null)
    try { setStats(await operation()) }
    catch (err) {
      console.error('[attachments] Storage check failed:', err)
      setFailed(true)
    }
    finally { setBusy(false) }
  }
  return <>
    <button type="button" title={t('chat.attach.storage')} aria-label={t('chat.attach.storage')} aria-expanded={open}
      className="rounded-md p-1.5 text-dim hover:bg-highlight-strong hover:text-secondary" disabled={busy}
      onClick={() => { setOpen(!open); if (!open) void run(inspect) }}><HardDrive size={15} /></button>
    {open && <section aria-label={t('chat.attach.storage')} className="absolute bottom-full left-0 z-30 mb-2 w-full max-w-sm space-y-2 rounded-xl border border-border-strong bg-surface p-3 text-xs text-secondary shadow-lg">
      <strong>{t('chat.attach.storage')}</strong>
      <div role="status">{busy && t('common.loading')}{stats && t('chat.attach.storageUsage', {
        total: formatFileSize(stats.totalBytes), available: formatFileSize(stats.discardableBytes), files: stats.discardableCount,
      })}</div>
      {failed && <p role="alert" className="text-error">{t('chat.attach.storageFailed')}</p>}
      {confirming && <p>{t('chat.attach.storageConfirm', { days: ORPHANED_DRAFT_AGE_DAYS })}</p>}
      <div className="flex gap-3">
        {!!stats?.discardableCount && <button type="button" className="text-accent" onClick={() => confirming ? void run(clean) : setConfirming(true)}>
          {confirming ? t('common.confirm') : t('chat.attach.storageClean')}
        </button>}
        <button type="button" disabled={busy} onClick={() => setOpen(false)}>{confirming ? t('common.cancel') : t('common.close')}</button>
      </div>
    </section>}
  </>
}
