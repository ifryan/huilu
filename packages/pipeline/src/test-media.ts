import {
  BufferTarget,
  EncodedAudioPacketSource,
  EncodedPacket,
  EncodedVideoPacketSource,
  Mp4OutputFormat,
  Output,
  WebMOutputFormat,
} from 'mediabunny'

type TestMediaOptions = {
  video?: boolean
  width?: number
  pps?: number
  rate?: number
  channels?: number
  audioPackets?: number
  videoFrames?: number
}

// 只验证数据包和容器，不需要浏览器解码或真实的音视频素材。
export async function makeTestMedia({
  video = false,
  width = 640,
  pps = 128,
  rate = 48_000,
  channels = 1,
  audioPackets = 3,
  videoFrames = audioPackets,
}: TestMediaOptions = {}) {
  const output = new Output({
    target: new BufferTarget(),
    format: video ? new Mp4OutputFormat({ fastStart: false }) : new WebMOutputFormat(),
  })
  const audio = new EncodedAudioPacketSource(video ? 'aac' : 'opus')
  const picture = new EncodedVideoPacketSource('avc')
  if (video) output.addVideoTrack(picture)
  output.addAudioTrack(audio)
  await output.start()
  const sps = [103, 66, 192, 30, 218, 2, 128, 183, 254]
  const avcC = new Uint8Array([
    1,
    66,
    192,
    30,
    255,
    225,
    0,
    sps.length,
    ...sps,
    1,
    0,
    4,
    104,
    206,
    60,
    pps,
  ])
  const opusHead = new Uint8Array(19)
  opusHead.set(new TextEncoder().encode('OpusHead'))
  opusHead.set([1, channels], 8)
  new DataView(opusHead.buffer).setUint32(12, rate, true)
  // AAC-LC 的 AudioSpecificConfig 把采样率索引和声道数分布在两个字节里。
  const rateIndex = rate === 48_000 ? 3 : 6
  const aac = new Uint8Array([0x10 | (rateIndex >> 1), (rateIndex << 7) | (channels << 3)])
  for (let i = 0; i < Math.max(audioPackets, videoFrames); i++) {
    if (video && i < videoFrames) {
      await picture.add(
        new EncodedPacket(new Uint8Array([0, 0, 0, 2, 101, i]), 'key', i * 0.06, 0.06),
        i
          ? undefined
          : {
              decoderConfig: {
                codec: 'avc1.42c01e',
                codedWidth: width,
                codedHeight: 360,
                description: avcC,
              },
            },
      )
    }
    if (i >= audioPackets) continue
    await audio.add(
      new EncodedPacket(new Uint8Array([0x18, i]), 'key', i * 0.06, 0.06),
      i
        ? undefined
        : {
            decoderConfig: {
              codec: video ? 'mp4a.40.2' : 'opus',
              sampleRate: video ? rate : 48_000,
              numberOfChannels: channels,
              description: video ? aac : opusHead,
            },
          },
    )
  }
  await output.finalize()
  return new Blob([output.target.buffer!], { type: video ? 'video/mp4' : 'audio/webm' })
}
