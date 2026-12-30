import type { DesktopStatus } from './recording'

const SILENCE_HINT_MS = 15_000

export function sessionAlert(status: DesktopStatus) {
  if (status.silentPrompt) return 'silentPrompt'
  if (status.state === 'starting' && status.microphone && !status.systemAudio)
    return 'micPermissionPrompt'
  if (status.session?.missingInputs?.includes('system')) return 'systemLost'
  if (status.sourceLost) {
    if (!status.systemAudio && !status.microphone) return 'videoLost'
    return status.target.kind === 'screen' ? 'screenLost' : 'sourceLost'
  }
  const micState = status.session?.microphoneState
  if (micState === 'denied') return 'micDenied'
  if (micState === 'pending') return status.systemAudio ? 'micPending' : 'micPermissionPrompt'
  if (status.session?.missingInputs?.includes('microphone')) return 'micLost'
  if (status.state !== 'recording') return
  const silence = status.session?.inputSilence
  const mic = silence?.microphone
  if (status.microphone && mic?.digital && mic.ms >= SILENCE_HINT_MS) return 'micSilent'
  if (
    (status.systemAudio || status.microphone) &&
    (!status.microphone || (mic?.ms ?? 0) >= SILENCE_HINT_MS) &&
    (!status.systemAudio || (silence?.system?.ms ?? 0) >= SILENCE_HINT_MS)
  )
    return 'silent'
}
