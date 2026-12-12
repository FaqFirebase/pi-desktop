import assert from 'node:assert/strict'
import { test } from 'node:test'
import { redo, undo } from '@codemirror/commands'
import { foldEffect, foldedRanges } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { i18n } from '../../../shared/i18n'
import { codeEditorLocale, codeEditorLocaleExtensions } from './code-editor-locale'
import { codeEditorSetup } from './code-editor-setup'

function locale(language: string) {
  return codeEditorLocaleExtensions(i18n.getFixedT(language))
}

test('Portuguese covers the case-sensitive editor controls and screen-reader announcements', () => {
  const state = EditorState.create({ extensions: [codeEditorSetup, codeEditorLocale.of(locale('pt-BR'))] })
  for (const phrase of [
    'Find', 'Replace', 'next', 'previous', 'all', 'match case', 'regexp', 'by word', 'replace', 'replace all',
    'close', 'Go to line', 'go', 'current match', 'on line', 'Fold line', 'Unfold line', 'folded code', 'unfold',
    'Folded lines', 'Unfolded lines', 'to', 'Completions', 'Control character', 'Selection deleted',
  ]) {
    assert.notEqual(state.phrase(phrase), phrase, phrase)
  }
  assert.equal(state.phrase('replaced match on line $', 17), 'Ocorrência substituída na linha 17')
  assert.equal(state.phrase('replaced $ matches', 3), 'Ocorrências substituídas: 3')
})

test('switching language keeps unsaved text, selection, undo and redo in the same editor', () => {
  let state = EditorState.create({ doc: 'saved', extensions: [codeEditorSetup, codeEditorLocale.of(locale('en'))] })
  state = state.update({ changes: { from: 0, insert: 'un' }, selection: { anchor: 7, head: 2 } }).state
  const selection = state.selection
  state = state.update({ effects: codeEditorLocale.reconfigure(locale('pt-BR')) }).state
  assert.equal(state.phrase('Find'), 'Localizar')
  assert.equal(state.doc.toString(), 'unsaved')
  assert.ok(state.selection.eq(selection))
  assert.ok(undo({ state, dispatch: (tr) => { state = tr.state } }))
  assert.equal(state.doc.toString(), 'saved')

  state = state.update({ effects: codeEditorLocale.reconfigure(locale('en')) }).state
  assert.equal(state.phrase('Find'), 'Find')
  assert.equal(state.phrase('replaced match on line $', 17), 'replaced match on line 17')
  assert.ok(redo({ state, dispatch: (tr) => { state = tr.state } }))
  assert.equal(state.doc.toString(), 'unsaved')
})

test('localizing the fold gutter does not expand folded code', () => {
  let state = EditorState.create({ doc: '{\n  value\n}', extensions: [codeEditorSetup, codeEditorLocale.of(locale('en'))] })
  const range = { from: 1, to: state.doc.length - 1 }
  state = state.update({ effects: foldEffect.of(range) }).state
  state = state.update({ effects: codeEditorLocale.reconfigure(locale('pt-BR')) }).state
  assert.equal(state.phrase('Unfold line'), 'Expandir linha')
  const folded = foldedRanges(state).iter()
  assert.deepEqual({ from: folded.from, to: folded.to }, range)
})
