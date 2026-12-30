import type { RecorderStatus, UnfinishedRecording } from '@huilu/recorder'
import { openAppPage } from '@/platform'

export type { RecorderStatus, UnfinishedRecording }
export type LastRecording = NonNullable<RecorderStatus['lastResult']>

const { invoke } = window.huilu
const messages = {
  getRecorderStatus: () => invoke('recorder.status'),
  pauseRecording: () => invoke('recorder.pause'),
  resumeRecording: () => invoke('recorder.resume'),
  stopRecording: () => invoke('recorder.requestStop'),
  listUnfinishedRecordings: () => invoke('recordings.list'),
  recoverRecording: (id: string) => invoke('recordings.recover', id),
  discardRecording: (id: string) => invoke('recordings.discard', id),
  processMeeting: (id: string) => invoke('meeting.process', id),
  openApp: (path: string) => openAppPage(path === '/permissions/microphone' ? '/settings' : path),
  getMicrophonePermission: async (): Promise<PermissionState | 'unknown'> => {
    const { microphone } = await invoke('permissions.get')
    if (microphone === 'not-determined') return 'prompt'
    return microphone === 'restricted' ? 'denied' : microphone
  },
}

export function sendMessage<K extends keyof typeof messages>(
  type: K,
  ...args: Parameters<(typeof messages)[K]>
): ReturnType<(typeof messages)[K]> {
  const send = messages[type] as (
    ...params: Parameters<(typeof messages)[K]>
  ) => ReturnType<(typeof messages)[K]>
  return send(...args)
}
