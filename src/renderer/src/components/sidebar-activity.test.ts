import assert from 'node:assert/strict'
import { test } from 'node:test'
import { workspaceActivityIndicator } from './sidebar-activity'

test('workspaceActivityIndicator maps each state, skipping needs-approval', () => {
  assert.equal(workspaceActivityIndicator(undefined), null)
  assert.equal(workspaceActivityIndicator({ state: 'needs-approval', since: 1 }), null)

  const working = workspaceActivityIndicator({ state: 'working', since: 1 })
  assert.equal(working?.pulse, true)
  assert.equal(working?.colorClass, 'bg-accent')

  const completed = workspaceActivityIndicator({ state: 'completed', since: 1 })
  assert.equal(completed?.pulse, false)
  assert.equal(completed?.colorClass, 'bg-success')

  const failed = workspaceActivityIndicator({ state: 'failed', since: 1 })
  assert.equal(failed?.colorClass, 'bg-error')
})

