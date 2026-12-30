import { useTranslation } from '@huilu/i18n'
import type { VideoFps, VideoResolution } from '@huilu/recorder'
import { fieldClass } from '@huilu/ui'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useEffect } from 'react'
import { Section } from '@/components/Section'
import { ShortcutField } from '@/components/ShortcutField'
import { Field, Segmented } from '@/components/recording/Segmented'
import { SwitchRow } from '@/components/recording/Switch'
import { useDesktopPrefs, useRecordingPrefs } from '@/lib/desktop'
import { recordingPrefsSetting } from '@/lib/settings'
import {
  MEETING_LANGUAGES,
  type DesktopPrefs,
  type MeetingLanguage,
  type RecordingPrefs,
} from '../../shared/settings'

const LANGUAGE_KEYS = {
  zh: 'popup.languageZh',
  en: 'popup.languageEn',
  'zh-en': 'popup.languageZhEn',
  auto: 'popup.languageAuto',
} as const

export function RecordingSettings() {
  const { t } = useTranslation()
  const { shortcut, launchAtLogin, microphoneDeviceId } = useDesktopPrefs()
  const prefs = useRecordingPrefs()
  const { quality } = prefs
  const save = useMutation({ mutationFn: (write: () => Promise<unknown>) => write() })
  const updateRecording = (patch: Partial<RecordingPrefs>) =>
    save.mutate(() => recordingPrefsSetting.setValue({ ...prefs, ...patch }))
  const updateDesktop = (patch: Partial<DesktopPrefs>) =>
    save.mutate(() => window.huilu.invoke('desktop.patch', patch))

  const {
    data: devices,
    error,
    refetch,
  } = useQuery({
    queryKey: ['microphones'],
    queryFn: async () => {
      const inputs = await navigator.mediaDevices.enumerateDevices()
      return inputs.filter(
        (device) =>
          device.kind === 'audioinput' &&
          device.deviceId &&
          device.deviceId !== 'default' &&
          device.label,
      )
    },
  })
  useEffect(() => {
    const refresh = () => void refetch()
    navigator.mediaDevices.addEventListener('devicechange', refresh)
    window.addEventListener('focus', refresh)
    return () => {
      navigator.mediaDevices.removeEventListener('devicechange', refresh)
      window.removeEventListener('focus', refresh)
    }
  }, [refetch])

  return (
    <Section title={t('desktop.preferences.recording')}>
      <ShortcutField shortcut={shortcut} />
      <div className="grid grid-cols-2 gap-4">
        <Field label={t('popup.quality')}>
          <Segmented<VideoResolution>
            value={quality.resolution}
            onChange={(resolution) => updateRecording({ quality: { ...quality, resolution } })}
            options={[
              { value: '720p', label: '720p' },
              { value: '1080p', label: '1080p' },
            ]}
          />
        </Field>
        <Field label={t('desktop.preferences.frameRate')}>
          <Segmented<VideoFps>
            value={quality.fps}
            onChange={(fps) => updateRecording({ quality: { ...quality, fps } })}
            options={[
              { value: 15, label: t('desktop.preferences.fps', { value: 15 }) },
              { value: 30, label: t('desktop.preferences.fps', { value: 30 }) },
            ]}
          />
        </Field>
        <label className="text-body2 flex flex-col gap-1 font-medium">
          {t('desktop.preferences.meetingLanguage')}
          <select
            className={fieldClass}
            value={prefs.language}
            onChange={(event) =>
              updateRecording({ language: event.target.value as MeetingLanguage })
            }
          >
            {MEETING_LANGUAGES.map((language) => (
              <option key={language} value={language}>
                {t(LANGUAGE_KEYS[language])}
              </option>
            ))}
          </select>
        </label>
        <label className="text-body2 flex min-w-0 flex-col gap-1 font-medium">
          {t('desktop.permissions.microphone')}
          <select
            className={fieldClass}
            value={microphoneDeviceId ?? ''}
            onChange={(event) =>
              updateDesktop({ microphoneDeviceId: event.target.value || undefined })
            }
          >
            <option value="">{t('popup.micDefault')}</option>
            {microphoneDeviceId &&
              devices &&
              !devices.some((device) => device.deviceId === microphoneDeviceId) && (
                <option value={microphoneDeviceId} disabled>
                  {t('desktop.preferences.deviceUnavailable')}
                </option>
              )}
            {devices?.map((device) => (
              <option key={device.deviceId} value={device.deviceId}>
                {device.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {error && (
        <p role="alert" className="text-danger text-body2">
          {t('desktop.preferences.deviceFailed')}
        </p>
      )}
      <SwitchRow
        label={t('desktop.preferences.launchAtLogin')}
        checked={launchAtLogin}
        onChange={(enabled) => updateDesktop({ launchAtLogin: enabled })}
      />
      {save.error && (
        <p role="alert" className="text-danger text-body2">
          {t('desktop.preferences.saveFailed')}
        </p>
      )}
    </Section>
  )
}
