import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MicrophoneTimeoutError,
  openResilientAudio,
  SourceAudioUnavailableError,
  type AudioInput,
  type AudioInputName,
} from './index'

class Track extends EventTarget {
  readyState = 'live'
  constructor(readonly kind = 'audio') {
    super()
  }
  stop = vi.fn(() => {
    this.readyState = 'ended'
  })
  end() {
    this.readyState = 'ended'
    this.dispatchEvent(new Event('ended'))
  }
}

class Stream {
  constructor(readonly tracks: Track[]) {}
  getTracks = () => this.tracks
  getAudioTracks = () => this.tracks.filter((t) => t.kind === 'audio')
}

function stream(...tracks: Track[]) {
  return new Stream(tracks) as unknown as MediaStream
}

function input(name: AudioInputName, required = name === 'system') {
  return { name, required, open: vi.fn<AudioInput['open']>() }
}

function pendingStream() {
  let grant!: (value: MediaStream) => void
  const promise = new Promise<MediaStream>((resolve) => {
    grant = resolve
  })
  return { promise, grant }
}

class Analyser {
  sample = 0
  fftSize = 2048
  getFloatTimeDomainData = (samples: Float32Array) => samples.fill(this.sample)
}

class Context {
  state = 'running'
  currentTime = 0
  output = new Track()
  transcriptOutput = new Track()
  destination = { stream: stream(this.output), channelCount: 2 }
  transcript = { stream: stream(this.transcriptOutput), channelCount: 2 }
  bus = { connect: vi.fn() }
  mix = new Analyser()
  constant = { offset: { value: 1 }, connect: vi.fn(), start: vi.fn(), stop: vi.fn() }
  sources: {
    stream: MediaStream
    connect: ReturnType<typeof vi.fn>
    disconnect: ReturnType<typeof vi.fn>
  }[] = []
  analysers: Analyser[] = []
  createGain = () => this.bus
  createMediaStreamDestination = vi.fn(() => this.transcript).mockReturnValueOnce(this.destination)
  createConstantSource = () => this.constant
  createMediaStreamSource = (stream: MediaStream) => {
    const node = { stream, connect: vi.fn(), disconnect: vi.fn() }
    this.sources.push(node)
    return node
  }
  createAnalyser = vi
    .fn(() => {
      const analyser = new Analyser()
      this.analysers.push(analyser)
      return analyser
    })
    .mockReturnValueOnce(this.mix)
  resume = vi.fn(async () => {
    this.state = 'running'
  })
  close = vi.fn(async () => {
    this.state = 'closed'
  })
}

describe('openResilientAudio', () => {
  let context: Context
  const open = (
    inputs: AudioInput[],
    retryMs?: number[],
    initialTimeoutMs?: { optional?: number; microphone?: number; system?: number },
  ) =>
    openResilientAudio(inputs, {
      createContext: () => context as unknown as AudioContext,
      retryMs,
      initialTimeoutMs,
    })

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('MediaStream', Stream)
    context = new Context()
  })

  it.each([
    [undefined, 48_000],
    [24_000, 24_000],
  ] as const)('sets the mixing rate for %s', async (sampleRate, expected) => {
    const createContext = vi.fn(() => context as unknown as AudioContext)
    const audio = await openResilientAudio([], { sampleRate, createContext })
    expect(createContext).toHaveBeenCalledWith({ latencyHint: 'interactive', sampleRate: expected })
    audio.stop()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('keeps the destination alive with a silent source even without inputs', async () => {
    context.state = 'suspended'
    const audio = await open([])
    expect(context.resume).toHaveBeenCalledOnce()
    expect(context.constant.offset.value).toBe(0)
    expect(context.constant.start).toHaveBeenCalledOnce()
    expect(context.constant.connect).toHaveBeenCalledWith(context.bus)
    expect(context.bus.connect).toHaveBeenCalledWith(context.destination)
    expect(context.createMediaStreamDestination).toHaveBeenCalledOnce()
    expect(audio.track).toBe(context.output)
    expect(audio.transcriptAudioTrack).toBeUndefined()
    expect(audio.audioLevel()).toBe(0)
    expect(audio.audioPeaks()).toEqual({ peaks: [], total: 0 })
    expect(vi.getTimerCount()).toBe(0)
    expect(audio.levels()).toEqual({})
    expect(audio.silence()).toEqual({})
    expect(audio.missing()).toEqual([])
    audio.stop()
    audio.stop()
    expect(context.output.stop).toHaveBeenCalledOnce()
    expect(context.constant.stop).toHaveBeenCalledOnce()
    expect(context.close).toHaveBeenCalledOnce()
  })

  it('routes both inputs to one stereo mix, an explicit mono downmix and a shared meter', async () => {
    const system = input('system')
    const microphone = input('microphone')
    system.open.mockResolvedValue(stream(new Track()))
    microphone.open.mockResolvedValue(stream(new Track()))
    const audio = await open([system, microphone])
    expect(audio.track).toBe(context.output)
    expect(audio.transcriptAudioTrack).toBe(context.transcriptOutput)
    expect(context.destination.channelCount).toBe(2)
    expect(context.transcript).toMatchObject({
      channelCount: 1,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
    })
    for (const source of context.sources) expect(source.connect).toHaveBeenCalledWith(context.bus)
    for (const node of [context.destination, context.transcript, context.mix])
      expect(context.bus.connect).toHaveBeenCalledWith(node)
    context.currentTime = 0.875
    expect(audio.clockMs()).toBe(875)
    context.currentTime = 1.25
    expect(audio.clockMs()).toBe(1250)
    context.mix.sample = 1
    expect(audio.audioLevel()).toBe(1)
    expect(audio.levels()).toEqual({ system: 0, microphone: 0 })
    await vi.advanceTimersByTimeAsync(50)
    const first = audio.audioPeaks()
    expect(first).toEqual({ peaks: [1], total: 1 })
    context.mix.sample = 0
    await vi.advanceTimersByTimeAsync(3000)
    expect(audio.audioPeaks()).toEqual({ peaks: Array(60).fill(0), total: 61 })
    expect(first.peaks).toEqual([1])
    audio.stop()
    expect(context.output.stop).toHaveBeenCalledOnce()
    expect(context.transcriptOutput.stop).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rejects unavailable required system audio and releases all tracks opened so far', async () => {
    const microphone = input('microphone')
    const system = input('system')
    const mic = new Track()
    const dead = new Track()
    const video = new Track('video')
    dead.end()
    microphone.open.mockResolvedValue(stream(mic))
    system.open.mockResolvedValue(stream(video, dead))
    await expect(open([microphone, system])).rejects.toBeInstanceOf(SourceAudioUnavailableError)
    for (const track of [mic, dead, video, context.output, context.transcriptOutput])
      expect(track.stop).toHaveBeenCalledOnce()
    expect(context.sources[0]!.disconnect).toHaveBeenCalledOnce()
    expect(context.close).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('starts after three seconds and mixes a late optional microphone into the same output', async () => {
    const microphone = input('microphone')
    const system = input('system')
    const pending = pendingStream()
    microphone.open.mockReturnValue(pending.promise)
    system.open.mockResolvedValue(stream(new Track()))
    const ready = vi.fn()
    const opening = open([microphone, system])
    void opening.then(ready)
    expect(system.open).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(2999)
    expect(ready).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    const audio = await opening
    expect(audio.inputStatus('microphone')).toEqual({ state: 'pending', connectedOnce: false })
    expect(audio.missing()).toEqual(['microphone'])
    context.analysers[0]!.sample = 1
    expect(audio.levels()).toEqual({ system: 1, microphone: 0 })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(microphone.open).toHaveBeenCalledOnce()
    const mic = new Track()
    pending.grant(stream(mic))
    await vi.advanceTimersByTimeAsync(0)
    expect(audio.track).toBe(context.output)
    expect(audio.missing()).toEqual([])
    expect(audio.inputStatus('microphone')).toEqual({ state: 'live', connectedOnce: true })
    expect(audio.silence().microphone?.ms).toBe(0)
    expect(context.sources[1]!.connect).toHaveBeenCalledWith(context.bus)
    context.analysers[1]!.sample = 1
    expect(audio.levels()).toEqual({ system: 1, microphone: 1 })
    audio.stop()
    expect(mic.stop).toHaveBeenCalledOnce()
  })

  it('can start immediately and releases a first microphone stream that arrives after stop', async () => {
    const system = input('system')
    const microphone = input('microphone')
    const pending = pendingStream()
    system.open.mockResolvedValue(stream(new Track()))
    microphone.open.mockReturnValue(pending.promise)
    const audio = await open([system, microphone], undefined, { optional: 0 })
    expect(audio.missing()).toEqual(['microphone'])
    audio.stop()
    const late = new Track()
    const video = new Track('video')
    pending.grant(stream(late, video))
    await vi.advanceTimersByTimeAsync(0)
    expect(late.stop).toHaveBeenCalledOnce()
    expect(video.stop).toHaveBeenCalledOnce()
    expect(context.sources).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    { name: 'microphone', ms: 60_000, error: MicrophoneTimeoutError },
    { name: 'system', ms: 10_000, error: SourceAudioUnavailableError },
  ] as const)(
    'limits the initial required $name request to $ms ms and disposes of a late stream',
    async ({ name, ms, error }) => {
      const required = input(name, true)
      const pending = pendingStream()
      required.open.mockReturnValue(pending.promise)
      const failure = expect(open([required])).rejects.toBeInstanceOf(error)
      await vi.advanceTimersByTimeAsync(ms - 1)
      expect(context.close).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await failure
      expect(context.close).toHaveBeenCalledOnce()
      expect(context.output.stop).toHaveBeenCalledOnce()
      expect(required.open.mock.calls[0]![0]?.aborted).toBe(true)
      const late = new Track()
      pending.grant(stream(late))
      await vi.advanceTimersByTimeAsync(0)
      expect(late.stop).toHaveBeenCalledOnce()
      expect(context.sources).toHaveLength(0)
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  it('honors injected timeouts and cancels the other pending input on a required timeout', async () => {
    const system = input('system')
    const microphone = input('microphone')
    system.open.mockReturnValue(pendingStream().promise)
    microphone.open.mockReturnValue(pendingStream().promise)
    const failure = expect(
      open([system, microphone], undefined, { system: 50, optional: 100 }),
    ).rejects.toBeInstanceOf(SourceAudioUnavailableError)
    await vi.advanceTimersByTimeAsync(50)
    await failure
    expect(microphone.open.mock.calls[0]![0]?.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stops retrying on NotAllowedError until explicitly reopened, including after a disconnect', async () => {
    const microphone = input('microphone')
    const denied = new DOMException('denied', 'NotAllowedError')
    const mic = new Track()
    microphone.open.mockRejectedValue(denied)
    const audio = await open([microphone], [10])
    expect(audio.inputStatus('microphone')).toEqual({ state: 'denied', connectedOnce: false })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(microphone.open).toHaveBeenCalledOnce()
    microphone.open.mockResolvedValueOnce(stream(mic))
    await audio.reopen('microphone')
    expect(audio.inputStatus('microphone')).toEqual({ state: 'live', connectedOnce: true })
    mic.end()
    await vi.advanceTimersByTimeAsync(10)
    expect(audio.inputStatus('microphone')).toEqual({ state: 'denied', connectedOnce: true })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(microphone.open).toHaveBeenCalledTimes(3)
    audio.stop()
  })

  it('maps system permission errors but preserves a required microphone error', async () => {
    const denied = new DOMException('denied', 'NotAllowedError')
    const system = input('system')
    system.open.mockRejectedValue(denied)
    await expect(open([system])).rejects.toBeInstanceOf(SourceAudioUnavailableError)
    context = new Context()
    const microphone = input('microphone', true)
    microphone.open.mockRejectedValue(denied)
    await expect(open([microphone])).rejects.toBe(denied)
    expect(context.close).toHaveBeenCalledOnce()
  })

  it('reports a missing optional input, then connects only its live audio track', async () => {
    const microphone = input('microphone')
    const video = new Track('video')
    const dead = new Track()
    const live = new Track()
    dead.end()
    microphone.open.mockResolvedValueOnce(stream(video)).mockResolvedValueOnce(stream(dead, live))
    const audio = await open([microphone], [100])
    expect(video.stop).toHaveBeenCalledOnce()
    expect(audio.missing()).toEqual(['microphone'])
    expect(audio.levels()).toEqual({ microphone: 0 })
    await vi.advanceTimersByTimeAsync(100)
    expect(audio.missing()).toEqual([])
    expect(context.sources[0]!.stream.getTracks()).toEqual([live])
    expect(context.sources[0]!.connect).toHaveBeenCalledWith(context.bus)
    expect(context.sources[0]!.connect).toHaveBeenCalledWith(context.analysers[0])
    expect(audio.track).toBe(context.output)
    audio.stop()
    expect(live.stop).toHaveBeenCalledOnce()
    expect(dead.stop).toHaveBeenCalledOnce()
  })

  it('measures each input, distinguishes noise from absolute zero and catches sound between polls', async () => {
    const system = input('system')
    const microphone = input('microphone')
    system.open.mockResolvedValue(stream(new Track()))
    microphone.open.mockResolvedValue(stream(new Track()))
    const audio = await open([system, microphone])
    const speaker = context.analysers[0]!
    const mic = context.analysers[1]!
    speaker.sample = 1
    mic.sample = 10 ** (-30 / 20)
    expect(audio.levels().system).toBe(1)
    expect(audio.levels().microphone).toBeCloseTo(0.5)
    expect(audio.silence().microphone).toEqual({ ms: 0, digital: false })

    speaker.sample = 0
    mic.sample = 0.00001
    await vi.advanceTimersByTimeAsync(200)
    expect(audio.levels()).toEqual({ system: 0, microphone: 0 })
    expect(audio.silence()).toEqual({
      system: { ms: 200, digital: true },
      microphone: { ms: 200, digital: false },
    })
    mic.sample = 0.2
    await vi.advanceTimersByTimeAsync(50)
    mic.sample = 0
    await vi.advanceTimersByTimeAsync(150)
    expect(audio.silence()).toEqual({
      system: { ms: 400, digital: true },
      microphone: { ms: 150, digital: true },
    })
    audio.stop()
  })

  it('retries only the ended input, caps the delay and restarts backoff after recovery', async () => {
    const system = input('system')
    const microphone = input('microphone')
    const first = new Track()
    const second = new Track()
    system.open.mockResolvedValueOnce(stream(first)).mockRejectedValue(new Error('disconnected'))
    microphone.open.mockResolvedValue(stream(new Track()))
    const audio = await open([system, microphone])
    context.analysers[0]!.sample = 1
    expect(audio.levels().system).toBe(1)
    first.end()
    expect(audio.missing()).toEqual(['system'])
    expect(audio.levels().system).toBe(0)
    for (const delay of [500, 1500, 4000, 10_000]) {
      const attempts = system.open.mock.calls.length
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(system.open).toHaveBeenCalledTimes(attempts)
      await vi.advanceTimersByTimeAsync(1)
      expect(system.open).toHaveBeenCalledTimes(attempts + 1)
    }
    system.open.mockResolvedValueOnce(stream(second))
    await vi.advanceTimersByTimeAsync(9999)
    expect(audio.missing()).toEqual(['system'])
    await vi.advanceTimersByTimeAsync(1)
    expect(audio.missing()).toEqual([])
    expect(context.output.readyState).toBe('live')
    second.end()
    await vi.advanceTimersByTimeAsync(500)
    expect(system.open).toHaveBeenCalledTimes(7)
    expect(microphone.open).toHaveBeenCalledOnce()
    audio.stop()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(system.open).toHaveBeenCalledTimes(7)
  })

  it('keeps the current device on reopen failure and connects a replacement before releasing it', async () => {
    const microphone = input('microphone')
    const old = new Track()
    const next = new Track()
    microphone.open
      .mockResolvedValueOnce(stream(old))
      .mockRejectedValueOnce(new Error('busy'))
      .mockResolvedValueOnce(stream(next))
    const audio = await open([microphone])
    await audio.reopen('system')
    expect(microphone.open).toHaveBeenCalledOnce()
    await audio.reopen('microphone')
    expect(old.stop).not.toHaveBeenCalled()
    expect(context.sources[0]!.disconnect).not.toHaveBeenCalled()
    expect(audio.missing()).toEqual([])
    await audio.reopen('microphone')
    expect(context.sources[1]!.connect).toHaveBeenCalledBefore(old.stop)
    expect(context.sources[0]!.disconnect).toHaveBeenCalledOnce()
    expect(old.stop).toHaveBeenCalledOnce()
    old.end()
    await vi.advanceTimersByTimeAsync(1000)
    expect(microphone.open).toHaveBeenCalledTimes(3)
    expect(next.readyState).toBe('live')
    audio.stop()
    expect(next.stop).toHaveBeenCalledOnce()
  })

  it('lets an optional input start late but retries if its own device deadline expires', async () => {
    const microphone = input('microphone')
    const pending = pendingStream()
    const replacement = new Track()
    microphone.open.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(stream(replacement))
    const opening = open([microphone], [10], { optional: 5, microphone: 50 })
    await vi.advanceTimersByTimeAsync(5)
    const audio = await opening
    expect(audio.inputStatus('microphone')?.state).toBe('pending')
    await vi.advanceTimersByTimeAsync(45)
    expect(microphone.open.mock.calls[0]![0]?.aborted).toBe(true)
    expect(audio.inputStatus('microphone')?.state).toBe('disconnected')
    await vi.advanceTimersByTimeAsync(10)
    const late = new Track()
    pending.grant(stream(late))
    await vi.advanceTimersByTimeAsync(0)
    expect(late.stop).toHaveBeenCalledOnce()
    expect(replacement.stop).not.toHaveBeenCalled()
    expect(audio.inputStatus('microphone')?.state).toBe('live')
    audio.stop()
  })

  it('switches devices while the first optional microphone request is still pending', async () => {
    const microphone = input('microphone')
    const bluetooth = pendingStream()
    const builtin = new Track()
    microphone.open.mockReturnValueOnce(bluetooth.promise).mockResolvedValueOnce(stream(builtin))
    const audio = await open([microphone], [10], { optional: 0 })
    const oldSignal = microphone.open.mock.calls[0]![0]!
    await audio.reopen('microphone')
    expect(oldSignal.aborted).toBe(true)
    expect(microphone.open.mock.calls[1]![0]?.aborted).toBe(false)
    const late = new Track()
    bluetooth.grant(stream(late))
    await vi.advanceTimersByTimeAsync(100)
    expect(late.stop).toHaveBeenCalledOnce()
    expect(builtin.stop).not.toHaveBeenCalled()
    expect(context.sources.map((source) => source.stream.getAudioTracks())).toEqual([[builtin]])
    expect(audio.inputStatus('microphone')).toEqual({ state: 'live', connectedOnce: true })
    audio.stop()
  })

  it('times out each reconnect independently and releases streams arriving after the retry', async () => {
    const microphone = input('microphone')
    const old = new Track()
    const replacement = new Track()
    const bluetooth = pendingStream()
    const retry = pendingStream()
    microphone.open
      .mockResolvedValueOnce(stream(old))
      .mockReturnValueOnce(bluetooth.promise)
      .mockReturnValueOnce(retry.promise)
      .mockResolvedValueOnce(stream(replacement))
    const audio = await open([microphone], [10], { microphone: 50 })
    const reopening = audio.reopen('microphone')
    old.end()
    await vi.advanceTimersByTimeAsync(50)
    await reopening
    expect(microphone.open.mock.calls[1]![0]?.aborted).toBe(true)
    expect(audio.missing()).toEqual(['microphone'])
    await vi.advanceTimersByTimeAsync(10)
    expect(microphone.open.mock.calls[2]![0]?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(60)
    expect(microphone.open.mock.calls[2]![0]?.aborted).toBe(true)
    expect(audio.missing()).toEqual([])
    const late = [new Track(), new Track()]
    bluetooth.grant(stream(late[0]!))
    retry.grant(stream(late[1]!))
    await vi.advanceTimersByTimeAsync(100)
    for (const track of late) expect(track.stop).toHaveBeenCalledOnce()
    expect(context.sources).toHaveLength(2)
    expect(replacement.stop).not.toHaveBeenCalled()
    expect(microphone.open).toHaveBeenCalledTimes(4)
    audio.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('settles a superseded reopen immediately and ignores its late permission error', async () => {
    const microphone = input('microphone')
    const current = new Track()
    const replacement = new Track()
    let reject!: (error: Error) => void
    const hung = new Promise<MediaStream>((_, fail) => {
      reject = fail
    })
    microphone.open
      .mockResolvedValueOnce(stream(current))
      .mockReturnValueOnce(hung)
      .mockResolvedValueOnce(stream(replacement))
    const audio = await open([microphone])
    const pending = audio.reopen('microphone')
    await audio.reopen('microphone')
    await pending
    reject(new DOMException('denied', 'NotAllowedError'))
    await vi.advanceTimersByTimeAsync(0)
    expect(current.stop).toHaveBeenCalledOnce()
    expect(replacement.stop).not.toHaveBeenCalled()
    expect(audio.inputStatus('microphone')).toEqual({ state: 'live', connectedOnce: true })
    audio.stop()
  })

  it('cancels the pending retry when devicechange reconnects an input first', async () => {
    const microphone = input('microphone')
    const old = new Track()
    microphone.open.mockResolvedValueOnce(stream(old)).mockResolvedValueOnce(stream(new Track()))
    const audio = await open([microphone], [20])
    old.end()
    await audio.reopen('microphone')
    await vi.advanceTimersByTimeAsync(50)
    expect(microphone.open).toHaveBeenCalledTimes(2)
    expect(audio.missing()).toEqual([])
    audio.stop()
  })

  it('releases every track in an in-flight open that settles after stop', async () => {
    const system = input('system')
    const old = new Track()
    let grant!: (stream: MediaStream) => void
    system.open.mockResolvedValueOnce(stream(old)).mockReturnValueOnce(
      new Promise<MediaStream>((resolve) => {
        grant = resolve
      }),
    )
    const audio = await open([system], [100])
    const pending = audio.reopen('system')
    old.end()
    await vi.advanceTimersByTimeAsync(100)
    expect(system.open).toHaveBeenCalledTimes(2)
    audio.stop()
    const late = new Track()
    const video = new Track('video')
    grant(stream(late, video))
    await pending
    expect(late.stop).toHaveBeenCalledOnce()
    expect(video.stop).toHaveBeenCalledOnce()
    expect(context.sources).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})
