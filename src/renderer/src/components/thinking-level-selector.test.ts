import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runChromiumProbe } from './chromium-probe.test-helper'

test('the thinking selector exposes OMP fast mode only with runtime state and preserves engine validation', async (t) => {
  const run = await runChromiumProbe(new URL('./thinking-level-selector.test-fixture.tsx', import.meta.url), 'ThinkingLevelSelectorProbe')
  assert.equal(run.error, undefined, `${run.error?.message}\n${run.stderr}`)
  assert.equal(run.results.length, 3, run.stderr)
  for (const scenario of run.results) {
    await t.test(scenario.name, () => assert.equal(scenario.error, undefined))
  }
  assert.equal(run.status, 0, run.stderr)
})
