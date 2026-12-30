import {
  browserMediaBackend,
  NoAudioSourceError,
  openResilientAudio,
  SourceAudioUnavailableError,
  stabilizeVideoTrack,
  videoDimensions,
  type AudioInput,
  type CapturedMedia,
  type CaptureRequest,
  type ResilientAudio,
  type StableVideo,
} from '@huilu/recorder'
import type { CaptureGrant } from '../../shared/recording'
import { waitForMediaReady, WARMUP_TIMEOUT_MS } from './media-ready'

export function createDesktopMediaBackend(onVideoEnded: (hasAudio: boolean) => void) {
  let activeVideo: VideoCapture | undefined

  async function capture(request: CaptureRequest): Promise<CapturedMedia> {
    const audio = await openAudio(request)
    const hasAudio = !!audio.transcriptAudioTrack
    let video: VideoCapture | undefined
    try {
      if (request.mode === 'video') {
        video = await openVideo(request, hasAudio ? audio.clockMs : undefined)
        activeVideo = video
      }
      return {
        ready: video?.ready,
        videoTrack: video?.stable.track,
        requestVideoFrame: video?.stable.requestFrame,
        videoSettings: video && {
          width: video.stable.width,
          height: video.stable.height,
          fps: video.fps,
        },
        audioTrack: audio.track,
        transcriptAudioTrack: audio.transcriptAudioTrack,
        audioLevel: audio.audioLevel,
        audioPeaks: audio.audioPeaks,
        inputLevels: audio.levels,
        missingInputs: audio.missing,
        inputStatus: audio.inputStatus,
        inputSilence: audio.silence,
        warnings: hasAudio ? [] : ['no-audio'],
        onEnded(callback) {
          // 其他进程的窗口关闭时原始轨道会结束。声音独立采集，稳定轨道继续补最后一帧。
          video?.onEnded(() => {
            if (!hasAudio) callback()
            onVideoEnded(hasAudio)
          })
        },
        stop,
      }
    } catch (error) {
      stop()
      throw error
    }

    function stop() {
      if (activeVideo === video) activeVideo = undefined
      video?.stop()
      video = undefined
      audio.stop()
    }
  }

  return {
    ...browserMediaBackend,
    capture,
    async switchSource(sourceId: string) {
      const video = activeVideo
      if (!video) throw new Error('No video recording in progress')
      await video.replace(sourceId)
    },
  }
}

// 系统声音重连、测试授权和更换画面共用主进程的一次性授权，不能交错取流。
let captureTurn = Promise.resolve()
async function openDisplay(
  grant: CaptureGrant,
  constraints: DisplayMediaStreamOptions,
  signal?: AbortSignal,
) {
  const previous = captureTurn
  const turn = Promise.withResolvers<void>()
  captureTurn = turn.promise
  const release = () => turn.resolve()
  await previous
  try {
    // 系统声音超时后不能再让悬而未决的 getDisplayMedia 挡住下一次开录。
    signal?.throwIfAborted()
    signal?.addEventListener('abort', release, { once: true })
    await window.huilu.invoke('capture.grant', grant)
    signal?.throwIfAborted()
    return await navigator.mediaDevices.getDisplayMedia(constraints)
  } finally {
    signal?.removeEventListener('abort', release)
    release()
  }
}

async function openAudio(request: CaptureRequest) {
  const { sourceAudio, microphone } = request
  const inputs: AudioInput[] = []
  let systemDeniedMic = false
  if (sourceAudio) inputs.push({ name: 'system', required: true, open: openSystemAudio })
  if (microphone.enabled)
    inputs.push({ name: 'microphone', required: !sourceAudio, open: openMicrophone })
  if (!inputs.length) {
    if (request.mode === 'audio') throw new NoAudioSourceError()
    return openResilientAudio([], { sampleRate: request.match?.sampleRate })
  }
  // 系统声音就绪后不等麦克风。授权和设备打开共用麦克风这一路的等待时限。
  const audio = await openResilientAudio(inputs, {
    sampleRate: request.match?.sampleRate,
    initialTimeoutMs: { optional: 0 },
  }).catch((error: unknown) => {
    if (error instanceof Error && error.name === 'NotAllowedError') {
      throw new Error('MicrophonePermissionError')
    }
    throw error
  })
  const unwatchDevices = watchDevices(request, audio)
  const unwatchPermission = microphone.enabled ? watchMicrophonePermission() : undefined
  return {
    ...audio,
    stop() {
      unwatchDevices()
      unwatchPermission?.()
      audio.stop()
    },
  }

  async function openMicrophone(signal?: AbortSignal) {
    if (window.huilu.isMac) {
      const access = await window.huilu.invoke('permissions.request', 'microphone')
      signal?.throwIfAborted()
      systemDeniedMic = access.microphone === 'denied' || access.microphone === 'restricted'
      if (systemDeniedMic) throw new DOMException('Microphone permission denied', 'NotAllowedError')
    }
    return navigator.mediaDevices.getUserMedia({
      audio: {
        ...(microphone.deviceId ? { deviceId: { exact: microphone.deviceId } } : {}),
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    })
  }

  function watchMicrophonePermission() {
    const denied = () => audio.inputStatus('microphone')?.state === 'denied'
    if (window.huilu.isMac) {
      // Chromium 的媒体权限由宿主放行。拒绝后只读 macOS 授权状态，授权变化才重新取流。
      const check = async () => {
        if (!denied()) return
        const { microphone } = await window.huilu.invoke('permissions.get')
        const granted = microphone === 'granted'
        if (systemDeniedMic && granted) void audio.reopen('microphone')
        systemDeniedMic = !granted
      }
      const timer = setInterval(() => {
        void check().catch((error: unknown) =>
          console.warn('[huilu] microphone access lookup failed', error),
        )
      }, 2000)
      return () => clearInterval(timer)
    }
    const watcher = new AbortController()
    void navigator.permissions
      ?.query({ name: 'microphone' })
      .then((permission) => {
        permission.addEventListener(
          'change',
          () => {
            if (permission.state === 'granted' && denied()) void audio.reopen('microphone')
          },
          { signal: watcher.signal },
        )
      })
      .catch((error: unknown) => console.warn('[huilu] microphone access lookup failed', error))
    return () => watcher.abort()
  }
}

async function openSystemAudio(signal?: AbortSignal) {
  let available = false
  try {
    const stream = await openDisplay({ type: 'audio' }, { video: true, audio: true }, signal)
    stream.getVideoTracks().forEach((track) => track.stop())
    available = stream.getAudioTracks().some((track) => track.readyState === 'live')
    if (!available) {
      stream.getAudioTracks().forEach((track) => track.stop())
      throw new SourceAudioUnavailableError()
    }
    return stream
  } finally {
    if (!signal?.aborted)
      void window.huilu
        .invoke('engine.audio', available)
        .catch((error: unknown) =>
          console.warn('[huilu] could not publish system audio availability', error),
        )
  }
}

export async function probeAudio() {
  try {
    const stream = await openSystemAudio()
    stream.getTracks().forEach((track) => track.stop())
    return true
  } catch {
    return false
  }
}

interface VideoCapture {
  fps: number
  stable: StableVideo
  ready?: CapturedMedia['ready']
  onEnded(callback: () => void): void
  replace(sourceId: string): Promise<void>
  stop(): void
}

async function openVideo(
  { streamId: sourceId, quality, match }: CaptureRequest,
  clockMs?: () => number,
): Promise<VideoCapture> {
  const box = videoDimensions(quality)
  const fps = match?.video?.fps ?? quality.fps
  const lifetime = new AbortController()
  let source = await openTrack(sourceId)
  // 首帧定尺寸和预热共用两秒，避免画面一直不来时先等三秒再等两秒。
  const deadline = performance.now() + WARMUP_TIMEOUT_MS
  const stable = await stabilizeVideoTrack(
    source,
    match?.video ?? box,
    clockMs ? WARMUP_TIMEOUT_MS : undefined,
    !!match?.video,
  )
  let ended: (() => void) | undefined
  return {
    fps: source.getSettings().frameRate ?? fps,
    stable,
    ready: clockMs ? () => waitForMediaReady(clockMs, stable, deadline) : undefined,
    onEnded(callback) {
      ended = callback
      if (source.readyState === 'ended') queueMicrotask(callback)
      else source.addEventListener('ended', callback, { once: true })
    },
    async replace(id) {
      const next = await openTrack(id)
      if (lifetime.signal.aborted) {
        next.stop()
        throw new Error('Video recording has stopped')
      }
      stable.replace(next)
      if (ended) {
        source.removeEventListener('ended', ended)
        next.addEventListener('ended', ended, { once: true })
      }
      source = next
    },
    stop() {
      // 换源尚在取流时也要释放取流队列，让下一场录制可以开始。
      lifetime.abort()
      if (ended) source.removeEventListener('ended', ended)
      stable.stop()
    },
  }

  async function openTrack(id: string) {
    const stream = await openDisplay(
      { type: 'video', sourceId: id },
      {
        video: {
          width: { max: box.width },
          height: { max: box.height },
          frameRate: { max: fps },
        },
        audio: false,
      },
      lifetime.signal,
    )
    const track = stream.getVideoTracks()[0]
    if (!track || track.readyState !== 'live') {
      stream.getTracks().forEach((t) => t.stop())
      const error = new Error('The requested video source is unavailable')
      error.name = 'CaptureFailedError'
      throw error
    }
    return track
  }
}

function watchDevices(request: CaptureRequest, audio: ResilientAudio) {
  const { microphone, sourceAudio } = request
  const useDefaultMic = microphone.enabled && !microphone.deviceId
  let previous: { input?: string; output?: string } | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const devices = navigator.mediaDevices
  async function refresh(deviceChanged: boolean) {
    const list = await devices.enumerateDevices()
    const label = (kind: MediaDeviceKind) =>
      list.find((device) => device.kind === kind && device.deviceId === 'default')?.label
    const current = { input: label('audioinput'), output: label('audiooutput') }
    const retryDenied =
      deviceChanged && microphone.enabled && audio.inputStatus('microphone')?.state === 'denied'
    if (retryDenied || (previous && useDefaultMic && current.input !== previous.input))
      void audio.reopen('microphone')
    if (previous && sourceAudio && current.output !== previous.output) void audio.reopen('system')
    previous = current
  }
  function update(deviceChanged: boolean) {
    void refresh(deviceChanged).catch((error: unknown) =>
      console.warn('[huilu] device lookup failed', error),
    )
  }
  function changed() {
    clearTimeout(timer)
    timer = setTimeout(() => update(true), 800)
  }
  update(false)
  devices.addEventListener('devicechange', changed)
  return () => {
    clearTimeout(timer)
    devices.removeEventListener('devicechange', changed)
  }
}
