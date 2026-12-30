import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_SETTINGS } from '../../../shared/default-settings'
import { savableSettingsDraft, unsavedSettingsDraft } from './settings-autosave'

test('a valid draft saves whole', () => {
  const draft = { piEngine: 'pi' as const, shortcuts: DEFAULT_SETTINGS.shortcuts }
  assert.equal(savableSettingsDraft(draft, true), draft)
})

// A shortcut conflict must not hold back an unrelated change, such as the agent choice.
test('conflicting shortcuts wait while the rest of the draft saves', () => {
  const draft = { piEngine: 'pi' as const, shortcuts: DEFAULT_SETTINGS.shortcuts }
  assert.deepEqual(savableSettingsDraft(draft, false), { piEngine: 'pi' })
  assert.ok('shortcuts' in draft, 'the store draft itself keeps the shortcuts')
})

test('a saved key leaves the draft', () => {
  assert.deepEqual(unsavedSettingsDraft({ piEngine: 'pi', fontSize: 15 }, { piEngine: 'pi', fontSize: 15 }), {})
})

// The user can keep typing while a save runs; that newer value must still save next.
test('a key changed again during the save stays in the draft', () => {
  const draft = { uiFontFamily: 'Fira Code', showThinking: false }
  const written = { uiFontFamily: 'Fira', showThinking: false }
  assert.deepEqual(unsavedSettingsDraft(draft, written), { uiFontFamily: 'Fira Code' })
})

test('a key that was not part of the save stays in the draft', () => {
  assert.deepEqual(unsavedSettingsDraft({ piEngine: 'pi', fontSize: 15 }, { piEngine: 'pi' }), { fontSize: 15 })
})
