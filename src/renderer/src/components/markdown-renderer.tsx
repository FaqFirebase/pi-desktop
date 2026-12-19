import { createContext, useContext, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { clsx } from 'clsx'
import ReactMarkdown, { type Components } from 'react-markdown'
import 'katex/dist/katex.min.css'
import {
  useContextMenu,
  buildCodeBlockContextMenu,
  buildCopyPathMenuItems,
  buildLinkContextMenu,
  buildOpenPathMenuItems,
} from './context-menu'
import { CopyButton } from './copy-button'
import { copyText } from '../utils/copy-text'
import { isFileMenuCandidate } from '../utils/file-reference'
import { LineNumberedCode } from './line-numbered-code'
import { splitReadTruncationNote } from '../message-grouping'
import {
  chatFileReferenceScope,
  openFileFromChat,
  resolveChatFileAbsolutePath,
  resolveChatFileRelativePath,
  resolveChatFileTarget,
} from './chat-file-link'
import { ErrorBoundary } from './error-boundary'
import { useAppStore } from '../store'
import { DEFAULT_SETTINGS } from '../../../shared/default-settings'
import { MathSpan, markdownRehypePlugins, markdownRemarkPlugins, normalizeMathDelimiters } from '../utils/markdown-math'
import { detectNodeDirection, detectTextDirection, type DirectionNode, type TextDirection } from '../utils/text-direction'
import { Code2, Eye } from 'lucide-react'
import { ReadOnlyChatContext } from './read-only-chat-context'

// Keep the normal copy click for binary artifacts; only the context menu can open them.
const MENU_ONLY_ARTIFACT = /\.(?:zip|7z|rar|tar|gz|bz2|xz|mp4|mov|mkv|avi|webm|mp3|wav|flac|exe|msi|dmg|appimage)$/i

interface MarkdownRendererProps {
  content: string
  /** Direction for blocks too short to decide their own; defaults to the content's own direction. */
  fallbackDirection?: TextDirection
}

// Read in each block, so the components keep their identity when it changes.
const FallbackDirectionContext = createContext<TextDirection>('auto')

type DirectionalBlockTag = 'p' | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' | 'ul' | 'ol' | 'blockquote' | 'td' | 'th' | 'table'

function DirectionalBlock({ as: Tag, node, ...props }: React.HTMLAttributes<HTMLElement> & {
  as: DirectionalBlockTag
  node?: DirectionNode
}): React.JSX.Element {
  const fallback = useContext(FallbackDirectionContext)
  return <Tag dir={detectNodeDirection(node, fallback)} {...props} />
}

export function MarkdownRenderer({ content, fallbackDirection }: MarkdownRendererProps): React.JSX.Element {
  const { show, ContextMenuComponent } = useContextMenu()
  const view = useContext(ReadOnlyChatContext)
  const singleDollarMath = useAppStore(
    (state) => view
      ? view.singleDollarMath
      : state.settingsDraft.singleDollarMath ?? state.settings?.singleDollarMath ?? DEFAULT_SETTINGS.singleDollarMath
  )
  const markdown = useMemo(() => normalizeMathDelimiters(content, singleDollarMath), [content, singleDollarMath])
  const blockFallback = useMemo(() => fallbackDirection ?? detectTextDirection(markdown), [fallbackDirection, markdown])

  // Component identity must survive token updates or React remounts code
  // blocks, images and their local controls on every chunk.
  const components = useMemo<Components>(() => ({
    // Links — right-click for context menu in main; inert span in read-only popup
    a: ({ href, children, ...props }) =>
      view ? (
        <span className="text-accent-fg font-medium cursor-default" title={href}>
          {children}
        </span>
      ) : (
        <a
          {...props}
          href={href}
          onClick={(e) => {
            e.preventDefault()
            if (href) window.piDesktop.system.openExternal(href)
          }}
          onContextMenu={(e) => {
            if (href) show(e, buildLinkContextMenu(href))
          }}
          className="text-accent-fg hover:underline cursor-pointer"
        >
          {children}
        </a>
      ),
    img: view ? ({ alt }) => <span>{alt}</span> : undefined,

    // Code blocks — right-click to copy
    pre: (props) => {
      const p = props as Record<string, unknown>
      const children = p.children as React.ReactNode
      const codeText = extractCodeText(children)

      // A fenced block whose content is a complete SVG document renders as
      // an image (with a source toggle), regardless of the fence's language
      // tag — models emit SVG under ```svg / ```xml / ```html or untagged.
      if (isRenderableSvg(codeText)) {
        return <SvgBlock raw={codeText.replace(/\n$/, '')} />
      }

      return (
        <pre
          dir="ltr"
          className="relative"
          onContextMenu={(e) => {
            if (codeText && !view) {
              show(e, buildCodeBlockContextMenu(codeText))
            }
          }}
        >
          {children}
          <CopyButton text={codeText} className="absolute right-1.5 top-1.5" />
        </pre>
      )
    },

    // Prose blocks — detect direction per block by counting RTL vs Latin
    // characters outside `<code>`/`<pre>`. Unlike HTML `dir="auto"` (first
    // strong character only), this keeps Persian prose and lists RTL even when
    // they begin with a short Latin label like "Python: ۱۶ تست سبز", while
    // leaving English/LTR blocks untouched. `li` inherits from its parent list.
    p: (props) => <DirectionalBlock as="p" {...props} />,
    h1: (props) => <DirectionalBlock as="h1" {...props} />,
    h2: (props) => <DirectionalBlock as="h2" {...props} />,
    h3: (props) => <DirectionalBlock as="h3" {...props} />,
    h4: (props) => <DirectionalBlock as="h4" {...props} />,
    h5: (props) => <DirectionalBlock as="h5" {...props} />,
    h6: (props) => <DirectionalBlock as="h6" {...props} />,
    ul: (props) => <DirectionalBlock as="ul" {...props} />,
    ol: (props) => <DirectionalBlock as="ol" {...props} />,
    blockquote: (props) => <DirectionalBlock as="blockquote" {...props} />,
    td: (props) => <DirectionalBlock as="td" {...props} />,
    th: (props) => <DirectionalBlock as="th" {...props} />,

    // Inline code — right-click to copy
    code: (props) => {
      const p = props as Record<string, unknown>
      const children = p.children as React.ReactNode
      const className = p.className as string | undefined

      // Fenced code block: highlight with the same CodeMirror pipeline the
      // code editor uses. `language-xxx` class is added by mdast-util-to-hast
      // from the fence info string. Context menu is handled by the pre wrapper.
      if (className?.includes('language-')) {
        const lang = className.replace(/^.*language-/, '').split(/\s+/)[0]
        const raw = extractCodeText(children).replace(/\n$/, '')
        // Models often paste a truncated read verbatim; peel Pi's
        // "[N more lines in file…]" footer out of the fence so it renders as
        // a note rather than syntax-highlighted code. Line-numbered via the
        // same component as file-read tool results so both look identical.
        const { code: codeBody, note } = splitReadTruncationNote(raw)
        return (
          <code className={className}>
            <LineNumberedCode content={codeBody} lang={lang} />
            {note && <div className="mt-2 text-xs italic text-dim">{note}</div>}
          </code>
        )
      }

      const inlineText = typeof children === 'string' ? children : ''
      const fileScope = view ? null : chatFileReferenceScope(inlineText)
      const menuDivider = (id: string) => ({ id, label: '', divider: true, action: () => {} })

      // Inline code that reads like a filename in the project opens in the
      // editor; everything else (keywords, function names, literals, files
      // outside the project) copies on click.
      if (fileScope === 'workspace' && !MENU_ONLY_ARTIFACT.test(inlineText.trim())) {
        return (
          <code
            dir="ltr"
            className="chat-file-link"
            onClick={() => {
              void openFileFromChat(inlineText).then((outcome) => {
                // Nothing in the project matched this text, so it was never a
                // file: copy it, the way a click on any other inline code does.
                if (outcome === 'unresolved') void copyText(inlineText)
              })
            }}
            onContextMenu={(e) => {
              show(e, [
                ...buildOpenPathMenuItems(async () => (await resolveChatFileTarget(inlineText))?.path ?? null),
                menuDivider('open-path-divider'),
                ...buildCopyPathMenuItems(
                  () => resolveChatFileAbsolutePath(inlineText),
                  () => resolveChatFileRelativePath(inlineText)
                ),
                menuDivider('copy-path-divider'),
                ...buildCodeBlockContextMenu(inlineText),
              ])
            }}
          >
            {children}
          </code>
        )
      }

      return (
        <code
          dir="ltr"
          onClick={() => {
            if (inlineText) void copyText(inlineText)
          }}
          onContextMenu={(e) => {
            if (!inlineText || view) return
            if (fileScope === 'workspace' || (!fileScope && isFileMenuCandidate(inlineText))) {
              const workspace = useAppStore.getState().activeWorkspace
              const extra = resolveChatFileTarget(inlineText).then((target) => {
                if (!target || workspace?.id !== useAppStore.getState().activeWorkspace?.id) return []
                return [
                  menuDivider('open-path-divider'),
                  ...buildOpenPathMenuItems(async () => target.path),
                  ...buildCopyPathMenuItems(async () => target.path, () => resolveChatFileRelativePath(inlineText)),
                ]
              })
              show(e, buildCodeBlockContextMenu(inlineText), extra)
              return
            }
            show(e, fileScope === 'outside'
              ? [
                  ...buildCopyPathMenuItems(() => resolveChatFileAbsolutePath(inlineText)),
                  menuDivider('copy-path-divider'),
                  ...buildCodeBlockContextMenu(inlineText),
                ]
              : buildCodeBlockContextMenu(inlineText))
          }}
        >
          {children}
        </code>
      )
    },

    // Rendered math (KaTeX HTML)
    span: MathSpan,

    // Tables
    table: ({ node, children, ...props }) => (
      <div className="overflow-x-auto">
        <DirectionalBlock as="table" node={node} {...props}>{children}</DirectionalBlock>
      </div>
    ),
  }), [show, view])

  return (
    <ErrorBoundary
      fallback={<pre className="whitespace-pre-wrap break-words text-secondary">{content}</pre>}
    >
      <FallbackDirectionContext.Provider value={blockFallback}>
        <ReactMarkdown
          remarkPlugins={markdownRemarkPlugins(singleDollarMath)}
          rehypePlugins={markdownRehypePlugins}
          components={components}
        >
          {markdown}
        </ReactMarkdown>
      </FallbackDirectionContext.Provider>
      {ContextMenuComponent}
    </ErrorBoundary>
  )
}

/**
 * True when `text` is a self-contained SVG document — an optional XML prolog or
 * comment, then a root <svg> element through a closing </svg>. Used to decide
 * whether a fenced code block should render as an image.
 */
function isRenderableSvg(text: string): boolean {
  const t = text.trim()
  return /^(?:<\?xml[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)?<svg[\s>]/i.test(t) && /<\/svg>\s*$/i.test(t)
}

/**
 * Renders SVG markup as an image with a toggle to view its source. The image is
 * a `data:` URI in an <img>, which the browser treats as "secure static mode":
 * no scripts, no external resource loads, no interactivity — so untrusted SVG
 * from model/tool output can't run code or phone home.
 */
function SvgBlock({ raw }: { raw: string }): React.JSX.Element {
  const { t } = useTranslation()
  const [showSource, setShowSource] = useState(false)
  const src = `data:image/svg+xml;utf8,${encodeURIComponent(raw)}`

  return (
    <div className="relative my-2 overflow-hidden rounded-lg border border-border bg-surface/50">
      <div className="flex items-center justify-between border-b border-border px-2 py-1">
        <div className="flex items-center gap-0.5">
          <button
            onClick={() => setShowSource(true)}
            className={clsx(
              'rounded p-1 transition-colors',
              showSource ? 'bg-card text-primary' : 'text-dim hover:bg-surface-hover/50 hover:text-secondary'
            )}
            title={t('chat.svgBlock.viewSource')}
            aria-label={t('chat.svgBlock.viewSource')}
          >
            <Code2 size={14} />
          </button>
          <button
            onClick={() => setShowSource(false)}
            className={clsx(
              'rounded p-1 transition-colors',
              !showSource ? 'bg-card text-primary' : 'text-dim hover:bg-surface-hover/50 hover:text-secondary'
            )}
            title={t('chat.svgBlock.renderSvg')}
            aria-label={t('chat.svgBlock.renderSvg')}
          >
            <Eye size={14} />
          </button>
        </div>
        <CopyButton text={raw} />
      </div>
      {showSource ? (
        // No padding on the <pre>; the inner <code> gets `.markdown-body pre code`
        // padding, matching a normal code block (avoids doubling it). Square off
        // the `.markdown-body pre` radius/border so it sits flush under the toolbar.
        <pre className="m-0 overflow-x-auto rounded-none border-0">
          <code className="language-svg">
            <LineNumberedCode content={raw} lang="svg" />
          </code>
        </pre>
      ) : (
        <div className="flex justify-center p-3">
          <img src={src} alt={t('chat.svgBlock.renderedSvgAlt')} className="max-h-[480px] max-w-full" />
        </div>
      )}
    </div>
  )
}

/**
 * Extract plain text from code block children.
 */
function extractCodeText(children: React.ReactNode): string {
  if (typeof children === 'string') return children
  if (Array.isArray(children)) {
    return children.map(extractCodeText).join('')
  }
  if (children && typeof children === 'object') {
    const el = children as { props?: { children?: unknown } }
    if (el.props?.children) {
      return extractCodeText(el.props.children as React.ReactNode)
    }
  }
  return ''
}
