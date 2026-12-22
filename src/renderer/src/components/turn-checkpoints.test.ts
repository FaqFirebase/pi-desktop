import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runChromiumProbe } from './chromium-probe.test-helper'

test('turn checkpoints panel honors opt-in scope, restore safeguards, fork separation, and stale results', async (t) => {
  const run = await runChromiumProbe(new URL('./turn-checkpoints.test-fixture.tsx', import.meta.url), 'TurnCheckpointsProbe')
  assert.equal(run.error, undefined, `${run.error?.message}\n${run.stderr}`)
  assert.equal(run.results.length, 7, run.stderr)
  for (const scenario of run.results) {
    await t.test(scenario.name, () => assert.equal(scenario.error, undefined))
  }
  assert.equal(run.status, 0, run.stderr)
})
