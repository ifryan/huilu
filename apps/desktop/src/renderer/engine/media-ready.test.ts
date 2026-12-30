import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isAudioClockStable, waitForMediaReady } from './media-ready'

describe('audio clock stability', () => {
  it('compares progress across different time origins and tolerates small timing variations', () => {
    const samples = [0, 53, 98, 155, 198, 247, 301].map((audioMs, i) => ({
      wallMs: 3400 + 50 * i,
      audioMs,
    }))
    expect(isAudioClockStable([])).toBe(false)
    expect(isAudioClockStable(samples.slice(0, 6))).toBe(false)
    expect(isAudioClockStable(samples)).toBe(true)
  })

  it('needs both 300 ms and consecutive observations even when timers run late', () => {
    const short = Array.from({ length: 7 }, (_, i) => ({ wallMs: 49 * i, audioMs: 49 * i }))
    expect(isAudioClockStable(short)).toBe(false)
    expect(
      isAudioClockStable([
        { wallMs: 0, audioMs: 0 },
        { wallMs: 380, audioMs: 380 },
      ]),
    ).toBe(false)
  })

  it('rejects accumulated skew and stalls even if the clock catches up by the end', () => {
    const slow = Array.from({ length: 7 }, (_, i) => ({ wallMs: i * 50, audioMs: i * 46 }))
    expect(isAudioClockStable(slow)).toBe(false)
    const samples = [0, 50, 100, 100, 200, 250, 300, 350, 400, 450, 500].map((audioMs, i) => ({
      wallMs: i * 50,
      audioMs,
    }))
    expect(isAudioClockStable(samples.slice(0, 7))).toBe(false)
    expect(isAudioClockStable(samples.slice(0, 10))).toBe(false)
    expect(isAudioClockStable(samples)).toBe(true)
  })
})

describe('video warm-up', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('waits for a real video frame while the audio clock is already stable', async () => {
    const video = { hasFrame: false }
    const ready = vi.fn()
    const waiting = waitForMediaReady(
      () => performance.now(),
      video,
      performance.now() + 2000,
    ).then(ready)
    await vi.advanceTimersByTimeAsync(400)
    expect(ready).not.toHaveBeenCalled()
    video.hasFrame = true
    await vi.advanceTimersByTimeAsync(50)
    await waiting
    expect(ready).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([true, false])(
    'starts at the deadline even with a stalled clock or missing frame (frame %s)',
    async (hasFrame) => {
      const deadline = performance.now() + 2000
      await vi.advanceTimersByTimeAsync(325)
      const ready = vi.fn()
      const clock = () => (hasFrame ? 0 : performance.now())
      const waiting = waitForMediaReady(clock, { hasFrame }, deadline).then(ready)
      await vi.advanceTimersByTimeAsync(1674)
      expect(ready).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await waiting
      expect(ready).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
    },
  )
})
