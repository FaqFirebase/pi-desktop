import { useEffect, useState } from 'react'

export const MODEL_FAVORITES_STORAGE_KEY = 'pi-desktop.model-favorites'
export const MODEL_COLLAPSED_PROVIDERS_STORAGE_KEY = 'pi-desktop.model-collapsed-providers'

export function toggled(values: ReadonlySet<string>, value: string): ReadonlySet<string> {
  const next = new Set(values)
  if (!next.delete(value)) next.add(value)
  return next
}

function readPreference(key: string): ReadonlySet<string> {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
    if (Array.isArray(ids) && ids.every((id) => typeof id === 'string')) return new Set(ids)
  } catch {
    // Corrupt or unavailable storage must not block the picker.
  }
  return new Set()
}

/** Main and Quick Chat share preferences; changes never switch the engine model. */
export function usePickerPreference(key: string): [ReadonlySet<string>, (value: string) => void] {
  const [values, setValues] = useState(() => readPreference(key))
  useEffect(() => {
    const refresh = (event: StorageEvent): void => {
      if (event.key === key || event.key === null) setValues(readPreference(key))
    }
    window.addEventListener('storage', refresh)
    return () => window.removeEventListener('storage', refresh)
  }, [key])

  const toggle = (value: string): void => {
    const next = toggled(values, value)
    setValues(next)
    try {
      localStorage.setItem(key, JSON.stringify([...next]))
    } catch {
      // Keep the preference in this picker even if the write was refused.
    }
  }
  return [values, toggle]
}
