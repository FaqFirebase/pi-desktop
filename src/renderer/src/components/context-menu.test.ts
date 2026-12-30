import assert from 'node:assert/strict'
import { before, test } from 'node:test'

type ContextMenuModule = typeof import('./context-menu')
let contextMenu: ContextMenuModule

before(async () => {
  ;(globalThis as unknown as { window: unknown }).window = { piDesktop: {} }
  // The test run compiles .tsx with the classic JSX transform (the root
  // tsconfig sets no jsx), so the menu items' icons need React in scope.
  Object.assign(globalThis, { React: (await import('react')).default })
  contextMenu = await import('./context-menu')
})

test('only a scroll by the user closes the context menu, not a scroll the app makes', () => {
  const events: readonly string[] = contextMenu.CONTEXT_MENU_USER_SCROLL_EVENTS
  assert.deepEqual([...events], ['wheel', 'touchmove'])
  assert.equal(events.includes('scroll'), false)
})

const SESSION_ID = 'session-a'
const SESSION = {
  path: '/sessions/proj/session-a.jsonl',
  name: null,
  preview: null,
  sessionId: SESSION_ID,
  lastModified: 1,
  messageCount: 0,
  projectPath: '/proj',
  projectName: 'proj',
}
const NO_OP_ACTIONS = {
  onOpen: () => {},
  onArchive: () => {},
  onUnarchive: () => {},
  onDelete: () => {},
}
const PIN_ITEM_IDS = ['session-pin', 'session-unpin']

function pinActions(isPinned: boolean, unpinned: string[] = []) {
  return { isPinned, onPin: () => {}, onUnpin: (sessionId: string) => { unpinned.push(sessionId) } }
}

function menuIds(isArchived: boolean, actions: Parameters<ContextMenuModule['buildSessionContextMenu']>[2]): string[] {
  return contextMenu.buildSessionContextMenu(SESSION, isArchived, actions).map((item) => item.id)
}

test('a session menu without pin actions has no pin item', () => {
  const ids = menuIds(false, NO_OP_ACTIONS)
  assert.equal(PIN_ITEM_IDS.some((id) => ids.includes(id)), false)
})

test('an unpinned session offers Pin before Archive', () => {
  const ids = menuIds(false, { ...NO_OP_ACTIONS, pin: pinActions(false) })
  assert.equal(ids.indexOf('session-pin'), ids.indexOf('divider-session-1') + 1)
  assert.ok(ids.indexOf('session-pin') < ids.indexOf('session-archive'))
})

test('a pinned session offers Unpin and calls onUnpin with its id', () => {
  const unpinned: string[] = []
  const items = contextMenu.buildSessionContextMenu(SESSION, false, { ...NO_OP_ACTIONS, pin: pinActions(true, unpinned) })
  const unpin = items.find((item) => item.id === 'session-unpin')
  assert.ok(unpin)
  void unpin.action()
  assert.deepEqual(unpinned, [SESSION_ID])
})

test('an archived session offers no pin item', () => {
  const ids = menuIds(true, { ...NO_OP_ACTIONS, pin: pinActions(false) })
  assert.equal(PIN_ITEM_IDS.some((id) => ids.includes(id)), false)
})

function menuItem(target: object, id: string) {
  return contextMenu.buildDefaultContextMenu(target as HTMLElement).find(item => item.id === id)
}

test('every text field has a paste menu with or without a selection', (t) => {
  Object.assign(window, { getSelection: () => null })
  t.after(() => { Reflect.deleteProperty(window, 'getSelection') })
  const fields = [
    { tagName: 'TEXTAREA', dataset: { chatComposer: '' } },
    { tagName: 'TEXTAREA', dataset: {} },
    { tagName: 'INPUT', type: 'text', dataset: {} },
    { tagName: 'INPUT', type: 'search', dataset: {} },
  ]
  for (const field of fields) {
    for (const value of ['', 'draft']) {
      const target = { ...field, value, selectionStart: value.length, selectionEnd: value.length }
      assert.equal(menuItem(target, 'copy')?.disabled, true)
      assert.equal(menuItem(target, 'cut')?.disabled, true)
      assert.equal(menuItem(target, 'paste')?.disabled, false)
    }
  }
})

test('a selected field enables Copy and Cut, a locked one blocks Cut and Paste, a password never copies', () => {
  const selected = { tagName: 'INPUT', type: 'text', dataset: {}, value: 'abc', selectionStart: 0, selectionEnd: 2 }
  assert.equal(menuItem(selected, 'copy')?.disabled, false)
  assert.equal(menuItem(selected, 'cut')?.disabled, false)
  const readOnly = { ...selected, readOnly: true }
  assert.equal(menuItem(readOnly, 'copy')?.disabled, false)
  assert.equal(menuItem(readOnly, 'cut')?.disabled, true)
  assert.equal(menuItem(readOnly, 'paste')?.disabled, true)
  const password = { ...selected, type: 'password' }
  assert.equal(menuItem(password, 'copy')?.disabled, true)
  assert.equal(menuItem(password, 'cut')?.disabled, true)
  assert.equal(menuItem(password, 'paste')?.disabled, false)
})

test('only text inputs, textareas and editable regions count as text fields', () => {
  const editableRoot = { tagName: 'DIV', isContentEditable: true }
  const editableLine = { tagName: 'DIV', isContentEditable: true, closest: () => editableRoot }
  assert.equal(contextMenu.findEditableField(editableLine as unknown as HTMLElement), editableRoot)
  assert.equal(contextMenu.findEditableField({ tagName: 'INPUT', type: 'checkbox' } as unknown as HTMLElement), null)
  assert.equal(contextMenu.findEditableField({ tagName: 'DIV', isContentEditable: false } as unknown as HTMLElement), null)
  assert.equal(contextMenu.findEditableField(null), null)
})

test('composer paste restores the original selection after the menu takes focus', async (t) => {
  const composer = {
    tagName: 'TEXTAREA', dataset: { chatComposer: '' }, value: 'abc', selectionStart: 1, selectionEnd: 2,
    focus: t.mock.fn(() => { document.activeElement = composer }), setSelectionRange: t.mock.fn(),
  }
  const execCommand = t.mock.fn()
  const document = { execCommand, activeElement: null as unknown }
  Object.assign(globalThis, { document })
  t.after(() => { Reflect.deleteProperty(globalThis, 'document') })
  Object.assign(navigator, { clipboard: { readText: async () => 'x' } })
  t.after(() => { Reflect.deleteProperty(navigator, 'clipboard') })
  const items = contextMenu.buildDefaultContextMenu(composer as unknown as HTMLTextAreaElement)
  composer.selectionStart = 0
  const paste = items.find(item => item.id === 'paste')!
  await paste.action()
  assert.equal(composer.focus.mock.callCount(), 1)
  assert.deepEqual(composer.setSelectionRange.mock.calls[0].arguments, [1, 2])
  assert.deepEqual(execCommand.mock.calls[0].arguments, ['insertText', false, 'x'])

  const pending = paste.action()
  composer.value = 'edited'
  await pending
  composer.value = 'abc'
  composer.dataset.chatComposer = 'another-session'
  await paste.action()
  assert.equal(execCommand.mock.callCount(), 1)
  assert.equal(composer.focus.mock.callCount(), 1)
})

test('a blur into an open context menu is told apart from any other blur', (t) => {
  class FakeElement {
    constructor(private readonly inMenu: boolean) {}
    closest(selector: string) { return selector === '[role="menu"]' && this.inMenu ? this : null }
  }
  Object.assign(globalThis, { Element: FakeElement })
  t.after(() => { Reflect.deleteProperty(globalThis, 'Element') })
  const blurTo = (relatedTarget: unknown) => ({ relatedTarget }) as unknown as React.FocusEvent
  assert.equal(contextMenu.isFocusMovingIntoMenu(blurTo(new FakeElement(true))), true)
  assert.equal(contextMenu.isFocusMovingIntoMenu(blurTo(new FakeElement(false))), false)
  assert.equal(contextMenu.isFocusMovingIntoMenu(blurTo(null)), false)
})
