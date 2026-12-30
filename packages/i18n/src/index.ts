import i18next, { type i18n as I18n } from 'i18next'
import { initReactI18next } from 'react-i18next'
import { DEFAULT_LOCALE, resources, type Locale } from './translator'

export {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
  detectLocale,
  resources,
  type Locale,
} from './translator'

export async function initI18n(locale: Locale): Promise<I18n> {
  const instance = i18next.createInstance()
  await instance.use(initReactI18next).init({
    resources,
    lng: locale,
    fallbackLng: DEFAULT_LOCALE,
    interpolation: { escapeValue: false },
  })
  return instance
}

export { I18nextProvider, useTranslation } from 'react-i18next'
