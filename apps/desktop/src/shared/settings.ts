import { DEFAULT_VIDEO_QUALITY, VideoQuality } from '@huilu/recorder'
import {
  DEFAULT_LLM_SETTINGS,
  DEFAULT_TRANSCRIPTION_SETTINGS,
} from '@huilu/app-shell/lib/provider-settings'
import { z } from 'zod'

export const MEETING_LANGUAGES = ['zh', 'en', 'zh-en', 'auto'] as const
export type MeetingLanguage = (typeof MEETING_LANGUAGES)[number]

export const captureTarget = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('audio') }),
  z.object({ kind: z.literal('screen'), displayId: z.string().optional() }),
  z.object({ kind: z.literal('window'), sourceId: z.string(), title: z.string() }),
])
export type CaptureTarget = z.infer<typeof captureTarget>
export type VideoTarget = Exclude<CaptureTarget, { kind: 'audio' }>

const desktopPrefs = z.object({
  shortcut: z.string().nullable(),
  launchAtLogin: z.boolean(),
  target: captureTarget,
  systemAudio: z.boolean(),
  microphone: z.boolean(),
  microphoneDeviceId: z.string().optional(),
  barPosition: z.object({ x: z.number(), y: z.number() }).optional(),
})
export type DesktopPrefs = z.infer<typeof desktopPrefs>

const recordingPrefs = z.object({
  videoSource: z.enum(['tab', 'screen', 'window']),
  sourceSelection: z.enum(['choose', 'current-tab']).optional(),
  sourceAudio: z.boolean().optional(),
  quality: VideoQuality,
  microphone: z.boolean(),
  microphoneDeviceId: z.string().optional(),
  language: z.enum(MEETING_LANGUAGES),
})
export type RecordingPrefs = z.infer<typeof recordingPrefs>

export const DEFAULT_RECORDING_PREFS: RecordingPrefs = {
  videoSource: 'screen',
  sourceSelection: 'choose',
  sourceAudio: true,
  quality: DEFAULT_VIDEO_QUALITY,
  microphone: true,
  language: 'zh',
}
export const DEFAULT_DESKTOP_PREFS: DesktopPrefs = {
  shortcut: 'Alt+Shift+R',
  launchAtLogin: false,
  target: { kind: 'audio' },
  systemAudio: true,
  microphone: true,
}

const provider = z.object({
  providerId: z.string(),
  configs: z.record(z.string(), z.record(z.string(), z.unknown())),
})

export const settingsSchema = z.object({
  locale: z.enum(['zh-CN', 'en']).nullable().default(null),
  recordingMode: z.enum(['audio', 'video']).default('audio'),
  onboarded: z.boolean().default(false),
  recordingPrefs: recordingPrefs.default(DEFAULT_RECORDING_PREFS),
  transcription: provider.default(DEFAULT_TRANSCRIPTION_SETTINGS),
  llm: provider.default(DEFAULT_LLM_SETTINGS),
  dataFolderAuthorized: z.object({ name: z.string(), at: z.number() }).nullable().default(null),
  desktop: desktopPrefs.default(DEFAULT_DESKTOP_PREFS),
})
export type Settings = z.infer<typeof settingsSchema>
export type SettingKey = keyof Settings
export type SharedSettingKey = Exclude<SettingKey, 'desktop'>
export type SettingsChange = {
  [K in SettingKey]: { key: K; value: Settings[K]; oldValue: Settings[K] }
}[SettingKey]
