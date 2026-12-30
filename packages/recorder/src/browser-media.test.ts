// Node 中用可检查连接关系的 Web Audio / MediaStream 替身，不启动浏览器或设备。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MIC_WAIT_MS, browserMediaBackend, mixCapturedStream } from './browser-media'
import type { AudioInputStatus } from './resilient-audio'
import { RecordingSession, type RecordingOptions } from './session'
import { RecordingStore } from './store'
import { FakeMedia, MemoryFs } from './test-helpers'

class Track {
  readyState = 'live'
  enabled = true
  muted = false
  constructor(readonly kind: string) {}
  stop = vi.fn(() => {
    this.readyState = 'ended'
  })
  getSettings = () => ({})
  addEventListener = vi.fn()
}
class Stream {
  constructor(readonly tracks: Track[] = []) {}
  getTracks = () => this.tracks
  getAudioTracks = () => this.tracks.filter((t) => t.kind === 'audio')
  getVideoTracks = () => this.tracks.filter((t) => t.kind === 'video')
}
class AudioNodeMock {
  connections: AudioNodeMock[] = []
  connect = (target: AudioNodeMock) => {
    this.connections.push(target)
    return target
  }
}
class Context {
  static current: Context
  state = 'running'
  destination = new AudioNodeMock()
  sources: { stream: Stream; node: AudioNodeMock }[] = []
  bus = new AudioNodeMock()
  sample = 0
  constructor() {
    Context.current = this
  }
  createGain = () => this.bus
  createConstantSource = () =>
    Object.assign(new AudioNodeMock(), { offset: { value: 0 }, start() {} })
  createMediaStreamDestination = () =>
    Object.assign(new AudioNodeMock(), { stream: new Stream([new Track('audio')]) })
  createMediaStreamSource = (stream: Stream) => {
    const node = new AudioNodeMock()
    this.sources.push({ stream, node })
    return node
  }
  createAnalyser = () =>
    Object.assign(new AudioNodeMock(), {
      fftSize: 2048,
      getFloatTimeDomainData: (samples: Float32Array) => samples.fill(this.sample),
    })
  close = vi.fn(async () => {
    this.state = 'closed'
  })
  resume = vi.fn(async () => {
    this.state = 'running'
  })
}
const request: RecordingOptions = {
  id: 'test',
  title: 'test',
  language: 'zh',
  source: 'tab',
  mode: 'video',
  streamId: 'stream',
  sourceAudio: true,
  sourceAudioRequested: true,
  quality: { resolution: '720p', fps: 15 },
  microphone: { enabled: true },
}
let source: Stream
let mic: Stream
let getUserMedia: ReturnType<typeof vi.fn>
beforeEach(() => {
  source = new Stream([new Track('video'), new Track('audio')])
  mic = new Stream([new Track('audio')])
  getUserMedia = vi.fn().mockResolvedValueOnce(source).mockResolvedValueOnce(mic)
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
  vi.stubGlobal('MediaStream', Stream)
  vi.stubGlobal('AudioContext', Context)
})
afterEach(() => vi.unstubAllGlobals())

describe('extension video routing', () => {
  class Generator extends Track {
    constructor() {
      super('video')
    }
    writable = new WritableStream()
  }
  const opened = vi.fn()
  beforeEach(() => {
    opened.mockClear()
    vi.stubGlobal(
      'MediaStreamTrackProcessor',
      class {
        readable = new ReadableStream({
          start(controller) {
            opened()
            controller.enqueue({
              timestamp: 0,
              displayWidth: 1600,
              displayHeight: 1600,
              close() {},
            })
          },
        })
      },
    )
    vi.stubGlobal('MediaStreamTrackGenerator', Generator)
    vi.stubGlobal(
      'VideoFrame',
      class {
        close() {}
      },
    )
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        constructor(
          readonly width: number,
          readonly height: number,
        ) {}
        getContext() {
          return { fillRect() {}, drawImage() {} }
        }
      },
    )
  })

  it('records the stable canvas, observes the original track and stops both', async () => {
    const original = source.getVideoTracks()[0]!
    original.getSettings = () => ({ width: 1600, height: 1600, frameRate: 15 })
    const capture = await browserMediaBackend.capture({ ...request, source: 'window' })
    expect(capture.videoTrack).toBeInstanceOf(Generator)
    expect(capture.videoSettings).toEqual({ width: 720, height: 720, fps: 15 })
    const ended = vi.fn()
    capture.onEnded(ended)
    original.addEventListener.mock.calls[0]![1]()
    expect(ended).toHaveBeenCalledOnce()
    capture.stop()
    expect(original.stop).toHaveBeenCalledOnce()
    expect(capture.videoTrack?.stop).toHaveBeenCalledOnce()
  })

  it('sends the current canvas synchronously after both recorders start', async () => {
    const events: string[] = []
    vi.stubGlobal(
      'VideoFrame',
      class {
        constructor() {
          events.push('frame')
        }
        close() {}
      },
    )
    const media = new FakeMedia()
    media.capture = browserMediaBackend.capture
    const create = media.createRecorder.bind(media)
    media.createRecorder = (tracks, options) => {
      const recorder = create(tracks, options)
      const start = recorder.start.bind(recorder)
      recorder.start = (timeslice) => {
        start(timeslice)
        events.push(tracks[0]!.kind)
        queueMicrotask(() => events.push('tick'))
      }
      return recorder
    }
    const session = new RecordingSession(request, {
      media,
      store: new RecordingStore(new MemoryFs().provider),
    })
    await session.start()
    await session.stop()
    expect(events).toEqual(['frame', 'video', 'audio', 'frame', 'tick', 'tick'])
  })

  it.each(['audio', 'ended', 'MediaStreamTrackProcessor', 'MediaStreamTrackGenerator'])(
    'keeps the unwrapped source for %s',
    async (reason) => {
      const original = source.getVideoTracks()[0]!
      if (reason === 'ended') original.stop()
      if (reason.startsWith('Media')) vi.stubGlobal(reason, undefined)
      const capture = await browserMediaBackend.capture({
        ...request,
        source: 'window',
        mode: reason === 'audio' ? 'audio' : 'video',
      })
      expect(capture.videoTrack).toBe(original)
      expect(capture.requestVideoFrame).toBeUndefined()
      expect(opened).not.toHaveBeenCalled()
      capture.stop()
    },
  )
})

describe('actual audio routing', () => {
  it.each(['tab', 'window', 'screen'] as const)(
    'never mixes source audio when disabled for %s, including an unexpected returned track',
    async (sourceType) => {
      const captured = await browserMediaBackend.capture({
        ...request,
        source: sourceType,
        sourceAudio: false,
        sourceAudioRequested: false,
      })
      expect(getUserMedia.mock.calls[0]![0].audio).toBe(false)
      expect(source.getAudioTracks()[0]!.stop).toHaveBeenCalledOnce()
      expect(Context.current.sources.map((s) => s.stream)).toEqual([mic])
      expect(captured.warnings).not.toContain('source-audio-unavailable')
      captured.stop()
    },
  )
  it('captures minimal video for audio-only mic recording with source audio disabled', async () => {
    const captured = await browserMediaBackend.capture({
      ...request,
      mode: 'audio',
      sourceAudio: false,
      sourceAudioRequested: false,
    })
    expect(getUserMedia.mock.calls[0]![0].video).toBeTruthy()
    expect(captured.transcriptAudioTrack).toBeDefined()
    captured.stop()
  })
  it.each([
    ['tab', true],
    ['window', true],
    ['screen', true],
  ] as const)(
    'rejects missing requested %s audio (grant=%s) before opening the microphone',
    async (sourceType, granted) => {
      source.tracks.splice(1)
      await expect(
        browserMediaBackend.capture({ ...request, source: sourceType, sourceAudio: granted }),
      ).rejects.toMatchObject({
        name:
          sourceType === 'window' ? 'WindowAudioUnavailableError' : 'SourceAudioUnavailableError',
      })
      expect(getUserMedia).toHaveBeenCalledOnce()
      expect(source.getTracks().every((t) => t.readyState === 'ended')).toBe(true)
      expect(Context.current.close).toHaveBeenCalledOnce()
    },
  )
  it.each(['window', 'screen'] as const)(
    'rejects a denied %s audio grant without opening any devices, then allows a retry',
    async (sourceType) => {
      await expect(
        browserMediaBackend.capture({ ...request, source: sourceType, sourceAudio: false }),
      ).rejects.toMatchObject({
        name:
          sourceType === 'window' ? 'WindowAudioUnavailableError' : 'SourceAudioUnavailableError',
      })
      expect(getUserMedia).not.toHaveBeenCalled()
      const captured = await browserMediaBackend.capture({
        ...request,
        source: sourceType,
        sourceAudio: false,
        sourceAudioRequested: false,
      })
      expect(captured.transcriptAudioTrack).toBeDefined()
      captured.stop()
      expect(source.getTracks().every((t) => t.readyState === 'ended')).toBe(true)
      expect(mic.getTracks().every((t) => t.readyState === 'ended')).toBe(true)
    },
  )
  it('omits transcription for silent video and rejects audio-only recordings with no inputs', async () => {
    const captured = await browserMediaBackend.capture({
      ...request,
      sourceAudio: false,
      sourceAudioRequested: false,
      microphone: { enabled: false },
    })
    expect(captured.transcriptAudioTrack).toBeUndefined()
    expect(captured.warnings).toContain('no-audio')
    captured.stop()
    getUserMedia.mockReset().mockResolvedValue(source)
    await expect(
      browserMediaBackend.capture({
        ...request,
        mode: 'audio',
        sourceAudio: false,
        sourceAudioRequested: false,
        microphone: { enabled: false },
      }),
    ).rejects.toThrow('No audio to record')
    expect(Context.current.close).toHaveBeenCalledOnce()
  })
  it('measures the same mix used for recording, shows silence, and stops with the audio context', async () => {
    const captured = await browserMediaBackend.capture(request)
    const context = Context.current
    expect(context.sources).toHaveLength(2)
    expect(context.sources.every((s) => s.node.connections.includes(context.bus))).toBe(true)
    expect(captured.audioLevel?.()).toBe(0)
    context.sample = 10 ** (-30 / 20)
    expect(captured.audioLevel?.()).toBeCloseTo(0.5)
    context.sample = 1
    expect(captured.audioLevel?.()).toBe(1)
    captured.stop()
    expect(captured.audioLevel?.()).toBe(0)
    expect(source.getTracks().every((t) => t.readyState === 'ended')).toBe(true)
    expect(mic.getTracks().every((t) => t.readyState === 'ended')).toBe(true)
  })
  it('rejects an audio-only source that already ended before microphone initialization', async () => {
    const ended = new Track('audio')
    ended.readyState = 'ended'
    source = new Stream([ended])
    getUserMedia.mockReset().mockResolvedValueOnce(source).mockResolvedValueOnce(mic)
    await expect(browserMediaBackend.capture({ ...request, mode: 'audio' })).rejects.toMatchObject({
      name: 'SourceAudioUnavailableError',
    })
    expect(getUserMedia).toHaveBeenCalledOnce()
  })
  it('does not classify intentionally stopped, excluded audio as an ended source', async () => {
    const captured = await browserMediaBackend.capture({
      ...request,
      sourceAudio: false,
      sourceAudioRequested: false,
    })
    const onEnded = vi.fn()
    captured.onEnded(onEnded)
    await Promise.resolve()
    expect(onEnded).not.toHaveBeenCalled()
    captured.stop()
  })
  it('stops the already opened source if AudioContext creation fails', async () => {
    vi.stubGlobal(
      'AudioContext',
      class {
        constructor() {
          throw new Error('audio unavailable')
        }
      },
    )
    await expect(browserMediaBackend.capture(request)).rejects.toThrow('audio unavailable')
    expect(source.getTracks().every((t) => t.readyState === 'ended')).toBe(true)
  })
})

it('session levels follow recording / pause / resume / stop, with no persisted schema changes', async () => {
  const media = new FakeMedia()
  const original = media.capture.bind(media)
  media.capture = async (req) => ({ ...(await original(req)), audioLevel: () => 0.6 })
  const session = new RecordingSession(request, {
    media,
    store: new RecordingStore(new MemoryFs().provider),
  })
  expect((await session.start()).audioLevel).toBe(0.6)
  expect(session.pause().audioLevel).toBe(0)
  expect(session.resume().audioLevel).toBe(0.6)
  const stopping = session.stop()
  expect(session.status().audioLevel).toBe(0)
  await stopping
  expect(session.status().audioLevel).toBe(0)
})

it('only samples desktop inputs while recording and keeps diagnostics out of the manifest', async () => {
  const media = new FakeMedia()
  const original = media.capture.bind(media)
  const inputLevels = vi.fn(() => ({ system: 0.4, microphone: 0 }))
  const missingInputs = vi.fn((): 'microphone'[] => ['microphone'])
  const inputStatus = vi.fn((): AudioInputStatus => ({ state: 'denied', connectedOnce: false }))
  const inputSilence = vi.fn(() => ({ microphone: { ms: 2300, digital: true } }))
  media.capture = async (req) => ({
    ...(await original(req)),
    inputLevels,
    missingInputs,
    inputStatus,
    inputSilence,
  })
  const fs = new MemoryFs()
  const session = new RecordingSession(request, { media, store: new RecordingStore(fs.provider) })
  const empty = {
    inputLevels: undefined,
    missingInputs: undefined,
    microphoneState: undefined,
    inputSilence: undefined,
  }
  expect(session.status()).toMatchObject(empty)
  expect(await session.start()).toMatchObject({
    inputLevels: { system: 0.4, microphone: 0 },
    missingInputs: ['microphone'],
    microphoneState: 'denied',
    warnings: ['mic-unavailable'],
    inputSilence: { microphone: { ms: 2300, digital: true } },
  })
  const initialManifest = JSON.parse((await fs.root.read('recordings/test/manifest.json'))!)
  expect(initialManifest.microphone).toBe(false)
  expect(session.pause()).toMatchObject(empty)
  inputLevels.mockReturnValue({ system: 1, microphone: 0.5 })
  missingInputs.mockReturnValue([])
  inputStatus.mockReturnValue({ state: 'live', connectedOnce: true })
  expect(session.resume()).toMatchObject({
    inputLevels: { system: 1, microphone: 0.5 },
    missingInputs: [],
    microphoneState: 'live',
    warnings: [],
  })
  const stopping = session.stop()
  expect(session.status()).toMatchObject(empty)
  await stopping
  expect(session.status()).toMatchObject(empty)
  const manifest = JSON.parse((await fs.root.read('recordings/test/manifest.json'))!)
  expect(manifest.microphone).toBe(true)
  for (const key of Object.keys(empty)) expect(manifest).not.toHaveProperty(key)
  for (const read of [inputLevels, missingInputs, inputSilence])
    expect(read).toHaveBeenCalledTimes(2)
})

it('uses a pre-authorized desktop tab without recapturing or replaying source audio', async () => {
  getUserMedia.mockReset().mockResolvedValueOnce(mic)
  const captured = await mixCapturedStream(request, source as unknown as MediaStream)
  expect(getUserMedia).toHaveBeenCalledOnce() // mic only; never consumes a desktop token as tabCapture
  expect(Context.current.sources).toHaveLength(2)
  expect(Context.current.sources[0]!.node.connections).not.toContain(Context.current.destination)
  captured.stop()
  expect(source.getTracks().every((t) => t.readyState === 'ended')).toBe(true)
  expect(mic.getTracks().every((t) => t.readyState === 'ended')).toBe(true)
})

it('keeps the no-source-audio protection when mixing an already authorized stream', async () => {
  source.tracks.splice(1)
  getUserMedia.mockReset()
  await expect(mixCapturedStream(request, source as unknown as MediaStream)).rejects.toMatchObject({
    name: 'SourceAudioUnavailableError',
  })
  expect(getUserMedia).not.toHaveBeenCalled()
  expect(source.getTracks().every((t) => t.readyState === 'ended')).toBe(true)
})

describe('microphone permission prompt', () => {
  const pendingMic = () => {
    let grant!: (stream: Stream) => void
    getUserMedia = vi
      .fn()
      .mockResolvedValueOnce(source)
      .mockReturnValueOnce(new Promise<Stream>((resolve) => (grant = resolve)))
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
    return (stream: Stream) => grant(stream)
  }

  it('starts without waiting for the user, then mixes the microphone once allowed', async () => {
    vi.useFakeTimers()
    try {
      const grant = pendingMic()
      const capturing = browserMediaBackend.capture(request)
      await vi.advanceTimersByTimeAsync(MIC_WAIT_MS)
      const captured = await capturing
      expect(captured.warnings).not.toContain('mic-unavailable')
      expect(captured.transcriptAudioTrack).toBeDefined()
      expect(Context.current.sources.map((s) => s.stream)).not.toContain(mic)

      grant(mic)
      await vi.advanceTimersByTimeAsync(0)
      expect(Context.current.sources.map((s) => s.stream)).toContain(mic)
      captured.stop()
      expect(mic.tracks[0]!.stop).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('releases a microphone that is allowed only after the recording stopped', async () => {
    vi.useFakeTimers()
    try {
      const grant = pendingMic()
      const capturing = browserMediaBackend.capture(request)
      await vi.advanceTimersByTimeAsync(MIC_WAIT_MS)
      ;(await capturing).stop()
      grant(mic)
      await vi.advanceTimersByTimeAsync(0)
      expect(mic.tracks[0]!.stop).toHaveBeenCalled()
      expect(Context.current.sources.map((s) => s.stream)).not.toContain(mic)
    } finally {
      vi.useRealTimers()
    }
  })
})
