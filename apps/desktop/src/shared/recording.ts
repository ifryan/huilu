import type { Meeting } from '@huilu/core'
import type { RecorderStatus, RecordingOptions } from '@huilu/recorder'
import type { CaptureTarget, VideoTarget } from './settings'

export interface CaptureSource {
  id: string
  name: string
  kind: 'screen' | 'window'
  displayId?: string
  thumbnail?: string
}
export interface DisplayInfo {
  id: string
  name: string
  primary: boolean
}
export interface SourceList {
  displays: DisplayInfo[]
  sources: CaptureSource[]
  screenDenied: boolean
}

export type ResolvedTarget =
  | { target: { kind: 'audio' } }
  | { target: VideoTarget; sourceId: string; name: string }
  | { needsPicker: 'window-gone' }

export type CaptureGrant = { type: 'audio' } | { type: 'video'; sourceId: string }
export type Continuation = Pick<Meeting, 'id' | 'title' | 'durationMs' | 'mode'> & {
  folderDir?: string
}
export interface StartRequest {
  target?: CaptureTarget
  microphoneOnly?: boolean
  continuing?: Continuation
}
export type StartOptions = Omit<RecordingOptions, 'id' | 'title' | 'continues' | 'match'> & {
  continuing?: Continuation
}

export interface DesktopStatus extends RecorderStatus {
  continuing?: Continuation
  target: CaptureTarget
  sourceName?: string
  systemAudio: boolean
  microphone: boolean
  confirming: boolean
  sourceLost: boolean
  silentPrompt: boolean
  barHidden: boolean
  error?: string
}

export type BarFace =
  | { kind: 'hidden' }
  | { kind: 'session' }
  | { kind: 'saved'; processing: boolean }
  | { kind: 'ready'; meetingId: string; title: string }
  | { kind: 'detached'; meetingId: string; title: string }
  | { kind: 'error'; message: string }

export type BarNotice = Exclude<BarFace, { kind: 'hidden' } | { kind: 'session' }>
export type PickerMode = 'start' | 'window-gone' | 'switch' | 'continue'
export type ViewRequest =
  | { kind: 'navigate'; path: string }
  | { kind: 'picker'; mode: PickerMode; continuing?: Continuation }

/** 显示累计时长，静音判断等仍用本次 session 的时钟。 */
export function displayedDuration(status: DesktopStatus) {
  return (status.continuing?.durationMs ?? 0) + (status.session?.elapsedMs ?? 0)
}

export function resultMeetingId(result: NonNullable<RecorderStatus['lastResult']>) {
  return result.continues?.id ?? result.id
}

export type PermissionKind = 'microphone' | 'screen' | 'systemAudio'
export type PermissionStatus = 'not-determined' | 'granted' | 'denied' | 'restricted' | 'unknown'
export type Permissions = Record<PermissionKind, PermissionStatus>
