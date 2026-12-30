import {
  DEFAULT_VIDEO_QUALITY,
  MicrophoneTimeoutError,
  SourceAudioUnavailableError,
} from '@huilu/recorder'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDesktopMediaBackend } from './media-backend'
import { setupMedia, Stream, Track } from './media-test-helpers'

function setup() {
  const media = setupMedia()
  const backend = createDesktopMediaBackend(vi.fn())
  const capture = (sourceAudio = true, microphone = true) =>
    backend.capture({
      mode: 'audio',
      source: 'screen',
      streamId: '',
      quality: DEFAULT_VIDEO_QUALITY,
      sourceAudio,
      microphone: { enabled: microphone },
    })
  return { capture, ...media }
}

describe('desktop audio startup', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('records system audio without waiting for the native prompt or the microphone device', async () => {
    const { capture, system, mic, devices, access, requestPermission, contexts } = setup()
    const prompt = Promise.withResolvers<typeof access>()
    const opening = Promise.withResolvers<Stream>()
    requestPermission.mockReturnValueOnce(prompt.promise)
    devices.getUserMedia.mockReturnValueOnce(opening.promise)
    const media = await capture()
    expect(media.ready).toBeUndefined()
    expect(media.requestVideoFrame).toBeUndefined()
    expect(contexts).toHaveLength(1)
    expect(media.inputStatus?.('system')?.state).toBe('live')
    expect(media.inputStatus?.('microphone')?.state).toBe('pending')
    expect(media.transcriptAudioTrack).toBeDefined()
    expect(devices.getUserMedia).not.toHaveBeenCalled()
    prompt.resolve(access)
    await vi.advanceTimersByTimeAsync(5000)
    expect(devices.getUserMedia).toHaveBeenCalledOnce()
    expect(media.missingInputs?.()).toEqual(['microphone'])
    opening.resolve(new Stream([mic]))
    await vi.advanceTimersByTimeAsync(0)
    expect(media.missingInputs?.()).toEqual([])
    expect(contexts).toHaveLength(1)
    expect(system.stop).not.toHaveBeenCalled()
    media.stop()
    expect(contexts[0]!.close).toHaveBeenCalledOnce()
    expect(system.stop).toHaveBeenCalledOnce()
    expect(mic.stop).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('ignores a permission grant after the user stops recording', async () => {
    const { capture, devices, access, requestPermission } = setup()
    const prompt = Promise.withResolvers<typeof access>()
    requestPermission.mockReturnValueOnce(prompt.promise)
    const media = await capture()
    media.stop()
    prompt.resolve(access)
    await vi.advanceTimersByTimeAsync(0)
    expect(devices.getUserMedia).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('shares the microphone-only deadline between the native prompt and device startup', async () => {
    const { capture, mic, devices, access, requestPermission } = setup()
    const prompt = Promise.withResolvers<typeof access>()
    const opening = Promise.withResolvers<Stream>()
    requestPermission.mockReturnValueOnce(prompt.promise)
    devices.getUserMedia.mockReturnValueOnce(opening.promise)
    const failure = expect(capture(false)).rejects.toBeInstanceOf(MicrophoneTimeoutError)
    await vi.advanceTimersByTimeAsync(59_000)
    prompt.resolve(access)
    await vi.advanceTimersByTimeAsync(1000)
    await failure
    expect(devices.getUserMedia).toHaveBeenCalledOnce()
    opening.resolve(new Stream([mic]))
    await vi.advanceTimersByTimeAsync(0)
    expect(mic.stop).toHaveBeenCalledOnce()
  })

  it('releases the display capture queue when the required system input times out', async () => {
    const { capture, devices, invoke } = setup()
    const opening = Promise.withResolvers<Stream>()
    devices.getDisplayMedia.mockReturnValueOnce(opening.promise)
    const failure = expect(capture(true, false)).rejects.toBeInstanceOf(SourceAudioUnavailableError)
    await vi.advanceTimersByTimeAsync(10_000)
    await failure
    const media = await capture(true, false)
    expect(media.inputStatus?.('system')?.state).toBe('live')
    const late = new Track()
    invoke.mockClear()
    opening.resolve(new Stream([late]))
    await vi.advanceTimersByTimeAsync(0)
    expect(late.stop).toHaveBeenCalledOnce()
    expect(invoke).not.toHaveBeenCalledWith('engine.audio', true)
    media.stop()
  })

  it('reports a required microphone denial without trying to open the device', async () => {
    const { capture, access, devices } = setup()
    access.microphone = 'denied'
    await expect(capture(false)).rejects.toThrow('MicrophonePermissionError')
    expect(devices.getUserMedia).not.toHaveBeenCalled()
  })

  it('reads native permission after denial and reopens only after a new grant', async () => {
    const { capture, access, devices, requestPermission } = setup()
    access.microphone = 'denied'
    const media = await capture()
    expect(media.inputStatus?.('microphone')?.state).toBe('denied')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(requestPermission).toHaveBeenCalledOnce()
    expect(devices.getUserMedia).not.toHaveBeenCalled()
    access.microphone = 'granted'
    await vi.advanceTimersByTimeAsync(2000)
    expect(media.inputStatus?.('microphone')?.state).toBe('live')
    expect(devices.getUserMedia).toHaveBeenCalledOnce()
    media.stop()
  })

  it('waits for a device change if getUserMedia denies an already authorized microphone', async () => {
    const { capture, devices } = setup()
    devices.getUserMedia.mockRejectedValueOnce(new DOMException('denied', 'NotAllowedError'))
    const media = await capture()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(media.inputStatus?.('microphone')?.state).toBe('denied')
    expect(devices.getUserMedia).toHaveBeenCalledOnce()
    devices.dispatchEvent(new Event('devicechange'))
    await vi.advanceTimersByTimeAsync(800)
    expect(devices.getUserMedia).toHaveBeenCalledTimes(2)
    expect(media.inputStatus?.('microphone')?.state).toBe('live')
    media.stop()
  })
})
