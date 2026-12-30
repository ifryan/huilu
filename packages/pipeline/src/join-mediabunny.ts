import {
  BlobSource,
  BufferTarget,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  MP4,
  Mp4OutputFormat,
  Output,
  StreamTarget,
  WEBM,
  WebMOutputFormat,
  type InputVideoTrack,
  type StreamTargetChunk,
} from 'mediabunny'

export class MediaMismatchError extends Error {
  override name = 'MediaMismatchError'
}

function open(blob: Blob) {
  return new Input({ formats: [MP4, WEBM], source: new BlobSource(blob) })
}

async function readTracks(input: Input) {
  const audio = await input.getPrimaryAudioTrack()
  const codec = await audio?.getCodec()
  const config = await audio?.getDecoderConfig()
  if (!audio || !codec || !config) throw new MediaMismatchError('Missing or unsupported audio')
  const track = await input.getPrimaryVideoTrack()
  const video = track && (await readVideo(track))
  return {
    mp4: (await input.getFormat()) === MP4,
    audio: { codec, config, sink: new EncodedPacketSink(audio) },
    video,
  }
}

async function readVideo(track: InputVideoTrack) {
  const codec = await track.getCodec()
  const config = await track.getDecoderConfig()
  const sink = new EncodedPacketSink(track)
  if (!codec || !config || !(await sink.getFirstPacket({ metadataOnly: true }))) {
    throw new MediaMismatchError('Missing or unsupported video')
  }
  return {
    codec,
    config,
    sink,
    width: await track.getCodedWidth(),
    height: await track.getCodedHeight(),
  }
}

type Part = Awaited<ReturnType<typeof readTracks>>

// WebM 的最后一个 Opus 包可能没有时长。以相邻包间隔补齐，避免每次续录都少一包。
async function audioEnd(sink: EncodedPacketSink) {
  const options = { metadataOnly: true }
  const last = await sink.getPacket(Infinity, options)
  if (!last) throw new MediaMismatchError('Missing audio packets')
  if (last.duration) return last.timestamp + last.duration
  const previous = await sink.getPacket(last.timestamp - 0.001, options)
  if (!previous) throw new MediaMismatchError('Unknown audio duration')
  return last.timestamp + (last.timestamp - previous.timestamp)
}

export async function inspectMedia(blob: Blob) {
  const input = open(blob)
  try {
    const { audio, video } = await readTracks(input)
    const lastFrame = await video?.sink.getPacket(Infinity, { metadataOnly: true })
    if (video && !lastFrame) throw new MediaMismatchError('Missing video packets')
    return {
      durationSeconds: await audioEnd(audio.sink),
      audio: {
        codec: audio.codec,
        sampleRate: audio.config.sampleRate,
        numberOfChannels: audio.config.numberOfChannels,
      },
      video:
        video && lastFrame
          ? {
              codec: video.codec,
              width: video.width,
              height: video.height,
              lastFrameSeconds: lastFrame.timestamp,
            }
          : undefined,
    }
  } finally {
    input.dispose()
  }
}

function bytes(data: AllowSharedBufferSource) {
  return ArrayBuffer.isView(data)
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : new Uint8Array(data)
}

function sameDescription(a?: AllowSharedBufferSource, b?: AllowSharedBufferSource) {
  if (!a || !b) return a === b
  const left = bytes(a)
  const right = bytes(b)
  return left.length === right.length && left.every((v, i) => v === right[i])
}

function compatible(a: Part, b: Part) {
  const x = a.video,
    y = b.video
  if (
    a.mp4 !== b.mp4 ||
    x?.config.codec !== y?.config.codec ||
    x?.width !== y?.width ||
    x?.height !== y?.height ||
    !sameDescription(x?.config.description, y?.config.description)
  )
    return false
  const l = a.audio.config,
    r = b.audio.config
  // OpusHead 还记录了录制设备的原始采样率，解码时不使用它。
  return (
    l.codec === r.codec &&
    (a.audio.codec === 'opus'
      ? l.numberOfChannels === r.numberOfChannels
      : sameDescription(l.description, r.description))
  )
}

export async function joinMedia(
  blobs: Blob[],
  writable: WritableStream<StreamTargetChunk>,
  { signal, onProgress }: { signal?: AbortSignal; onProgress?(progress: number): void } = {},
) {
  const inputs = blobs.map(open)
  try {
    const parts: Part[] = []
    for (const input of inputs) {
      signal?.throwIfAborted()
      const part = await readTracks(input)
      if (parts[0] && !compatible(parts[0], part))
        throw new MediaMismatchError('Incompatible media tracks')
      parts.push(part)
    }
    const first = parts[0]
    if (!first) throw new MediaMismatchError('No media to join')
    // 所有段都能用同一份解码配置后才打开输出。
    const output = new Output({
      format: first.mp4 ? new Mp4OutputFormat({ fastStart: false }) : new WebMOutputFormat(),
      target: new StreamTarget(writable, { chunked: true }),
    })
    const video = first.video && new EncodedVideoPacketSource(first.video.codec)
    const audio = new EncodedAudioPacketSource(first.audio.codec)
    if (video) output.addVideoTrack(video)
    output.addAudioTrack(audio)
    let videoConfig: VideoDecoderConfig | undefined = first.video?.config
    let audioConfig: AudioDecoderConfig | undefined = first.audio.config
    const starts: number[] = []
    let offset = 0
    const size = blobs.reduce((n, b) => n + b.size, 0)
    let written = 0,
      reported = 0
    try {
      await output.start()
      for (const [index, part] of parts.entries()) {
        starts.push(offset)
        // 下一段从本段音频结尾接起。最后一段没有接缝，保留全部画面。
        const videoLimit =
          part.video && index < parts.length - 1 ? await audioEnd(part.audio.sink) : Infinity
        let end = 0,
          lastAudio = 0
        let a = await part.audio.sink.getFirstPacket()
        let v = await part.video?.sink.getFirstPacket()
        if (!a) throw new MediaMismatchError('Missing audio packets')
        // 交替写两条轨道，让封装器随时可以刷盘，不积压整场视频。
        while (a || v) {
          signal?.throwIfAborted()
          // 录制没有 B 帧，越过接缝后剩下的都是尾帧，包括可能的关键帧。
          if (v && v.timestamp >= videoLimit) v = null
          if (v && video && part.video && (!a || v.timestamp <= a.timestamp)) {
            await video.add(
              v.clone({ timestamp: offset + v.timestamp, sequenceNumber: -1 }),
              videoConfig ? { decoderConfig: videoConfig } : undefined,
            )
            videoConfig = undefined
            written += v.byteLength
            v = await part.video.sink.getNextPacket(v)
          } else if (a) {
            const duration = a.duration || a.timestamp - lastAudio
            lastAudio = a.timestamp
            end = a.timestamp + duration
            await audio.add(
              a.clone({ timestamp: offset + a.timestamp, duration, sequenceNumber: -1 }),
              audioConfig ? { decoderConfig: audioConfig } : undefined,
            )
            audioConfig = undefined
            written += a.byteLength
            a = await part.audio.sink.getNextPacket(a)
          }
          if (written / size >= reported + 0.01) {
            reported = written / size
            onProgress?.(reported)
          }
        }
        // 以音频结尾为准。按最长轨道对齐会在接缝处留下音频空洞。
        offset += end
      }
      signal?.throwIfAborted()
      await output.finalize()
      onProgress?.(1)
      return { starts, durationSeconds: offset }
    } catch (error) {
      await output.cancel().catch(() => {})
      throw error
    }
  } finally {
    for (const input of inputs) input.dispose()
  }
}

export async function sliceAudio(blob: Blob, fromSeconds: number) {
  const input = open(blob)
  try {
    const { audio, mp4 } = await readTracks(input)
    const start = (await audio.sink.getPacket(fromSeconds)) ?? (await audio.sink.getFirstPacket())
    if (!start) throw new MediaMismatchError('Missing audio packets')
    const output = new Output({
      format: mp4 ? new Mp4OutputFormat({ fastStart: false }) : new WebMOutputFormat(),
      target: new BufferTarget(),
    })
    const source = new EncodedAudioPacketSource(audio.codec)
    output.addAudioTrack(source)
    await output.start()
    let last = start.timestamp
    for await (const packet of audio.sink.packets(start)) {
      await source.add(
        packet.clone({
          timestamp: packet.timestamp - start.timestamp,
          duration: packet.duration || packet.timestamp - last,
          sequenceNumber: -1,
        }),
        packet === start ? { decoderConfig: audio.config } : undefined,
      )
      last = packet.timestamp
    }
    await output.finalize()
    return {
      blob: new Blob([output.target.buffer!], { type: mp4 ? 'audio/mp4' : 'audio/webm' }),
      startSeconds: start.timestamp,
    }
  } finally {
    input.dispose()
  }
}
