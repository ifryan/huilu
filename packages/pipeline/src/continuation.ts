import { resolveSpeaker, type Meeting, type Transcript, type TranscriptSegment } from '@huilu/core'
import { mergeTranscripts } from './transcript'

export function sliceStartMs(fromMs: number, diarization: boolean) {
  return diarization ? Math.max(0, fromMs - 10 * 60_000) : fromMs
}

/** 发言人编号只在一次请求内有效。上下文只用于认人，不能覆盖原文。 */
export function mergeContinuation(
  meeting: Meeting,
  original: Transcript,
  addition: Transcript,
  fromMs: number,
  startMs: number,
  diarization: boolean,
): Transcript {
  const old = original.segments.filter((s) => s.startMs < fromMs)
  const incoming = mergeTranscripts(
    [{ transcript: addition, offsetMs: startMs }],
    addition.language,
  ).segments
  const fresh = incoming.filter((s) => (s.startMs + s.endMs) / 2 > fromMs)
  const ids = matchSpeakers(meeting, old, incoming, fromMs, startMs, diarization)
  const used = new Set([
    ...meeting.speakers.map((s) => s.id),
    ...Object.keys(meeting.speakerAliases ?? {}),
    ...Object.values(meeting.speakerAliases ?? {}),
    ...old.map((s) => s.speakerId),
  ])
  // 先保留没有冲突的编号，给冲突项重新编号时不能把另一个人的原编号占掉。
  for (const { speakerId } of fresh) {
    if (!ids.has(speakerId) && !used.has(speakerId)) {
      ids.set(speakerId, speakerId)
      used.add(speakerId)
    }
  }
  let next = 0
  const appended = fresh.map((s) => {
    let speakerId = ids.get(s.speakerId)
    if (speakerId === undefined) {
      while (used.has(String(next))) next++
      speakerId = String(next++)
      ids.set(s.speakerId, speakerId)
      used.add(speakerId)
    }
    return { ...s, speakerId, startMs: Math.max(fromMs, s.startMs) }
  })
  return { ...original, segments: [...old, ...appended].sort((a, b) => a.startMs - b.startMs) }
}

function matchSpeakers(
  meeting: Meeting,
  old: TranscriptSegment[],
  incoming: TranscriptSegment[],
  fromMs: number,
  startMs: number,
  diarization: boolean,
) {
  const originalIds = new Set(old.map((s) => resolveSpeaker(meeting, s.speakerId)))
  const newIds = new Set(incoming.map((s) => s.speakerId))
  const matches = new Map<string, string>()
  if (!diarization && originalIds.size === 1 && newIds.size === 1) {
    matches.set(incoming[0]!.speakerId, resolveSpeaker(meeting, old[0]!.speakerId))
    return matches
  }

  const context = old.filter((s) => s.endMs > startMs)
  const totals = new Map<string, number>()
  const overlaps = new Map<string, Map<string, number>>()
  for (const s of incoming) {
    if (s.startMs >= fromMs) break
    const end = Math.min(s.endMs, fromMs)
    totals.set(s.speakerId, (totals.get(s.speakerId) ?? 0) + end - s.startMs)
    const byOld = overlaps.get(s.speakerId) ?? new Map<string, number>()
    overlaps.set(s.speakerId, byOld)
    for (const prev of context) {
      const ms = Math.min(end, prev.endMs) - Math.max(s.startMs, prev.startMs)
      if (ms <= 0) continue
      const id = resolveSpeaker(meeting, prev.speakerId)
      byOld.set(id, (byOld.get(id) ?? 0) + ms)
    }
  }
  const pairs = [...overlaps].flatMap(([current, byOld]) =>
    [...byOld].map(([previous, ms]) => ({ current, previous, ms })),
  )
  for (const { current, previous, ms } of pairs.sort((a, b) => b.ms - a.ms)) {
    if (
      ms < 1000 ||
      ms * 2 < totals.get(current)! ||
      matches.has(current) ||
      !originalIds.has(previous)
    )
      continue
    matches.set(current, previous)
    originalIds.delete(previous)
  }
  return matches
}
