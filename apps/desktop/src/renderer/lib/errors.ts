import type { useTranslation } from '@huilu/i18n'
import { startErrorText } from '@/lib/recording'

export function desktopErrorText(t: ReturnType<typeof useTranslation>['t'], error: string) {
  if (error.includes('ContinuationUnavailableError')) return t('desktop.continuation.unavailable')
  if (error.includes('RecorderBusyError')) return t('desktop.continuation.busy')
  if (error.includes('SourceAudioUnavailableError')) return t('desktop.error.systemAudio')
  if (error.includes('MicrophoneTimeoutError')) return t('desktop.error.micTimeout')
  if (error.includes('MicrophonePermissionError')) return t('desktop.error.micPermission')
  if (error.includes('ScreenPermissionError')) return t('desktop.error.screen')
  if (error.includes('NoAudioSourceError')) return t('desktop.source.noAudio')
  if (error.includes('RecordingInterruptedError')) return t('desktop.error.interrupted')
  if (error.includes('CaptureFailedError') || error.includes('AbortError'))
    return t('desktop.error.capture')
  if (error.includes('No data was recorded')) return t('desktop.error.noData')
  if (/NotAllowedError|NotReadableError|NotFoundError|Permission denied/i.test(error))
    return t('desktop.error.access')
  if (/RecorderStopTimeout|QuotaExceededError|track recorded no data/i.test(error))
    return t('desktop.error.partial')
  const known = startErrorText(t, error)
  return known === error ? t('desktop.error.unavailable') : known
}
