import type { EnqueueResult } from '@huilu/pipeline/jobs'
import type { RecorderStatus, UnfinishedRecording } from '@huilu/recorder'
import type {
  BarFace,
  CaptureGrant,
  DesktopStatus,
  DisplayInfo,
  PermissionKind,
  Permissions,
  SourceList,
  StartOptions,
  StartRequest,
  ViewRequest,
} from './recording'
import type {
  DesktopPrefs,
  SettingKey,
  Settings,
  SettingsChange,
  SharedSettingKey,
  VideoTarget,
} from './settings'

export interface EngineCommands {
  start(options: StartOptions): RecorderStatus
  pause(): RecorderStatus
  resume(): RecorderStatus
  stop(): RecorderStatus
  switchSource(sourceId: string, sessionId: string): void
  probeAudio(): boolean
  process(meetingId: string): EnqueueResult
  listUnfinished(): UnfinishedRecording[]
  recover(id: string): { saved: boolean }
  discard(id: string): void
}

export type EngineCommand = {
  [K in keyof EngineCommands]: { id: number; name: K; args: Parameters<EngineCommands[K]> }
}[keyof EngineCommands]
export type EngineReply =
  | { id: number; ok: true; value: ReturnType<EngineCommands[keyof EngineCommands]> }
  | { id: number; ok: false; error: string }
export type ProcessingResult = {
  meetingId: string
  title: string
  notice?: 'ready' | 'transcript' | 'failed' | 'detached'
}
export type SwitchSourceRequest = { target: VideoTarget; sessionId: string }

export interface Requests {
  'settings.get'(key: SettingKey): Settings[SettingKey]
  'settings.set'(key: SharedSettingKey, value: Settings[SharedSettingKey]): void
  'desktop.patch'(patch: Partial<DesktopPrefs>): DesktopPrefs
  'shortcut.edit'(editing: boolean): void
  'shortcut.registered'(): string | null
  'permissions.get'(): Permissions
  'permissions.request'(permission: PermissionKind): Permissions
  'permissions.open'(permission: PermissionKind): void
  'sources.list'(): SourceList
  'displays.list'(): DisplayInfo[]
  'recorder.status'(): DesktopStatus
  'recorder.start'(request?: StartRequest): DesktopStatus
  'recorder.pause'(): DesktopStatus
  'recorder.resume'(): DesktopStatus
  'recorder.requestStop'(): DesktopStatus
  'recorder.keepRecording'(): void
  'recorder.switchSource'(request: SwitchSourceRequest): DesktopStatus
  'recorder.dismissError'(): void
  'bar.hide'(): void
  'bar.resize'(width: number, height: number): void
  'bar.face'(): BarFace
  'app.open'(view?: ViewRequest): void
  'app.ready'(): ViewRequest | undefined
  'app.viewing'(meetingId?: string): void
  'meeting.process'(id: string): EnqueueResult
  'recordings.list'(): UnfinishedRecording[]
  'recordings.recover'(id: string): { saved: boolean }
  'recordings.discard'(id: string): void
  'capture.grant'(grant: CaptureGrant): void
  'engine.ready'(): void
  'engine.reply'(reply: EngineReply): void
  'engine.status'(status: RecorderStatus): void
  'engine.videoEnded'(): void
  'engine.saved'(result: NonNullable<RecorderStatus['lastResult']>, processing: boolean): void
  'engine.result'(result: ProcessingResult): void
  'engine.audio'(available: boolean): void
}

export interface Events {
  'settings.changed': SettingsChange
  'recorder.changed': DesktopStatus
  'bar.changed': BarFace
  'app.view': ViewRequest
  'meeting.changed': string
  'engine.command': EngineCommand
}

export interface DesktopBridge {
  isMac: boolean
  invoke<K extends keyof Requests>(
    channel: K,
    ...args: Parameters<Requests[K]>
  ): Promise<ReturnType<Requests[K]>>
  on<K extends keyof Events>(channel: K, listener: (value: Events[K]) => void): () => void
}

declare global {
  interface Window {
    huilu: DesktopBridge
  }
}

export type EngineClient = <K extends keyof EngineCommands>(
  name: K,
  ...args: Parameters<EngineCommands[K]>
) => Promise<ReturnType<EngineCommands[K]>>
