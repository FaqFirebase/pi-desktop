import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { agentEngineLabel } from '../../../shared/agent-engine-label'
import type { AuxiliaryRole, ModelChoice } from '../../../shared/agent-monitor'
import {
  AUXILIARY_ROLES,
  ROLE_THINKING_LEVELS,
  parseRoleSelector,
  roleSelector,
  type RoleSelectors,
} from '../../../shared/agent-roles'
import { useAppStore } from '../store'
import { AgentMonitorPicker } from './agent-monitor-picker'
import { SelectField, SettingsRow } from './settings-controls'

const EMPTY: RoleSelectors = {}
// The select value that keeps the model's own thinking level (no suffix).
const MODEL_THINKING = ''

/**
 * Settings > Agent Configuration: the Smol, Slow and Advisor models every new
 * OMP session starts with. A change saves at once; a project's own choice in
 * the Subagents panel still wins. OMP's config.yml is shown, never written.
 */
export function AgentRoleSettings(): React.JSX.Element {
  const { t } = useTranslation()
  const saved = useAppStore((state) => state.settings?.ompModelRoles ?? EMPTY)
  const [ompDefaults, setOmpDefaults] = useState<RoleSelectors | null>(null)
  const [editing, setEditing] = useState<AuxiliaryRole | null>(null)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const trigger = useRef<HTMLButtonElement | null>(null)
  const agent = agentEngineLabel('omp')

  useEffect(() => {
    let closed = false
    void window.piDesktop.subagents.roleDefaults().then(
      (defaults) => { if (!closed) setOmpDefaults(defaults) },
      () => { if (!closed) setOmpDefaults({}) },
    )
    return () => { closed = true }
  }, [])

  const labels: Record<AuxiliaryRole, string> = {
    smol: t('chat.subagentPanel.monitor.smol'),
    slow: t('chat.subagentPanel.monitor.slow'),
    advisor: t('chat.subagentPanel.monitor.advisor'),
  }
  const descriptions: Record<AuxiliaryRole, string> = {
    smol: t('settings.agentRoles.smolDescription'),
    slow: t('settings.agentRoles.slowDescription'),
    advisor: t('settings.agentRoles.advisorDescription'),
  }

  const save = async (role: AuxiliaryRole, selector: string | null): Promise<boolean> => {
    const next = { ...saved }
    if (selector) next[role] = selector
    else delete next[role]
    setSaving(true)
    setFailed(false)
    try {
      await window.piDesktop.settings.save({ ompModelRoles: next })
      await useAppStore.getState().loadSettings()
      return true
    } catch {
      setFailed(true)
      return false
    } finally {
      setSaving(false)
    }
  }

  const closePicker = (): void => {
    setEditing(null)
    // After the commit that re-enables the trigger; a disabled button takes no focus.
    requestAnimationFrame(() => trigger.current?.focus())
  }

  const chooseModel = async (role: AuxiliaryRole, model: ModelChoice): Promise<void> => {
    const thinking = parseRoleSelector(saved[role] ?? '')?.thinking ?? null
    if (await save(role, roleSelector(model, thinking))) closePicker()
  }

  return (
    <>
      <div className="border-t border-border pt-4 text-xs text-dim">{t('settings.agentRoles.intro', { agent })}</div>
      {AUXILIARY_ROLES.map((role) => {
        const selector = saved[role]
        const parsed = selector ? parseRoleSelector(selector) : null
        const fallback = ompDefaults?.[role]
        const expanded = editing === role
        const chooseLabel = t('chat.subagentPanel.monitor.chooseModel', { role: labels[role] })
        return (
          <SettingsRow key={role} label={labels[role]} description={descriptions[role]} stack>
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">
                  {parsed ? (
                    <span className="text-primary">{parsed.model.provider}/{parsed.model.id}</span>
                  ) : (
                    <span className="text-muted">
                      {ompDefaults === null
                        ? t('common.loading')
                        : fallback
                          ? t('settings.agentRoles.ompDefaultModel', { agent, model: fallback })
                          : t('settings.agentRoles.ompDefaultUnset', { agent })}
                    </span>
                  )}
                </div>
                {parsed && (
                  <div className="w-40">
                    <SelectField
                      value={parsed.thinking ?? MODEL_THINKING}
                      onChange={(level) => void save(role, roleSelector(parsed.model, level || null))}
                    >
                      <option value={MODEL_THINKING}>{t('settings.agentRoles.modelThinking')}</option>
                      {ROLE_THINKING_LEVELS.map((level) => <option key={level} value={level}>{level}</option>)}
                    </SelectField>
                  </div>
                )}
                <button
                  type="button"
                  aria-expanded={expanded}
                  disabled={saving}
                  onClick={(event) => {
                    trigger.current = event.currentTarget
                    setEditing(expanded ? null : role)
                  }}
                  className="rounded-md border border-border-strong px-3 py-1.5 text-sm text-muted hover:bg-surface-hover transition-colors disabled:opacity-50"
                >
                  {t('settings.agentRoles.change')}
                </button>
                {selector && (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void save(role, null)}
                    className="rounded-md border border-border-strong px-3 py-1.5 text-sm text-muted hover:bg-surface-hover transition-colors disabled:opacity-50"
                  >
                    {t('settings.agentRoles.useOmpDefault', { agent })}
                  </button>
                )}
              </div>
              {expanded && (
                <div className="grid text-xs">
                  <AgentMonitorPicker
                    label={chooseLabel}
                    current={parsed?.model}
                    disabled={saving}
                    onCancel={closePicker}
                    onSelect={(model) => void chooseModel(role, model)}
                    loadModels={window.piDesktop.subagents.roleModels}
                  />
                </div>
              )}
            </div>
          </SettingsRow>
        )
      })}
      {failed && <div role="alert" className="text-xs text-error">{t('settings.agentRoles.saveFailed')}</div>}
    </>
  )
}
