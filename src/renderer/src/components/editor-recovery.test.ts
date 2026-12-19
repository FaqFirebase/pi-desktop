import assert from 'node:assert/strict'
import { test } from 'node:test'
import { editorCopyToKeep, editorFingerprint, recoveredPaths, recoveryPath, recoveryScope, storedEditorCopy } from './editor-recovery'
import { runChromiumProbe } from './chromium-probe.test-helper'

test('recovery discovery isolates local, SSH account and workspace including repointed roots', () => {
  const ws = { id: 'id', path: '/repo' }
  const scope = recoveryScope('User@host', ws)!
  assert.equal(recoveryScope(null, ws), null)
  assert.equal(recoveryScope('host', null), null)
  const roots = [scope, recoveryScope('user@host', ws), recoveryScope('User@other', ws),
    recoveryScope('User@host', { ...ws, id: 'other' }), recoveryScope('User@host', { ...ws, path: '/other' })]
  const keys = roots.map((root, i) => root + `file${i}`)
  keys.push(scope + '../outside', scope + '/absolute')
  assert.deepEqual(recoveredPaths({ key: (i: number) => keys[i], length: keys.length } as Storage, scope), ['file0'])
  assert.equal(recoveryPath('/repo', '/repo/app.ts'), 'app.ts')
  assert.equal(recoveryPath('/repo', '/repository/app.ts'), null)
  assert.equal(recoveryPath('/repo', '/repo/../outside'), null)
})

test('copy preserves empty text and only a digest of the original; corrupt records fail visibly', async () => {
  const copy = { text: '', base: await editorFingerprint('private baseline') }
  const raw = JSON.stringify(copy)
  assert.ok(!raw.includes('private baseline'))
  assert.deepEqual(storedEditorCopy({ getItem: () => raw } as unknown as Storage, 'k'), copy)
  assert.throws(() => storedEditorCopy({ getItem: () => '{}' } as unknown as Storage, 'k'))
})

test('a local copy is kept only for an unsaved buffer while the SSH link is down', () => {
  const base = 'a'.repeat(64)
  assert.deepEqual(editorCopyToKeep('edited', 'saved', base, true), { text: 'edited', base })
  assert.equal(editorCopyToKeep('edited', 'saved', base, false), null)
  assert.equal(editorCopyToKeep('saved', 'saved', base, true), null)
  assert.equal(editorCopyToKeep('edited', null, base, true), null)
  assert.equal(editorCopyToKeep(null, 'saved', base, true), null)
  assert.equal(editorCopyToKeep('edited', 'saved', null, true), null)
})

test('mounted SSH editor recovers and compares without an implicit write', async () => {
  const run = await runChromiumProbe(new URL('./editor-recovery.test-fixture.tsx', import.meta.url), 'EditorRecoveryProbe')
  assert.equal(run.error, undefined, `${run.error?.message}\n${run.stderr}`)
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.results.length, 1, run.stderr)
})
