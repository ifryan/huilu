import { SUPPORTED_LOCALES, type Locale, useTranslation } from '@huilu/i18n'
import { fieldClass } from '@huilu/ui'
import { ConfigTransfer } from '@/components/ConfigTransfer'
import { DataFolderSection } from '@/components/DataFolderSection'
import { PermissionsSection } from '@/components/PermissionsSection'
import { ProviderComparison } from '@/components/ProviderComparison'
import { ProviderSection } from '@/components/ProviderSection'
import { RecordingSettings } from '@/components/RecordingSettings'
import { Section } from '@/components/Section'
import { localeSetting } from '@/lib/settings'

const LOCALE_LABELS: Record<Locale, string> = { 'zh-CN': '简体中文', en: 'English' }

export function SettingsPage() {
  const { t, i18n } = useTranslation()

  return (
    <section className="flex max-w-2xl flex-col gap-6">
      <h1 className="text-title2 font-semibold">{t('nav.settings')}</h1>
      <RecordingSettings />
      {window.huilu.isMac && <PermissionsSection />}
      <DataFolderSection persistentAccess />
      <div className="flex flex-col gap-3">
        <ProviderSection kind="transcription" />
        <ProviderComparison />
      </div>
      <ProviderSection kind="llm" />
      <Section title={t('settings.language')}>
        <select
          className={fieldClass}
          aria-label={t('settings.language')}
          value={i18n.language}
          onChange={(event) => void localeSetting.setValue(event.target.value as Locale)}
        >
          {SUPPORTED_LOCALES.map((locale) => (
            <option key={locale} value={locale}>
              {LOCALE_LABELS[locale]}
            </option>
          ))}
        </select>
      </Section>
      <ConfigTransfer />
    </section>
  )
}
