import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSessionDraftWriter, isSendUnconfirmed, markSendUnconfirmed, readSshChatDraft, saveSshChatDraft, sshChatDraftKey } from './ssh-chat-draft'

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
  createSessionDraftWriter().save('unavailable', draft, () => { failed = true })
  assert.equal(failed, true)
  assert.deepEqual(createSessionDraftWriter().load('unavailable', () => assert.fail()), draft)
})

test('the same session in two composers: the latest edit wins and a re-save of an older draft does not', () => {
  const key = 'two-panes'
  const main = createSessionDraftWriter()
  const pane = createSessionDraftWriter()
  const ignore = (): void => {}
  const loaded = main.load(key, ignore)
  assert.equal(loaded, null)
  main.save(key, { text: 'from main', attachments: [] }, ignore)
  assert.deepEqual(pane.load(key, ignore), { text: 'from main', attachments: [] })
  pane.save(key, { text: 'from pane', attachments: [] }, ignore)
  // Main unmounts and saves the text it last wrote: not an edit.
  main.save(key, { text: 'from main', attachments: [] }, ignore)
  assert.equal(createSessionDraftWriter().load(key, ignore)?.text, 'from pane')
  // A composer that loaded nothing and stays empty does not clear another pane's draft.
  const empty = createSessionDraftWriter()
  empty.load('other', ignore)
  pane.save('other', { text: 'typed', attachments: [] }, ignore)
  empty.save('other', { text: '', attachments: [] }, ignore)
  assert.equal(createSessionDraftWriter().load('other', ignore)?.text, 'typed')
  // A real edit in main still wins.
  main.save(key, { text: 'main again', attachments: [] }, ignore)
  assert.equal(createSessionDraftWriter().load(key, ignore)?.text, 'main again')
})

test('adopt keeps a saved draft, else takes the text typed before the session path existed', (ctx) => {
  const rows = new Map<string, string>()
  const storage = { getItem: (k: string) => rows.get(k) ?? null, setItem: (k: string, v: string) => rows.set(k, v), removeItem: (k: string) => rows.delete(k) }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: storage } })
  ctx.after(() => Reflect.deleteProperty(globalThis, 'window'))
  const ignore = (): void => {}
  const writer = createSessionDraftWriter()
  assert.deepEqual(writer.adopt('new-session', { text: 'early', attachments: [] }, ignore), { text: 'early', attachments: [] })
  assert.deepEqual(createSessionDraftWriter().adopt('new-session', { text: 'other', attachments: [] }, ignore), { text: 'early', attachments: [] })
  assert.equal(createSessionDraftWriter().adopt('none', { text: '', attachments: [] }, ignore), null)
  assert.deepEqual(readSshChatDraft('new-session', storage), { text: 'early', attachments: [] })
})

test('an unconfirmed send stays marked until its draft is emptied', () => {
  const rows = new Map<string, string>()
  const storage = { getItem: (k: string) => rows.get(k) ?? null, setItem: (k: string, v: string) => rows.set(k, v), removeItem: (k: string) => rows.delete(k) }
  markSendUnconfirmed('key', true, () => assert.fail(), storage)
  saveSshChatDraft('key', { text: 'maybe sent', attachments: [] }, storage)
  assert.equal(isSendUnconfirmed('key', storage), true)
  saveSshChatDraft('key', { text: '', attachments: [] }, storage)
  assert.equal(isSendUnconfirmed('key', storage), false)
  assert.equal(rows.size, 0)
  let failed = false
  markSendUnconfirmed('key', true, () => { failed = true })
  assert.equal(failed, true)
  assert.equal(isSendUnconfirmed('key'), false)
})
