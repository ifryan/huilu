import { I18nextProvider, SUPPORTED_LOCALES, detectLocale, initI18n, resources } from '@huilu/i18n'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { connectDesktop } from './desktop'
import { localeSetting } from './settings'
import '../styles.css'

export async function mount(node: ReactNode, bar = false) {
  // 录制和本地 IPC 在断网时也要立即执行，不能等联网后再重放操作。
  const client = new QueryClient({
    defaultOptions: {
      queries: { networkMode: 'always' },
      mutations: { networkMode: 'always' },
    },
  })
  const system = detectLocale(navigator.languages)
  const [locale] = await Promise.all([localeSetting.getValue(), connectDesktop(client, bar)])
  const i18n = await initI18n(locale ?? system)
  // 仅在桌面渲染进程里替换共享页面中与浏览器权限、存储有关的说明。
  for (const lang of SUPPORTED_LOCALES) {
    i18n.addResourceBundle(
      lang,
      'translation',
      resources[lang].translation.desktop.shell,
      true,
      true,
    )
  }
  const applyLanguage = () => {
    document.documentElement.lang = i18n.language
    document.title = i18n.t('app.name')
  }
  applyLanguage()
  i18n.on('languageChanged', applyLanguage)
  localeSetting.watch((value) => {
    void i18n.changeLanguage(value ?? system)
  })

  createRoot(document.getElementById('root')!).render(
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={client}>{node}</QueryClientProvider>
    </I18nextProvider>,
  )
}
