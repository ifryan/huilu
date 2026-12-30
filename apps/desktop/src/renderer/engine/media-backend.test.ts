import { DEFAULT_VIDEO_QUALITY } from '@huilu/recorder'
import type * as RecorderModule from '@huilu/recorder'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDesktopMediaBackend } from './media-backend'
import { setupMedia, Stream, Track } from './media-test-helpers'

const requestFrame = vi.hoisted(() => vi.fn())

vi.mock('@huilu/recorder', async (importOriginal) => ({
  ...(await importOriginal<typeof RecorderModule>()),
  stabilizeVideoTrack: async (
    _source: unknown,
    box: { width: number; height: number },
    _timeout: number,
    fixed: boolean,
  ) => ({
    track: {},
    width: fixed ? box.width : 1280,
    height: fixed ? box.height : 720,
    hasFrame: true,
    requestFrame,
    replace: vi.fn(),
    stop: vi.fn(),
  }),
}))

async function capture(
  systemAudio: boolean,
  microphone: boolean,
  match?: RecorderModule.CaptureRequest['match'],
) {
  const { devices, system, contexts } = setupMedia()
  const original = new Track('video')
  const next = new Track('video')
  if (systemAudio) devices.getDisplayMedia.mockResolvedValueOnce(new Stream([system]))
  devices.getDisplayMedia
    .mockResolvedValueOnce(new Stream([original]))
    .mockResolvedValueOnce(new Stream([next]))
  const videoEnded = vi.fn()
  const sessionEnded = vi.fn()
  const backend = createDesktopMediaBackend(videoEnded)
  const media = await backend.capture({
    mode: 'video',
    source: 'window',
    streamId: 'window:1',
    quality: DEFAULT_VIDEO_QUALITY,
    match,
    sourceAudio: systemAudio,
    microphone: { enabled: microphone },
  })
  media.onEnded(sessionEnded)
  return { backend, media, original, next, videoEnded, sessionEnded, contexts, devices }
}

afterEach(() => {
  requestFrame.mockClear()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('desktop video source lifetime', () => {
  it('releases a pending switch on stop and discards its track after a new recording starts', async () => {
    const { devices } = setupMedia()
    const opening = Promise.withResolvers<void>()
    const delayed = Promise.withResolvers<Stream>()
    const late = new Track('video')
    const current = new Track('video')
    devices.getDisplayMedia
      .mockResolvedValueOnce(new Stream([new Track('video')]))
      .mockImplementationOnce(() => {
        opening.resolve()
        return delayed.promise
      })
      .mockResolvedValueOnce(new Stream([current]))
    const backend = createDesktopMediaBackend(vi.fn())
    const request = {
      mode: 'video',
      source: 'window',
      streamId: 'window:1',
      quality: DEFAULT_VIDEO_QUALITY,
      sourceAudio: false,
      microphone: { enabled: false },
    } as const
    const first = await backend.capture(request)
    const switching = backend.switchSource('window:2')
    await opening.promise
    first.stop()
    const second = await backend.capture({ ...request, streamId: 'window:3' })
    const ended = vi.fn()
    second.onEnded(ended)
    delayed.resolve(new Stream([late]))
    await expect(switching).rejects.toThrow('Video recording has stopped')
    expect(late.stop).toHaveBeenCalledOnce()
    expect(current.stop).not.toHaveBeenCalled()
    current.end()
    expect(ended).toHaveBeenCalledOnce()
    second.stop()
  })

  it('matches the original AAC rate and canvas and keeps both when switching', async () => {
    const match = { sampleRate: 24000, video: { width: 900, height: 500 } }
    const { media, contexts, backend } = await capture(true, true, match)
    expect(media.videoSettings).toMatchObject(match.video)
    expect(contexts[0]?.options?.sampleRate).toBe(24000)
    await backend.switchSource('screen:2')
    expect(media.videoSettings).toMatchObject(match.video)
    expect(contexts).toHaveLength(1)
    media.stop()
  })

  it('uses the original frame rate on capture and replacement even between quality presets', async () => {
    const { media, backend, devices } = await capture(false, true, {
      video: { width: 900, height: 500, fps: 23.98 },
    })
    const constraints = expect.objectContaining({
      video: expect.objectContaining({ frameRate: { max: 23.98 } }),
    })
    expect(devices.getDisplayMedia).toHaveBeenLastCalledWith(constraints)
    await backend.switchSource('screen:2')
    expect(devices.getDisplayMedia).toHaveBeenLastCalledWith(constraints)
    media.stop()
  })

  it('warms up one pair of output tracks before recording and keeps them across source changes', async () => {
    vi.useFakeTimers()
    const { media, backend, contexts } = await capture(true, true)
    expect(contexts).toHaveLength(1)
    const { audioTrack, transcriptAudioTrack, videoTrack } = media
    expect(transcriptAudioTrack).toBeDefined()
    expect(transcriptAudioTrack).not.toBe(audioTrack)
    expect(media.videoSettings).toEqual({ width: 1280, height: 720, fps: 15 })
    const ready = vi.fn()
    const waiting = media.ready!().then(ready)
    await vi.advanceTimersByTimeAsync(299)
    expect(ready).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await waiting
    expect(ready).toHaveBeenCalledOnce()
    expect(requestFrame).not.toHaveBeenCalled()
    media.requestVideoFrame!()
    expect(requestFrame).toHaveBeenCalledOnce()
    await backend.switchSource('screen:2')
    expect(media.videoTrack).toBe(videoTrack)
    expect(media.audioTrack).toBe(audioTrack)
    expect(media.transcriptAudioTrack).toBe(transcriptAudioTrack)
    expect(contexts).toHaveLength(1)
    media.stop()
    expect(contexts[0]!.close).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    [true, false],
    [false, true],
    [true, true],
  ])(
    'keeps recording and follows the replacement with system audio %s and microphone %s',
    async (system, mic) => {
      const { backend, media, original, next, videoEnded, sessionEnded } = await capture(
        system,
        mic,
      )
      expect(media.ready).toBeDefined()
      original.end()
      expect(videoEnded).toHaveBeenCalledWith(true)
      expect(sessionEnded).not.toHaveBeenCalled()
      await backend.switchSource('screen:2')
      next.end()
      expect(videoEnded).toHaveBeenCalledTimes(2)
      expect(sessionEnded).not.toHaveBeenCalled()
      media.stop()
    },
  )

  it('ends a video-only session when the active source ends', async () => {
    const { backend, media, original, next, sessionEnded, videoEnded } = await capture(false, false)
    expect(media.ready).toBeUndefined()
    expect(media.requestVideoFrame).toBeDefined()
    expect(media.audioTrack).toBeDefined()
    expect(media.transcriptAudioTrack).toBeUndefined()
    expect(media.warnings).toEqual(['no-audio'])
    await backend.switchSource('screen:2')
    original.end()
    expect(sessionEnded).not.toHaveBeenCalled()
    next.end()
    expect(sessionEnded).toHaveBeenCalledOnce()
    expect(videoEnded).toHaveBeenCalledWith(false)
    media.stop()
  })
})
