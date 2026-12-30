import type { ProcessingJob } from '@huilu/pipeline/jobs'
import { describe, expect, it } from 'vitest'
import { resultNotice } from './result-notice'

const done: ProcessingJob = {
  meetingId: 'meeting',
  state: 'done',
  step: 'write',
  summary: { state: 'done' },
  attempts: 1,
  checkpoints: {},
  createdAt: 0,
  updatedAt: 1,
}
const transcript: ProcessingJob = {
  ...done,
  summary: { state: 'skipped', reason: 'notConfigured' },
}

function storage() {
  const values = new Map<string, string>()
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  }
}

describe('desktop processing notifications', () => {
  it.each([
    { job: done, notice: 'ready' },
    { job: transcript, notice: 'transcript' },
  ])('reports $notice once even when folder authorization comes later', ({ job, notice }) => {
    const saved = storage()
    const waiting: ProcessingJob = { ...job, state: 'waitingFolder' }
    expect(resultNotice(waiting, saved)).toBe(notice)
    expect(resultNotice(waiting, saved)).toBeUndefined()
    expect(resultNotice({ ...job, meetingId: 'other' }, saved)).toBe(notice)
    expect(resultNotice({ ...job, folderCommitted: true }, saved)).toBeUndefined()
  })

  it('reports a newly generated summary after a transcript-only notification', () => {
    const saved = storage()
    expect(resultNotice({ ...transcript, state: 'waitingFolder' }, saved)).toBe('transcript')
    expect(resultNotice(done, saved)).toBe('ready')
  })

  it('announces each new continuation once before folder access, but skips silent additions', () => {
    const saved = storage()
    const waiting = { ...done, state: 'waitingFolder' as const }
    expect(resultNotice(waiting, saved)).toBe('ready')
    for (const transcriptPart of ['first', 'second']) {
      const next = { ...waiting, checkpoints: { transcriptPart } }
      expect(resultNotice(next, saved)).toBe('ready')
      expect(resultNotice(next, saved)).toBeUndefined()
    }
    const checkpoints = { transcriptPart: 'second', appendPart: 'silent' }
    expect(resultNotice({ ...waiting, checkpoints }, saved)).toBeUndefined()
    expect(resultNotice({ ...done, checkpoints }, saved)).toBeUndefined()
    expect(resultNotice({ ...done, step: 'transcribe' }, saved)).toBeUndefined()
  })

  it('does not announce an empty transcript or a previously committed result awaiting access', () => {
    const saved = storage()
    expect(
      resultNotice({ ...done, summary: { state: 'skipped', reason: 'emptyTranscript' } }, saved),
    ).toBeUndefined()
    expect(
      resultNotice({ ...done, folderCommitted: true, state: 'waitingFolder' }, saved),
    ).toBeUndefined()
    expect(resultNotice({ ...done, state: 'failed' }, saved)).toBe('failed')
  })
})
