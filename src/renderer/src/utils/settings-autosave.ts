import type { AppSettings } from '../../../shared/ipc-contracts'

/** Quiet time after the last Settings change before it is saved, so typing saves once. */
export const SETTINGS_AUTOSAVE_DELAY_MS = 400

/**
 * The part of the draft that may be written now. Shortcuts with a conflict
 * stay in the draft until the user fixes them; every other change still saves.
 */
export function savableSettingsDraft(draft: Partial<AppSettings>, shortcutsValid: boolean): Partial<AppSettings> {
  if (shortcutsValid || !('shortcuts' in draft)) return draft
  const savable = { ...draft }
  delete savable.shortcuts
  return savable
}

/**
 * The draft that is left after `written` reached the disk. A key the user
 * changed again while the save ran keeps its newer value for the next save.
 */
export function unsavedSettingsDraft(draft: Partial<AppSettings>, written: Partial<AppSettings>): Partial<AppSettings> {
  const unsaved: Partial<AppSettings> = {}
  for (const key of Object.keys(draft) as (keyof AppSettings)[]) {
    if (key in written && Object.is(draft[key], written[key])) continue
    Object.assign(unsaved, { [key]: draft[key] })
  }
  return unsaved
}
