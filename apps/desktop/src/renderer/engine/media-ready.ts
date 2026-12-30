import type { StableVideo } from '@huilu/recorder'

const SAMPLE_MS = 50
const STABLE_MS = 300
const TOLERANCE_MS = 15
export const WARMUP_TIMEOUT_MS = 2000

interface ClockSample {
  wallMs: number
  audioMs: number
}

export function isAudioClockStable(samples: readonly ClockSample[]) {
  const last = samples.at(-1)
  if (!last) return false
  let min = Infinity
  let max = -Infinity
  // 两个时钟起点不同。窗口内时差的极差就是任意两个采样点之间最大的前进量偏差。
  for (let i = samples.length - 1; i >= 0; i--) {
    const { wallMs, audioMs } = samples[i]!
    const offset = wallMs - audioMs
    min = Math.min(min, offset)
    max = Math.max(max, offset)
    if (max - min > TOLERANCE_MS) return false
    // 繁忙时一次定时回调就可能迟到数百毫秒，仍需连续观察至少六个间隔。
    if (last.wallMs - wallMs >= STABLE_MS && samples.length - 1 - i >= STABLE_MS / SAMPLE_MS)
      return true
  }
  return false
}

export async function waitForMediaReady(
  clockMs: () => number,
  video: Pick<StableVideo, 'hasFrame'>,
  deadline: number,
) {
  const samples: ClockSample[] = []
  for (;;) {
    const wallMs = performance.now()
    if (wallMs >= deadline) return
    samples.push({ wallMs, audioMs: clockMs() })
    if (video.hasFrame && isAudioClockStable(samples)) return
    await new Promise<void>((resolve) =>
      setTimeout(resolve, Math.min(SAMPLE_MS, deadline - wallMs)),
    )
  }
}
