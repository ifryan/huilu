import { ContinuationCommitUncertainError } from '@huilu/pipeline'
import * as mediaFiles from '@huilu/pipeline/join-mediabunny'
import {
  ChunkWriteError,
  RecordingStore,
  listLocalRecordings,
  meetingFromManifest,
  writeVerified,
  type RecordingManifest,
  type TrackName,
} from '@huilu/recorder'
import { describe, expect, it, vi } from 'vitest'
import { makeTestMedia } from '../../../../../packages/pipeline/src/test-media'
import { MemoryFs } from '../../../../../packages/recorder/src/test-helpers'
import {
  ContinuationUnavailableError,
  createContinuations,
  prepareContinuation,
  stoppedContinuations,
} from './continuation'

async function fixture() {
  const fs = new MemoryFs()
  const store = new RecordingStore(fs.provider)
  const files = new Map<string, Blob>()
  const folder = { readFile: async (name: string) => files.get(name) }
  const events = { changed: vi.fn(async () => {}), detached: vi.fn(async () => {}) }
  const parts = createContinuations(store, folder, events)
  const options = { signal: new AbortController().signal, onProgress: vi.fn() }
  const audio = await makeTestMedia()
  const video = await makeTestMedia({ video: true, width: 1400, rate: 24000 })
  async function record(
    id: string,
    source: Partial<Record<TrackName, Blob>> = { audio, video },
    startedAt = 1000,
    mode: RecordingManifest['mode'] = 'video',
  ) {
    const dir = await store.create(id)
    const manifest: RecordingManifest = {
      id,
      title: id,
      version: 1,
      startedAt,
      updatedAt: startedAt + 180,
      activeMs: 180,
      mode,
      language: 'zh',
      microphone: true,
      videoSource: 'window',
      video: mode === 'video' ? { width: 640, height: 360, fps: 30 } : undefined,
      tracks: {},
      state: 'stopped',
      continues: id === 'parent' ? undefined : { id: 'parent' },
    }
    for (const name of ['audio', 'video'] as const) {
      const blob = source[name]
      if (!blob) continue
      await dir.writeChunk(name, 1, blob)
      manifest.tracks[name] = {
        mimeType: blob.type,
        chunks: 1,
        bytes: blob.size,
        sizes: [blob.size],
      }
    }
    await dir.writeManifest(manifest)
    const meeting = meetingFromManifest(manifest)
    await dir.writeMeeting(meeting)
    return { meeting, dir, manifest }
  }
  return { fs, store, folder, files, events, parts, options, record, audio, video }
}

async function folderOnly() {
  const t = await fixture()
  const { meeting } = await t.record('parent')
  await t.store.remove('parent')
  await t.record('part')
  t.files.set('old/audio.webm', t.audio)
  t.files.set('old/video.mp4', t.video)
  return { ...t, meeting, options: { ...t.options, folderDir: 'old' } }
}

describe('desktop continuations', () => {
  it('restarts an audio-only join without adopting the uncommitted file', async () => {
    const t = await fixture()
    const { dir, meeting, manifest } = await t.record('parent', { audio: t.audio }, 1000, 'audio')
    await t.record('part', { audio: t.audio }, 2000, 'audio')
    const request = await prepareContinuation(t.store, t.folder, meeting)
    expect(request.match?.video).toBeUndefined()
    expect(request.match?.sampleRate).toBeUndefined()
    await t.parts.join(meeting, 'part', t.options)
    expect(await dir.readManifest()).toEqual(manifest)
    const restarted = createContinuations(t.store, t.folder, t.events)
    expect(await restarted.pending('parent')).toEqual(['part'])
    const staged = await restarted.join(meeting, 'part', t.options)
    await staged.commit()
    const updated = await dir.readManifest()
    expect(updated?.tracks.video).toBeUndefined()
    expect(updated?.tracks.audio?.dir).toBe('audio-part')
    expect(updated?.parts).toEqual([{ id: 'part', startMs: 180 }])
    expect((await dir.readMeeting())?.durationMs).toBe(360)
  })

  it('matches actual dimensions and AAC settings, then atomically switches both tracks', async () => {
    const t = await fixture()
    const { dir, meeting } = await t.record('parent')
    await t.record('part')
    const request = await prepareContinuation(t.store, t.folder, meeting)
    expect(request).toMatchObject({
      continues: { id: 'parent' },
      title: 'parent（续录）',
      quality: { resolution: '1080p', fps: 30 },
      match: { sampleRate: 24000, video: { width: 1400, height: 360, fps: 30 } },
    })
    const before = await dir.readManifest()
    const staged = await t.parts.join(meeting, 'part', t.options)
    expect(await dir.readManifest()).toEqual(before)
    expect(await dir.readMeeting()).toEqual(meeting)
    expect(staged.startMs).toBe(180)
    expect(await t.parts.pending('parent')).toEqual(['part'])
    await staged.commit()
    const updated = await dir.readManifest()
    expect(updated).toMatchObject({ activeMs: 360, parts: [{ id: 'part', startMs: 180 }] })
    for (const name of ['audio', 'video'] as const) {
      const track = updated!.tracks[name]!
      const media = await dir.readTrack(name, track.chunks, track.mimeType, track.dir)
      expect((await mediaFiles.inspectMedia(media)).durationSeconds).toBeCloseTo(0.36)
      expect(await (await t.store.open('parent'))?.scanChunks(name)).toEqual([])
    }
    expect((await dir.readMeeting())?.markers).toEqual([{ id: 'part', atMs: 180, label: '续录' }])
    // 模拟切换完成、remove 尚未执行时退出。
    expect(await t.parts.pending('parent')).toEqual([])
    expect(await t.store.open('part')).toBeUndefined()
    await t.record('second')
    const next = await t.parts.join((await dir.readMeeting())!, 'second', t.options)
    expect(next.startMs).toBe(360)
    await next.commit()
    expect((await dir.readManifest())?.parts?.map((p) => p.startMs)).toEqual([180, 360])
  })

  it('checks the last frame against the video file’s own seam, independent of the transcript', async () => {
    const t = await fixture()
    const movie = { video: true, width: 1400, rate: 24000 }
    const { dir, meeting } = await t.record('parent', {
      audio: t.audio,
      video: await makeTestMedia({ ...movie, audioPackets: 15 }),
    })
    await t.record('part', {
      audio: t.audio,
      video: await makeTestMedia({ ...movie, videoFrames: 13 }),
    })
    const staged = await t.parts.join(meeting, 'part', t.options)
    expect(staged.startMs).toBe(180)
    await staged.commit()
    const video = (await dir.readManifest())!.tracks.video!
    const joined = await dir.readTrack('video', video.chunks, video.mimeType, video.dir)
    const info = await mediaFiles.inspectMedia(joined)
    expect(info.durationSeconds).toBeCloseTo(1.08, 6)
    expect(info.video?.lastFrameSeconds).toBeCloseTo(0.9 + 0.72, 6)
  })

  it('discards a staged video with intact audio but missing final frames', async () => {
    const t = await fixture()
    const { dir, meeting, manifest } = await t.record('parent')
    const movie = { video: true, width: 1400, rate: 24000, audioPackets: 15 }
    await t.record('part', { audio: t.audio, video: await makeTestMedia(movie) })
    const truncated = await makeTestMedia({ ...movie, videoFrames: 3 })
    // 只替换送入封装器的续录画面，保留完整的音频和真实的文件回读。
    const join = mediaFiles.joinMedia
    const spy = vi
      .spyOn(mediaFiles, 'joinMedia')
      .mockImplementation((blobs, stream, options) =>
        join(blobs[1]?.type === 'video/mp4' ? [blobs[0]!, truncated] : blobs, stream, options),
      )
    try {
      await expect(t.parts.join(meeting, 'part', t.options)).rejects.toThrow(
        'Incomplete joined video',
      )
    } finally {
      spy.mockRestore()
    }
    expect(await dir.readManifest()).toEqual(manifest)
    expect(await dir.readMeeting()).toEqual(meeting)
    expect(await dir.scanChunks('audio', 'audio-part')).toEqual([])
    expect(await dir.scanChunks('video', 'video-part')).toEqual([])
    expect(await t.parts.pending('parent')).toEqual(['part'])
  })

  it('uses the folder for a meeting with no local recording', async () => {
    const t = await fixture()
    const { meeting } = await t.record('parent')
    await t.store.remove(meeting.id)
    meeting.language = 'en'
    t.files.set('old/meeting.json', new Blob([JSON.stringify(meeting)]))
    t.files.set('old/audio.webm', t.audio)
    t.files.set('old/video.mp4', t.video)
    const target = { ...meeting, folderDir: 'old' }
    expect((await prepareContinuation(t.store, t.folder, target)).title).toBe('parent (continued)')
    await t.record('part')
    const staged = await t.parts.join(meeting, 'part', { ...t.options, folderDir: 'old' })
    expect(t.files.get('old/audio.webm')).toBe(t.audio)
    expect(t.files.get('old/video.mp4')).toBe(t.video)
    await staged.commit()
    const saved = await t.store.open('parent')
    expect(await saved?.readManifest()).toMatchObject({
      id: 'parent',
      activeMs: 360,
      state: 'stopped',
    })
    expect((await saved?.readMeeting())?.markers[0]?.label).toBe('Continued')
  })

  it.each(['audio', 'video'] as const)(
    'refuses to start if original %s is missing',
    async (name) => {
      const t = await fixture()
      const { dir, meeting } = await t.record('parent')
      await dir.removeTrack(name)
      await expect(prepareContinuation(t.store, t.folder, meeting)).rejects.toBeInstanceOf(
        ContinuationUnavailableError,
      )
    },
  )

  it('keeps the original and removes staged files on mismatch, then exposes the detached part', async () => {
    const t = await fixture()
    const { dir, meeting, manifest } = await t.record('parent')
    const { dir: part } = await t.record('part', {
      audio: t.audio,
      video: await makeTestMedia({ video: true }),
    })
    await expect(t.parts.join(meeting, 'part', t.options)).rejects.toBeInstanceOf(
      mediaFiles.MediaMismatchError,
    )
    expect(await dir.readManifest()).toEqual(manifest)
    expect(await dir.readMeeting()).toEqual(meeting)
    expect(await dir.scanChunks('audio', 'audio-part')).toEqual([])
    expect(await dir.scanChunks('video', 'video-part')).toEqual([])
    await t.parts.detach('part')
    expect((await part.readManifest())?.continues).toBeUndefined()
    expect((await part.readMeeting())?.id).toBe('part')
    expect(t.events.detached).toHaveBeenCalledWith('part', 'part')
  })

  it('removes a folder-only staging directory after a crash and a failed retry', async () => {
    const t = await folderOnly()
    const { meeting, options } = t
    await t.parts.join(meeting, 'part', options)
    const staged = await t.store.open('parent')
    expect(staged).toBeDefined()
    expect(await staged?.readManifest()).toBeUndefined()
    expect(await staged?.readMeeting()).toBeUndefined()
    t.files.delete('old/video.mp4')
    const restarted = createContinuations(t.store, t.folder, t.events)
    await expect(restarted.join(meeting, 'part', options)).rejects.toThrow('Missing original media')
    expect(await t.store.open('parent')).toBeUndefined()
    expect((await listLocalRecordings(t.store)).map((r) => r.id)).toEqual(['part'])
    expect(t.files.get('old/audio.webm')).toBe(t.audio)
  })

  it.each(['empty', 'throw'] as const)(
    'restores absent metadata after a folder-only manifest write fails (%s)',
    async (fault) => {
      const t = await folderOnly()
      const staged = await t.parts.join(t.meeting, 'part', t.options)
      const dir = (await t.store.open('parent'))!
      t.fs.fault = (name) => (name === 'manifest.json' ? fault : undefined)
      await expect(staged.commit()).rejects.toBeInstanceOf(ChunkWriteError)
      expect(await dir.readMeeting({ strict: true })).toBeUndefined()
      expect(await dir.readManifest({ strict: true })).toBeUndefined()
      expect(await t.store.open('parent')).toBeUndefined()
      expect(await t.parts.pending('parent')).toEqual(['part'])
    },
  )

  it.each(['meeting.json', 'manifest.json'])(
    'verifies that %s was actually removed before discarding staged tracks',
    async (residual) => {
      const t = await folderOnly()
      const staged = await t.parts.join(t.meeting, 'part', t.options)
      const dir = (await t.store.open('parent'))!
      const remove = dir.handle.removeEntry.bind(dir.handle)
      vi.spyOn(dir.handle, 'removeEntry').mockImplementation(async (name, options) => {
        if (name !== residual) await remove(name, options)
      })
      t.fs.fault = (name) => (name === 'manifest.json' ? 'empty' : undefined)
      await expect(staged.commit()).rejects.toBeInstanceOf(ContinuationCommitUncertainError)
      expect(await t.store.open('parent')).toBeDefined()
      expect(await dir.scanChunks('audio', 'audio-part')).toHaveLength(1)
      expect(await dir.scanChunks('video', 'video-part')).toHaveLength(1)
      expect(await t.store.open('part')).toBeDefined()
    },
  )

  it.each(['file', 'directory'])(
    'keeps an unrelated %s when discarding a folder-only join',
    async (kind) => {
      const t = await folderOnly()
      const dir = await t.store.create('parent')
      if (kind === 'file') await writeVerified(dir.handle, 'transcript.json', 'original')
      else await dir.handle.getDirectoryHandle('video-older', { create: true })
      t.files.delete('old/video.mp4')
      await expect(t.parts.join(t.meeting, 'part', t.options)).rejects.toThrow(
        'Missing original media',
      )
      const retained = (await t.store.open('parent'))!
      expect(await retained.scanChunks('audio', 'audio-part')).toEqual([])
      if (kind === 'file') {
        expect(await t.fs.root.read('recordings/parent/transcript.json')).toBe('original')
      } else {
        expect((await retained.handle.getDirectoryHandle('video-older')).kind).toBe('directory')
      }
    },
  )

  it('recognizes a committed manifest when the size check after close fails', async () => {
    const t = await fixture()
    const { meeting } = await t.record('parent')
    await t.record('part')
    const staged = await t.parts.join(meeting, 'part', t.options)
    let reads = 0
    t.fs.readFault = (name) => name === 'manifest.json' && ++reads === 1
    await staged.commit()
    const dir = (await t.store.open('parent'))!
    expect(await dir.readManifest()).toMatchObject({ parts: [{ id: 'part', startMs: 180 }] })
    expect((await dir.readMeeting())?.durationMs).toBe(360)
    for (const name of ['audio', 'video'] as const) {
      expect(await dir.scanChunks(name)).toEqual([])
      expect(await dir.scanChunks(name, `${name}-part`)).toHaveLength(1)
    }
    expect(await t.parts.pending('parent')).toEqual([])
    expect(t.events.detached).not.toHaveBeenCalled()
  })

  it.each(['readback', 'manifest rollback', 'meeting rollback'])(
    'keeps both sets of media when %s fails',
    async (failure) => {
      const t = await fixture()
      const { meeting } = await t.record('parent')
      await t.record('part')
      const staged = await t.parts.join(meeting, 'part', t.options)
      if (failure === 'readback') {
        t.fs.readFault = (name) => name === 'manifest.json'
      } else {
        let switching = false
        t.fs.fault = (name) => {
          if (name === 'manifest.json') {
            switching = true
            return 'throw'
          }
          if (switching && failure === 'meeting rollback' && name === 'meeting.json') return 'throw'
        }
      }
      await expect(staged.commit()).rejects.toBeInstanceOf(ContinuationCommitUncertainError)
      t.fs.readFault = () => false
      const dir = (await t.store.open('parent'))!
      expect(await t.parts.committed?.('parent', 'part')).toBe(failure === 'readback')
      expect((await (await t.store.open('part'))?.readManifest())?.continues?.id).toBe('parent')
      for (const name of ['audio', 'video'] as const) {
        expect(await dir.scanChunks(name)).toHaveLength(1)
        expect(await dir.scanChunks(name, `${name}-part`)).toHaveLength(1)
      }
      expect(t.events.detached).not.toHaveBeenCalled()
    },
  )

  it('keeps the continuation and rejects a zero-byte manifest after a failed commit and rollback', async () => {
    const t = await fixture()
    const { dir, meeting } = await t.record('parent')
    await t.record('part')
    const staged = await t.parts.join(meeting, 'part', t.options)
    let writes = 0
    t.fs.fault = (name) => {
      if (name === 'manifest.json') {
        writes++
        return 'empty'
      }
    }
    await expect(staged.commit()).rejects.toBeInstanceOf(ContinuationCommitUncertainError)
    expect(writes).toBe(2)
    expect(await dir.readManifest()).toBeUndefined()
    await expect(dir.readManifest({ strict: true })).rejects.toBeInstanceOf(SyntaxError)
    const restarted = createContinuations(t.store, t.folder, t.events)
    await expect(restarted.pending('parent')).rejects.toBeInstanceOf(SyntaxError)
    await expect(restarted.committed!('parent', 'part')).rejects.toBeInstanceOf(SyntaxError)
    await expect(restarted.join(meeting, 'part', t.options)).rejects.toBeInstanceOf(SyntaxError)
    expect((await (await t.store.open('part'))?.readManifest())?.continues?.id).toBe('parent')
    for (const name of ['audio', 'video'] as const) {
      expect(await dir.scanChunks(name)).toHaveLength(1)
      expect(await dir.scanChunks(name, `${name}-part`)).toHaveLength(1)
    }
    expect(t.events.detached).not.toHaveBeenCalled()
  })

  it.each(['', '{', '{}'])(
    'rolls back meeting metadata after reading an invalid manifest (%j)',
    async (invalid) => {
      const t = await fixture()
      const { dir, meeting, manifest } = await t.record('parent')
      await t.record('part')
      const staged = await t.parts.join(meeting, 'part', t.options)
      // 模拟 close 抛错后磁盘上留下半截 JSON 或不符合 manifest 结构的 JSON。
      if (invalid) await writeVerified(dir.handle, 'manifest.json', invalid)
      let failed = false
      t.fs.fault = (name) => {
        if (name === 'manifest.json' && !failed) {
          failed = true
          return invalid ? 'throw' : 'empty'
        }
      }
      await expect(staged.commit()).rejects.toBeInstanceOf(ChunkWriteError)
      expect(await dir.readMeeting()).toEqual(meeting)
      expect(await dir.readManifest()).toEqual(manifest)
      expect(await dir.scanChunks('audio')).toEqual([t.audio.size])
      expect(await dir.scanChunks('video')).toEqual([t.video.size])
      expect(await dir.scanChunks('audio', 'audio-part')).toEqual([])
      expect(await dir.scanChunks('video', 'video-part')).toEqual([])
      expect(await t.parts.pending('parent')).toEqual(['part'])
    },
  )

  it('logs an unreadable recording and continues scanning the remaining continuations', async () => {
    const t = await fixture()
    await t.record('a')
    await t.record('b')
    const error = new Error('Cannot open recording')
    const open = vi.spyOn(t.store, 'open').mockRejectedValueOnce(error)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const stopped = await stoppedContinuations(t.store)
      expect(stopped.map((part) => part.id)).toEqual(['b'])
      expect(log).toHaveBeenCalledWith(expect.any(String), 'a', error)
    } finally {
      log.mockRestore()
      open.mockRestore()
    }
  })

  it('orders by start time, defers interrupted parts until recovery and rejects missing tracks', async () => {
    const t = await fixture()
    const { meeting } = await t.record('parent')
    await t.record('a', { audio: t.audio }, 2000)
    await t.record('b', { video: t.video }, 1000)
    const { dir, manifest } = await t.record('interrupted')
    await dir.writeManifest({ ...manifest, state: 'recording' })
    expect((await stoppedContinuations(t.store)).map((p) => p.id)).toEqual(['b', 'a'])
    for (const part of ['a', 'b'])
      await expect(t.parts.join(meeting, part, t.options)).rejects.toThrow()
  })
})
