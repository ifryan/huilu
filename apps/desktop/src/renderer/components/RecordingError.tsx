import { useTranslation } from '@huilu/i18n'
import { Button, X } from '@huilu/ui'
import { openPicker, useStatus } from '@/lib/desktop'
import { desktopErrorText } from '@/lib/errors'

export function RecordingError({ error, active }: { error: string; active: boolean }) {
  const { t } = useTranslation()
  const continuing = useStatus((status) => status.continuing)
  const noAudio = error.includes('NoAudioSourceError')
  const system = error.includes('SourceAudioUnavailableError')
  const microphone = error.includes('MicrophonePermissionError')
  const screen = error.includes('ScreenPermissionError')
  const { invoke } = window.huilu
  return (
    <section
      role="alert"
      className="bg-error-soft rounded-control mb-5 flex flex-wrap items-center gap-2 p-3"
    >
      <span className="text-error mr-auto min-w-44 flex-1">{desktopErrorText(t, error)}</span>
      {(system || screen || microphone) && (
        <Button
          size="sm"
          variant="outline"
          onClick={() =>
            void invoke(
              'permissions.open',
              microphone ? 'microphone' : system ? 'systemAudio' : 'screen',
            )
          }
        >
          {t('desktop.permissions.open')}
        </Button>
      )}
      {(system || (noAudio && continuing)) && !active && (
        <Button
          size="sm"
          onClick={() => void invoke('recorder.start', { microphoneOnly: true, continuing })}
        >
          {t('desktop.error.micOnly')}
        </Button>
      )}
      {((noAudio && !continuing) || error.includes('CaptureFailedError')) && (
        <Button
          size="sm"
          variant="outline"
          onClick={() =>
            continuing && !active
              ? void invoke('recorder.start', { continuing })
              : void openPicker(active ? 'switch' : 'start')
          }
        >
          {t(active ? 'desktop.source.switch' : 'desktop.source.title')}
        </Button>
      )}
      <Button
        variant="ghost"
        size="icon"
        aria-label={t('desktop.close')}
        title={t('desktop.close')}
        onClick={() => void invoke('recorder.dismissError')}
      >
        <X aria-hidden="true" />
      </Button>
    </section>
  )
}
