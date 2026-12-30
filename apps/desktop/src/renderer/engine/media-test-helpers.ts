import { vi } from 'vitest'
import type { PermissionStatus } from '../../shared/recording'

export class Track extends EventTarget {
  constructor(readonly kind: 'audio' | 'video' = 'audio') {
    super()
  }
  getSettings = () => ({ frameRate: 15 })
  end() {
    this.readyState = 'ended'
    this.dispatchEvent(new Event('ended'))
  }
  readyState = 'live'
  stop = vi.fn(() => {
    this.readyState = 'ended'
  })
}

export class Stream {
  constructor(readonly tracks: Track[] = []) {}
  getTracks = () => this.tracks
  getAudioTracks = () => this.tracks.filter((track) => track.kind === 'audio')
  getVideoTracks = () => this.tracks.filter((track) => track.kind === 'video')
}

class Context {
  constructor(readonly options?: AudioContextOptions) {}
  state = 'running'
  get currentTime() {
    return performance.now() / 1000
  }
  createMediaStreamDestination = () => ({ stream: new Stream([new Track()]) })
  createConstantSource = () => ({
    offset: { value: 0 },
    connect: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
  })
  createGain = () => ({ connect: vi.fn() })
  createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() })
  createAnalyser = () => ({ getFloatTimeDomainData: vi.fn() })
  close = vi.fn(async () => {})
}

export function setupMedia() {
  const system = new Track()
  const mic = new Track()
  const devices = Object.assign(new EventTarget(), {
    enumerateDevices: async () => [],
    getDisplayMedia: vi.fn(async () => new Stream([system])),
    getUserMedia: vi.fn(async () => new Stream([mic])),
  })
  const access: { microphone: PermissionStatus } = { microphone: 'granted' }
  const requestPermission = vi.fn(async () => access)
  const invoke = vi.fn(async (channel: string, ..._args: unknown[]) => {
    if (channel === 'permissions.request') return requestPermission()
    if (channel === 'permissions.get') return access
  })
  vi.stubGlobal('window', { huilu: { isMac: true, invoke } })
  vi.stubGlobal('navigator', { mediaDevices: devices })
  vi.stubGlobal('MediaStream', Stream)
  const contexts: Context[] = []
  vi.stubGlobal(
    'AudioContext',
    class extends Context {
      constructor(options?: AudioContextOptions) {
        super(options)
        contexts.push(this)
      }
    },
  )
  return { system, mic, devices, access, requestPermission, invoke, contexts }
}
