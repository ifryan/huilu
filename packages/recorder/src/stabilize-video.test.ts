import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fitInside, stabilizeVideoTrack } from './index'

describe('fitInside', () => {
  it('centers the whole image without stretching or cropping it', () => {
    expect(fitInside(1920, 1080, 1280, 720)).toEqual({ x: 0, y: 0, width: 1280, height: 720 })
    expect(fitInside(1080, 1920, 1280, 720)).toEqual({ x: 437.5, y: 0, width: 405, height: 720 })
    expect(fitInside(2000, 500, 1280, 720)).toEqual({ x: 0, y: 200, width: 1280, height: 320 })
    expect(fitInside(200, 200, 1280, 720)).toEqual({ x: 280, y: 0, width: 720, height: 720 })
  })
})

class InputFrame {
  close = vi.fn()
  constructor(
    readonly timestamp: number,
    readonly displayWidth: number,
    readonly displayHeight: number,
  ) {}
}

class Source {
  stop = vi.fn()
  cancel = vi.fn()
  controller!: ReadableStreamDefaultController<InputFrame>
  readable = new ReadableStream<InputFrame>({
    start: (controller) => {
      this.controller = controller
    },
    cancel: () => this.cancel(),
  })
  track = this as unknown as MediaStreamTrack

  send(timestamp: number, width = 1920, height = 1080) {
    const frame = new InputFrame(timestamp, width, height)
    this.controller.enqueue(frame)
    return frame
  }
}

class Canvas {
  image?: InputFrame
  fillStyle = ''
  fillRect = vi.fn(() => {
    this.image = undefined
  })
  drawImage = vi.fn((frame: InputFrame) => {
    this.image = frame
  })
  getContext = () => this
  constructor(
    readonly width: number,
    readonly height: number,
  ) {}
}

class OutputFrame {
  readonly image?: InputFrame
  readonly timestamp: number
  close = vi.fn()

  constructor(
    readonly canvas: Canvas,
    init: VideoFrameInit,
  ) {
    this.image = canvas.image
    this.timestamp = init.timestamp!
  }
}

class Generator {
  frames: OutputFrame[] = []
  stop = vi.fn()
  close = vi.fn()
  fail = false
  writable = new WritableStream<OutputFrame>({
    write: (frame) => {
      this.frames.push(frame)
      if (this.fail) throw new Error('Generator unavailable')
    },
    close: () => this.close(),
  })
}

describe('stabilizeVideoTrack', () => {
  const box = { width: 1280, height: 720 }
  let source: Source

  beforeEach(() => {
    vi.useFakeTimers()
    source = new Source()
    vi.stubGlobal('OffscreenCanvas', Canvas)
    vi.stubGlobal('VideoFrame', OutputFrame)
    vi.stubGlobal('MediaStreamTrackGenerator', Generator)
    vi.stubGlobal(
      'MediaStreamTrackProcessor',
      class {
        readable: ReadableStream<InputFrame>
        constructor({ track }: { track: Source }) {
          this.readable = track.readable
        }
      },
    )
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('uses the exact previous canvas even before the first frame arrives', async () => {
    const stable = await stabilizeVideoTrack(source.track, box, undefined, true)
    expect(stable.hasFrame).toBe(false)
    const first = source.send(1, 800, 800)
    await vi.advanceTimersByTimeAsync(0)
    const frame = (stable.track as unknown as Generator).frames[0]!
    expect([stable.width, stable.height]).toEqual([1280, 720])
    expect(frame.canvas.drawImage).toHaveBeenCalledWith(first, 280, 0, 720, 720)
    stable.stop()
  })

  it('locks even canvas dimensions to the first frame and repaints the black bars on resize', async () => {
    const first = source.send(500, 1025, 720)
    const stable = await stabilizeVideoTrack(source.track, box)
    const output = stable.track as unknown as Generator
    expect([stable.width, stable.height]).toEqual([1024, 720])
    const resized = source.send(510, 500, 500)
    await vi.advanceTimersByTimeAsync(0)

    expect(output.frames).toHaveLength(2)
    const canvas = output.frames[0]!.canvas
    expect(output.frames[1]!.canvas).toBe(canvas)
    expect(canvas.fillStyle).toBe('black')
    expect(canvas.fillRect).toHaveBeenLastCalledWith(0, 0, 1024, 720)
    expect(canvas.drawImage).toHaveBeenLastCalledWith(resized, 152, 0, 720, 720)
    for (const frame of [first, resized, ...output.frames])
      expect(frame.close).toHaveBeenCalledOnce()
    stable.stop()
  })

  it('repeats the current canvas immediately with increasing timestamps and restarts the heartbeat', async () => {
    const first = source.send(120_000)
    const stable = await stabilizeVideoTrack(source.track, box)
    const output = stable.track as unknown as Generator
    await vi.advanceTimersByTimeAsync(500)
    stable.requestFrame()
    stable.requestFrame()
    await vi.advanceTimersByTimeAsync(0)
    expect(output.frames.map((frame) => frame.timestamp)).toEqual([120_000, 620_000, 620_001])
    expect(output.frames.every((frame) => frame.image === first)).toBe(true)
    await vi.advanceTimersByTimeAsync(999)
    expect(output.frames).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(output.frames[3]?.timestamp).toBe(1_620_001)
    stable.stop()
    stable.requestFrame()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('advances timestamps across stale frames and keeps the final picture when the source ends', async () => {
    source.send(120_000)
    const stable = await stabilizeVideoTrack(source.track, box)
    const output = stable.track as unknown as Generator
    source.send(120_000)
    await vi.advanceTimersByTimeAsync(400)
    const last = source.send(10)
    source.controller.close()
    await vi.advanceTimersByTimeAsync(999)
    expect(output.frames.map((f) => f.timestamp)).toEqual([120_000, 120_001, 120_002])
    await vi.advanceTimersByTimeAsync(1001)
    expect(output.frames.slice(-2).map((f) => f.timestamp)).toEqual([1_120_002, 2_120_002])
    expect(output.frames.at(-1)!.image).toBe(last)
    stable.stop()
    stable.stop()
    await vi.advanceTimersByTimeAsync(2000)
    expect(output.frames).toHaveLength(5)
    expect(source.stop).toHaveBeenCalledOnce()
    expect(output.close).toHaveBeenCalledOnce()
    expect(output.stop).toHaveBeenCalledOnce()
  })

  it('falls back to the box after three seconds and still consumes the pending first frame', async () => {
    const ready = vi.fn()
    const pending = stabilizeVideoTrack(source.track, box)
    void pending.then(ready)
    await vi.advanceTimersByTimeAsync(2999)
    expect(ready).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    const stable = await pending
    expect([stable.width, stable.height]).toEqual([1280, 720])
    const output = stable.track as unknown as Generator
    await vi.advanceTimersByTimeAsync(1000)
    expect(output.frames).toHaveLength(1)
    expect(output.frames[0]!.image).toBeUndefined()
    expect(stable.hasFrame).toBe(false)
    const late = source.send(9_000_000, 800, 800)
    await vi.advanceTimersByTimeAsync(0)
    expect(output.frames[1]!.image).toBe(late)
    expect(stable.hasFrame).toBe(true)
    expect(late.close).toHaveBeenCalledOnce()
    stable.stop()
  })

  it('honors a shorter frame deadline and accepts a source timestamp of zero', async () => {
    const pending = stabilizeVideoTrack(source.track, box, 2000)
    await vi.advanceTimersByTimeAsync(2000)
    const stable = await pending
    expect(stable.hasFrame).toBe(false)
    source.send(0)
    await vi.advanceTimersByTimeAsync(0)
    expect(stable.hasFrame).toBe(true)
    stable.stop()
  })

  it('replaces an ended input after repeating its last frame without restarting the output', async () => {
    const last = source.send(100)
    source.controller.close()
    const stable = await stabilizeVideoTrack(source.track, box)
    const output = stable.track as unknown as Generator
    await vi.advanceTimersByTimeAsync(1000)
    const next = new Source()
    stable.replace(next.track)
    const replacement = next.send(10)
    await vi.advanceTimersByTimeAsync(0)
    expect(stable.track).toBe(output)
    expect(output.frames.map((frame) => frame.image)).toEqual([last, last, replacement])
    expect(output.frames[2]!.timestamp).toBeGreaterThan(output.frames[1]!.timestamp)
    expect(output.stop).not.toHaveBeenCalled()
    stable.stop()
  })

  it('drops and closes in-flight frames after replace or stop, without changing the output', async () => {
    const original = source.send(100)
    const stable = await stabilizeVideoTrack(source.track, box)
    const output = stable.track as unknown as Generator
    await vi.advanceTimersByTimeAsync(0)
    const next = new Source()
    const stale = source.send(200)
    stable.replace(next.track)
    await vi.advanceTimersByTimeAsync(1000)
    expect(source.cancel).toHaveBeenCalledOnce()
    expect(source.stop).toHaveBeenCalledOnce()
    expect(stale.close).toHaveBeenCalledOnce()
    expect(output.frames.map((f) => f.image)).toEqual([original, original])

    const replacement = next.send(1, 800, 800)
    await vi.advanceTimersByTimeAsync(0)
    expect(stable.track).toBe(output)
    expect(output.frames[2]!.image).toBe(replacement)
    expect(output.frames[2]!.timestamp).toBe(1_000_101)
    expect(output.frames[2]!.canvas.drawImage).toHaveBeenLastCalledWith(
      replacement,
      280,
      0,
      720,
      720,
    )
    const late = next.send(2)
    stable.stop()
    await vi.advanceTimersByTimeAsync(1000)
    expect(next.stop).toHaveBeenCalledOnce()
    expect(next.cancel).toHaveBeenCalledOnce()
    expect(late.close).toHaveBeenCalledOnce()
    expect(output.frames).toHaveLength(3)
  })

  it('keeps reading the old source when the replacement cannot be opened', async () => {
    source.send(10)
    const stable = await stabilizeVideoTrack(source.track, box)
    const next = new Source()
    const lock = next.readable.getReader()
    expect(() => stable.replace(next.track)).toThrow()
    expect(next.stop).toHaveBeenCalledOnce()
    expect(source.stop).not.toHaveBeenCalled()
    const frame = source.send(20)
    await vi.advanceTimersByTimeAsync(0)
    expect((stable.track as unknown as Generator).frames.at(-1)!.image).toBe(frame)
    lock.releaseLock()
    stable.stop()
  })

  it('releases the first frame and source when initialization fails', async () => {
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext = () => null
      },
    )
    const first = source.send(100)
    await expect(stabilizeVideoTrack(source.track, box)).rejects.toThrow('video canvas')
    expect(first.close).toHaveBeenCalledOnce()
    expect(source.cancel).toHaveBeenCalledOnce()
    expect(source.stop).toHaveBeenCalledOnce()
  })

  it('closes both frames and stops the heartbeat when the writer rejects', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    source.send(100)
    const stable = await stabilizeVideoTrack(source.track, box)
    const output = stable.track as unknown as Generator
    await vi.advanceTimersByTimeAsync(0)
    output.fail = true
    const failed = source.send(200)
    await vi.advanceTimersByTimeAsync(2000)
    expect(output.frames).toHaveLength(2)
    expect(output.frames[1]!.close).toHaveBeenCalledOnce()
    expect(failed.close).toHaveBeenCalledOnce()
    expect(output.stop).toHaveBeenCalledOnce()
    expect(source.stop).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })
})
