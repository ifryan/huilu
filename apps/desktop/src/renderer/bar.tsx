import { useTranslation } from '@huilu/i18n'
import { AlertCircle, CheckCircle2, X, cn } from '@huilu/ui'
import { ArrowUpRight, Pause, Play, Square } from 'lucide-react'
import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { SourceIcon } from '@/components/SourceIcon'
import { openPicker, useBarFace, useStatus } from '@/lib/desktop'
import { desktopErrorText } from '@/lib/errors'
import { mount } from '@/lib/mount'
import { formatDuration } from '@/lib/recording-time'
import { displayedDuration, type DesktopStatus } from '../shared/recording'
import { sessionAlert } from '../shared/session-alert'

const { invoke } = window.huilu

function Capsule({ children }: { children: ReactNode }) {
  const content = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = content.current!
    const resize = new ResizeObserver(() => {
      void invoke('bar.resize', el.offsetWidth, el.offsetHeight)
    })
    resize.observe(el)
    return () => resize.disconnect()
  }, [])
  return (
    <div ref={content} className="w-max p-1">
      <div className="app-drag group border-border bg-surface shadow-float text-body2 flex h-11 items-center gap-2 rounded-full border px-2 pl-4 whitespace-nowrap">
        {children}
      </div>
    </div>
  )
}

function Signal({ status }: { status: DesktopStatus }) {
  const { t } = useTranslation()
  const peaks = status.session?.audioPeaks?.peaks
  if (status.state !== 'recording' || !peaks?.length)
    return (
      <span
        className={cn(
          'size-2 rounded-full',
          status.state === 'recording' ? 'bg-danger' : 'bg-muted-foreground',
        )}
      />
    )
  return (
    <span
      role="img"
      aria-label={t('sidepanel.audioLevel')}
      className="flex h-5 w-6 items-center justify-end gap-px"
    >
      {peaks.slice(-8).map((peak, index) => (
        <span
          key={index}
          className="bg-danger w-0.5 rounded-full"
          style={{ height: Math.max(2, peak * 20) }}
        />
      ))}
    </span>
  )
}

const control =
  'hover:bg-muted flex h-8 min-w-8 items-center justify-center rounded-full px-2 [&_svg]:size-4'
const stopControl =
  'flex h-8 items-center justify-center gap-1 rounded-full bg-red-600 px-2.5 font-medium text-white hover:bg-red-500'

function Session() {
  const { t } = useTranslation()
  const status = useStatus()
  const { state, target, confirming } = status
  const paused = state === 'paused'
  const canControl = paused || state === 'recording'
  const warning = sessionAlert(status)
  const stop = t(confirming ? 'desktop.recording.confirm' : 'desktop.recording.stop')
  const pause = t(paused ? 'desktop.recording.resume' : 'desktop.recording.pause')
  const source =
    target.kind === 'audio'
      ? t('desktop.source.audio')
      : status.sourceName || t(`desktop.source.${target.kind}`)

  return (
    <Capsule>
      <Signal status={status} />
      <span role="timer" className="text-body font-semibold tabular-nums">
        {formatDuration(displayedDuration(status))}
      </span>
      {state !== 'recording' && state !== 'idle' && <span>{t(`desktop.recording.${state}`)}</span>}
      {warning && (
        <span role="status" className="text-warning">
          {t(
            warning === 'micDenied'
              ? 'desktop.recording.micDeniedShort'
              : `desktop.recording.${warning}`,
          )}
        </span>
      )}
      {status.sourceLost && canControl && (
        <button className="text-primary font-medium" onClick={() => void openPicker('switch')}>
          {t('desktop.source.switch')}
        </button>
      )}
      <span title={source} role="img" aria-label={source}>
        <SourceIcon kind={target.kind} />
      </span>
      <span className="bg-border h-4 w-px" />
      {canControl && (
        <>
          {status.silentPrompt ? (
            <button className={control} onClick={() => void invoke('recorder.keepRecording')}>
              {t('desktop.recording.keep')}
            </button>
          ) : (
            <button
              className={control}
              title={pause}
              aria-label={pause}
              onClick={() => void invoke(paused ? 'recorder.resume' : 'recorder.pause')}
            >
              {paused ? <Play aria-hidden="true" /> : <Pause aria-hidden="true" />}
            </button>
          )}
          <button
            className={stopControl}
            title={stop}
            aria-label={stop}
            onClick={() => void invoke('recorder.requestStop')}
          >
            {confirming || status.silentPrompt ? (
              stop
            ) : (
              <Square className="size-3" fill="currentColor" aria-hidden="true" />
            )}
          </button>
        </>
      )}
      <button
        className={control}
        title={t('desktop.bar.expand')}
        aria-label={t('desktop.bar.expand')}
        onClick={() => void invoke('app.open', { kind: 'navigate', path: '/recording' })}
      >
        <ArrowUpRight aria-hidden="true" />
      </button>
      <button
        className={cn(control, 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100')}
        title={t('desktop.bar.hide')}
        aria-label={t('desktop.bar.hide')}
        onClick={() => void invoke('bar.hide')}
      >
        <X aria-hidden="true" />
      </button>
    </Capsule>
  )
}

function Bar() {
  const face = useBarFace()
  const { t } = useTranslation()
  if (face.kind === 'hidden') return null
  if (face.kind === 'session') return <Session />
  const message =
    face.kind === 'ready' || face.kind === 'detached'
      ? face.title
      : face.kind === 'error'
        ? desktopErrorText(t, face.message)
        : t(face.processing ? 'desktop.notice.processing' : 'desktop.notice.saved')
  return (
    <Capsule>
      {face.kind === 'error' || face.kind === 'detached' ? (
        <AlertCircle className="text-error size-4" aria-hidden="true" />
      ) : (
        <CheckCircle2 className="text-success size-4" aria-hidden="true" />
      )}
      <button
        className="hover:text-primary flex max-w-[540px] items-center gap-2 pr-1.5"
        title={message}
        onClick={() =>
          void invoke('app.open', {
            kind: 'navigate',
            path:
              face.kind === 'ready' || face.kind === 'detached'
                ? '/meeting/' + encodeURIComponent(face.meetingId)
                : '/',
          })
        }
      >
        <span className="truncate">{message}</span>
        <ArrowUpRight aria-hidden="true" className="size-4 shrink-0" />
      </button>
    </Capsule>
  )
}

void mount(<Bar />, true)
