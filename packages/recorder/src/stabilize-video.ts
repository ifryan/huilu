declare const MediaStreamTrackProcessor: new (init: { track: MediaStreamTrack }) => {
  readable: ReadableStream<VideoFrame>
}
declare const MediaStreamTrackGenerator: new (init: { kind: 'video' }) => MediaStreamTrack & {
  writable: WritableStream<VideoFrame>
}

export interface StableVideo {
  track: MediaStreamTrack
  width: number
  height: number
  readonly hasFrame: boolean
  requestFrame(): void
  replace(source: MediaStreamTrack): void
  stop(): void
}

type VideoReader = ReadableStreamDefaultReader<VideoFrame>

export function canStabilizeVideo() {
  return (
    typeof MediaStreamTrackProcessor === 'function' &&
    typeof MediaStreamTrackGenerator === 'function'
  )
}

export function fitInside(srcW: number, srcH: number, boxW: number, boxH: number) {
  const width = Math.min(boxW, (boxH * srcW) / srcH)
  const height = Math.min(boxH, (boxW * srcH) / srcW)
  return { x: (boxW - width) / 2, y: (boxH - height) / 2, width, height }
}

export async function stabilizeVideoTrack(
  source: MediaStreamTrack,
  box: { width: number; height: number },
  firstFrameTimeoutMs = 3000,
  fixedSize = false,
): Promise<StableVideo> {
  let reader = openReader(source)
  // 超时只决定画布尺寸，迟到的第一帧仍由同一个读取循环处理。
  const first = reader.read()
  let timer: ReturnType<typeof setTimeout> | undefined
  let heartbeat: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let track: InstanceType<typeof MediaStreamTrackGenerator>
  let writer: WritableStreamDefaultWriter<VideoFrame>
  let canvas: OffscreenCanvas
  let context: OffscreenCanvasRenderingContext2D

  try {
    // 续录必须复用原画布，否则新文件的 H.264 参数集会变。无需等首帧来确定比例。
    const frame = fixedSize
      ? undefined
      : await Promise.race([
          first.then(({ value }) => value),
          new Promise<undefined>((resolve) => {
            timer = setTimeout(() => resolve(undefined), firstFrameTimeoutMs)
          }),
        ])
    const size = frame
      ? fitInside(frame.displayWidth, frame.displayHeight, box.width, box.height)
      : box
    const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2)
    canvas = fixedSize
      ? new OffscreenCanvas(box.width, box.height)
      : new OffscreenCanvas(even(size.width), even(size.height))
    const ctx = canvas.getContext('2d', { alpha: false })
    if (!ctx) throw new Error('Could not create the video canvas')
    context = ctx
    context.fillStyle = 'black'
    context.fillRect(0, 0, canvas.width, canvas.height)
    track = new MediaStreamTrackGenerator({ kind: 'video' })
    writer = track.writable.getWriter()
  } catch (error) {
    void first.then(
      ({ value }) => value?.close(),
      () => {},
    )
    releaseSource()
    throw error
  } finally {
    clearTimeout(timer)
  }

  const { width, height } = canvas
  let hasFrame = false
  let lastTimestamp: number | undefined
  let lastWrite = performance.now()
  scheduleHeartbeat()
  void pump(reader, first)
  return {
    track,
    width,
    height,
    get hasFrame() {
      return hasFrame
    },
    requestFrame,
    replace,
    stop,
  }

  function replace(next: MediaStreamTrack) {
    if (stopped) return next.stop()
    if (source === next) return
    const incoming = openReader(next)
    releaseSource()
    source = next
    reader = incoming
    void pump(reader, reader.read())
  }

  function releaseSource() {
    void reader.cancel().catch(() => {})
    source.stop()
  }

  function stop() {
    if (stopped) return
    stopped = true
    clearTimeout(heartbeat)
    releaseSource()
    void writer.close().catch(() => {})
    track.stop()
  }

  async function pump(current: VideoReader, pending: ReturnType<VideoReader['read']>) {
    try {
      let result = await pending
      while (!result.done) {
        const frame = result.value
        const timestamp = frame.timestamp
        try {
          if (stopped || current !== reader) return
          const rect = fitInside(frame.displayWidth, frame.displayHeight, width, height)
          context.fillRect(0, 0, width, height)
          context.drawImage(frame, rect.x, rect.y, rect.width, rect.height)
        } finally {
          frame.close()
        }
        await write(timestamp)
        if (stopped || current !== reader) return
        result = await current.read()
      }
    } catch (error) {
      if (!stopped && current === reader) console.warn('[huilu] video input ended', error)
    }
  }

  function requestFrame() {
    if (!stopped) void write()
  }

  // 屏幕和标签页静止时可能停发帧。画面源结束后也用同一心跳保留最后一帧。
  function scheduleHeartbeat() {
    clearTimeout(heartbeat)
    heartbeat = setTimeout(requestFrame, 1000)
  }

  async function write(timestamp?: number) {
    const now = performance.now()
    const next =
      timestamp ??
      (lastTimestamp === undefined
        ? Math.round(now * 1000)
        : lastTimestamp + Math.round((now - lastWrite) * 1000))
    lastTimestamp = lastTimestamp === undefined ? next : Math.max(next, lastTimestamp + 1)
    lastWrite = now
    scheduleHeartbeat()
    try {
      const frame = new VideoFrame(canvas, { timestamp: lastTimestamp })
      try {
        await writer.write(frame)
        // 首帧迟到时，心跳会先输出黑底，不能据此判定画面已经就绪。
        if (timestamp !== undefined) hasFrame = true
      } finally {
        frame.close()
      }
    } catch (error) {
      if (stopped) return
      console.warn('[huilu] video output failed', error)
      stop()
    }
  }
}

function openReader(track: MediaStreamTrack) {
  try {
    return new MediaStreamTrackProcessor({ track }).readable.getReader()
  } catch (error) {
    track.stop()
    throw error
  }
}
