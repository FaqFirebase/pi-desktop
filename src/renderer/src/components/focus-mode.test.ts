import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runChromiumProbe } from './chromium-probe.test-helper'

test('workspace navigation can be restored from the status bar or keyboard', async (t) => {
  const run = await runChromiumProbe(new URL('./focus-mode.test-fixture.tsx', import.meta.url), 'FocusModeProbe')
  assert.equal(run.error, undefined, `${run.error?.message}\n${run.stderr}`)
  assert.equal(run.results.length, 4, run.stderr)
  for (const scenario of run.results) {
    await t.test(scenario.name, () => assert.equal(scenario.error, undefined))
  }
  assert.equal(run.status, 0, run.stderr)
})
