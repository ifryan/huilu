import {
  createRecordingId,
  RecorderController,
  type RecorderStatus,
  type SessionStatus,
} from '@huilu/recorder'
import { defaultMeetingTitle } from '@/lib/recording-time'
import { dataFolder } from '@/platform/storage'
import { prepareContinuation } from './continuation'
import type { EngineCommand, EngineReply } from '../../shared/ipc'
import type { StartOptions } from '../../shared/recording'
import { createDesktopMediaBackend, probeAudio } from './media-backend'
import {
  clearPending,
  markPending,
  processMeeting,
  recordingFinished,
  recoverRecording,
  startProcessing,
  store,
} from './processing'

const media = createDesktopMediaBackend((hasAudio) => {
  if (hasAudio) void window.huilu.invoke('engine.videoEnded').catch(logIpcError)
  else publish()
})
const controller = new RecorderController({
  store,
  media,
  onFinished({ meeting, ...result }) {
    publish()
    void recordingFinished({ ...result, saved: !!meeting }).catch(logIpcError)
  },
})
let timer: ReturnType<typeof setInterval> | undefined
let lastLive: SessionStatus | undefined
const restoring = startProcessing(controller)

window.huilu.on('engine.command', (command) => {
  void reply(command).catch(logIpcError)
})
void window.huilu.invoke('engine.ready').catch(logIpcError)

async function reply(command: EngineCommand) {
  const { id } = command
  let result: EngineReply
  try {
    result = { id, ok: true, value: await execute(command) }
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    result = { id, ok: false, error: message }
  }
  await window.huilu.invoke('engine.reply', result)
}

async function execute(command: EngineCommand) {
  switch (command.name) {
    case 'start':
      return start(command.args[0])
    case 'pause':
      return publish(controller.pause())
    case 'resume':
      return publish(controller.resume())
    case 'stop': {
      const stopping = controller.stop()
      publish()
      return stopping
    }
    case 'switchSource': {
      const [sourceId, sessionId] = command.args
      const { state, session } = controller.status()
      if (session?.id !== sessionId || (state !== 'recording' && state !== 'paused'))
        throw new Error('Video recording has stopped')
      return media.switchSource(sourceId)
    }
    case 'probeAudio':
      return probeAudio()
    case 'process':
      await restoring
      return processMeeting(command.args[0])
    case 'listUnfinished':
      await restoring
      return controller.listUnfinished()
    case 'recover':
      await restoring
      return recoverRecording(controller, command.args[0])
    case 'discard':
      await restoring
      await controller.discard(command.args[0])
      clearPending(command.args[0])
  }
}

async function start({ continuing, ...options }: StartOptions) {
  const prepared = continuing ? await prepareContinuation(store, dataFolder, continuing) : undefined
  const now = new Date()
  const id = createRecordingId(now)
  markPending(id)
  const starting = controller.start({
    ...options,
    id,
    title: defaultMeetingTitle(now),
    ...prepared,
  })
  publish()
  try {
    return publish(await starting)
  } catch (error) {
    clearPending(id)
    publish()
    throw error
  }
}

function publish(status: RecorderStatus = controller.status()): RecorderStatus {
  if (status.state === 'recording') {
    if (status.session) excludePausedSilence(status.session)
    timer ??= setInterval(() => publish(), 200)
  } else {
    clearInterval(timer)
    timer = undefined
    if (status.state === 'idle') lastLive = undefined
  }
  void window.huilu.invoke('engine.status', status).catch(logIpcError)
  return status
}

function excludePausedSilence(session: SessionStatus) {
  // 混音器在暂停时仍采样，每路静音时长最多增加实际录制过的时间。
  const elapsed = session.elapsedMs - (lastLive?.elapsedMs ?? 0)
  for (const name of ['system', 'microphone'] as const) {
    const silence = session.inputSilence?.[name]
    const previous = lastLive?.inputSilence?.[name]?.ms ?? 0
    if (silence) silence.ms = Math.min(silence.ms, previous + elapsed)
  }
  lastLive = session
}

function logIpcError(error: unknown) {
  console.warn('[huilu] engine IPC failed', error)
}
