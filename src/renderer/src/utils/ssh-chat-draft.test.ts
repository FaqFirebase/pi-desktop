import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadSessionDraft, readSshChatDraft, saveSessionDraft, saveSshChatDraft, sshChatDraftKey } from './ssh-chat-draft'

test('scope requires host, workspace and session; every component is significant', () => {
  const ws = { id: 'w', path: '/project' }
  const key = sshChatDraftKey('User@host', ws, '/s')
  assert.ok(key)
  for (const other of [sshChatDraftKey('user@host', ws, '/s'), sshChatDraftKey('User@host', ws, '/S'), sshChatDraftKey('User@host', { ...ws, path: '/else' }, '/s'), sshChatDraftKey('User@host', { ...ws, id: 'x' }, '/s')]) assert.notEqual(key, other)
  for (const missing of [sshChatDraftKey('', ws, '/s'), sshChatDraftKey('host', ws, null), sshChatDraftKey('host', null, '/s')]) assert.equal(missing, null)
})

test('text and file references round-trip; saving while typing never accesses inline bytes', () => {
  const rows = new Map<string, string>()
  const storage = { getItem: (k: string) => rows.get(k) ?? null, setItem: (k: string, v: string) => rows.set(k, v), removeItem: (k: string) => rows.delete(k) }
  const refs = [{ kind: 'file' as const, name: 'a', path: '/a', stageId: 'staged' }, { kind: 'file' as const, name: 'b', path: '/b' }]
  const attachments = [...refs, { kind: 'text' as const, name: 'data', path: '', get content(): string { throw Error('not metadata') } }]
  for (const text of ['h', 'hi']) saveSshChatDraft('key', { text, attachments }, storage)
  assert.deepEqual(readSshChatDraft('key', storage), { text: 'hi', attachments: refs })
  saveSshChatDraft('key', { text: '', attachments: [] }, storage)
  assert.equal(readSshChatDraft('key', storage), null)
  rows.set('key', '{"text":"x","attachments":[{"kind":"file"}]}')
  assert.throws(() => readSshChatDraft('key', storage))
})

test('storage failure is reported without losing the draft in this window', () => {
  const draft = { text: 'keep', attachments: [] }
  let failed = false
  // Node has no renderer window: even access to window.localStorage fails.
  saveSessionDraft('unavailable', draft, () => { failed = true })
  assert.equal(failed, true)
  assert.deepEqual(loadSessionDraft('unavailable', () => assert.fail()), draft)
})
