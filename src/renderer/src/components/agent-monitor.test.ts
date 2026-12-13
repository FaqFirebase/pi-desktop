import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runChromiumProbe } from './chromium-probe.test-helper'

test('the Subagents panel scopes monitoring and role changes to the active chat', async (t) => {
  const run = await runChromiumProbe(new URL('./agent-monitor.test-fixture.tsx', import.meta.url), 'AgentMonitorProbe')
  assert.equal(run.error, undefined, `${run.error?.message}\n${run.stderr}`)
  for (const scenario of run.results) {
    await t.test(scenario.name, () => assert.equal(scenario.error, undefined))
  }
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.results.length, 5, run.stderr)
})
