import { useTranslation } from '@huilu/i18n'
import { Button, Mic } from '@huilu/ui'
import { Navigate } from '@tanstack/react-router'
import { useRegisteredShortcut, useStatus } from '@/lib/desktop'
import { useMeetingLibrary } from '@/lib/meeting-library'
import { visibleMeeting } from '@/lib/visible-meeting'
import { formatShortcut } from '../../shared/shortcut'

export function HomePage() {
  const { t } = useTranslation()
  const { data: shortcut } = useRegisteredShortcut()
  const active = useStatus((status) => status.state !== 'idle')
  const { data, isLoading, error, refetch } = useMeetingLibrary()
  if (active) return <Navigate to="/recording" replace />
  if (isLoading) return <p className="text-muted-foreground">{t('result.loading')}</p>
  const latest = data?.items.find(visibleMeeting)
  if (latest?.id)
    return <Navigate to="/meeting/$meetingId" params={{ meetingId: latest.id }} replace />

  return (
    <section className="flex min-h-[calc(100vh-96px)] flex-col items-center justify-center gap-4">
      {error ? (
        <>
          <p role="alert">{t('library.loadError')}</p>
          <Button variant="outline" onClick={() => void refetch()}>
            {t('history.refresh')}
          </Button>
        </>
      ) : (
        <>
          <h1 className="text-headline font-medium">{t('desktop.empty')}</h1>
          <Button size="lg" onClick={() => void window.huilu.invoke('recorder.start')}>
            <Mic aria-hidden="true" />
            {t('desktop.start')}
          </Button>
          {shortcut && (
            <p className="text-muted-foreground text-body2">
              {t('desktop.shortcutHint', {
                shortcut: formatShortcut(shortcut, window.huilu.isMac),
              })}
            </p>
          )}
        </>
      )}
    </section>
  )
}
