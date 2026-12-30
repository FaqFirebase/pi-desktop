import { useTranslation } from 'react-i18next'
import type { AgentUsage } from '../../../shared/agent-monitor'
import { formatCompact } from '../utils/format-compact'

/** Role and advisor rows share column headers. Individual tasks show the labels inline. */
export function AgentUsageValues({ tokens, cost, inline = false }: Partial<AgentUsage> & { inline?: boolean }): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const missing = t('status.usage.unknownAmount')
  const price = cost == null ? '—' : cost > 0 && cost < 0.0001 ? '<$0.0001' : `$${cost.toFixed(cost > 0 && cost < 0.01 ? 4 : 2)}`
  return (
    <>
      <span className="text-right tabular-nums" title={tokens == null ? missing : tokens.toLocaleString(i18n.language)}>
        <span className={inline ? 'text-muted' : 'sr-only'}>{t('status.row.tokens')} </span>
        {tokens == null ? '—' : formatCompact(tokens)}
      </span>
      <span className="text-right tabular-nums" title={cost == null ? missing : `$${cost}`}>
        <span className={inline ? 'text-muted' : 'sr-only'}>{t('status.row.cost')} </span>
        {price}
      </span>
    </>
  )
}
