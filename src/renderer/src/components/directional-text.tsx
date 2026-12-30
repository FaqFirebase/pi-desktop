import { detectTextDirection } from '../utils/text-direction'

type DirectionalTag = 'span' | 'div' | 'h1'

/** User text whose base direction follows its own letters, so RTL titles read right to left. */
export function DirectionalText({ text, as: Tag = 'span', className, title }: {
  text: string
  as?: DirectionalTag
  className?: string
  title?: string
}): React.JSX.Element {
  return <Tag dir={detectTextDirection(text)} className={className} title={title}>{text}</Tag>
}
