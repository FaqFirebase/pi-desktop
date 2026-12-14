import type { TFunction } from 'i18next'

/** Suggested prompts on an empty chat (the main chat and a split pane); a click fills the composer. */
export function examplePrompts(t: TFunction): string[] {
  return [
    t('chat.examples.structure'),
    t('chat.examples.todos'),
    t('chat.examples.tests'),
    t('chat.examples.debug'),
  ]
}
