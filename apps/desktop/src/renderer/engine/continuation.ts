import { migrateMeeting, summaryLocale, type Meeting, type StorageAdapter } from '@huilu/core'
import { createTranslator } from '@huilu/i18n/translator'
import type { Continuations } from '@huilu/pipeline'
import { inspectMedia, joinMedia, sliceAudio } from '@huilu/pipeline/join-mediabunny'
import {
  extensionForMime,
  type RecordingDir,
  type RecordingManifest,
  type RecordingOptions,
  type RecordingStore,
  type TrackName,
} from '@huilu/recorder'
import { withMeetingLock } from '@huilu/storage'
import type { Continuation } from '../../shared/recording'

type Folder = Pick<StorageAdapter, 'readFile'>
type Destination = NonNullable<RecordingManifest['continues']>

const JOIN_TOLERANCE_SECONDS = 0.5

export class ContinuationUnavailableError extends Error {
  override name = 'ContinuationUnavailableError'
}

async function readLocal(
  dir: RecordingDir | undefined,
  manifest: RecordingManifest | undefined,
  name: TrackName,
) {
  const track = manifest?.tracks[name]
  if (!dir || !track?.chunks || manifest?.state !== 'stopped')
    throw new Error('Missing recording track')
  const blob = await dir.readTrack(name, track.chunks, track.mimeType.split(';')[0]!, track.dir)
  if (blob.size !== track.bytes) throw new Error('Incomplete recording track')
  return blob
}

async function readOriginal(
  store: RecordingStore,
  folder: Folder,
  meeting: Meeting,
  name: TrackName,
  folderDir?: string,
) {
  const info = meeting.media?.[name]
  if (!info) throw new Error('Missing media information')
  if (folderDir) {
    const file = await folder.readFile(`${folderDir}/${name}.${extensionForMime(info.mimeType)}`)
    if (!file?.size) throw new Error('Missing original media')
    return file
  }
  const dir = await store.open(meeting.id)
  return readLocal(dir, await dir?.readManifest(), name)
}

/** 按原文件的实际解码配置采集，不依赖可能缺失或过时的录制偏好。 */
export async function prepareContinuation(
  store: RecordingStore,
  folder: Folder,
  target: Continuation,
): Promise<Pick<RecordingOptions, 'title' | 'language' | 'continues' | 'quality' | 'match'>> {
  const { id, folderDir } = target
  try {
    const meeting = folderDir
      ? migrateMeeting(
          JSON.parse(await (await folder.readFile(`${folderDir}/meeting.json`))!.text()),
        )
      : await (await store.open(id))?.readMeeting()
    if (!meeting || meeting.id !== id || meeting.archived || meeting.mode !== target.mode) {
      throw new Error('Original meeting unavailable')
    }
    const audio = await inspectMedia(await readOriginal(store, folder, meeting, 'audio', folderDir))
    const movie =
      meeting.mode === 'video'
        ? await inspectMedia(await readOriginal(store, folder, meeting, 'video', folderDir))
        : undefined
    const size = movie?.video
    if (movie && !size) throw new Error('Missing original video')
    const config = movie?.audio ?? audio.audio
    const fps = meeting.media?.video?.fps ?? 15
    const t = createTranslator(summaryLocale(meeting.language))
    return {
      continues: { id, folderDir },
      title: t('desktop.continuation.title', { title: meeting.title }),
      language: meeting.language,
      quality: {
        resolution: size && (size.width > 1280 || size.height > 720) ? '1080p' : '720p',
        fps: fps > 15 ? 30 : 15,
      },
      match: {
        // 档位只决定码率，实际帧率沿用原轨道（可能不是整数）。
        video: size && { width: size.width, height: size.height, fps },
        sampleRate: config.codec === 'aac' ? config.sampleRate : undefined,
      },
    }
  } catch (cause) {
    throw new ContinuationUnavailableError('Cannot read the original recording', { cause })
  }
}

/** stopped 与入队之间进程可能退出。以磁盘上的目标和开始时间为准。 */
export async function stoppedContinuations(store: RecordingStore, parent?: string) {
  const result: { id: string; target: Destination; startedAt: number }[] = []
  for (const id of await store.list()) {
    try {
      const manifest = await (await store.open(id))?.readManifest()
      if (manifest?.state !== 'stopped' || !manifest.continues) continue
      if (!parent || manifest.continues.id === parent) {
        result.push({ id, target: manifest.continues, startedAt: manifest.startedAt })
      }
    } catch (error) {
      console.error('[huilu] could not read continuation manifest', id, error)
    }
  }
  return result.sort((a, b) => a.startedAt - b.startedAt)
}

export function createContinuations(
  store: RecordingStore,
  folder: Folder,
  events: {
    changed(id: string): Promise<void>
    detached(id: string, title: string): Promise<void>
  },
): Continuations {
  return {
    changed: events.changed,
    async committed(id, partId) {
      const manifest = await (await store.open(id))?.readManifest()
      return !!manifest?.parts?.some((part) => part.id === partId)
    },
    async pending(id) {
      const manifest = await (await store.open(id))?.readManifest()
      const merged = new Set(manifest?.parts?.map((part) => part.id))
      const pending: string[] = []
      for (const part of await stoppedContinuations(store, id)) {
        if (merged.has(part.id)) await store.remove(part.id)
        else pending.push(part.id)
      }
      return pending
    },
    remove: (id) => store.remove(id),
    async detach(id) {
      const dir = await store.open(id)
      const manifest = await dir?.readManifest()
      if (!dir || !manifest) throw new Error('Missing continuation')
      delete manifest.continues
      await dir.writeManifest(manifest)
      await events.detached(id, manifest.title)
    },
    async sliceAudio(blob, fromMs) {
      const slice = await sliceAudio(blob, fromMs / 1000)
      return { blob: slice.blob, startMs: Math.round(slice.startSeconds * 1000) }
    },
    async join(meeting, partId, { folderDir, signal, onProgress }) {
      const partDir = await store.open(partId)
      const part = await partDir?.readManifest()
      if (!part || part.continues?.id !== meeting.id || part.mode !== meeting.mode) {
        throw new Error('Unexpected continuation')
      }
      const original = await store.open(meeting.id)
      const previous = await original?.readManifest()
      const previousMeeting = await original?.readMeeting()
      const dir = original ?? (await store.create(meeting.id))
      const names: TrackName[] = meeting.mode === 'video' ? ['audio', 'video'] : ['audio']
      const tracks: RecordingManifest['tracks'] = {}
      const staged: string[] = []
      let video = meeting.media?.video
      let startMs = 0,
        durationMs = 0
      async function discardStaged() {
        if (!original) return store.remove(meeting.id).catch(logCleanup)
        for (const name of staged) await dir.removeTrack(name).catch(logCleanup)
      }
      try {
        for (const [index, name] of names.entries()) {
          signal.throwIfAborted()
          const before = await readOriginal(store, folder, meeting, name, folderDir)
          const after = await readLocal(partDir, part, name)
          const oldInfo = await inspectMedia(before)
          const newInfo = await inspectMedia(after)
          const hasVideo = name === 'video'
          if (!!oldInfo.video !== hasVideo || !!newInfo.video !== hasVideo)
            throw new Error('Missing track')
          // 重试复用同一暂存目录，崩溃后不遗留多份长视频。
          const subdir = `${name}-${partId}`
          staged.push(subdir)
          const { file, result } = await dir.writeStream(subdir, (writable) =>
            joinMedia([before, after], writable, {
              signal,
              onProgress: (p) => onProgress((index + p) / names.length),
            }),
          )
          const checked = await inspectMedia(file)
          const expected = oldInfo.durationSeconds + newInfo.durationSeconds
          if (
            !!checked.video !== hasVideo ||
            Math.abs(checked.durationSeconds - expected) > JOIN_TOLERANCE_SECONDS
          ) {
            throw new Error('Incomplete joined media')
          }
          // 带声视频与转写音频各自拼接，接缝不一定在同一时刻。
          const seam = result.starts[1]!
          if (newInfo.video && checked.video) {
            const expectedLastFrame = seam + newInfo.video.lastFrameSeconds
            if (
              Math.abs(checked.video.lastFrameSeconds - expectedLastFrame) > JOIN_TOLERANCE_SECONDS
            ) {
              throw new Error('Incomplete joined video')
            }
            if (video)
              video = { ...video, width: checked.video.width, height: checked.video.height }
          } else {
            startMs = Math.round(seam * 1000)
            durationMs = Math.round(checked.durationSeconds * 1000)
          }
          tracks[name] = {
            mimeType: meeting.media![name]!.mimeType,
            dir: subdir,
            chunks: 1,
            sizes: [file.size],
            bytes: file.size,
          }
        }
      } catch (error) {
        await discardStaged()
        throw error
      }

      const t = createTranslator(summaryLocale(meeting.language))
      const updated: Meeting = {
        ...meeting,
        durationMs,
        media: { ...meeting.media, video },
        markers: [
          ...meeting.markers.filter((m) => m.id !== partId),
          { id: partId, atMs: startMs, label: t('desktop.continuation.marker') },
        ],
      }
      const manifest: RecordingManifest = {
        version: 1,
        id: meeting.id,
        startedAt: Date.parse(meeting.createdAt),
        mode: meeting.mode,
        videoSource: meeting.videoSource ?? 'screen',
        microphone: part.microphone,
        ...previous,
        title: meeting.title,
        language: meeting.language,
        video: video && { width: video.width, height: video.height, fps: video.fps },
        updatedAt: Date.now(),
        state: 'stopped',
        activeMs: durationMs,
        tracks,
        parts: [...(previous?.parts ?? []), { id: partId, startMs }],
      }
      return {
        startMs,
        async commit() {
          await withMeetingLock(meeting.id, async () => {
            signal.throwIfAborted()
            try {
              await dir.writeMeeting(updated)
              await dir.writeManifest(manifest)
            } catch (error) {
              if (previousMeeting) await dir.writeMeeting(previousMeeting).catch(logCleanup)
              if (previous) await dir.writeManifest(previous).catch(logCleanup)
              await discardStaged()
              throw error
            }
          })
          // manifest 已切换。即使清理失败也不能再把这一段另存或重复接入。
          for (const name of names) {
            const old = previous?.tracks[name]
            if (old) await dir.removeTrack(old.dir ?? name).catch(logCleanup)
          }
        },
      }
    },
  }
}

function logCleanup(error: unknown) {
  console.warn('[huilu] continuation cleanup failed', error)
}
