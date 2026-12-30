import { useTranslation } from '@huilu/i18n'
import { isActive } from '@huilu/pipeline/jobs'
import { AlertCircle, ChevronDown, History, Settings, cn } from '@huilu/ui'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { CircleDot, LoaderCircle } from 'lucide-react'
import { useDesktopPrefs, useStatus, openPicker } from '@/lib/desktop'
import { visibleMeeting } from '@/lib/visible-meeting'
import { useMeetingLibrary } from '@/lib/meeting-library'
import { useProcessingJobs } from '@/lib/processing-jobs'
import { formatDuration } from '@/lib/recording-time'
import { displayedDuration } from '../../shared/recording'
import { SourceIcon } from './SourceIcon'

function CurrentSource() {
  const { t } = useTranslation()
  const { target } = useDesktopPrefs()
  const { data } = useQuery({
    queryKey: ['displays'],
    queryFn: () => window.huilu.invoke('displays.list'),
    enabled: target.kind === 'screen',
  })
  const name =
    target.kind === 'window'
      ? target.title
      : target.kind === 'audio'
        ? t('desktop.source.audio')
        : data?.find((d) => d.id === target.displayId)?.name ||
          data?.find((d) => d.primary)?.name ||
          t('desktop.source.screen')
  return (
    <button
      onClick={() => void openPicker('start')}
      className="text-body2 flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-white hover:bg-black/15 focus-visible:outline-white"
      aria-haspopup="dialog"
      title={t('desktop.source.title')}
    >
      <SourceIcon kind={target.kind} />
      <span className="truncate">{name}</span>
      <ChevronDown className="ml-auto size-4 shrink-0" aria-hidden="true" />
    </button>
  )
}

function RecordingCard() {
  const { t } = useTranslation()
  const { state, time } = useStatus((status) => ({
    state: status.state,
    time: formatDuration(displayedDuration(status)),
  }))
  if (state !== 'idle') {
    return (
      <Link
        to="/recording"
        className="record-panel flex flex-col items-start gap-3 rounded-2xl px-4 py-5 text-white"
      >
        <span className="flex items-center gap-2 font-medium">
          <span
            className={cn(
              'size-2.5 rounded-full ring-2 ring-white/70',
              state === 'recording' ? 'bg-red-500' : 'bg-neutral-300',
            )}
          />
          {t(`desktop.recording.${state}`)}
        </span>
        <span className="text-3xl font-semibold tabular-nums">{time}</span>
      </Link>
    )
  }
  return (
    <div className="record-panel flex flex-col gap-2 rounded-2xl px-3 pt-3.5 pb-2">
      <div className="text-headline mb-1 px-1 font-semibold text-white">{t('app.name')}</div>
      <button
        type="button"
        onClick={() => void window.huilu.invoke('recorder.start')}
        className="rounded-control text-accent-700 text-headline flex h-12 items-center justify-center gap-2 bg-white font-semibold shadow-xs transition hover:bg-blue-50 focus-visible:outline-white active:scale-[0.98]"
      >
        <CircleDot className="size-5" aria-hidden="true" />
        {t('desktop.start')}
      </button>
      <CurrentSource />
    </div>
  )
}

function RecentList() {
  const { t, i18n } = useTranslation()
  const { data } = useMeetingLibrary()
  const { data: jobs } = useProcessingJobs()
  const dateTime = new Intl.DateTimeFormat(i18n.language, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
  return (
    <nav aria-label={t('nav.history')} className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1 py-1">
      <ul className="flex flex-col gap-1">
        {data?.items.filter(visibleMeeting).map((item) => {
          const id = item.id!
          const job = jobs?.get(id)
          const failed =
            job?.state === 'failed' ||
            job?.state === 'waitingFolder' ||
            item.local?.state === 'partial' ||
            item.meeting?.status === 'failed'
          const start = item.meeting ? Date.parse(item.meeting.createdAt) : item.local?.startedAt
          const duration = formatDuration(item.meeting?.durationMs ?? item.local?.durationMs ?? 0)
          return (
            <li key={item.key}>
              <Link
                to="/meeting/$meetingId"
                params={{ meetingId: id }}
                title={item.title}
                className="rounded-control hover:bg-muted [&.active]:bg-primary-soft [&.active]:text-primary flex min-w-0 items-center gap-2 px-3 py-2.5"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">{item.title}</div>
                  <div className="text-muted-foreground text-caption mt-1 tabular-nums">
                    {start
                      ? t('desktop.entryTime', { date: dateTime.format(start), duration })
                      : duration}
                  </div>
                </div>
                {job && isActive(job) ? (
                  <LoaderCircle
                    className="text-primary size-4 shrink-0 motion-safe:animate-spin"
                    role="img"
                    aria-label={t('desktop.processing')}
                  />
                ) : failed ? (
                  <AlertCircle
                    className="text-warning size-4 shrink-0"
                    role="img"
                    aria-label={t('desktop.needsAttention')}
                  />
                ) : null}
              </Link>
            </li>
          )
        })}
      </ul>
    </nav>
  )
}

const navClass =
  'rounded-control hover:bg-muted flex items-center gap-2 px-3 py-2.5 font-medium [&.active]:bg-primary-soft [&.active]:text-primary [&_svg]:size-[18px]'

export function Sidebar() {
  const { t } = useTranslation()
  return (
    <aside className="bg-surface shadow-float sticky top-3 m-3 flex h-[calc(100vh-24px)] w-[260px] shrink-0 flex-col gap-3 rounded-3xl p-3">
      {window.huilu.isMac && <div className="app-drag -mx-3 -mt-3 h-6 shrink-0" />}
      <RecordingCard />
      <RecentList />
      <nav className="border-border flex flex-col gap-1 border-t pt-2">
        <Link to="/history" className={navClass}>
          <History aria-hidden="true" />
          {t('desktop.history')}
        </Link>
        <Link to="/settings" className={navClass}>
          <Settings aria-hidden="true" />
          {t('nav.settings')}
        </Link>
      </nav>
    </aside>
  )
}
