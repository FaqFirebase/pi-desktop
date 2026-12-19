import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runChromiumProbe } from './chromium-probe.test-helper'

test('SSH project picker lists unique remote paths and leaves attachments separate', async () => {
  const run = await runChromiumProbe(new URL('./ssh-connect.test-fixture.tsx', import.meta.url), 'SshPickerProbe')
  assert.equal(run.error, undefined, `${run.error?.message}\n${run.stderr}`)
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.results.length, 2, run.stderr)
})
