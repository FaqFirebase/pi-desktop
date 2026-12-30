import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chatDraftKey, clearChatDraftsForSession, clearChatDraftsForWorkspace, createSessionDraftWriter, isSendUnconfirmed, markSendUnconfirmed, readSshChatDraft, saveSshChatDraft } from './ssh-chat-draft'

function fakeStorage(): { rows: Map<string, string>; storage: Storage } {
  const rows = new Map<string, string>()
  const storage = {
    getItem: (k: string) => rows.get(k) ?? null,
    setItem: (k: string, v: string) => rows.set(k, v),
    removeItem: (k: string) => rows.delete(k),
    key: (index: number) => [...rows.keys()][index] ?? null,
    get length() { return rows.size },
  } as unknown as Storage
  return { rows, storage }
}

function withStorage(ctx: { after(fn: () => void): void }): { rows: Map<string, string>; storage: Storage } {
  const fake = fakeStorage()
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: fake.storage } })
  ctx.after(() => { if (original) Object.defineProperty(globalThis, 'window', original); else Reflect.deleteProperty(globalThis, 'window') })
  return fake
}

test('saved sessions keep host and path case distinct on remote machines', () => {
  const ws = { id: 'w', path: '/project' }
  const key = chatDraftKey('User@host', ws, '/s')
  assert.notEqual(key, chatDraftKey('user@host', ws, '/s'))
  assert.notEqual(key, chatDraftKey('User@host', ws, '/S'))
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

test('generalised keys keep the stored SSH session key byte-identical and isolate every scope', () => {
  const ws = { id: 'w', path: '/project' }
  // A saved SSH session keeps the exact key older builds wrote.
  assert.equal(chatDraftKey('host', ws, '/s'), 'ssh-chat:v1:["host","w","/project","/s"]')
  // Local saved sessions live in the local namespace with the same shape.
  assert.equal(chatDraftKey(undefined, ws, '/s'), 'chat-draft:v1:[null,"w","/project","/s"]')
  // Unsaved scopes add the surface; host, project and surface all isolate.
  const main = chatDraftKey(undefined, ws, null, 'main')
  assert.notEqual(main, chatDraftKey(undefined, ws, null, 'quick'))
  assert.notEqual(main, chatDraftKey(undefined, ws, null, 'split:1'))
  assert.notEqual(main, chatDraftKey('host', ws, null, 'main'))
  assert.notEqual(main, chatDraftKey(undefined, { ...ws, id: 'other' }, null, 'main'))
  assert.notEqual(main, chatDraftKey(undefined, { ...ws, path: '/else' }, null, 'main'))
  assert.notEqual(chatDraftKey(undefined, ws, null, 'split:1'), chatDraftKey(undefined, ws, null, 'split:2'))
  // A saved session key never carries a surface: the draft follows the session between panes.
  assert.equal(chatDraftKey(undefined, ws, '/s', 'split:1'), chatDraftKey(undefined, ws, '/s', 'main'))
  // No project is its own scope, apart from every project.
  assert.notEqual(chatDraftKey(undefined, null, null, 'quick'), chatDraftKey(undefined, ws, null, 'quick'))
})

test('migrate moves an unsaved draft to its new session key and retires the source', (ctx) => {
  const { rows, storage } = withStorage(ctx)
  const ignore = (): void => {}
  const writer = createSessionDraftWriter()
  writer.save('unsaved', { text: 'typed early', attachments: [] }, ignore)
  assert.deepEqual(writer.migrate('unsaved', 'saved', ignore), { text: 'typed early', attachments: [] })
  assert.equal(rows.has('unsaved'), false)
  assert.deepEqual(readSshChatDraft('saved', storage), { text: 'typed early', attachments: [] })
  // A stale composer re-saving its last text under the source key cannot resurrect it.
  writer.save('unsaved', { text: 'typed early', attachments: [] }, ignore)
  assert.equal(rows.has('unsaved'), false)
  // An unconfirmed send mark follows the draft to its new key.
  markSendUnconfirmed('saved', true, ignore, storage)
  assert.deepEqual(writer.migrate('saved', 'newer', ignore), { text: 'typed early', attachments: [] })
  assert.equal(isSendUnconfirmed('saved', storage), false)
  assert.equal(isSendUnconfirmed('newer', storage), true)
})

test('a failed migration keeps the durable source and its delivery warning', (ctx) => {
  const { storage } = withStorage(ctx)
  const writer = createSessionDraftWriter()
  const draft = { text: 'keep after restart', attachments: [] }
  writer.save('quota-source', draft, () => assert.fail())
  markSendUnconfirmed('quota-source', true, () => assert.fail())
  storage.setItem = () => { throw new Error('storage full') }
  let failed = false
  assert.deepEqual(writer.migrate('quota-source', 'quota-target', () => { failed = true }), draft)
  assert.equal(failed, true)
  assert.deepEqual(readSshChatDraft('quota-source', storage), draft)
  assert.equal(isSendUnconfirmed('quota-source', storage), true)
})

test('migrate keeps an existing target draft and still retires the source', (ctx) => {
  const { rows, storage } = withStorage(ctx)
  const ignore = (): void => {}
  const writer = createSessionDraftWriter()
  rows.set('target', JSON.stringify({ text: 'already saved', attachments: [] }))
  writer.save('source', { text: 'typed later', attachments: [] }, ignore)
  assert.deepEqual(writer.migrate('source', 'target', ignore), { text: 'already saved', attachments: [] })
  assert.equal(rows.has('source'), false)
  assert.deepEqual(readSshChatDraft('target', storage), { text: 'already saved', attachments: [] })
})

test('clear drops stored, live and unconfirmed copies', (ctx) => {
  const { rows, storage } = withStorage(ctx)
  const ignore = (): void => {}
  const writer = createSessionDraftWriter()
  writer.save('key', { text: 'gone soon', attachments: [] }, ignore)
  markSendUnconfirmed('key', true, ignore, storage)
  writer.clear('key', ignore)
  assert.equal(rows.size, 0)
  assert.equal(createSessionDraftWriter().load('key', ignore), null)
})

test('workspace and session sweeps clear only their own drafts, marks included', (ctx) => {
  const { rows } = withStorage(ctx)
  const wsA = { id: 'ws-a', path: '/a' }
  const wsB = { id: 'ws-b', path: '/b' }
  rows.set(chatDraftKey(undefined, wsA, '/s1'), '{}')
  rows.set(`${chatDraftKey(undefined, wsA, '/s1')}:send-unconfirmed`, '1')
  rows.set(chatDraftKey(undefined, wsA, null, 'main'), '{}')
  rows.set(chatDraftKey('host', wsA, '/s2'), '{}')
  rows.set(chatDraftKey(undefined, wsB, '/s1'), '{}')
  rows.set('unrelated', 'keep me')
  clearChatDraftsForSession('/s1')
  assert.deepEqual([...rows.keys()].sort(), ['unrelated', chatDraftKey(undefined, wsA, null, 'main'), chatDraftKey('host', wsA, '/s2')].sort())
  clearChatDraftsForWorkspace('ws-a')
  assert.deepEqual([...rows.keys()], ['unrelated'])
})

test('only file references are durable, for local keys too', (ctx) => {
  const { storage } = withStorage(ctx)
  const key = chatDraftKey(undefined, { id: 'w', path: '/p' }, '/s')
  const draft = {
    text: 'hi',
    attachments: [
      { kind: 'image' as const, name: 'p.png', path: '/p.png', image: { type: 'image' as const, mimeType: 'image/png', data: 'aW1hZ2U=' } },
      { kind: 'text' as const, name: 'n.md', path: '/n.md', content: 'secret body' },
      { kind: 'file' as const, name: 'f.txt', path: '/f.txt' },
    ],
  }
  saveSshChatDraft(key, draft, storage)
  const stored = storage.getItem(key) ?? ''
  assert.equal(stored.includes('aW1hZ2U='), false, 'image bytes never reach storage')
  assert.equal(stored.includes('secret body'), false, 'inlined file bodies never reach storage')
  assert.deepEqual(readSshChatDraft(key, storage), { text: 'hi', attachments: [{ kind: 'file', name: 'f.txt', path: '/f.txt' }] })
})
