import { Meeting, type Transcript } from '@huilu/core'
import { describe, expect, it } from 'vitest'
import { mergeContinuation, sliceStartMs } from './continuation'

const meeting = Meeting.parse({
  schemaVersion: 1,
  id: 'm',
  title: '评审',
  durationMs: 12_000,
  mode: 'audio',
  language: 'zh',
  status: 'ready',
  createdAt: '2026-12-30T01:00:00Z',
  speakers: [
    { id: '0', name: '张' },
    { id: '1', name: '李' },
  ],
  speakerAliases: { a: 'b', b: '1' },
})

function transcript(...rows: [string, number, number][]): Transcript {
  return {
    language: 'zh',
    segments: rows.map(([speakerId, startMs, endMs]) => ({
      speakerId,
      startMs,
      endMs,
      text: speakerId,
    })),
  }
}

describe('续录发言人', () => {
  it('只为支持发言人区分的服务回溯最多十分钟', () => {
    expect(sliceStartMs(900_000, true)).toBe(300_000)
    expect(sliceStartMs(50_000, true)).toBe(0)
    expect(sliceStartMs(900_000, false)).toBe(900_000)
  })
  it('累计重叠，沿用最终合并编号，同时保留原始逐字稿，重试不添加两次', () => {
    const old = transcript(['a', 0, 3000], ['1', 3000, 6000], ['0', 6000, 8000])
    const recent = transcript(
      ['0', 0, 4000],
      ['1', 4000, 6000],
      ['0', 5900, 6400],
      ['1', 6500, 7000],
    )
    const result = mergeContinuation(meeting, old, recent, 8000, 2000, true)
    expect(result.segments.map((s) => s.speakerId)).toEqual(['a', '1', '0', '1', '0'])
    expect(result.segments[3]?.startMs).toBe(8000)
    expect(mergeContinuation(meeting, result, recent, 8000, 2000, true)).toEqual(result)
    expect(old.segments).toHaveLength(3)
  })
  it('长重叠优先，同一人只配一次，过滤不到一秒和不足一半的重叠', () => {
    const old = transcript(['0', 0, 4000], ['1', 4000, 5400])
    const recent = transcript(
      ['x', 0, 1500],
      ['y', 1500, 4000],
      ['z', 4000, 4900],
      ['w', 4000, 7900],
      ['x', 8000, 8200],
      ['y', 8300, 8500],
      ['z', 8600, 8800],
      ['w', 8900, 9100],
    )
    expect(
      mergeContinuation(meeting, old, recent, 8000, 0, true)
        .segments.slice(2)
        .map((s) => s.speakerId),
    ).toEqual(['x', '0', 'z', 'w'])
  })
  it('先保留未占用的编号，冲突时选最小可用整数', () => {
    const old = transcript(['0', 0, 1000], ['1', 1000, 2000])
    const recent = transcript(['1', 0, 500], ['2', 500, 800], ['1', 800, 1000])
    expect(
      mergeContinuation(meeting, old, recent, 2000, 2000, true)
        .segments.slice(2)
        .map((s) => s.speakerId),
    ).toEqual(['3', '2', '3'])
  })
  it('不区分发言人时沿用唯一编号，过滤中点在接缝或之前的内容', () => {
    const result = mergeContinuation(
      meeting,
      transcript(['a', 0, 2000]),
      transcript(['0', 0, 2000], ['0', 1500, 3000]),
      2000,
      1000,
      false,
    )
    expect(result.segments.map((s) => s.speakerId)).toEqual(['a', '1'])
  })
  it.each([
    { diarization: true, expected: '1' },
    { diarization: false, expected: '0' },
  ])(
    '单人录音没有重叠时按服务能力分配编号，区分发言人=$diarization',
    ({ diarization, expected }) => {
      const solo = { ...meeting, speakers: [{ id: '0', name: '张三' }], speakerAliases: {} }
      const old = transcript(['0', 0, 1000])
      const from = 700_000
      const start = sliceStartMs(from, diarization)
      const recent = transcript(['0', from - start, from - start + 2000])
      const result = mergeContinuation(solo, old, recent, from, start, diarization)
      expect(result.segments.map((s) => s.speakerId)).toEqual(['0', expected])
    },
  )
  it.each([
    { overlap: 999, total: 1000, id: '2' },
    { overlap: 1000, total: 2001, id: '2' },
    { overlap: 1000, total: 2000, id: '0' },
  ])('区分单人发言时重叠 $overlap / $total ms 仍须满足两个阈值', ({ overlap, total, id }) => {
    const old = transcript(['0', 0, overlap])
    const recent = transcript(['0', 0, total], ['0', 3000, 4000])
    expect(mergeContinuation(meeting, old, recent, 3000, 0, true).segments[1]?.speakerId).toBe(id)
  })
})
