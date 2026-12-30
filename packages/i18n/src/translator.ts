import i18next from 'i18next'
import en from './locales/en.json'
import zhCN from './locales/zh-CN.json'

export const SUPPORTED_LOCALES = ['zh-CN', 'en'] as const
export type Locale = (typeof SUPPORTED_LOCALES)[number]
export const DEFAULT_LOCALE: Locale = 'zh-CN'

export const resources = {
  'zh-CN': { translation: zhCN },
  en: { translation: en },
} as const

/** 根据浏览器语言选择界面语言：中文系 → zh-CN，其余 → en */
export function detectLocale(languages: readonly string[]): Locale {
  for (const lang of languages) {
    if (lang.toLowerCase().startsWith('zh')) return 'zh-CN'
    if (lang.toLowerCase().startsWith('en')) return 'en'
  }
  return DEFAULT_LOCALE
}

// 翻译 key 有类型检查：写错 key 会在编译时报错。
declare module 'i18next' {
  interface CustomTypeOptions {
    defaultNS: 'translation'
    resources: { translation: typeof zhCN }
  }
}

/** 原生菜单同步取词，资源随包提供，不需要等待网络或加载 React。 */
export function createTranslator(locale: Locale) {
  const instance = i18next.createInstance()
  void instance.init({
    initAsync: false,
    resources,
    lng: locale,
    fallbackLng: DEFAULT_LOCALE,
    interpolation: { escapeValue: false },
  })
  return instance.getFixedT(locale)
}
