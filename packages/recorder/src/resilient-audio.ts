import { levelFromSamples, peakFromSamples } from './audio-level'
import { PEAK_HISTORY, PEAK_INTERVAL_MS } from './browser-media'
import { SourceAudioUnavailableError } from './media'

export type AudioInputName = 'system' | 'microphone'

export interface AudioInput {
  name: AudioInputName
  required: boolean
  open(signal?: AbortSignal): Promise<MediaStream>
}

export interface AudioInputStatus {
  state: 'pending' | 'live' | 'disconnected' | 'denied'
  connectedOnce: boolean
}

export interface ResilientAudio {
  /** 固定的立体声音轨，纯画面录制时持续输出静音。 */
  track: MediaStreamTrack
  /** 只在启用了声音输入时输出单声道转写轨。 */
  transcriptAudioTrack?: MediaStreamTrack
  clockMs(): number
  audioLevel(): number
  audioPeaks(): { peaks: number[]; total: number }
  levels(): Partial<Record<AudioInputName, number>>
  missing(): AudioInputName[]
  inputStatus(name: AudioInputName): AudioInputStatus | undefined
  silence(): Partial<Record<AudioInputName, { ms: number; digital: boolean }>>
  reopen(name: AudioInputName): Promise<void>
  stop(): void
}

export const SILENT_PEAK = 0.05
const DEFAULT_RETRY_MS = [500, 1500, 4000, 10_000]
const INITIAL_TIMEOUT_MS = { optional: 3_000, microphone: 60_000, system: 10_000 }

export class MicrophoneTimeoutError extends Error {
  override name = 'MicrophoneTimeoutError'
  constructor() {
    super('Timed out waiting for the microphone')
  }
}

interface Channel extends AudioInputStatus {
  input: AudioInput
  connection?: { analyser: AnalyserNode; close(): void }
  opening?: AbortController
  initialTimer?: ReturnType<typeof setTimeout>
  retry?: ReturnType<typeof setTimeout>
  attempts: number
  samples: Float32Array<ArrayBuffer>
  silentSince: number
  digital: boolean
}

export async function openResilientAudio(
  inputs: AudioInput[],
  deps: {
    createContext?: (options: AudioContextOptions) => AudioContext
    sampleRate?: number
    retryMs?: number[]
    initialTimeoutMs?: Partial<typeof INITIAL_TIMEOUT_MS>
  } = {},
): Promise<ResilientAudio> {
  // 蓝牙通话可能把系统默认采样率降到 16 kHz。只有续录旧视频时才跟随原 AAC 配置。
  const options: AudioContextOptions = {
    latencyHint: 'interactive',
    sampleRate: deps.sampleRate ?? 48_000,
  }
  const ctx = deps.createContext?.(options) ?? new AudioContext(options)
  const retryMs = deps.retryMs ?? DEFAULT_RETRY_MS
  const timeouts = { ...INITIAL_TIMEOUT_MS, ...deps.initialTimeoutMs }
  let stopped = false
  const channels: Channel[] = inputs.map((input) => ({
    input,
    state: 'pending',
    connectedOnce: false,
    attempts: 0,
    // 48kHz 下覆盖约 85ms，包含相邻两次峰值取样之间的声音。
    samples: new Float32Array(4096),
    silentSince: performance.now(),
    digital: true,
  }))
  let bus: GainNode
  let track: MediaStreamTrack | undefined
  let transcriptAudioTrack: MediaStreamTrack | undefined
  let constant: ConstantSourceNode | undefined
  let mixAnalyser: AnalyserNode | undefined
  const mixSamples = new Float32Array(2048)
  const peaks: number[] = []
  let total = 0
  let timer: ReturnType<typeof setInterval> | undefined

  try {
    // 两条录音轨和波形共用一个音频时钟，避免把混音轨再送入另一个 AudioContext。
    bus = ctx.createGain()
    const destination = ctx.createMediaStreamDestination()
    bus.connect(destination)
    track = destination.stream.getAudioTracks()[0]
    if (!track) throw new Error('AudioContext produced no audio track')
    if (channels.length) {
      const transcript = ctx.createMediaStreamDestination()
      transcript.channelCount = 1
      transcript.channelCountMode = 'explicit'
      transcript.channelInterpretation = 'speakers'
      bus.connect(transcript)
      transcriptAudioTrack = transcript.stream.getAudioTracks()[0]
      if (!transcriptAudioTrack) throw new Error('AudioContext produced no transcript audio track')
      mixAnalyser = ctx.createAnalyser()
      mixAnalyser.fftSize = mixSamples.length
      bus.connect(mixAnalyser)
    }
    // 设备全部断开时仍要为 MediaRecorder 提供带时间戳的静音帧。
    constant = ctx.createConstantSource()
    constant.offset.value = 0
    constant.connect(bus)
    constant.start()
    await Promise.all(channels.map(openInitial))
    if (ctx.state === 'suspended') await ctx.resume()
    for (const channel of channels) channel.silentSince = performance.now()
    if (mixAnalyser) timer = setInterval(sampleAudio, PEAK_INTERVAL_MS)
    return {
      track,
      transcriptAudioTrack,
      clockMs: () => ctx.currentTime * 1000,
      audioLevel,
      audioPeaks: () => ({ peaks: [...peaks], total }),
      levels,
      missing,
      inputStatus,
      silence,
      reopen,
      stop,
    }
  } catch (error) {
    stop()
    throw error
  }

  async function openInitial(channel: Channel) {
    const { required } = channel.input
    const opening = open(channel, required)
    if (required) return opening
    // 开录等待与单次取流的时限独立。可选输入在开录后仍能接入同一个混音器。
    if (timeouts.optional === 0) return
    try {
      await Promise.race([
        opening,
        new Promise<void>((resolve) => {
          channel.initialTimer = setTimeout(resolve, timeouts.optional)
        }),
      ])
    } finally {
      clearTimeout(channel.initialTimer)
    }
  }

  async function open(channel: Channel, required = false) {
    clearTimeout(channel.retry)
    // 设备变化时立即发起新请求。旧的 getUserMedia 可能完全不响应取消。
    channel.opening?.abort()
    const attempt = new AbortController()
    channel.opening = attempt
    const { name } = channel.input
    const { signal } = attempt
    if (channel.state === 'denied') channel.state = 'pending'
    const timeout = setTimeout(() => {
      attempt.abort(
        name === 'system' ? new SourceAudioUnavailableError() : new MicrophoneTimeoutError(),
      )
    }, timeouts[name])
    const aborted = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
    try {
      await Promise.race([connect(channel, signal), aborted])
    } catch (error) {
      if (stopped || channel.opening !== attempt) return
      if (!channel.connection) {
        channel.state =
          name === 'microphone' && error instanceof Error && error.name === 'NotAllowedError'
            ? 'denied'
            : 'disconnected'
      }
      if (!required) return
      if (name === 'system') throw new SourceAudioUnavailableError()
      throw error
    } finally {
      clearTimeout(timeout)
      if (channel.opening === attempt) {
        channel.opening = undefined
        if (!required && channel.state === 'disconnected') retry(channel)
      }
    }
  }

  async function connect(channel: Channel, signal: AbortSignal) {
    const stream = await channel.input.open(signal)
    const release = () => stream.getTracks().forEach((t) => t.stop())
    if (signal.aborted) return release()
    try {
      const tracks = stream.getAudioTracks()
      const live = tracks.find((t) => t.readyState === 'live')
      if (!live) throw new Error('The input provided no live audio track')
      const source = ctx.createMediaStreamSource(
        tracks.length === 1 ? stream : new MediaStream([live]),
      )
      const analyser = ctx.createAnalyser()
      analyser.fftSize = channel.samples.length
      source.connect(analyser)
      source.connect(bus)

      // 新设备已经接入，才释放旧设备。设备切换失败时原有录音不受影响。
      channel.connection?.close()
      channel.attempts = 0
      channel.state = 'live'
      channel.connectedOnce = true
      channel.silentSince = performance.now()
      channel.digital = true
      channel.connection = {
        analyser,
        close() {
          live.removeEventListener('ended', ended)
          source.disconnect()
          release()
        },
      }
      function ended() {
        channel.connection?.close()
        channel.connection = undefined
        channel.state = 'disconnected'
        retry(channel)
      }
      live.addEventListener('ended', ended, { once: true })
    } catch (error) {
      release()
      throw error
    }
  }

  function retry(channel: Channel) {
    if (stopped || channel.opening) return
    const delay = retryMs[Math.min(channel.attempts++, retryMs.length - 1)] ?? 10_000
    channel.retry = setTimeout(() => void open(channel), delay)
  }

  async function reopen(name: AudioInputName) {
    const channel = channels.find((c) => c.input.name === name)
    if (channel && !stopped) await open(channel)
  }

  function missing() {
    return channels.filter((c) => !c.connection).map((c) => c.input.name)
  }

  function inputStatus(name: AudioInputName) {
    const channel = channels.find((c) => c.input.name === name)
    if (channel) return { state: channel.state, connectedOnce: channel.connectedOnce }
  }

  function audioLevel() {
    if (!mixAnalyser || ctx.state !== 'running') return 0
    mixAnalyser.getFloatTimeDomainData(mixSamples)
    return levelFromSamples(mixSamples)
  }

  function sampleAudio() {
    const now = performance.now()
    for (const channel of channels) measureSilence(channel, now)
    if (!mixAnalyser || ctx.state !== 'running') return
    mixAnalyser.getFloatTimeDomainData(mixSamples)
    peaks.push(peakFromSamples(mixSamples))
    total++
    if (peaks.length > PEAK_HISTORY) peaks.shift()
  }

  function read(channel: Channel) {
    if (!channel.connection || ctx.state !== 'running') return
    channel.connection.analyser.getFloatTimeDomainData(channel.samples)
    return channel.samples
  }

  function levels() {
    const result: ReturnType<ResilientAudio['levels']> = {}
    for (const channel of channels) {
      const samples = read(channel)
      result[channel.input.name] = samples ? levelFromSamples(samples) : 0
    }
    return result
  }

  function measureSilence(channel: Channel, now: number) {
    const samples = read(channel)
    if (samples && peakFromSamples(samples) > SILENT_PEAK) {
      channel.silentSince = now
      channel.digital = true
      return { ms: 0, digital: false }
    }
    // 低于 -60dB 的底噪在电平表上也为 0，只有原始样本能识别绝对静音。
    if (samples && channel.digital) channel.digital = samples.every((value) => value === 0)
    return { ms: now - channel.silentSince, digital: channel.digital }
  }

  function silence() {
    const result: ReturnType<ResilientAudio['silence']> = {}
    const now = performance.now()
    for (const channel of channels) result[channel.input.name] = measureSilence(channel, now)
    return result
  }

  function stop() {
    if (stopped) return
    stopped = true
    clearInterval(timer)
    for (const channel of channels) {
      channel.opening?.abort()
      clearTimeout(channel.initialTimer)
      clearTimeout(channel.retry)
      channel.connection?.close()
      channel.connection = undefined
      channel.state = 'disconnected'
    }
    constant?.stop()
    track?.stop()
    transcriptAudioTrack?.stop()
    void ctx.close().catch((error: unknown) => console.warn('[huilu] audio cleanup failed', error))
  }
}
