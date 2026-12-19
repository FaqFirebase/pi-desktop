import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runChromiumProbe } from './chromium-probe.test-helper'

test('Sessions jumps select visible hits in the in-chat find bar', async () => {
  const run = await runChromiumProbe(new URL('./chat-search-jump.test-fixture.tsx', import.meta.url), 'ChatSearchJumpProbe')
  assert.equal(run.error, undefined, run.error?.message ?? run.stderr)
  assert.equal(run.results.length, 1, run.stderr)
  assert.equal(run.results[0].error, undefined)
  assert.equal(run.status, 0, run.stderr)
})
