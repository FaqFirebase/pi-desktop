import { memo, useMemo } from 'react'
import { MarkdownRenderer } from './markdown-renderer'
import { LineNumberedCode } from './line-numbered-code'
import { splitStreamingMarkdown } from '../streaming-markdown'

// A finished block's text no longer changes, so its Markdown is parsed and its
// code highlighted once, not on every frame of the stream.
const FinishedBlock = memo(MarkdownRenderer)

/**
 * Markdown of text still streaming. Finished blocks render once; only the
 * block being written is parsed again, and a code fence still being written
 * shows as plain lines until it closes, when it gets its highlighting.
 */
export function StreamingMarkdown({ content }: { content: string }): React.JSX.Element {
  const { blocks, tail, openFence } = useMemo(() => splitStreamingMarkdown(content), [content])
  const code = openFence?.code.replace(/\n$/, '') ?? ''
  return (
    <>
      {blocks.map((block, index) => <FinishedBlock key={index} content={block} />)}
      {tail && <MarkdownRenderer content={tail} />}
      {openFence && (
        <pre className="relative">
          {openFence.lang ? (
            <code className={`language-${openFence.lang}`}>
              <LineNumberedCode content={code} lang="" />
            </code>
          ) : (
            <code>{code}</code>
          )}
        </pre>
      )}
    </>
  )
}
