import { useTranslation } from '@huilu/i18n'
import type { AudioInputName } from '@huilu/recorder'
import { Button, Mic, cn } from '@huilu/ui'
import { Navigate } from '@tanstack/react-router'
import { Pause, Play, Square, Volume2 } from 'lucide-react'
import { RecordingAudioLevel } from '@/components/recording/RecordingStatusCard'
import { SourceIcon } from '@/components/SourceIcon'
import { openPicker, useStatus } from '@/lib/desktop'
import { formatDuration } from '@/lib/recording-time'
import { sessionAlert } from '../../shared/session-alert'
import { displayedDuration, resultMeetingId, type DesktopStatus } from '../../shared/recording'

function InputMeter({ status, input }: { status: DesktopStatus; input: AudioInputName }) {
  const { t } = useTranslation()
  const Icon = input === 'system' ? Volume2 : Mic
  const label = t(
    input === 'system' ? 'desktop.permissions.systemAudio' : 'desktop.permissions.microphone',
  )
  const enabled = input === 'system' ? status.systemAudio : status.microphone
  const disconnected = status.session?.missingInputs?.includes(input)
  const percent = Math.round(100 * (status.session?.inputLevels?.[input] ?? 0))
  const micState = status.session?.microphoneState
  if (input === 'microphone' && (micState === 'denied' || micState === 'pending')) return null

  return (
    <div
      className={cn(
        'text-body2 flex flex-wrap items-center gap-2',
        disconnected && 'text-warning',
        !enabled && 'text-muted-foreground',
      )}
    >
      <Icon className="size-4 shrink-0" aria-hidden="true" />
      <span>{label}</span>
      {!enabled || disconnected ? (
        <span>{t(disconnected ? 'desktop.recording.reconnecting' : 'desktop.recording.off')}</span>
      ) : (
        <div
          role="meter"
          aria-label={label}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          className="bg-field h-1.5 w-20 overflow-hidden rounded-full"
        >
          <div
            className="bg-primary h-full rounded-full motion-safe:transition-[width]"
            style={{ width: percent + '%' }}
          />
        </div>
      )}
    </div>
  )
}

export function RecordingPage() {
  const { t } = useTranslation()
  const status = useStatus()
  const { state, target, session, lastResult } = status
  if (state === 'idle') {
    if (lastResult?.saved && !status.error) {
      return (
        <Navigate
          to="/meeting/$meetingId"
          params={{ meetingId: resultMeetingId(lastResult) }}
          replace
        />
      )
    }
    return <Navigate to="/" replace />
  }

  const paused = state === 'paused'
  const ready = paused || state === 'recording'
  const label =
    target.kind === 'audio'
      ? t('desktop.source.audio')
      : status.sourceName || (target.kind === 'window' ? target.title : t('desktop.source.screen'))
  const warning = sessionAlert(status)
  const { invoke } = window.huilu
  return (
    <section className="mx-auto flex min-h-[calc(100vh-80px)] max-w-xl flex-col items-center justify-center gap-7">
      {status.continuing && (
        <p className="text-muted-foreground max-w-full truncate">
          {t('desktop.continuation.recording', { title: status.continuing.title })}
        </p>
      )}
      <div className="flex max-w-full items-center gap-2">
        <SourceIcon kind={target.kind} />
        <h1 className="text-headline truncate font-medium" title={label}>
          {label}
        </h1>
        {target.kind !== 'audio' && ready && (
          <Button size="sm" variant="outline" onClick={() => void openPicker('switch')}>
            {t('desktop.source.switch')}
          </Button>
        )}
      </div>
      <div className="text-center">
        <p role="status" className="text-muted-foreground">
          {t(`desktop.recording.${state}`)}
        </p>
        <div
          role="timer"
          className="mt-1 text-[64px] leading-tight font-medium tracking-tight tabular-nums"
        >
          {formatDuration(displayedDuration(status))}
        </div>
      </div>
      {session && (
        <div className="flex w-full max-w-md flex-col gap-5">
          <RecordingAudioLevel status={status} />
          <div className="flex flex-wrap items-center justify-between gap-3">
            <InputMeter input="system" status={status} />
            <InputMeter input="microphone" status={status} />
          </div>
        </div>
      )}
      <div role="status" className="text-warning text-body2 space-y-1 text-center empty:hidden">
        {warning &&
          warning !== 'micLost' &&
          warning !== 'systemLost' &&
          warning !== 'micDenied' && <p>{t(`desktop.recording.${warning}`)}</p>}
        {session?.microphoneState === 'denied' && (
          <div className="flex flex-wrap items-center justify-center gap-2">
            <p>
              {t(
                status.systemAudio && !session.missingInputs?.includes('system')
                  ? 'desktop.recording.micDenied'
                  : 'desktop.recording.micDeniedShort',
              )}
            </p>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void invoke('permissions.open', 'microphone')}
            >
              {t('desktop.permissions.open')}
            </Button>
          </div>
        )}
        {session?.warnings.includes('low-storage') && <p>{t('recorder.warning.lowStorage')}</p>}
        {session?.warnings.includes('no-audio') && <p>{t('desktop.recording.videoOnly')}</p>}
      </div>
      {ready && (
        <div className="flex items-center gap-3">
          {status.silentPrompt ? (
            <Button
              size="lg"
              variant="outline"
              onClick={() => void invoke('recorder.keepRecording')}
            >
              {t('desktop.recording.keep')}
            </Button>
          ) : (
            <Button
              size="lg"
              variant="outline"
              onClick={() => void invoke(paused ? 'recorder.resume' : 'recorder.pause')}
            >
              {paused ? <Play aria-hidden="true" /> : <Pause aria-hidden="true" />}
              {t(paused ? 'desktop.recording.resume' : 'desktop.recording.pause')}
            </Button>
          )}
          <Button size="lg" variant="danger" onClick={() => void invoke('recorder.requestStop')}>
            <Square fill="currentColor" aria-hidden="true" />
            {t(status.confirming ? 'desktop.recording.confirm' : 'desktop.recording.stop')}
          </Button>
        </div>
      )}
      <p className="text-muted-foreground text-body2 text-center">
        {t('desktop.recording.background')}
      </p>
    </section>
  )
}
