import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { EditorView } from '@codemirror/view'
import { syntaxHighlighting } from '@codemirror/language'
import { getCodeEditorLanguageExtensions } from './code-editor-language'
import { codeEditorLocale, codeEditorLocaleExtensions } from './code-editor-locale'
import { codeEditorSetup } from './code-editor-setup'
import { themedHighlightStyle } from './code-editor-highlight'
import { useAppStore } from '../store'
import { useAppliedThemeId } from '../hooks'
import { isLightTheme } from '../utils/theme'
import { DEFAULT_SETTINGS } from '../../../shared/default-settings'
import { gitGutter, parseGitLineMarkers, setGitLineMarkers } from './code-editor-git'
import { createStaleGuard } from '../utils/stale-guard'
import { formatIpcError } from '../utils/ipc-error'

// Coalesces bursts of file-change and focus events into one Git marker reload.
const GIT_MARKER_RELOAD_DEBOUNCE_MS = 300

interface GitDiffSnapshot {
  filePath: string
  workspaceKey: string | null
  savedValue: string
  diff: string
  error: string | null
}

interface CodeEditorProps {
  filePath: string
  value: string
  savedValue: string
  readOnly?: boolean
  onChange?: (value: string) => void
}

export function CodeEditor({
  filePath,
  value,
  savedValue,
  readOnly = true,
  onChange,
}: CodeEditorProps): React.JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const onChangeRef = useRef(onChange)
  const { t } = useTranslation()
  const locale = useMemo(() => codeEditorLocaleExtensions(t), [t])
  const lightTheme = isLightTheme(useAppliedThemeId())
  const fontSize = useAppStore((state) => state.settingsDraft.codeEditorFontSize ?? state.settings?.codeEditorFontSize)
  const workspace = useAppStore((state) => state.activeWorkspace)
  const workspaceKey = workspace ? `${workspace.id}:${workspace.path}` : null
  const [gitSnapshot, setGitSnapshot] = useState<GitDiffSnapshot | null>(null)
  const snapshot = gitSnapshot?.filePath === filePath
    && gitSnapshot.workspaceKey === workspaceKey && gitSnapshot.savedValue === savedValue
    ? gitSnapshot : null
  const diff = snapshot?.diff ?? ''

  useEffect(() => {
    if (!workspaceKey) return
    const guard = createStaleGuard()
    let disposed = false
    const load = async () => {
      const isCurrent = guard.begin()
      try {
        // `git diff` compares the worktree with the index, so staged lines
        // (after `git add`) show no marker until they change again.
        const diff = await window.piDesktop.files.getDiff(filePath)
        if (disposed || !isCurrent()) return
        const diskValue = await window.piDesktop.files.read(filePath)
        if (disposed || !isCurrent()) return
        // External writes must not put disk line numbers on an older editor buffer.
        setGitSnapshot({ filePath, workspaceKey, savedValue, diff: diskValue === savedValue ? diff : '', error: null })
      } catch (err) {
        if (disposed || !isCurrent()) return
        setGitSnapshot({ filePath, workspaceKey, savedValue, diff: '', error: formatIpcError(err) })
      }
    }
    void load()
    let reloadTimer: number | undefined
    const scheduleLoad = () => {
      window.clearTimeout(reloadTimer)
      reloadTimer = window.setTimeout(() => { void load() }, GIT_MARKER_RELOAD_DEBOUNCE_MS)
    }
    const unsubscribe = window.piDesktop.onFileChange(scheduleLoad)
    window.addEventListener('focus', scheduleLoad)
    return () => {
      disposed = true
      window.clearTimeout(reloadTimer)
      unsubscribe()
      window.removeEventListener('focus', scheduleLoad)
    }
  }, [filePath, savedValue, workspaceKey])

  useEffect(() => {
    onChangeRef.current = onChange
  }, [onChange])

  useEffect(() => {
    if (!containerRef.current) return

    // Clear any leftover DOM from a previous view before mounting the new one
    containerRef.current.innerHTML = ''

    // Tell CodeMirror whether the active app theme is dark so its base theme
    // picks the right fallback styles (drop cursor, selection layer, etc.).

    const view = new EditorView({
      doc: value,
      parent: containerRef.current,
      extensions: [
        codeEditorSetup,
        codeEditorLocale.of(locale),
        gitGutter,
        ...getCodeEditorLanguageExtensions(filePath),
        // Must NOT be { fallback: true } — codeEditorSetup already registers
        // defaultHighlightStyle as the fallback, so a second fallback here
        // would lose to its near-grayscale palette.
        syntaxHighlighting(themedHighlightStyle),
        EditorView.editable.of(!readOnly),
        EditorView.lineWrapping,
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            onChangeRef.current?.(update.state.doc.toString())
          }
        }),
        EditorView.theme({
          '&': {
            height: '100%',
            backgroundColor: 'var(--color-app)',
            color: 'var(--color-primary)',
            fontSize: `${fontSize ?? DEFAULT_SETTINGS.codeEditorFontSize}px`,
          },
          '.cm-editor': {
            height: '100%',
          },
          '.cm-scroller': {
            fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', 'OpenMoji Color', 'Fira Code', 'Cascadia Code', monospace",
          },
          '.cm-content': {
            caretColor: 'var(--color-primary)',
          },
          '.cm-gutters': {
            backgroundColor: 'var(--color-app)',
            color: 'var(--color-muted)',
            borderRight: '1px solid var(--color-border)',
          },
          '.cm-lineNumbers .cm-gutterElement': {
            color: 'color-mix(in srgb, var(--color-muted) 55%, var(--color-app))',
          },
          '.cm-lineNumbers .cm-activeLineGutter': {
            color: 'var(--color-muted)',
          },
          // The default text glyphs (⌄ / ›) sit on the font baseline, below the
          // line number; draw a chevron centered on the first visual line instead.
          // The glyph stays (invisible) so the marker keeps the line's height.
          '.cm-foldGutter span': {
            display: 'block',
            position: 'relative',
            padding: '0 3px',
            WebkitTextFillColor: 'transparent',
            color: 'color-mix(in srgb, var(--color-muted) 55%, var(--color-app))',
          },
          '.cm-foldGutter span::before': {
            content: '""',
            position: 'absolute',
            inset: '0',
            margin: 'auto',
            width: '10px',
            height: '10px',
            backgroundColor: 'currentColor',
            mask: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='M3.5 6l4.5 4.5L12.5 6' fill='none' stroke='black' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E") center / contain no-repeat`,
          },
          '.cm-foldGutter span[data-folded]::before': {
            transform: 'rotate(-90deg)',
          },
          '.cm-foldGutter span:hover': {
            color: 'var(--color-primary)',
          },
          '.cm-activeLine': {
            backgroundColor: 'var(--cm-active-line-bg)',
          },
          '.cm-activeLineGutter': {
            backgroundColor: 'var(--cm-active-line-bg)',
          },
          '.cm-selectionMatch': {
            backgroundColor: 'var(--cm-selection-match-bg)',
          },
          '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': {
            backgroundColor: 'var(--cm-selection-bg)',
          },
          '&.cm-focused': {
            outline: 'none',
          },
        }, { dark: !lightTheme }),
      ],
    })
    viewRef.current = view

    return () => {
      view.destroy()
      viewRef.current = null
    }
    // `value` and `locale` only seed the initial view. Dispatch changes below
    // so typing and language switches keep the selection and undo history.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filePath, workspaceKey, readOnly, lightTheme, fontSize])

  useEffect(() => {
    const view = viewRef.current
    if (!view || codeEditorLocale.get(view.state) === locale) return
    view.dispatch({ effects: codeEditorLocale.reconfigure(locale) })
  }, [locale])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return

    const current = view.state.doc.toString()
    if (current === value) return

    view.dispatch({
      changes: {
        from: 0,
        to: current.length,
        insert: value,
      },
    })
  }, [value])

  useEffect(() => {
    const view = viewRef.current
    // While editing, CodeMirror maps the last saved markers through local changes.
    // A fresh Git result uses saved-file coordinates and is applied only to that text.
    if (!view || view.state.doc.toString() !== savedValue) return
    view.dispatch({ effects: setGitLineMarkers.of(parseGitLineMarkers(diff)) })
  }, [diff, savedValue, value, filePath, workspaceKey, readOnly, lightTheme, fontSize])

  return (
    <div className="flex h-full min-h-0 flex-col">
      {snapshot?.error && <div className="px-3 py-1 text-xs text-error" role="status">{snapshot.error}</div>}
      <div ref={containerRef} className="min-h-0 flex-1" />
    </div>
  )
}
