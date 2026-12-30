import {
  BlobSource,
  type EncodedPacket,
  EncodedPacketSink,
  Input,
  MP4,
  WEBM,
  type StreamTargetChunk,
} from 'mediabunny'
import { describe, expect, it, vi } from 'vitest'
import { inspectMedia, joinMedia, MediaMismatchError, sliceAudio } from './join-mediabunny'
import { makeTestMedia as sample } from './test-media'

async function packets(blob: Blob, video = false) {
  const input = new Input({ formats: [MP4, WEBM], source: new BlobSource(blob) })
  try {
    const track = video ? await input.getPrimaryVideoTrack() : await input.getPrimaryAudioTrack()
    const sink = new EncodedPacketSink(track!)
    const result: EncodedPacket[] = []
    for await (const p of sink.packets()) result.push(p)
    return result
  } finally {
    input.dispose()
  }
}

async function join(...parts: Blob[]) {
  const buffer = new Uint8Array(128 * 1024)
  let length = 0
  const writable = new WritableStream<StreamTargetChunk>({
    write({ position, data }) {
      buffer.set(data, position)
      length = Math.max(length, position + data.length)
    },
  })
  const progress = vi.fn()
  const result = await joinMedia(parts, writable, { onProgress: progress })
  expect(progress).toHaveBeenLastCalledWith(1)
  return { ...result, blob: new Blob([buffer.slice(0, length)]) }
}

describe('encoded packet joins', () => {
  it.each([true, false])(
    'joins three recordings without losing a packet (video=%s)',
    async (video) => {
      const part = await sample({ video })
      const info = await inspectMedia(part)
      expect(info.durationSeconds).toBeCloseTo(0.18)
      expect(info.audio.sampleRate).toBe(48_000)
      if (video) expect(info.video).toMatchObject({ codec: 'avc', width: 640, height: 360 })
      else expect((await packets(part)).at(-1)?.duration).toBe(0)
      const result = await join(part, part, part)
      expect(result.starts.map((s) => Math.round(s * 1000))).toEqual([0, 180, 360])
      expect(result.durationSeconds).toBeCloseTo(0.54)
      expect((await inspectMedia(result.blob)).durationSeconds).toBeCloseTo(0.54)
      for (const picture of video ? [true, false] : [false]) {
        const all = await packets(result.blob, picture)
        expect(all.map((p) => Math.round(p.timestamp * 1000))).toEqual([
          0, 60, 120, 180, 240, 300, 360, 420, 480,
        ])
      }
      const twice = await join((await join(part, part)).blob, part)
      expect(twice.durationSeconds).toBeCloseTo(0.54)
    },
  )

  it('drops only video packets at or beyond each audio seam and keeps the final tail', async () => {
    const first = await sample({ video: true, audioPackets: 3, videoFrames: 7 })
    const middle = await sample({ video: true, audioPackets: 4, videoFrames: 6 })
    const last = await sample({ video: true, audioPackets: 2, videoFrames: 5 })
    const firstFrames = await packets(first, true)
    const middleFrames = await packets(middle, true)
    const lastFrames = await packets(last, true)
    const seam = (await inspectMedia(first)).durationSeconds
    expect(firstFrames[3]!.timestamp).toBeCloseTo(seam, 6)
    expect(firstFrames[3]!.type).toBe('key')
    expect(firstFrames.at(-1)!.timestamp).toBeGreaterThan(seam)

    const result = await join(first, middle, last)
    const frames = await packets(result.blob, true)
    expect(result.starts.map((s) => Math.round(s * 1000))).toEqual([0, 180, 420])
    expect(frames[3]!.timestamp).toBeCloseTo(seam, 6)
    expect(frames.map((p) => Math.round(p.timestamp * 1000))).toEqual([
      0, 60, 120, 180, 240, 300, 360, 420, 480, 540, 600, 660,
    ])
    const kept = [...firstFrames.slice(0, 3), ...middleFrames.slice(0, 4), ...lastFrames]
    expect(frames.map((p) => [...p.data])).toEqual(kept.map((p) => [...p.data]))
    expect((await packets(result.blob)).map((p) => Math.round(p.timestamp * 1000))).toEqual([
      0, 60, 120, 180, 240, 300, 360, 420, 480,
    ])
    const info = await inspectMedia(result.blob)
    expect(info.durationSeconds).toBeCloseTo(0.54, 6)
    expect(info.video?.lastFrameSeconds).toBeCloseTo(0.66, 6)
  })

  it('accepts OpusHead input rate changes but rejects channel changes', async () => {
    const first = await sample()
    expect((await join(first, await sample({ rate: 16_000 }))).durationSeconds).toBeCloseTo(0.36)
    await expect(join(first, await sample({ channels: 2 }))).rejects.toBeInstanceOf(
      MediaMismatchError,
    )
  })

  it.each([{ width: 320 }, { pps: 129 }, { rate: 24_000 }, { video: false }])(
    'checks all configs before writing anything for %j',
    async (changes) => {
      const first = await sample({ video: true })
      const other = await sample({ video: true, ...changes })
      const write = vi.fn()
      await expect(
        joinMedia([first, first, other], new WritableStream<StreamTargetChunk>({ write })),
      ).rejects.toBeInstanceOf(MediaMismatchError)
      expect(write).not.toHaveBeenCalled()
    },
  )

  it.each([true, false])(
    'cuts on a real packet boundary, copying only sound (video=%s)',
    async (video) => {
      const part = await sample({ video })
      const cut = await sliceAudio(part, 0.07)
      expect(cut.startSeconds).toBeCloseTo(0.06)
      const clipped = await packets(cut.blob)
      expect(clipped.map((p) => Math.round(p.timestamp * 1000))).toEqual([0, 60])
      expect(clipped.map((p) => [...p.data])).toEqual(
        (await packets(part)).slice(1).map((p) => [...p.data]),
      )
      expect((await inspectMedia(cut.blob)).video).toBeUndefined()
    },
  )

  it('respects cancellation before opening the output', async () => {
    const abort = new AbortController()
    abort.abort()
    const write = vi.fn()
    await expect(
      joinMedia([await sample()], new WritableStream<StreamTargetChunk>({ write }), {
        signal: abort.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(write).not.toHaveBeenCalled()
  })
})
