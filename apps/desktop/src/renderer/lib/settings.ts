import type { SettingKey, Settings, SharedSettingKey } from '../../shared/settings'

export {
  DEFAULT_RECORDING_PREFS,
  DEFAULT_DESKTOP_PREFS,
  MEETING_LANGUAGES,
  type MeetingLanguage,
  type RecordingPrefs,
  type DesktopPrefs,
  type CaptureTarget,
} from '../../shared/settings'

function observable<K extends SettingKey>(key: K) {
  return {
    getValue: () => window.huilu.invoke('settings.get', key) as Promise<Settings[K]>,
    watch: (listener: (value: Settings[K], oldValue: Settings[K]) => void) =>
      window.huilu.on('settings.changed', (change) => {
        if (change.key === key)
          listener(change.value as Settings[K], change.oldValue as Settings[K])
      }),
  }
}

function item<K extends SharedSettingKey>(key: K) {
  return {
    ...observable(key),
    setValue: (value: Settings[K]) => window.huilu.invoke('settings.set', key, value),
  }
}

export const localeSetting = item('locale')
export const recordingModeSetting = item('recordingMode')
export const onboardedSetting = item('onboarded')
export const recordingPrefsSetting = item('recordingPrefs')
export const transcriptionSetting = item('transcription')
export const llmSetting = item('llm')
export const dataFolderAuthorizedSetting = item('dataFolderAuthorized')
export const desktopPrefsSetting = {
  ...observable('desktop'),
  async setValue(value: Settings['desktop']) {
    await window.huilu.invoke('desktop.patch', value)
  },
}
