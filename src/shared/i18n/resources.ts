import en from '../../../resources/locales/en/translation.json'
import ptBR from '../../../resources/locales/pt-BR/translation.json'
import ru from '../../../resources/locales/ru/translation.json'
import tr from '../../../resources/locales/tr/translation.json'
import uk from '../../../resources/locales/uk/translation.json'
import zhHans from '../../../resources/locales/zh-Hans/translation.json'

/**
 * Every bundled language. To add a language, import its
 * resources/locales/<code>/translation.json here and add one entry.
 */
export const LANGUAGE_RESOURCES = {
  en: { translation: en },
  'pt-BR': { translation: ptBR },
  ru: { translation: ru },
  tr: { translation: tr },
  uk: { translation: uk },
  'zh-Hans': { translation: zhHans },
} as const

export const BUNDLED_LANGUAGES: string[] = Object.keys(LANGUAGE_RESOURCES)
