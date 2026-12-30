import { memo, useMemo } from 'react'
import { MarkdownRenderer } from './markdown-renderer'
import { LineNumberedCode } from './line-numbered-code'
import { splitStreamingMarkdown } from '../streaming-markdown'
import { detectTextDirection, type TextDirection } from '../utils/text-direction'

// A finished block's text no longer changes, so its Markdown is parsed and its
// code highlighted once, not on every frame of the stream.
const FinishedBlock = memo(MarkdownRenderer)

/**
 * Markdown of text still streaming. Finished blocks render once; only the
 * block being written is parsed again, and a code fence still being written
 * shows as plain lines until it closes, when it gets its highlighting.
 * Short blocks take the direction of the text so far, and until that has
 * enough letters, `directionHint`, so a block does not flip as words arrive.
 */
export function StreamingMarkdown({ content, directionHint = 'auto' }: {
  content: string
  directionHint?: TextDirection
}): React.JSX.Element {
  const { blocks, tail, openFence } = useMemo(() => splitStreamingMarkdown(content), [content])
  // an open fence is code, so it does not count, the same as once it closes
  const fallbackDirection = useMemo(
    () => detectTextDirection(blocks.join('') + tail, directionHint),
    [blocks, tail, directionHint]
  )
  const code = openFence?.code.replace(/\n$/, '') ?? ''
  return (
    <>
      {blocks.map((block, index) => <FinishedBlock key={index} content={block} fallbackDirection={fallbackDirection} />)}
      {tail && <MarkdownRenderer content={tail} fallbackDirection={fallbackDirection} />}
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
