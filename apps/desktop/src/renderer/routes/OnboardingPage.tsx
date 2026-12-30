import { useTranslation } from '@huilu/i18n'
import { Button, Check, cn } from '@huilu/ui'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { useState } from 'react'
import { DataFolderSection } from '@/components/DataFolderSection'
import { PermissionsSection } from '@/components/PermissionsSection'
import { ProviderComparison } from '@/components/ProviderComparison'
import { ProviderSection } from '@/components/ProviderSection'
import { readinessKey, useReadiness } from '@/lib/readiness'
import { onboardedSetting } from '@/lib/settings'

export function OnboardingPage() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { data: readiness } = useReadiness()
  const [permissionsReady, setPermissionsReady] = useState(false)
  const [step, setStep] = useState(0)
  const steps = [
    ...(window.huilu.isMac
      ? [{ id: 'permissions', title: t('desktop.permissions.title'), done: permissionsReady }]
      : []),
    {
      id: 'folder',
      title: t('settings.dataFolder'),
      done: readiness?.folder.permission === 'granted',
    },
    { id: 'transcription', title: t('settings.transcription'), done: readiness?.transcription },
    { id: 'llm', title: t('settings.llm'), done: readiness?.llm },
  ]
  const current = steps[step]!
  const last = step === steps.length - 1
  const finish = useMutation({
    mutationFn: async () => {
      await onboardedSetting.setValue(true)
      await queryClient.invalidateQueries({ queryKey: readinessKey })
      await navigate({ to: '/', replace: true })
    },
  })
  const next = () => (last ? finish.mutate() : setStep(step + 1))

  return (
    <section className="flex max-w-2xl flex-col gap-6">
      <h1 className="text-title2 font-semibold">{t('onboarding.title')}</h1>
      <ol
        className={cn(
          'grid gap-2',
          window.huilu.isMac ? 'grid-cols-2 lg:grid-cols-4' : 'grid-cols-3',
        )}
      >
        {steps.map(({ id, title, done }, index) => (
          <li key={id}>
            <button
              type="button"
              aria-current={index === step ? 'step' : undefined}
              disabled={finish.isPending}
              onClick={() => setStep(index)}
              className={cn(
                'rounded-control text-body focus-visible:outline-ring flex h-full w-full items-center gap-2 border px-3 py-2.5 text-left transition-colors focus-visible:outline-2',
                index === step
                  ? 'border-accent-500 bg-surface ring-accent-500 font-medium ring-1'
                  : 'border-border bg-surface hover:bg-muted',
              )}
            >
              <span
                className={cn(
                  'text-caption flex size-6 shrink-0 items-center justify-center rounded-full font-medium',
                  done
                    ? 'bg-success-soft text-success'
                    : index === step
                      ? 'bg-gradient-primary text-primary-foreground'
                      : 'bg-field text-muted-foreground',
                )}
              >
                {done ? <Check className="size-3.5" aria-hidden="true" /> : index + 1}
              </span>
              <span>{title}</span>
            </button>
          </li>
        ))}
      </ol>

      {current.id === 'permissions' && <PermissionsSection onReady={setPermissionsReady} />}
      {current.id === 'folder' && (
        <div className="flex flex-col gap-3">
          <p className="text-muted-foreground text-body2">{t('desktop.preferences.folderHint')}</p>
          <DataFolderSection persistentAccess />
        </div>
      )}
      {current.id === 'transcription' && (
        <div className="flex flex-col gap-3">
          <ProviderSection kind="transcription" onSaved={next} />
          <ProviderComparison />
        </div>
      )}
      {current.id === 'llm' && <ProviderSection kind="llm" onSaved={next} />}

      {finish.error && (
        <p role="alert" className="text-danger text-body2">
          {t('desktop.preferences.saveFailed')}
        </p>
      )}
      <footer className="flex items-center justify-between">
        <Button
          variant="ghost"
          disabled={step === 0 || finish.isPending}
          onClick={() => setStep(step - 1)}
        >
          {t('onboarding.back')}
        </Button>
        <Button
          variant={current.done ? 'default' : 'outline'}
          disabled={finish.isPending}
          onClick={next}
        >
          {!current.done
            ? t('onboarding.skip')
            : last
              ? t('onboarding.finish')
              : t('onboarding.next')}
        </Button>
      </footer>
    </section>
  )
}
