import { foldGutter } from '@codemirror/language'
import { Compartment, EditorState, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import type { Translate } from '../../../shared/i18n'

export const codeEditorLocale = new Compartment()

/** CodeMirror looks up exact, case-sensitive phrases and substitutes `$` itself. */
export function codeEditorLocaleExtensions(t: Translate): Extension {
  const phrases = {
    Find: t('files.editor.find'),
    Replace: t('files.editor.replaceField'),
    next: t('files.editor.next'),
    previous: t('files.editor.previous'),
    all: t('files.editor.selectAllMatches'),
    'match case': t('files.editor.matchCase'),
    regexp: t('files.editor.regexp'),
    'by word': t('files.editor.wholeWord'),
    replace: t('files.editor.replace'),
    'replace all': t('files.editor.replaceAll'),
    close: t('files.editor.close'),
    'Go to line': t('files.editor.goToLine'),
    go: t('files.editor.go'),
    'current match': t('files.editor.currentMatch'),
    'on line': t('files.editor.onLine'),
    'replaced match on line $': t('files.editor.replacedOnLine', { line: '$' }),
    'replaced $ matches': t('files.editor.replacedMatches', { matches: '$' }),
    'Fold line': t('files.editor.foldLine'),
    'Unfold line': t('files.editor.unfoldLine'),
    'folded code': t('files.editor.foldedCode'),
    unfold: t('files.editor.unfold'),
    'Folded lines': t('files.editor.foldedLines'),
    'Unfolded lines': t('files.editor.unfoldedLines'),
    to: t('files.editor.to'),
    Completions: t('files.editor.completions'),
    'Control character': t('files.editor.controlCharacter'),
    'Selection deleted': t('files.editor.selectionDeleted'),
  }

  return [
    EditorState.phrases.of(phrases),
    EditorView.contentAttributes.of({ 'aria-label': t('files.editor.label') }),
    foldGutter({
      markerDOM(open) {
        const marker = document.createElement('span')
        marker.textContent = open ? '⌄' : '›'
        marker.title = open ? phrases['Fold line'] : phrases['Unfold line']
        if (!open) marker.dataset.folded = ''
        return marker
      },
    }),
  ]
}
