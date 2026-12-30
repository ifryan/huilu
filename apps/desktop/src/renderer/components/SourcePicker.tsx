import { useTranslation } from '@huilu/i18n'
import { Button, Check, RefreshCw, X, cn } from '@huilu/ui'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { SwitchRow } from '@/components/recording/Switch'
import { useDesktopPrefs, useStatus } from '@/lib/desktop'
import { desktopErrorText } from '@/lib/errors'
import type { SwitchSourceRequest } from '../../shared/ipc'
import type { CaptureSource, Continuation, PickerMode, StartRequest } from '../../shared/recording'
import type { CaptureTarget, DesktopPrefs, VideoTarget } from '../../shared/settings'
import { SourceIcon } from './SourceIcon'

function videoTarget(source: CaptureSource): VideoTarget {
  return source.kind === 'screen'
    ? { kind: 'screen', displayId: source.displayId }
    : { kind: 'window', sourceId: source.id, title: source.name }
}

function SourceChoice({
  source,
  selected,
  onSelect,
}: {
  source: CaptureSource
  selected: boolean
  onSelect: () => void
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      title={source.name}
      onClick={onSelect}
      className={cn(
        'rounded-control min-w-0 border p-1.5 text-left',
        selected
          ? 'border-primary bg-primary-soft ring-primary ring-1'
          : 'border-border hover:border-border-hover',
      )}
    >
      <div className="bg-muted relative flex aspect-video items-center justify-center overflow-hidden rounded-md">
        {source.thumbnail ? (
          <img alt="" src={source.thumbnail} className="size-full object-contain" />
        ) : (
          <SourceIcon kind={source.kind} />
        )}
        {selected && (
          <span className="bg-accent-600 absolute top-1.5 right-1.5 rounded-full p-1 text-white">
            <Check className="size-3.5" aria-hidden="true" />
          </span>
        )}
      </div>
      <span className="text-body2 mt-1.5 block truncate px-1 font-medium">{source.name}</span>
    </button>
  )
}

export function SourcePicker({
  mode,
  continuing,
  close,
}: {
  mode: PickerMode
  continuing?: Continuation
  close: () => void
}) {
  const { t } = useTranslation()
  const dialog = useRef<HTMLDialogElement>(null)
  const switching = mode === 'switch'
  const prefs = useDesktopPrefs()
  const active = useStatus((status) => status.target)
  const sessionId = useStatus((status) => status.session?.id)
  const [choice, setChoice] = useState<CaptureTarget>(
    switching
      ? active
      : mode === 'continue' && prefs.target.kind === 'audio'
        ? { kind: 'screen' }
        : prefs.target,
  )
  const list = useQuery({
    queryKey: ['captureSources'],
    queryFn: () => window.huilu.invoke('sources.list'),
    retry: false,
    gcTime: 0,
  })
  const update = useMutation({
    mutationFn: (patch: Partial<DesktopPrefs>) => window.huilu.invoke('desktop.patch', patch),
  })
  const request = !switching
    ? { target: choice, continuing }
    : sessionId && choice.kind !== 'audio'
      ? { target: choice, sessionId }
      : undefined
  const submit = useMutation({
    mutationFn: (input: StartRequest | SwitchSourceRequest) =>
      'sessionId' in input
        ? window.huilu.invoke('recorder.switchSource', input)
        : window.huilu.invoke('recorder.start', input),
    onSuccess: (next, input) => {
      if ('sessionId' in input ? !next.error : next.state !== 'idle' || next.error) close()
    },
  })

  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [])

  const choose = (target: CaptureTarget) => {
    setChoice(target)
    if (!switching && mode !== 'continue') update.mutate({ target })
  }
  const available = list.data?.sources ?? []
  const screens = available.filter((source) => source.kind === 'screen')
  const windows = available.filter((source) => source.kind === 'window')
  const primary = list.data?.displays.find((d) => d.primary)?.id
  const selected = (source: CaptureSource) =>
    choice.kind === 'window'
      ? source.id === choice.sourceId
      : choice.kind === 'screen' &&
        source.kind === 'screen' &&
        source.displayId === (choice.displayId ?? primary)
  const noAudio =
    (choice.kind === 'audio' || mode === 'continue') && !prefs.microphone && !prefs.systemAudio
  const noVideo = choice.kind !== 'audio' && (list.data?.screenDenied || !available.some(selected))
  const error = submit.error ?? (switching && submit.data?.error)
  const busy = submit.isPending || update.isPending
  const title = t(switching ? 'desktop.source.switch' : 'desktop.source.title')

  return (
    <dialog
      ref={dialog}
      aria-labelledby="capture-title"
      onCancel={(event) => {
        if (busy) event.preventDefault()
        else close()
      }}
      className="bg-surface text-foreground shadow-float m-auto max-h-[calc(100vh-56px)] w-[720px] overflow-hidden rounded-3xl p-0"
    >
      <div className="flex max-h-[calc(100vh-56px)] flex-col">
        <header className="flex items-center gap-2 px-6 pt-5 pb-3">
          <h2 className="text-title2 mr-auto font-semibold" id="capture-title">
            {title}
          </h2>
          <Button
            variant="ghost"
            size="icon"
            disabled={list.isFetching}
            title={t('desktop.source.refresh')}
            aria-label={t('desktop.source.refresh')}
            onClick={() => void list.refetch()}
          >
            <RefreshCw
              aria-hidden="true"
              className={list.isFetching ? 'motion-safe:animate-spin' : ''}
            />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            title={t('desktop.close')}
            aria-label={t('desktop.close')}
            disabled={busy}
            onClick={close}
          >
            <X aria-hidden="true" />
          </Button>
        </header>
        <div className="flex flex-col gap-5 overflow-y-auto px-6 pt-1 pb-5">
          {mode === 'window-gone' && (
            <p role="alert" className="text-warning">
              {t('desktop.source.gone')}
            </p>
          )}
          {!switching && mode !== 'continue' && (
            <button
              type="button"
              aria-pressed={choice.kind === 'audio'}
              onClick={() => choose({ kind: 'audio' })}
              className={cn(
                'rounded-control flex items-center gap-2 border px-4 py-3 text-left font-medium',
                choice.kind === 'audio'
                  ? 'border-primary bg-primary-soft text-primary ring-primary ring-1'
                  : 'border-border hover:border-border-hover',
              )}
            >
              <SourceIcon kind="audio" />
              {t('desktop.source.audio')}
              {choice.kind === 'audio' && <Check className="ml-auto size-4" aria-hidden="true" />}
            </button>
          )}
          {list.isPending ? (
            <p role="status" className="text-muted-foreground py-6 text-center">
              {t('desktop.source.loading')}
            </p>
          ) : list.error ? (
            <p role="alert" className="text-error">
              {t('desktop.source.loadFailed')}
            </p>
          ) : list.data.screenDenied ? (
            <div className="bg-warning-soft rounded-control flex items-center justify-between gap-4 p-4">
              <p className="text-warning">{t('desktop.source.permission')}</p>
              <Button
                variant="outline"
                onClick={() => void window.huilu.invoke('permissions.open', 'screen')}
              >
                {t('desktop.permissions.open')}
              </Button>
            </div>
          ) : (
            (['screen', 'window'] as const).map((kind) => {
              const items = kind === 'screen' ? screens : windows
              return (
                <section key={kind} className="space-y-2.5">
                  <h3 className="font-semibold">{t(`desktop.source.${kind}`)}</h3>
                  {!items.length && (
                    <p className="text-muted-foreground">
                      {t(kind === 'window' ? 'desktop.source.empty' : 'desktop.source.loadFailed')}
                    </p>
                  )}
                  <div className="grid grid-cols-3 gap-3">
                    {items.map((item) => (
                      <SourceChoice
                        key={item.id}
                        source={item}
                        selected={selected(item)}
                        onSelect={() => choose(videoTarget(item))}
                      />
                    ))}
                  </div>
                </section>
              )
            })
          )}
        </div>
        <footer className="border-border flex flex-wrap items-center gap-x-5 gap-y-3 border-t px-6 py-4">
          {(noAudio || error || update.error) && (
            <p role="alert" className="text-error text-body2 w-full">
              {noAudio
                ? t('desktop.source.noAudio')
                : error
                  ? desktopErrorText(t, String(error))
                  : t('desktop.preferences.saveFailed')}
            </p>
          )}
          {!switching && (
            <>
              <SwitchRow
                label={t('desktop.permissions.systemAudio')}
                checked={prefs.systemAudio}
                onChange={(systemAudio) => update.mutate({ systemAudio })}
              />
              <SwitchRow
                label={t('desktop.permissions.microphone')}
                checked={prefs.microphone}
                onChange={(microphone) => update.mutate({ microphone })}
              />
            </>
          )}
          <Button
            className="ml-auto"
            disabled={busy || noAudio || noVideo || !!update.error || !request}
            onClick={() => request && submit.mutate(request)}
          >
            {t(
              switching
                ? 'desktop.source.switch'
                : mode === 'continue'
                  ? 'desktop.continuation.video'
                  : 'desktop.start',
            )}
          </Button>
        </footer>
      </div>
    </dialog>
  )
}
