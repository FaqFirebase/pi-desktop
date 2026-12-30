import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runChromiumProbe } from './components/chromium-probe.test-helper'

const SCENARIO_COUNT = 7

test('the main composer recovers, migrates and clears durable local drafts', async (t) => {
  const run = await runChromiumProbe(new URL('./main-chat-provider.test-fixture.tsx', import.meta.url), 'MainChatProviderProbe')
  assert.equal(run.error, undefined, `${run.error?.message}\n${run.stderr}`)
  assert.equal(run.results.length, SCENARIO_COUNT, run.stderr)
  for (const scenario of run.results) {
    await t.test(scenario.name, () => assert.equal(scenario.error, undefined))
  }
  assert.equal(run.status, 0, run.stderr)
})
