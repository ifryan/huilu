import {
  MEETING_SCHEMA_VERSION,
  Meeting,
  Summary,
  Transcript,
  type LlmProvider,
  type TranscriptionProvider,
} from '@huilu/core'
import { ProviderError } from '@huilu/providers'
import { FolderNotReadyError, LocalFolderStorageAdapter, readMeetingDocument } from '@huilu/storage'
import { MemoryDirectoryHandle } from '../../storage/src/memory-fs.test-helper'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { fingerprint } from './fingerprint'
import { MemoryJobStore } from './jobs'
import {
  ContinuationCommitUncertainError,
  MAX_AUTO_ATTEMPTS,
  ProcessingQueue,
  type ProcessingDeps,
  type Continuations,
  type MeetingSource,
  type ResolvedServices,
} from './processor'
import type { AudioSplitter } from './split'

const MEETING_ID = '20260928-103000-abcd1234'

function meeting(overrides: Partial<Meeting> = {}): Meeting {
  return Meeting.parse({
    schemaVersion: MEETING_SCHEMA_VERSION,
    id: MEETING_ID,
    title: '需求评审',
    createdAt: new Date(2026, 8, 28, 10, 30).toISOString(),
    durationMs: 45_000,
    mode: 'video',
    videoSource: 'tab',
    language: 'zh',
    status: 'processing',
    media: {
      video: { mimeType: 'video/mp4;codecs=avc1,opus' },
      audio: { mimeType: 'audio/webm;codecs=opus' },
    },
    ...overrides,
  })
}

const transcript: Transcript = {
  language: 'zh',
  segments: [
    { startMs: 760, endMs: 3240, speakerId: '0', text: '我们开始今天的需求评审。' },
    { startMs: 3900, endMs: 6120, speakerId: '1', text: '好的，先看登录页。' },
  ],
}

const summary: Summary = {
  keywords: ['需求评审', ' ', '需求评审'],
  overview: '评审登录页',
  chapters: [
    { startMs: 99_000, title: '收尾', summary: '超出时长' },
    { startMs: 760, title: '开场', summary: '宣布开始' },
  ],
  speakerSummaries: [
    { speakerId: '0', summary: '主持' },
    { speakerId: '9', summary: '不存在的发言人' },
  ],
  keyPoints: ['先看登录页'],
  actionItems: [{ text: '出设计稿', owner: '小王', due: '周三' }],
}

/** 内存文件：模拟 OPFS / 数据文件夹 */
class Files {
  readonly files = new Map<string, Blob>()
  ready = true
  writes: string[] = []
  directories = new Set<string>()
  async isDirectoryEmpty(path: string) {
    return ![...this.files.keys(), ...this.directories].some((p) => p.startsWith(`${path}/`))
  }
  async isReady() {
    return this.ready
  }
  async readFile(path: string) {
    if (!this.ready) throw new FolderNotReadyError('prompt')
    return this.files.get(path)
  }
  async writeFile(path: string, data: Blob | string) {
    if (!this.ready) throw new FolderNotReadyError('prompt')
    this.writes.push(path)
    this.files.set(path, typeof data === 'string' ? new Blob([data]) : data)
  }
  async text(path: string) {
    return this.files.get(path)?.text()
  }
  async json(path: string) {
    const text = await this.text(path)
    return text === undefined ? undefined : JSON.parse(text)
  }
}

function setup(
  options: {
    meeting?: Meeting
    audio?: Blob | null
    transcribe?: TranscriptionProvider['transcribe']
    maxFileBytes?: number
    generate?: (request: { system: string; prompt: string }) => Promise<unknown>
    services?: Partial<ResolvedServices>
    splitter?: AudioSplitter
    audioHasSignal?: ProcessingDeps['audioHasSignal']
    autoTitle?: ProcessingDeps['autoTitle']
  } = {},
) {
  let stored: Meeting | undefined = options.meeting ?? meeting()
  const audio = options.audio === undefined ? new Blob([new Uint8Array(200)]) : options.audio
  const source: MeetingSource & { meeting: () => Meeting | undefined } = {
    meeting: () => stored,
    readMeeting: async () => stored && structuredClone(stored),
    writeMeeting: async (_id, m) => void (stored = Meeting.parse(m)),
    readAudio: async () =>
      audio ? { blob: audio, mimeType: 'audio/webm;codecs=opus' } : undefined,
    readMedia: async () => [
      { name: 'video.mp4', blob: new Blob([new Uint8Array(500)]) },
      ...(audio ? [{ name: 'audio.webm', blob: audio }] : []),
    ],
  }
  const transcription: TranscriptionProvider = {
    id: 'fake-asr',
    nameKey: 'fake',
    configSchema: z.unknown(),
    capabilities: { diarization: true, languages: ['zh'], maxFileBytes: options.maxFileBytes },
    testConnection: async () => {},
    transcribe: vi.fn(options.transcribe ?? (async () => structuredClone(transcript))),
  }
  const llm: LlmProvider = {
    id: 'fake-llm',
    nameKey: 'fake',
    configSchema: z.unknown(),
    testConnection: async () => {},
    generateObject: vi.fn(async (request, _config, _ctx) =>
      request.schema.parse(await (options.generate ?? (async () => summary))(request)),
    ) as LlmProvider['generateObject'],
  }
  const services: ResolvedServices = {
    transcription: { ok: true, provider: transcription, config: { key: 'x' } },
    llm: { ok: true, provider: llm, config: {} },
    ...options.services,
  }
  const jobs = new MemoryJobStore()
  const work = new Files()
  const folder = new Files()
  let now = 1_000_000
  let idle: () => void = () => {}
  const deps = {
    jobs,
    source,
    work,
    folder,
    services: async () => services,
    splitter: options.splitter,
    audioHasSignal: options.audioHasSignal,
    autoTitle: options.autoTitle,
    now: () => now,
    startRetryMs: undefined as number | undefined,
    storageRetryMs: 5 as number | undefined,
    onIdle: () => idle(),
  }
  const queue = new ProcessingQueue(deps)
  /** 等队列停下来（完成，或者停在等待重试 / 等待授权 / 失败）：没有 running 的任务并且连续几轮保持不变 */
  const settle = async () => {
    let quiet = 0
    for (let i = 0; i < 500 && quiet < 5; i++) {
      await new Promise((r) => setTimeout(r, 1))
      const running = (await jobs.list()).some((j) => j.state === 'running')
      quiet = running ? 0 : quiet + 1
    }
  }
  return {
    queue,
    jobs,
    work,
    folder,
    source,
    services,
    transcription,
    llm,
    deps,
    advance: (ms: number) => (now += ms),
    onIdle: () => new Promise<void>((resolve) => (idle = resolve)),
    settle,
    job: () => jobs.get(MEETING_ID),
  }
}

const DIR = '2026-09-28_1030_需求评审'

describe('ProcessingQueue 续录', () => {
  type Fixture = ReturnType<typeof setup>
  function continuation(t: Fixture, folder: ProcessingDeps['folder'] = t.folder) {
    const waiting = new Set<string>()
    const committed = new Set<string>()
    const detached = new Map<string, Meeting>()
    const audio = new Blob(['new audio'], { type: 'audio/webm' })
    const source: MeetingSource = {
      ...t.source,
      readMeeting: async (id) => (id === MEETING_ID ? t.source.readMeeting(id) : detached.get(id)),
      writeMeeting: async (id, m) => {
        if (id === MEETING_ID) await t.source.writeMeeting(id, m)
        else detached.set(id, m)
      },
      readMedia: async (id) => {
        const media = await t.source.readMedia(id)
        return media.map(({ name, blob }) => ({ name, blob: new Blob([blob, ...committed]) }))
      },
    }
    const abort = vi.fn((_point: string) => {})
    const commit = vi.fn(async (m: Meeting, partId: string) => {
      abort('beforeCommit')
      committed.add(partId)
      await t.source.writeMeeting(m.id, {
        ...m,
        durationMs: m.durationMs + 10000,
        markers: [...m.markers, { id: partId, atMs: m.durationMs, label: '续录' }],
      })
      abort('commit')
    })
    const parts = {
      committed: async (id: string, partId: string) => id === MEETING_ID && committed.has(partId),
      async pending(id: string) {
        if (id !== MEETING_ID) return []
        for (const part of committed) waiting.delete(part)
        return [...waiting]
      },
      join: vi.fn(
        async (m: Meeting, partId: string, options: Parameters<Continuations['join']>[2]) => {
          options.signal.throwIfAborted()
          abort('join')
          return { startMs: m.durationMs, commit: () => commit(m, partId) }
        },
      ),
      remove: vi.fn(async (id: string) => {
        abort('beforeRemove')
        waiting.delete(id)
        abort('remove')
      }),
      detach: vi.fn(async (id: string) => {
        waiting.delete(id)
        detached.set(id, meeting({ id, title: '周会（续录）', durationMs: 10000 }))
      }),
      sliceAudio: vi.fn(async (_blob: Blob, fromMs: number) => ({ blob: audio, startMs: fromMs })),
      changed: vi.fn(),
    }
    const create = () =>
      new ProcessingQueue({
        ...t.deps,
        folder,
        source,
        continuations: parts,
        onChange(job) {
          if (job.state === 'running' && job.merge?.partId && job.append) abort('save')
        },
      })
    const queue = create()
    return { queue, create, waiting, committed, detached, source, parts, commit, abort, audio }
  }

  async function saved(t: Fixture) {
    const idle = t.onIdle()
    await t.queue.enqueue(MEETING_ID)
    await idle
    vi.mocked(t.transcription.transcribe).mockClear()
    vi.mocked(t.llm.generateObject).mockClear()
    t.transcription.capabilities.diarization = false
    t.folder.writes = []
  }

  it.each(['首次写视频', '续录写视频', '续录写逐字稿'])(
    '%s 时切换文件夹，当前任务仍只写原目录',
    async (phase) => {
      const t = setup()
      t.transcription.capabilities.diarization = false
      const first = new MemoryDirectoryHandle('A')
      const second = new MemoryDirectoryHandle('B')
      let selected = first
      const folder = new LocalFolderStorageAdapter({
        get: async () => selected.asFolder(),
        set: async () => {},
        clear: async () => {},
      })
      const c = continuation(t, folder)
      const append = phase !== '首次写视频'
      if (append) {
        const idle = t.onIdle()
        await c.queue.enqueue(MEETING_ID)
        await idle
      }
      const dir = await first.getDirectoryHandle(DIR, { create: true })
      const open = dir.getFileHandle.bind(dir)
      const switchOn = phase === '续录写逐字稿' ? 'transcript.json' : 'video.mp4'
      vi.spyOn(dir, 'getFileHandle').mockImplementation(async (name, options) => {
        const file = await open(name, options)
        if (name === switchOn && options?.create) selected = second
        return file
      })
      const snapshot = vi.spyOn(folder, 'snapshot')
      const idle = t.onIdle()
      if (append) {
        c.waiting.add('p')
        await c.queue.append(MEETING_ID)
      } else await c.queue.enqueue(MEETING_ID)
      await idle
      expect(selected).toBe(second)
      expect(snapshot).toHaveBeenCalledOnce()
      expect(second.entries.size).toBe(0)
      const original = LocalFolderStorageAdapter.forHandle(first.asFolder())
      expect((await original.readFile(`${DIR}/audio.webm`))?.size).toBe(append ? 201 : 200)
      const result = await readMeetingDocument(original, DIR, MEETING_ID)
      expect(result.meeting.durationMs).toBe(append ? 55_000 : 45_000)
      expect(result.transcript?.segments).toHaveLength(append ? 4 : 2)
      expect(result.summary).toBeDefined()
      expect((await t.job())?.state).toBe('done')
    },
  )

  it.each(['beforeCommit', 'commit'])(
    '提交结果不确定时保留检查点和续录段，重启核对后只接入一次 (%s)',
    async (point) => {
      const t = setup()
      await saved(t)
      const c = continuation(t)
      c.waiting.add('p')
      c.abort.mockImplementation((step) => {
        if (step === point) throw new ContinuationCommitUncertainError('Cannot verify manifest')
      })
      await c.queue.append(MEETING_ID)
      await t.settle()
      expect(await t.job()).toMatchObject({
        state: 'failed',
        step: 'merge',
        error: { code: 'writeFailed', retryable: false },
        merge: { partId: 'p' },
        append: { fromMs: 45000 },
      })
      expect(c.parts.detach).not.toHaveBeenCalled()
      expect(c.parts.remove).not.toHaveBeenCalled()
      expect(c.waiting.has('p')).toBe(true)
      expect(t.transcription.transcribe).not.toHaveBeenCalled()
      c.queue.stop()
      c.abort.mockReset()
      const restarted = c.create()
      const idle = t.onIdle()
      await restarted.append(MEETING_ID, DIR)
      await idle
      expect(c.parts.detach).not.toHaveBeenCalled()
      expect(c.commit).toHaveBeenCalledTimes(point === 'commit' ? 1 : 2)
      expect((await t.folder.json(`${DIR}/meeting.json`)).durationMs).toBe(55_000)
      expect(t.transcription.transcribe).toHaveBeenCalledOnce()
      expect((await t.job())?.state).toBe('done')
    },
  )

  it.each(['join', 'save', 'commit', 'beforeRemove', 'remove'])(
    '在 %s 处中断，重启只接一次、转写一次',
    async (point) => {
      const t = setup()
      await saved(t)
      const c = continuation(t)
      c.waiting.add('p')
      c.abort.mockImplementation((where) => {
        if (where === point) {
          c.queue.stop()
          if (where === 'beforeRemove') throw new Error('interrupted')
        }
      })
      await c.queue.append(MEETING_ID)
      await t.settle()
      expect((await t.job())?.state).toBe('queued')
      expect(t.transcription.transcribe).not.toHaveBeenCalled()
      c.abort.mockReset()
      const restarted = c.create()
      const idle = t.onIdle()
      await restarted.start()
      await idle
      expect(c.commit).toHaveBeenCalledOnce()
      expect(c.waiting.size).toBe(0)
      expect(t.transcription.transcribe).toHaveBeenCalledOnce()
      expect((await t.job())?.state).toBe('done')
      expect((await t.job())?.append).toBeUndefined()
      expect(await t.folder.json(`${DIR}/meeting.json`)).toMatchObject({
        durationMs: 55000,
        markers: [{ id: 'p', atMs: 45000 }],
      })
      expect((await t.folder.json(`${DIR}/transcript.json`)).segments).toHaveLength(4)
    },
  )

  it('正在处理时不改运行中的副本，完成后处理续录', async () => {
    let start!: () => void, release!: () => void
    const entered = new Promise<void>((resolve) => {
      start = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const t = setup({
      transcribe: async () => {
        start()
        await gate
        return transcript
      },
    })
    t.transcription.capabilities.diarization = false
    const c = continuation(t)
    const idle = t.onIdle()
    await c.queue.enqueue(MEETING_ID)
    await entered
    const before = await t.job()
    c.waiting.add('p')
    await c.queue.append(MEETING_ID)
    expect(await t.job()).toEqual(before)
    release()
    await idle
    expect(c.commit).toHaveBeenCalledOnce()
    expect(c.parts.join.mock.calls[0]?.[2].folderDir).toBe(DIR)
    expect(t.transcription.transcribe).toHaveBeenCalledTimes(2)
    expect(t.source.meeting()?.durationMs).toBe(55000)
  })

  it.each(['扫描', '入队'])(
    '处理期间收到的续录在%s失败一次后自动重试，不提前报告空闲',
    async (phase) => {
      const t = setup()
      t.transcription.capabilities.diarization = false
      const c = continuation(t)
      const error = new DOMException('temporarily unreadable', 'NotReadableError')
      vi.mocked(t.transcription.transcribe).mockImplementationOnce(async () => {
        c.waiting.add('p')
        await c.queue.append(MEETING_ID)
        if (phase === '扫描') {
          vi.spyOn(c.parts, 'pending').mockRejectedValueOnce(error)
        } else {
          const put = t.jobs.put.bind(t.jobs)
          let failed = false
          vi.spyOn(t.jobs, 'put').mockImplementation(async (job) => {
            if (!failed && job.state === 'queued' && job.merge) {
              failed = true
              throw error
            }
            await put(job)
          })
        }
        return transcript
      })
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const idle = t.onIdle()
        await c.queue.enqueue(MEETING_ID)
        await idle
        expect(log).toHaveBeenCalledWith('[huilu] processing queue failed', error)
        expect(c.commit).toHaveBeenCalledOnce()
        expect(c.waiting.size).toBe(0)
        expect(c.parts.detach).not.toHaveBeenCalled()
        expect(t.transcription.transcribe).toHaveBeenCalledTimes(2)
        expect((await t.folder.json(`${DIR}/meeting.json`)).durationMs).toBe(55_000)
        expect((await t.job())?.state).toBe('done')
        expect(await c.queue.isBusy()).toBe(false)
      } finally {
        c.queue.stop()
        log.mockRestore()
      }
    },
  )

  it('连续两段按顺序接到最新文件，只上传一次新增部分，按切片实际起点对齐', async () => {
    const t = setup()
    await saved(t)
    const c = continuation(t)
    c.waiting.add('part1').add('part2')
    c.parts.sliceAudio.mockResolvedValueOnce({ blob: c.audio, startMs: 44960 })
    await c.queue.append(MEETING_ID)
    await t.settle()
    expect(c.commit.mock.calls.map(([m, id]) => [m.durationMs, id])).toEqual([
      [45000, 'part1'],
      [55000, 'part2'],
    ])
    expect(c.parts.sliceAudio).toHaveBeenCalledExactlyOnceWith(expect.any(Blob), 45000)
    expect(t.transcription.transcribe).toHaveBeenCalledOnce()
    expect(vi.mocked(t.transcription.transcribe).mock.calls[0]?.[0]).toMatchObject({
      blob: c.audio,
      durationMs: 20040,
    })
    const raw = await t.folder.json(`${DIR}/transcript.json`)
    expect(raw.segments[2].startMs).toBe(45720)
    expect(t.source.meeting()?.markers.map((m) => m.atMs)).toEqual([45000, 55000])
  })

  it('首次纪要失败后续录，用 AI 标题替换默认名，补写目录时不重复生成', async () => {
    const initial = 'Meeting_20260928_103000'
    const title = '登录页需求评审'
    const t = setup({
      meeting: meeting({ title: initial }),
      autoTitle: (m) => m.title === initial,
      generate: async () => ({ ...summary, title }),
    })
    vi.mocked(t.llm.generateObject).mockRejectedValueOnce(new ProviderError('unauthorized'))
    await saved(t)
    expect(await t.job()).toMatchObject({ state: 'failed', step: 'summarize' })
    expect(t.source.meeting()?.title).toBe(initial)

    t.folder.ready = false
    const c = continuation(t)
    c.waiting.add('p')
    await c.queue.append(MEETING_ID)
    await t.settle()
    expect(await t.job()).toMatchObject({ state: 'waitingFolder', append: { transcribed: true } })
    expect(t.source.meeting()?.title).toBe(title)

    t.folder.ready = true
    await c.queue.onFolderAuthorized()
    await t.settle()
    const dir = `2026-09-28_1030_${title}`
    expect(await t.job()).toMatchObject({ state: 'done', folderDir: dir })
    expect(await t.folder.json(`${dir}/meeting.json`)).toMatchObject({ title })
    expect(t.llm.generateObject).toHaveBeenCalledOnce()
  })

  it('已转写未提交时按本机逐字稿接续，补写授权不重复计费', async () => {
    const t = setup()
    t.folder.ready = false
    await saved(t)
    const c = continuation(t)
    c.waiting.add('p')
    await c.queue.append(MEETING_ID)
    await t.settle()
    expect(await t.job()).toMatchObject({ state: 'waitingFolder', append: { transcribed: true } })
    expect((await t.work.json(`${MEETING_ID}/transcript.json`)).segments).toHaveLength(4)
    t.folder.ready = true
    await c.queue.onFolderAuthorized()
    await t.settle()
    expect(t.transcription.transcribe).toHaveBeenCalledOnce()
    expect(t.llm.generateObject).toHaveBeenCalledOnce()
    expect((await t.folder.json(`${DIR}/transcript.json`)).segments).toHaveLength(4)
  })

  it.each([true, false])(
    '原来没有逐字稿时按整场处理，未配置时不留下失败任务，配置=%s',
    async (configured) => {
      const t = setup()
      if (!configured) t.services.transcription = { ok: false, issue: 'notConfigured' }
      const c = continuation(t)
      c.waiting.add('p')
      await c.queue.append(MEETING_ID)
      await t.settle()
      expect(t.source.meeting()?.durationMs).toBe(55000)
      expect(c.parts.sliceAudio).not.toHaveBeenCalled()
      if (configured) {
        expect(vi.mocked(t.transcription.transcribe).mock.calls[0]?.[0].durationMs).toBe(55000)
        expect((await t.job())?.state).toBe('done')
      } else {
        expect(t.transcription.transcribe).not.toHaveBeenCalled()
        expect(await t.job()).toBeUndefined()
      }
    },
  )

  it.each(['join', 'commit', 'deleted'])(
    '接不上时保留原会议和任务，另存后自动处理新记录 (%s)',
    async (reason) => {
      const t = setup()
      await saved(t)
      const before = await t.job()
      const local = structuredClone(t.source.meeting())
      const c = continuation(t)
      c.waiting.add('new')
      if (reason === 'join') c.parts.join.mockRejectedValueOnce(new Error('mismatch'))
      if (reason === 'commit') c.commit.mockRejectedValueOnce(new Error('write failed'))
      if (reason === 'deleted') t.folder.files.clear()
      const existing = new Map(t.folder.files)
      await c.queue.append(MEETING_ID)
      await t.settle()
      expect(await t.job()).toEqual(before)
      expect(t.source.meeting()).toEqual(local)
      for (const [key, blob] of existing) expect(t.folder.files.get(key)).toBe(blob)
      expect(c.parts.detach).toHaveBeenCalledWith('new')
      expect(c.parts.remove).not.toHaveBeenCalled()
      expect((await t.jobs.get('new'))?.state).toBe('done')
      expect(t.transcription.transcribe).toHaveBeenCalledOnce()
    },
  )

  it('本机已生成的逐字稿损坏时，单独处理新段，不重新上传原录音', async () => {
    const t = setup()
    t.folder.ready = false
    await saved(t)
    const before = await t.job()
    const c = continuation(t)
    c.waiting.add('new')
    await t.work.writeFile(`${MEETING_ID}/transcript.json`, '{')
    await c.queue.append(MEETING_ID)
    await t.settle()
    expect(await t.job()).toEqual(before)
    expect(c.parts.join).not.toHaveBeenCalled()
    expect(c.parts.detach).toHaveBeenCalledWith('new')
    expect(t.transcription.transcribe).toHaveBeenCalledOnce()
    expect(vi.mocked(t.transcription.transcribe).mock.calls[0]?.[0].durationMs).toBe(10000)
    expect(await t.work.text(`${MEETING_ID}/transcript.json`)).toBe('{')
  })

  it('数据文件夹未授权时不另存，重新授权后再接', async () => {
    const t = setup()
    await saved(t)
    const c = continuation(t)
    c.waiting.add('p')
    t.folder.ready = false
    await c.queue.append(MEETING_ID)
    await t.settle()
    expect(await t.job()).toMatchObject({ state: 'waitingFolder', step: 'merge' })
    expect(c.parts.detach).not.toHaveBeenCalled()
    expect(c.commit).not.toHaveBeenCalled()
    t.folder.ready = true
    await c.queue.onFolderAuthorized()
    await t.settle()
    expect(t.source.meeting()?.durationMs).toBe(55000)
    expect((await t.job())?.state).toBe('done')
  })

  it('已提交会议先发布音视频，再转写。纪要报错后重试不重复转写', async () => {
    const t = setup()
    await saved(t)
    const c = continuation(t)
    c.waiting.add('p')
    vi.mocked(t.transcription.transcribe).mockImplementationOnce(async () => {
      expect((await t.folder.json(`${DIR}/meeting.json`)).durationMs).toBe(55000)
      expect((await t.folder.readFile(`${DIR}/video.mp4`))?.size).toBe(501)
      expect(c.parts.changed).toHaveBeenCalledWith(MEETING_ID)
      return transcript
    })
    vi.mocked(t.llm.generateObject).mockRejectedValueOnce(new ProviderError('unauthorized'))
    await c.queue.append(MEETING_ID)
    await t.settle()
    expect(await t.job()).toMatchObject({
      state: 'failed',
      step: 'summarize',
      append: { fromMs: 45000, transcribed: true },
    })
    expect((await t.folder.json(`${DIR}/transcript.json`)).segments).toHaveLength(4)
    await c.queue.enqueue(MEETING_ID)
    await t.settle()
    expect(await t.job()).toMatchObject({ state: 'done' })
    expect((await t.job())?.append).toBeUndefined()
    expect(t.transcription.transcribe).toHaveBeenCalledOnce()
    expect(t.llm.generateObject).toHaveBeenCalledTimes(2)
    expect(t.folder.writes.filter((p) => p.endsWith('.mp4'))).toHaveLength(1)
    expect(t.folder.writes.filter((p) => p.endsWith('/transcript.json'))).toHaveLength(1)
    expect(t.folder.files.has(`${DIR}/summary.previous.md`)).toBe(false)
  })

  it('新逐字稿等待授权后只补写，不再次请求服务', async () => {
    const t = setup()
    await saved(t)
    const c = continuation(t)
    c.waiting.add('p')
    vi.mocked(t.transcription.transcribe).mockImplementationOnce(async () => {
      t.folder.ready = false
      return transcript
    })
    await c.queue.append(MEETING_ID)
    await t.settle()
    expect((await t.job())?.state).toBe('waitingFolder')
    t.folder.ready = true
    await c.queue.onFolderAuthorized()
    await t.settle()
    expect((await t.job())?.state).toBe('done')
    expect(t.transcription.transcribe).toHaveBeenCalledOnce()
    expect((await t.folder.json(`${DIR}/transcript.json`)).segments).toHaveLength(4)
  })

  it('保留原始发言人、用户修改和已有备份，只把合并关系用于对齐和生成纪要', async () => {
    const t = setup()
    await saved(t)
    t.transcription.capabilities.diarization = true
    const c = continuation(t)
    c.waiting.add('p')
    const changes = {
      title: '用户标题',
      favorite: true,
      editRevision: 3,
      speakerAliases: { '1': '0' },
      speakers: [
        { id: '0', name: '赵总' },
        { id: '1', name: '李总' },
      ],
    }
    await t.folder.writeFile(
      `${DIR}/meeting.json`,
      JSON.stringify({ ...(await t.folder.json(`${DIR}/meeting.json`)), ...changes }),
    )
    await t.folder.writeFile(`${DIR}/summary.previous.md`, '更早的备份')
    await t.folder.writeFile(`${DIR}/summary.md`, '原来的手写内容')
    const old = structuredClone(transcript)
    old.segments[1]!.text = '用户修正过的原文'
    await t.folder.writeFile(`${DIR}/transcript.json`, JSON.stringify(old))
    vi.mocked(t.transcription.transcribe).mockResolvedValueOnce({
      language: 'zh',
      segments: [
        { speakerId: '4', startMs: 3900, endMs: 6120, text: '仅用于认人' },
        { speakerId: '4', startMs: 45100, endMs: 46100, text: '续录发言' },
        { speakerId: '5', startMs: 47100, endMs: 48100, text: '新增发言人' },
      ],
    })
    await c.queue.append(MEETING_ID)
    await t.settle()
    expect(c.parts.sliceAudio).toHaveBeenCalledWith(expect.any(Blob), 0)
    const raw = await t.folder.json(`${DIR}/transcript.json`)
    expect(raw.segments.slice(0, 2)).toEqual(old.segments)
    expect(raw.segments.map((s: { speakerId: string }) => s.speakerId)).toEqual([
      '0',
      '1',
      '0',
      '5',
    ])
    const updated = await t.folder.json(`${DIR}/meeting.json`)
    expect(updated).toMatchObject({
      ...changes,
      speakers: [...changes.speakers, { id: '5', name: '发言人 3' }],
    })
    expect(await t.folder.text(`${DIR}/summary.previous.md`)).toBe('更早的备份')
    expect(await t.folder.text(`${DIR}/summary.previous.2.md`)).toBe('原来的手写内容')
    expect(await t.folder.text(`${DIR}/summary.md`)).toContain('# 用户标题')
    const prompt = vi.mocked(t.llm.generateObject).mock.calls[0]?.[0].prompt
    expect(prompt).toContain('赵总: 用户修正过的原文')
    expect(prompt).toContain('赵总: 续录发言')
    expect(prompt).not.toContain('仅用于认人')
  })

  it('原记录只有数据文件夹且没有写入指纹时也会备份 Markdown', async () => {
    const t = setup()
    await saved(t)
    await t.jobs.delete(MEETING_ID)
    t.work.files.clear()
    await t.folder.writeFile(`${DIR}/.huilu-owner.json`, JSON.stringify({ id: MEETING_ID }))
    const original = await t.folder.text(`${DIR}/summary.md`)
    const c = continuation(t)
    c.waiting.add('p')
    const read = c.source.readMeeting
    c.source.readMeeting = async (id) => (c.committed.size ? read(id) : undefined)
    await c.queue.append(MEETING_ID, DIR)
    await t.settle()
    expect((await t.job())?.state).toBe('done')
    expect(await t.folder.text(`${DIR}/summary.previous.md`)).toBe(original)
    expect(t.transcription.transcribe).toHaveBeenCalledOnce()
  })

  it.each(['silent', 'empty', 'contextOnly'])('新增部分没有人声时保留原件 (%s)', async (kind) => {
    const inspect = vi.fn(async () => true)
    const t = setup({ audioHasSignal: inspect })
    await saved(t)
    const c = continuation(t)
    c.waiting.add('p')
    t.transcription.capabilities.diarization = true
    if (kind === 'silent') inspect.mockResolvedValueOnce(false)
    if (kind === 'empty')
      vi.mocked(t.transcription.transcribe).mockResolvedValueOnce({ language: 'zh', segments: [] })
    const before = await t.folder.text(`${DIR}/summary.md`)
    await c.queue.append(MEETING_ID)
    await t.settle()
    expect((await t.job())?.state).toBe('done')
    expect((await t.job())?.append).toBeUndefined()
    expect(t.transcription.transcribe).toHaveBeenCalledTimes(kind === 'silent' ? 0 : 1)
    expect(inspect).toHaveBeenLastCalledWith(c.audio, expect.any(AbortSignal), 45)
    expect(t.llm.generateObject).not.toHaveBeenCalled()
    expect(await t.folder.text(`${DIR}/summary.md`)).toEqual(before)
    expect(await t.folder.json(`${DIR}/transcript.json`)).toEqual(transcript)
  })

  it('没有模型时保留待生成标志，下一段从新接缝转写，补生成时包含全文', async () => {
    const t = setup()
    await saved(t)
    t.services.llm = { ok: false, issue: 'notConfigured' }
    const c = continuation(t)
    for (const id of ['p1', 'p2']) {
      c.waiting.add(id)
      await c.queue.append(MEETING_ID)
      await t.settle()
      expect(await t.job()).toMatchObject({
        state: 'done',
        summary: { state: 'skipped' },
        append: { transcribed: true },
      })
    }
    expect(c.parts.sliceAudio.mock.calls.map(([, start]) => start)).toEqual([45000, 55000])
    t.services.llm = { ok: true, provider: t.llm, config: {} }
    await c.queue.enqueue(MEETING_ID)
    await t.settle()
    expect(t.transcription.transcribe).toHaveBeenCalledTimes(2)
    expect(t.llm.generateObject).toHaveBeenCalledOnce()
    const prompt = vi.mocked(t.llm.generateObject).mock.calls[0]?.[0].prompt
    expect(prompt).toContain('45760')
    expect(prompt).toContain('55760')
    expect((await t.job())?.append).toBeUndefined()
  })

  it('续录后还没补纪要，又接了一段静音，保留待生成状态和手改的 Markdown', async () => {
    const t = setup()
    await saved(t)
    const c = continuation(t)
    await t.folder.writeFile(`${DIR}/summary.md`, '保留这份手改内容')
    t.services.llm = { ok: false, issue: 'notConfigured' }
    c.waiting.add('speech')
    await c.queue.append(MEETING_ID)
    await t.settle()
    const raw = await t.folder.text(`${DIR}/transcript.json`)
    vi.mocked(t.transcription.transcribe).mockResolvedValueOnce({ language: 'zh', segments: [] })
    c.waiting.add('silent')
    await c.queue.append(MEETING_ID)
    await t.settle()
    expect(await t.job()).toMatchObject({
      state: 'done',
      summary: { state: 'skipped', reason: 'notConfigured' },
      append: { transcribed: true },
      checkpoints: { transcriptPart: 'speech' },
    })
    expect(await t.folder.text(`${DIR}/transcript.json`)).toBe(raw)
    expect(await t.folder.text(`${DIR}/summary.md`)).toBe('保留这份手改内容')
    t.services.llm = { ok: true, provider: t.llm, config: {} }
    await c.queue.enqueue(MEETING_ID)
    await t.settle()
    expect(t.transcription.transcribe).toHaveBeenCalledTimes(2)
    expect(t.llm.generateObject).toHaveBeenCalledOnce()
    expect(vi.mocked(t.llm.generateObject).mock.calls[0]?.[0].prompt).toContain('45760')
    expect(await t.folder.text(`${DIR}/summary.previous.md`)).toBe('保留这份手改内容')
    expect((await t.job())?.append).toBeUndefined()
  })

  it('首次整场转写后纪要失败，再接静音时按原有非空逐字稿补生成', async () => {
    const t = setup()
    const generate = vi.mocked(t.llm.generateObject)
    generate.mockRejectedValueOnce(new ProviderError('unauthorized'))
    await saved(t)
    expect(await t.job()).toMatchObject({ state: 'failed', step: 'summarize' })
    expect((await t.job())?.checkpoints.transcriptPart).toBeUndefined()
    expect(await t.work.json(`${MEETING_ID}/transcript.json`)).toEqual(transcript)

    const c = continuation(t)
    c.waiting.add('silent')
    vi.mocked(t.transcription.transcribe).mockResolvedValueOnce({ language: 'zh', segments: [] })
    const idle = t.onIdle()
    await c.queue.append(MEETING_ID)
    await idle
    expect(generate).toHaveBeenCalledOnce()
    expect(generate.mock.calls[0]![0].prompt).toContain(transcript.segments[0]!.text)
    expect(await t.job()).toMatchObject({ state: 'done', summary: { state: 'done' } })
    expect(await t.folder.json(`${DIR}/transcript.json`)).toEqual(transcript)
    expect((await t.folder.json(`${DIR}/summary.json`)).overview).toBe(summary.overview)
  })

  it.each([true, false])('纪要失败后再接静音，仍按全文补纪要，已提交=%s', async (committed) => {
    const t = setup()
    t.folder.ready = committed
    await saved(t)
    const c = continuation(t)
    const generate = vi.mocked(t.llm.generateObject)
    generate.mockRejectedValueOnce(new ProviderError('unauthorized'))
    c.waiting.add('speech')
    await c.queue.append(MEETING_ID)
    await t.settle()
    expect(await t.job()).toMatchObject({
      state: 'failed',
      step: 'summarize',
      checkpoints: { transcriptPart: 'speech' },
    })
    expect((await t.job())?.summary).toBeUndefined()
    expect((await t.work.json(`${MEETING_ID}/summary.json`)).overview).toBe(summary.overview)
    vi.mocked(t.transcription.transcribe).mockResolvedValueOnce({ language: 'zh', segments: [] })
    generate.mockImplementationOnce(async (request) =>
      request.schema.parse({ ...summary, overview: '重新生成的全文纪要' }),
    )
    c.waiting.add('silent')
    await c.queue.append(MEETING_ID)
    await t.settle()
    expect(generate).toHaveBeenCalledTimes(2)
    const prompt = generate.mock.calls[1]![0].prompt
    expect(prompt).toContain('| 760]')
    expect(prompt).toContain('| 45760]')
    expect((await t.work.json(`${MEETING_ID}/summary.json`)).overview).toBe('重新生成的全文纪要')
    expect(await t.job()).toMatchObject({
      state: committed ? 'done' : 'waitingFolder',
      summary: { state: 'done' },
      checkpoints: { transcriptPart: 'speech' },
    })
  })

  it.each(['notConfigured', 'failed'])(
    '另一宿主不显示旧纪要，补生成后读取新纪要并保留手改 Markdown (%s)',
    async (reason) => {
      const desktop = setup()
      const extension = setup({ generate: async () => ({ ...summary, overview: '跨宿主补生成' }) })
      await saved(desktop)
      await saved(extension)
      const folder = desktop.folder
      extension.deps.folder = folder
      await folder.writeFile(`${DIR}/summary.md`, '用户手改的纪要')
      if (reason === 'notConfigured') desktop.services.llm = { ok: false, issue: 'notConfigured' }
      else
        vi.mocked(desktop.llm.generateObject).mockRejectedValueOnce(
          new ProviderError('unauthorized'),
        )
      const c = continuation(desktop)
      c.waiting.add('speech')
      await c.queue.append(MEETING_ID)
      await desktop.settle()
      expect((await folder.json(`${DIR}/.huilu-owner.json`)).summaryStale).toBe(true)
      expect((await folder.json(`${DIR}/summary.json`)).overview).toBe(summary.overview)
      const stale = await readMeetingDocument(folder, DIR, MEETING_ID)
      expect(stale.meeting.providers.llm).toBeUndefined()
      expect(stale.transcript?.segments).toHaveLength(4)
      expect(stale.summary).toBeUndefined()
      expect(stale.summaryStale).toBe(true)
      expect(stale.warnings).toEqual([])
      expect((await extension.job())?.append).toBeUndefined()
      folder.writes = []
      await extension.queue.enqueue(MEETING_ID)
      await extension.settle()
      expect(extension.llm.generateObject).toHaveBeenCalledOnce()
      expect(await folder.text(`${DIR}/summary.previous.md`)).toBe('用户手改的纪要')
      expect(folder.writes.indexOf(`${DIR}/summary.previous.md`)).toBeLessThan(
        folder.writes.indexOf(`${DIR}/summary.md`),
      )
      expect(await folder.text(`${DIR}/summary.md`)).toContain('跨宿主补生成')
      expect(await folder.json(`${DIR}/.huilu-owner.json`)).not.toHaveProperty('summaryStale')
      const regenerated = await readMeetingDocument(folder, DIR, MEETING_ID)
      expect(regenerated.summary?.overview).toBe('跨宿主补生成')
      expect(regenerated.summaryStale).toBeUndefined()
    },
  )

  it('普通补纪要时没有指纹也备份已有 Markdown，保留同名备份', async () => {
    const t = setup({ services: { llm: { ok: false, issue: 'notConfigured' } } })
    await saved(t)
    await t.folder.writeFile(`${DIR}/summary.md`, '没有指纹的手改内容')
    await t.folder.writeFile(`${DIR}/summary.previous.md`, '旧备份')
    t.services.llm = { ok: true, provider: t.llm, config: {} }
    await t.queue.enqueue(MEETING_ID)
    await t.settle()
    expect(await t.folder.text(`${DIR}/summary.previous.md`)).toBe('旧备份')
    expect(await t.folder.text(`${DIR}/summary.previous.2.md`)).toBe('没有指纹的手改内容')
    expect(await t.folder.text(`${DIR}/summary.md`)).toContain(summary.overview)
  })

  it.each(['直接重试', '静音续录', '改标题后静音续录'])(
    '新纪要写回失败后仍隐藏旧纪要，%s 写回成功才解除失效标记',
    async (retry) => {
      const t = setup()
      await saved(t)
      const c = continuation(t)
      const write = t.folder.writeFile.bind(t.folder)
      const intercepted = vi.spyOn(t.folder, 'writeFile').mockImplementation(async (path, data) => {
        if (path === `${DIR}/summary.json`) return
        await write(path, data)
      })
      vi.mocked(t.llm.generateObject).mockImplementationOnce(async (request) =>
        request.schema.parse({ ...summary, overview: '更新后的纪要' }),
      )
      c.waiting.add('speech')
      await c.queue.append(MEETING_ID)
      await t.settle()
      expect(await t.job()).toMatchObject({
        state: 'queued',
        error: { code: 'writeFailed' },
        summary: { state: 'done' },
      })
      expect(await t.folder.json(`${DIR}/.huilu-owner.json`)).toMatchObject({
        summaryStale: true,
        pending: 'summary.json',
      })
      expect((await readMeetingDocument(t.folder, DIR, MEETING_ID)).summary).toBeUndefined()
      intercepted.mockRestore()
      const edited = retry === '改标题后静音续录'
      const idle = t.onIdle()
      if (retry === '直接重试') {
        t.advance(60_000)
        c.queue.kick()
      } else {
        if (edited) {
          const path = `${DIR}/meeting.json`
          await t.folder.writeFile(
            path,
            JSON.stringify({ ...(await t.folder.json(path)), title: '新标题' }),
          )
        }
        vi.mocked(t.transcription.transcribe).mockResolvedValueOnce({
          language: 'zh',
          segments: [],
        })
        c.waiting.add('silent')
        await c.queue.append(MEETING_ID)
      }
      await idle
      expect((await t.job())?.state).toBe('done')
      const doc = await readMeetingDocument(t.folder, DIR, MEETING_ID)
      expect(doc.transcript?.segments).toHaveLength(4)
      expect(doc.summary?.overview).toBe(edited ? summary.overview : '更新后的纪要')
      expect(await t.folder.json(`${DIR}/.huilu-owner.json`)).not.toHaveProperty('summaryStale')
      expect(t.llm.generateObject).toHaveBeenCalledTimes(edited ? 2 : 1)
      if (edited)
        expect(vi.mocked(t.llm.generateObject).mock.calls[1]![0].prompt).toContain('新标题')
    },
  )

  it('普通补处理保留目录里更长的音视频，只补缺失文件', async () => {
    const t = setup({ services: { llm: { ok: false, issue: 'notConfigured' } } })
    await saved(t)
    const longer = new Blob([new Uint8Array(5000)])
    for (const name of ['video.mp4', 'audio.webm'])
      await t.folder.writeFile(`${DIR}/${name}`, longer)
    t.services.llm = { ok: true, provider: t.llm, config: {} }
    await t.queue.enqueue(MEETING_ID)
    await t.settle()
    for (const name of ['video.mp4', 'audio.webm'])
      expect(await t.folder.readFile(`${DIR}/${name}`)).toBe(longer)
    t.folder.files.delete(`${DIR}/audio.webm`)
    await t.queue.enqueue(MEETING_ID)
    await t.settle()
    expect((await t.folder.readFile(`${DIR}/audio.webm`))?.size).toBe(200)
    expect(await t.folder.readFile(`${DIR}/video.mp4`)).toBe(longer)
  })
})

describe('ProcessingQueue automatic titles', () => {
  const defaultTitle = 'Meeting_20260928_103000'
  const autoTitle = (m: Meeting) => m.title === defaultTitle

  it('saves the local title before authorization and reuses it without calling the LLM twice', async () => {
    const t = setup({
      meeting: meeting({ title: defaultTitle }),
      autoTitle,
      generate: async () => ({ ...summary, title: '  登录页/注册页评审  ' }),
    })
    t.folder.ready = false
    let idle = t.onIdle()
    await t.queue.enqueue(MEETING_ID, { auto: true })
    await idle
    expect(await t.job()).toMatchObject({ state: 'waitingFolder' })
    const title = '登录页/注册页评审'
    expect(t.source.meeting()).toMatchObject({ title, status: 'processing' })
    expect(await t.work.json(`${MEETING_ID}/summary.json`)).toMatchObject({ title })

    t.folder.ready = true
    idle = t.onIdle()
    await t.queue.onFolderAuthorized()
    await idle
    const dir = '2026-09-28_1030_登录页 注册页评审'
    expect(await t.job()).toMatchObject({ state: 'done', folderDir: dir })
    expect(await t.folder.json(`${dir}/meeting.json`)).toMatchObject({ title })
    expect(await t.folder.json(`${dir}/summary.json`)).toMatchObject({ title })
    expect(await t.folder.text(`${dir}/summary.md`)).toContain(`# ${title}\n`)
    expect(t.source.meeting()?.title).toBe(title)
    expect(t.llm.generateObject).toHaveBeenCalledOnce()
  })

  it.each([
    { initial: defaultTitle, autoTitle, expected: '登录页需求评审' },
    { initial: defaultTitle, autoTitle: undefined, expected: defaultTitle },
    { initial: '我的评审', autoTitle, expected: '我的评审' },
  ])('writes $initial as $expected', async ({ initial, autoTitle, expected }) => {
    const t = setup({
      meeting: meeting({ title: initial }),
      autoTitle,
      generate: async () => ({ ...summary, title: '登录页需求评审' }),
    })
    const idle = t.onIdle()
    await t.queue.enqueue(MEETING_ID)
    await idle
    const dir = `2026-09-28_1030_${expected}`
    expect(await t.job()).toMatchObject({ state: 'done', folderDir: dir })
    expect(await t.folder.json(`${dir}/meeting.json`)).toMatchObject({ title: expected })
    expect(await t.folder.text(`${dir}/summary.md`)).toContain(`# ${expected}\n`)
    expect(t.source.meeting()?.title).toBe(expected)
  })

  it.each([summary, { ...summary, title: ' \n ' }])(
    'omits a missing or blank title and keeps the original name (case %#)',
    async (result) => {
      const t = setup({ autoTitle: () => true, generate: async () => result })
      const idle = t.onIdle()
      await t.queue.enqueue(MEETING_ID)
      await idle
      expect(await t.job()).toMatchObject({ state: 'done', folderDir: DIR })
      expect(await t.work.json(`${MEETING_ID}/summary.json`)).not.toHaveProperty('title')
      expect(await t.folder.json(`${DIR}/summary.json`)).not.toHaveProperty('title')
      expect(t.source.meeting()?.title).toBe('需求评审')
    },
  )
})

describe('ProcessingQueue', () => {
  it('does not publish another completion when an earlier progress write resolves late', async () => {
    const t = setup()
    const put = t.jobs.put.bind(t.jobs)
    let release!: () => void
    const delayed = new Promise<void>((resolve) => {
      release = resolve
    })
    vi.spyOn(t.jobs, 'put').mockImplementation(async (job) => {
      await put(job)
      if (job.step === 'write' && job.state === 'running' && job.progress !== undefined) {
        await delayed
      }
    })
    const completed = vi.fn()
    const queue = new ProcessingQueue({
      ...t.deps,
      onChange(job) {
        if (job.state === 'done') {
          completed()
          release()
        }
      },
    })
    const idle = t.onIdle()
    await queue.enqueue(MEETING_ID)
    await idle
    expect(completed).toHaveBeenCalledOnce()
  })

  it('does not enqueue archived OPFS data or mutate its failed job', async () => {
    const t = setup({ meeting: meeting({ archived: true, status: 'failed' }) })
    expect(await t.queue.enqueue(MEETING_ID)).toEqual({ queued: false, reason: 'archived' })
    expect(await t.job()).toBeUndefined()
    expect(t.transcription.transcribe).not.toHaveBeenCalled()
    expect(t.source.meeting()?.status).toBe('failed')
  })
  it('uses the final folder archive flag over retained OPFS metadata on retry', async () => {
    const t = setup()
    await t.queue.start()
    await t.queue.enqueue(MEETING_ID)
    await t.settle()
    const path = `${(await t.job())!.folderDir}/meeting.json`
    const final = await t.folder.json(path)
    await t.folder.writeFile(path, JSON.stringify({ ...final, archived: true }))
    const before = await t.job()
    expect(await t.queue.enqueue(MEETING_ID)).toEqual({ queued: false, reason: 'archived' })
    expect(await t.job()).toEqual(before)
    expect(t.transcription.transcribe).toHaveBeenCalledOnce()
    t.queue.stop()
  })

  it.each(['silence', 'decodeFailure', 'signal'] as const)(
    'checks local audio before provider calls: %s',
    async (scenario) => {
      const inspect = vi.fn(async () => {
        if (scenario === 'decodeFailure') throw new Error('bad audio')
        return scenario === 'signal'
      })
      const t = setup({ audioHasSignal: inspect })
      await t.queue.start()
      await t.queue.enqueue(MEETING_ID)
      await t.settle()
      expect(inspect).toHaveBeenCalledOnce()
      if (scenario === 'signal') {
        expect((await t.job())?.state).toBe('done')
        expect(t.transcription.transcribe).toHaveBeenCalledOnce()
      } else {
        expect(await t.job()).toMatchObject({
          state: 'failed',
          attempts: 1,
          error: {
            code: scenario === 'silence' ? 'silentAudio' : 'audioInspectionFailed',
            retryable: false,
          },
        })
        expect(t.transcription.transcribe).not.toHaveBeenCalled()
        expect(t.llm.generateObject).not.toHaveBeenCalled()
        expect(t.work.files.size).toBe(0)
        expect(t.folder.files.size).toBe(0)
        expect(await t.source.readAudio(MEETING_ID)).toBeDefined()
      }
      await t.queue.stop()
    },
  )
  it.each(['list', 'save', 'partialSave'])(
    'retries folder reconciliation after a %s failure without stranding jobs',
    async (failure) => {
      const t = setup()
      t.deps.startRetryMs = 5
      await t.queue.start()
      await t.settle()
      const ids = failure === 'partialSave' ? [MEETING_ID, 'another-meeting'] : [MEETING_ID]
      vi.spyOn(t.source, 'readMeeting').mockImplementation(async (id) => meeting({ id }))
      for (const id of ids) {
        await t.jobs.put({
          meetingId: id,
          state: 'waitingFolder',
          attempts: 1,
          checkpoints: {},
          createdAt: 1,
          updatedAt: 1,
        })
      }
      if (failure === 'list') {
        vi.spyOn(t.jobs, 'list').mockRejectedValueOnce(new Error('idb failure'))
      } else {
        const put = t.jobs.put.bind(t.jobs)
        let failed = false
        vi.spyOn(t.jobs, 'put').mockImplementation(async (job) => {
          if (!failed && job.meetingId === ids.at(-1) && job.state === 'queued') {
            failed = true
            throw new Error('idb failure')
          }
          return put(job)
        })
      }
      try {
        const idle = t.onIdle()
        await expect(t.queue.onFolderAuthorized()).rejects.toThrow('idb failure')
        await idle
        for (const id of ids) expect(await t.jobs.get(id)).toMatchObject({ state: 'done' })
        expect(t.transcription.transcribe).toHaveBeenCalledTimes(ids.length)
      } finally {
        t.queue.stop()
      }
    },
  )

  it('runs a persisted job even when the initial source status update fails', async () => {
    const t = setup({ meeting: meeting({ status: 'failed' }) })
    vi.spyOn(t.source, 'writeMeeting').mockRejectedValueOnce(new Error('source write failed'))
    const idle = t.onIdle()
    await expect(t.queue.enqueue(MEETING_ID)).rejects.toThrow('source write failed')
    await idle
    expect(await t.job()).toMatchObject({ state: 'done' })
    t.queue.stop()
  })

  it('transcribes, summarizes and writes everything into the data folder', async () => {
    const t = setup()
    const idle = t.onIdle()
    expect(await t.queue.enqueue(MEETING_ID, { auto: true })).toMatchObject({ queued: true })
    await idle

    const job = await t.job()
    expect(job).toMatchObject({
      state: 'done',
      step: 'write',
      attempts: 1,
      folderDir: DIR,
      summary: { state: 'done' },
      transcriptionProviderId: 'fake-asr',
      llmProviderId: 'fake-llm',
    })
    expect(t.folder.writes.filter((p) => !p.endsWith('/.huilu-owner.json'))).toEqual([
      `${DIR}/video.mp4`,
      `${DIR}/audio.webm`,
      `${DIR}/transcript.json`,
      `${DIR}/summary.json`,
      `${DIR}/summary.md`,
      `${DIR}/meeting.json`,
    ])
    expect(await t.folder.json(`${DIR}/transcript.json`)).toEqual(transcript)
    const written = Summary.parse(await t.folder.json(`${DIR}/summary.json`))
    // 章节按时间排序并限制在会议时长内，未知发言人、空关键词被去掉
    expect(written.chapters.map((c) => c.startMs)).toEqual([760, 45_000])
    expect(written.speakerSummaries).toEqual([{ speakerId: '0', summary: '主持' }])
    expect(written.keywords).toEqual(['需求评审'])
    const md = await t.folder.text(`${DIR}/summary.md`)
    expect(md).toContain('# 需求评审')
    expect(md).toContain('## 待办事项')
    expect(md).toContain('- [ ] 出设计稿（负责人: 小王，截止: 周三）')
    expect(md).toContain('**发言人 1**: 主持')

    const folderMeeting = Meeting.parse(await t.folder.json(`${DIR}/meeting.json`))
    expect(folderMeeting).toMatchObject({
      id: MEETING_ID,
      status: 'ready',
      speakers: [
        { id: '0', name: '发言人 1' },
        { id: '1', name: '发言人 2' },
      ],
      providers: { transcription: 'fake-asr', llm: 'fake-llm' },
    })
    // API Key 等配置不写进数据文件夹
    for (const [, blob] of t.folder.files) expect(await blob.text()).not.toContain('"key"')
    expect(t.source.meeting()?.status).toBe('ready')

    // 大模型拿到带毫秒时间戳和发言人说明的逐字稿
    const request = vi.mocked(t.llm.generateObject).mock.calls[0]![0]
    expect(request.prompt).toContain('[00:00 | 760] 发言人 1: 我们开始今天的需求评审。')
    expect(request.prompt).toContain('发言人 2: speakerId = "1"')
    expect(request.system).toContain('简体中文')
  })

  it('never queues recordings without transcription audio', async () => {
    for (const t of [
      setup({
        meeting: meeting({ status: 'failed', media: { video: { mimeType: 'video/mp4' } } }),
      }),
      setup({ audio: null }),
    ]) {
      expect(await t.queue.enqueue(MEETING_ID)).toEqual({ queued: false, reason: 'noAudio' })
      expect(await t.queue.enqueue(MEETING_ID, { auto: true })).toEqual({
        queued: false,
        reason: 'noAudio',
      })
      expect(await t.jobs.list()).toEqual([])
      expect(t.transcription.transcribe).not.toHaveBeenCalled()
    }
  })

  it('only auto-queues when a transcription service is configured', async () => {
    const t = setup({ services: { transcription: { ok: false, issue: 'notConfigured' } } })
    expect(await t.queue.enqueue(MEETING_ID, { auto: true })).toEqual({
      queued: false,
      reason: 'notConfigured',
    })
    expect(await t.jobs.list()).toEqual([])
    expect(t.source.meeting()?.status).toBe('processing')

    // 用户在历史记录里点「补转写」但仍未配置：明确失败，不自动重试
    await t.queue.enqueue(MEETING_ID)
    await t.settle()
    expect(await t.job()).toMatchObject({
      state: 'failed',
      attempts: 1,
      error: { step: 'transcribe', code: 'transcriptionNotConfigured', retryable: false },
    })
    expect(t.source.meeting()?.status).toBe('failed')
  })

  it('keeps the transcript when no LLM is configured and adds the summary later', async () => {
    const t = setup({
      services: { llm: { ok: false, issue: 'notConfigured' } },
      autoTitle: () => true,
      generate: async () => ({ ...summary, title: '补生成的标题' }),
    })
    let idle = t.onIdle()
    await t.queue.enqueue(MEETING_ID, { auto: true })
    await idle
    expect(await t.job()).toMatchObject({
      state: 'done',
      summary: { state: 'skipped', reason: 'notConfigured' },
    })
    expect(t.folder.files.has(`${DIR}/transcript.json`)).toBe(true)
    expect(t.folder.files.has(`${DIR}/summary.md`)).toBe(false)
    expect((await t.folder.json(`${DIR}/meeting.json`)).providers).toEqual({
      transcription: 'fake-asr',
    })

    // 用户在结果页改了逐字稿（数据文件夹是唯一的真实数据）
    const editedTranscript = {
      ...transcript,
      segments: [{ ...transcript.segments[0]!, text: '用户修改后的逐字稿' }],
    }
    await t.folder.writeFile(`${DIR}/transcript.json`, JSON.stringify(editedTranscript))
    const editedMeeting = {
      ...(await t.folder.json(`${DIR}/meeting.json`)),
      title: '用户新标题',
      speakers: [{ id: '0', name: '自定义名字' }],
    }
    await t.folder.writeFile(`${DIR}/meeting.json`, JSON.stringify(editedMeeting))
    t.services.llm = { ok: true, provider: t.llm, config: {} }
    t.folder.writes = []
    idle = t.onIdle()
    await t.queue.enqueue(MEETING_ID)
    await idle
    expect(await t.job()).toMatchObject({ state: 'done', summary: { state: 'done' } })
    expect(t.transcription.transcribe).toHaveBeenCalledTimes(1)
    // 音视频大小没变不重写，已存在的逐字稿不覆盖
    expect(t.folder.writes.filter((p) => !p.endsWith('/.huilu-owner.json'))).toEqual([
      `${DIR}/summary.json`,
      `${DIR}/summary.md`,
      `${DIR}/meeting.json`,
    ])
    expect(await t.folder.json(`${DIR}/transcript.json`)).toEqual(editedTranscript)
    expect(await t.folder.json(`${DIR}/meeting.json`)).toMatchObject({ title: '用户新标题' })
    expect(await t.folder.text(`${DIR}/summary.md`)).toContain('# 用户新标题\n')
    expect(t.source.meeting()?.title).toBe('用户新标题')
    const request = vi.mocked(t.llm.generateObject).mock.calls[0]![0]
    expect(request.prompt).toContain('用户修改后的逐字稿')
    expect(request.prompt).toContain('用户新标题')
    expect(request.prompt).toContain('自定义名字')
    expect(request.prompt).not.toContain('我们开始今天的需求评审')
  })

  it('waits for folder authorization without losing results, then writes them', async () => {
    const t = setup()
    t.folder.ready = false
    await t.queue.enqueue(MEETING_ID, { auto: true })
    await t.settle()
    expect(await t.job()).toMatchObject({ state: 'waitingFolder', step: 'write' })
    expect(await t.work.json(`${MEETING_ID}/transcript.json`)).toEqual(transcript)
    expect(await t.work.json(`${MEETING_ID}/summary.json`)).toBeDefined()
    expect(await t.queue.isBusy()).toBe(false)
    expect(t.source.meeting()?.status).toBe('processing')

    t.folder.ready = true
    const idle = t.onIdle()
    await t.queue.onFolderAuthorized()
    await idle
    expect(await t.job()).toMatchObject({ state: 'done' })
    expect(t.transcription.transcribe).toHaveBeenCalledTimes(1)
    expect(t.llm.generateObject).toHaveBeenCalledTimes(1)
    expect(t.folder.files.has(`${DIR}/meeting.json`)).toBe(true)
  })

  it('treats a permission loss during the write as waiting for authorization', async () => {
    const t = setup()
    t.folder.writeFile = async () => {
      throw new DOMException('The request is not allowed', 'NotAllowedError')
    }
    await t.queue.enqueue(MEETING_ID)
    await t.settle()
    expect(await t.job()).toMatchObject({ state: 'waitingFolder' })
  })

  it('retries rate limits with back-off and Retry-After', async () => {
    let calls = 0
    const t = setup({
      transcribe: async () => {
        if (++calls === 1) throw new ProviderError('rateLimited', 'slow down', 429, 90_000)
        return transcript
      },
    })
    await t.queue.enqueue(MEETING_ID)
    await t.settle()
    const waiting = await t.job()
    expect(waiting).toMatchObject({
      state: 'queued',
      attempts: 1,
      nextAttemptAt: 1_000_000 + 90_000,
      error: { step: 'transcribe', code: 'rateLimited', detail: 'slow down', retryable: true },
    })
    expect(await t.queue.isBusy()).toBe(true)

    t.advance(90_000)
    const idle = t.onIdle()
    t.queue.kick()
    await idle
    expect(await t.job()).toMatchObject({ state: 'done', attempts: 2, error: undefined })
  })

  /** 用户手测时智谱返回的原始响应体（HTTP 429 + 业务码 1113） */
  const ZHIPU_1113 = '{"error":{"code":"1113","message":"余额不足或无可用资源包,请充值。"}}'

  it('stops at a balance error in the summary step and resumes there after a manual retry', async () => {
    let broke = true
    const t = setup({
      generate: async () => {
        if (broke)
          throw new ProviderError(
            'quotaExceeded',
            '1113: 余额不足或无可用资源包,请充值。',
            429,
            30_000,
          )
        return summary
      },
    })
    let idle = t.onIdle()
    await t.queue.enqueue(MEETING_ID)
    await idle
    expect(await t.job()).toMatchObject({
      state: 'failed',
      attempts: 1,
      nextAttemptAt: undefined,
      error: { step: 'summarize', code: 'quotaExceeded', retryable: false },
    })
    expect(t.source.meeting()?.status).toBe('failed')
    expect(await t.queue.isBusy()).toBe(false)
    expect(t.transcription.transcribe).toHaveBeenCalledTimes(1)

    // 用户充值 / 换了服务后手动重试：从纪要继续，不重新转写
    broke = false
    idle = t.onIdle()
    await t.queue.enqueue(MEETING_ID)
    await idle
    expect(await t.job()).toMatchObject({ state: 'done', summary: { state: 'done' } })
    expect(t.transcription.transcribe).toHaveBeenCalledTimes(1)
    expect(t.llm.generateObject).toHaveBeenCalledTimes(2)
  })

  it('reclassifies a persisted legacy 1113 rate-limit retry on startup and cancels the timer', async () => {
    // 旧版本：1113 被当作限流，任务排队等待自动重试（逐字稿已在 OPFS）
    let legacy = true
    const t = setup({
      generate: async () => {
        if (legacy) throw new ProviderError('rateLimited', ZHIPU_1113, 429)
        return summary
      },
    })
    await t.queue.enqueue(MEETING_ID)
    await t.settle()
    t.queue.stop()
    expect(await t.job()).toMatchObject({
      state: 'queued',
      nextAttemptAt: expect.any(Number),
      error: { step: 'summarize', code: 'rateLimited', detail: ZHIPU_1113, retryable: true },
    })
    legacy = false

    // 升级后离屏文档启动：改为需要用户处理的失败，不再调用大模型
    t.advance(24 * 3600_000)
    const upgraded = new ProcessingQueue(t.deps)
    await upgraded.start()
    await t.settle()
    expect(await t.job()).toMatchObject({
      state: 'failed',
      nextAttemptAt: undefined,
      error: {
        step: 'summarize',
        code: 'quotaExceeded',
        detail: '1113: 余额不足或无可用资源包,请充值。',
        retryable: false,
      },
    })
    expect(t.source.meeting()?.status).toBe('failed')
    expect(t.llm.generateObject).toHaveBeenCalledTimes(1)
    expect(await upgraded.isBusy()).toBe(false)

    // 手动重试：从纪要继续
    const idle = t.onIdle()
    await upgraded.enqueue(MEETING_ID)
    await idle
    expect(await t.job()).toMatchObject({ state: 'done', summary: { state: 'done' } })
    expect(t.transcription.transcribe).toHaveBeenCalledTimes(1)
    upgraded.stop()
  })

  it.each([
    ['a genuine rate limit', 'Rate limit reached'],
    ['a Zhipu 1302 rate limit', '{"error":{"code":"1302","message":"您的账户已达到速率限制"}}'],
    ['an unrecognized detail', '余额不足'],
  ])('leaves %s persisted by an older version scheduled for retry', async (_name, detail) => {
    const t = setup()
    const job = {
      meetingId: MEETING_ID,
      state: 'queued' as const,
      step: 'summarize' as const,
      attempts: 1,
      nextAttemptAt: 2_000_000,
      error: { step: 'summarize' as const, code: 'rateLimited', detail, retryable: true },
      checkpoints: {},
      createdAt: 1,
      updatedAt: 1,
    }
    await t.jobs.put(job)
    vi.spyOn(t.queue, 'kick').mockImplementation(() => {})
    await t.queue.start()
    expect(await t.job()).toMatchObject({
      state: 'queued',
      nextAttemptAt: 2_000_000,
      error: { code: 'rateLimited', detail },
    })
  })

  it('stops after the automatic attempts are used up and allows a manual retry', async () => {
    let fail = true
    const t = setup({
      transcribe: async () => {
        if (fail) throw new ProviderError('server', 'bad gateway', 502)
        return transcript
      },
    })
    await t.queue.enqueue(MEETING_ID)
    for (let i = 0; i < MAX_AUTO_ATTEMPTS; i++) {
      await t.settle()
      t.advance(10 * 60_000)
      t.queue.kick()
    }
    await t.settle()
    expect(await t.job()).toMatchObject({
      state: 'failed',
      attempts: MAX_AUTO_ATTEMPTS,
      error: { code: 'server', retryable: false },
    })
    expect(t.transcription.transcribe).toHaveBeenCalledTimes(MAX_AUTO_ATTEMPTS)
    expect(t.source.meeting()?.status).toBe('failed')

    fail = false
    const idle = t.onIdle()
    await t.queue.enqueue(MEETING_ID)
    expect(t.source.meeting()?.status).toBe('processing')
    await idle
    expect(await t.job()).toMatchObject({ state: 'done', attempts: 1 })
  })

  it('does not retry configuration errors automatically', async () => {
    const t = setup({
      transcribe: async () => {
        throw new ProviderError('unauthorized', 'InvalidApiKey', 401)
      },
    })
    await t.queue.enqueue(MEETING_ID)
    await t.settle()
    expect(await t.job()).toMatchObject({
      state: 'failed',
      attempts: 1,
      error: { code: 'unauthorized', detail: 'InvalidApiKey' },
    })
  })

  it('resumes an interrupted job from its provider checkpoint after a restart', async () => {
    const t = setup({
      transcribe: async (_input, _config, ctx) => {
        expect(ctx.checkpoint?.get()).toEqual({ taskId: 'task-1' })
        return transcript
      },
    })
    // 上一个离屏文档在轮询途中被关闭（浏览器退出）
    await t.jobs.put({
      meetingId: MEETING_ID,
      state: 'running',
      step: 'transcribe',
      attempts: 1,
      checkpoints: {
        transcriptionBinding: await fingerprint({
          version: 1,
          provider: 'fake-asr',
          config: { key: 'x' },
          input: { mimeType: 'audio/webm;codecs=opus', durationMs: 45000, language: 'zh' },
          size: 200,
        }),
        'transcribe:fake-asr': { taskId: 'task-1' },
      },
      createdAt: 1,
      updatedAt: 1,
    })
    const idle = t.onIdle()
    await t.queue.start()
    await idle
    expect(await t.job()).toMatchObject({ state: 'done' })
    expect(t.transcription.transcribe).toHaveBeenCalledTimes(1)
  })

  it('does not spend the retry budget on repeated interrupted executions', async () => {
    const t = setup({
      transcribe: async () => {
        throw new ProviderError('timeout')
      },
    })
    // Persist the state that a process killed after #run's increment leaves behind.
    await t.jobs.put({
      meetingId: MEETING_ID,
      state: 'running',
      attempts: 1,
      checkpoints: {},
      createdAt: 1,
      updatedAt: 1,
    })
    for (let i = 0; i < 6; i++) {
      const q = new ProcessingQueue(t.deps)
      vi.spyOn(q, 'kick').mockImplementation(() => {})
      await q.start()
      expect(await t.job()).toMatchObject({ state: 'queued', attempts: 0 })
      await t.jobs.put({ ...(await t.job())!, state: 'running', attempts: 1 })
    }
    await t.queue.start()
    await t.settle()
    expect(await t.job()).toMatchObject({
      state: 'queued',
      attempts: 1,
      error: { code: 'timeout', retryable: true },
    })
    t.queue.stop()
  })

  it('retries startup recovery after reading the jobs fails, then finishes the interrupted job', async () => {
    const t = setup()
    t.deps.startRetryMs = 60_000
    await t.jobs.put({
      meetingId: MEETING_ID,
      state: 'running',
      attempts: 2,
      checkpoints: {},
      createdAt: 1,
      updatedAt: 1,
    })
    const list = vi.spyOn(t.jobs, 'list').mockRejectedValueOnce(new Error('IndexedDB unavailable'))
    await expect(t.queue.start()).rejects.toThrow('IndexedDB unavailable')
    expect(await t.job()).toMatchObject({ state: 'running', attempts: 2 })
    // offscreen:process 再次调用 start()：重新恢复，而不是只 kick 已卡住的 running 任务
    const idle = t.onIdle()
    await t.queue.start()
    await idle
    expect(list).toHaveBeenCalled()
    expect(await t.job()).toMatchObject({ state: 'done', attempts: 2 })
    expect(await t.queue.isBusy()).toBe(false)
    t.queue.stop()
  })

  it('retries startup recovery on its own after a folder permission check fails', async () => {
    const t = setup()
    t.deps.startRetryMs = 5
    await t.jobs.put({
      meetingId: MEETING_ID,
      state: 'waitingFolder',
      attempts: 1,
      checkpoints: {},
      createdAt: 1,
      updatedAt: 1,
    })
    vi.spyOn(t.folder, 'isReady').mockRejectedValueOnce(new Error('permission query failed'))
    const idle = t.onIdle()
    await expect(t.queue.start()).rejects.toThrow('permission query failed')
    await idle
    expect(await t.job()).toMatchObject({ state: 'done' })
    t.queue.stop()
  })

  it('does not refund attempts twice for concurrent or partially completed recovery', async () => {
    const t = setup()
    t.deps.startRetryMs = 60_000
    for (const meetingId of ['a', 'b']) {
      await t.jobs.put({
        meetingId,
        state: 'running',
        attempts: 3,
        checkpoints: {},
        createdAt: 1,
        updatedAt: 1,
      })
    }
    const put = t.jobs.put.bind(t.jobs)
    let failB = true
    vi.spyOn(t.jobs, 'put').mockImplementation(async (job) => {
      if (job.meetingId === 'b' && failB) {
        failB = false
        throw new Error('write failed')
      }
      return put(job)
    })
    const kick = vi.spyOn(t.queue, 'kick').mockImplementation(() => {})
    await expect(t.queue.start()).rejects.toThrow('write failed')
    expect(await t.jobs.get('a')).toMatchObject({ state: 'queued', attempts: 2 })
    expect(await t.jobs.get('b')).toMatchObject({ state: 'running', attempts: 3 })
    await Promise.all([t.queue.start(), t.queue.start()])
    expect(await t.jobs.get('a')).toMatchObject({ state: 'queued', attempts: 2 })
    expect(await t.jobs.get('b')).toMatchObject({ state: 'queued', attempts: 2 })
    // 恢复完成后再调用只触发队列，不再改动任务
    await t.queue.start()
    expect(await t.jobs.get('a')).toMatchObject({ attempts: 2 })
    expect(kick).toHaveBeenCalled()
    t.queue.stop()
  })

  it('reschedules the pump after listing jobs fails instead of stalling', async () => {
    const t = setup()
    const list = t.jobs.list.bind(t.jobs)
    let failures = 1
    vi.spyOn(t.jobs, 'list').mockImplementation(async () => {
      if (failures-- > 0) throw new Error('IndexedDB transaction aborted')
      return list()
    })
    const idle = t.onIdle()
    await t.queue.enqueue(MEETING_ID)
    await idle
    expect(await t.job()).toMatchObject({ state: 'done', attempts: 1 })
    expect(t.transcription.transcribe).toHaveBeenCalledTimes(1)
    t.queue.stop()
  })

  it('clears the current job and retries when marking it running fails', async () => {
    const t = setup()
    const put = t.jobs.put.bind(t.jobs)
    let failRunning = true
    vi.spyOn(t.jobs, 'put').mockImplementation(async (job) => {
      if (job.state === 'running' && failRunning) {
        failRunning = false
        throw new Error('QuotaExceededError')
      }
      return put(job)
    })
    const idle = t.onIdle()
    await t.queue.enqueue(MEETING_ID)
    await idle
    expect(await t.job()).toMatchObject({ state: 'done' })
    expect(t.transcription.transcribe).toHaveBeenCalledTimes(1)
    expect(await t.queue.isBusy()).toBe(false)
    t.queue.stop()
  })

  it('requeues a job left running when saving its result fails, without transcribing again', async () => {
    const t = setup()
    const put = t.jobs.put.bind(t.jobs)
    // 保存 done 失败，随后 #fail 记录这次失败时存储仍不可用：持久化状态停在 running
    let failing = 0
    let armed = true
    vi.spyOn(t.jobs, 'put').mockImplementation(async (job) => {
      if (job.state === 'done' && armed) {
        armed = false
        failing = 2
      }
      if (failing > 0) {
        failing--
        throw new Error('IndexedDB write failed')
      }
      return put(job)
    })
    const idle = t.onIdle()
    await t.queue.enqueue(MEETING_ID)
    await idle
    expect(await t.job()).toMatchObject({ state: 'done', attempts: 2 })
    expect(t.transcription.transcribe).toHaveBeenCalledTimes(1)
    expect(t.llm.generateObject).toHaveBeenCalledTimes(1)
    t.queue.stop()
  })

  it('backs off on persistent storage failures and stops retrying after stop()', async () => {
    const t = setup()
    t.deps.storageRetryMs = 10
    await t.jobs.put({
      meetingId: MEETING_ID,
      state: 'queued',
      attempts: 0,
      checkpoints: {},
      createdAt: 1,
      updatedAt: 1,
    })
    const list = vi.spyOn(t.jobs, 'list').mockRejectedValue(new Error('IndexedDB unavailable'))
    t.queue.kick()
    await new Promise((r) => setTimeout(r, 120))
    // 间隔 10 / 20 / 40 / 80 ms：120 ms 内最多约 4 轮（每轮执行循环与 isBusy 各读一次），而不是忙循环
    const calls = list.mock.calls.length
    expect(calls).toBeGreaterThanOrEqual(2)
    expect(calls).toBeLessThanOrEqual(10)
    t.queue.stop()
    const stoppedAt = list.mock.calls.length
    await new Promise((r) => setTimeout(r, 200))
    expect(list.mock.calls.length).toBe(stoppedAt)

    // 存储恢复后重新启动：继续执行
    list.mockRestore()
    const idle = t.onIdle()
    await t.queue.start()
    await idle
    expect(await t.job()).toMatchObject({ state: 'done' })
    t.queue.stop()
  })

  it.each([true, false])(
    'reconciles waiting jobs against actual folder permission (%s)',
    async (ready) => {
      const t = setup()
      t.folder.ready = false
      await t.queue.enqueue(MEETING_ID)
      await t.settle()
      t.queue.stop()
      t.folder.ready = ready
      const q = new ProcessingQueue(t.deps)
      await q.start()
      await t.settle()
      expect(await t.job()).toMatchObject({ state: ready ? 'done' : 'waitingFolder' })
      expect(t.transcription.transcribe).toHaveBeenCalledTimes(1)
      q.stop()
    },
  )

  it('returns to the queue without counting an attempt when stopped', async () => {
    let release!: () => void
    const t = setup({
      transcribe: (_input, _config, ctx) =>
        new Promise((_resolve, reject) => {
          release = () => reject(new ProviderError('aborted'))
          if (ctx.signal.aborted) release()
          ctx.signal.addEventListener('abort', () => release())
        }),
    })
    await t.queue.enqueue(MEETING_ID)
    await vi.waitFor(async () => expect((await t.job())?.state).toBe('running'))
    t.queue.stop()
    await t.settle()
    expect(await t.job()).toMatchObject({ state: 'queued', attempts: 0 })
  })

  it('splits audio over the provider limit and merges the timeline, reusing finished pieces', async () => {
    const plan = vi.fn(async () => [0, 10, 20, 25])
    const cut = vi.fn(async (_blob: Blob, start: number, end: number) => ({
      blob: new Blob([new Uint8Array(Math.round((end - start) * 8))]),
      mimeType: 'audio/webm;codecs=opus',
    }))
    let calls = 0
    const t = setup({
      maxFileBytes: 100,
      splitter: { plan, cut },
      transcribe: async (input) => {
        calls++
        if (calls === 3) throw new ProviderError('network', 'offline')
        return {
          language: 'zh',
          segments: [
            { startMs: 500, endMs: 1500, speakerId: '0', text: `片段${input.durationMs}` },
          ],
        }
      },
    })
    await t.queue.enqueue(MEETING_ID)
    await t.settle()
    expect(await t.job()).toMatchObject({ state: 'queued', error: { code: 'network' } })
    expect(plan).toHaveBeenCalledWith(expect.any(Blob), 90)

    t.advance(60_000)
    const idle = t.onIdle()
    t.queue.kick()
    await idle
    expect(plan).toHaveBeenCalledTimes(1)
    // 第 1、2 片的结果已保存，重试只转写第 3 片
    expect(calls).toBe(4)
    expect(cut.mock.calls.map((c) => [c[1], c[2]])).toEqual([
      [0, 10],
      [10, 20],
      [20, 25],
      [20, 25],
    ])
    const merged = Transcript.parse(await t.work.json(`${MEETING_ID}/transcript.json`))
    expect(merged.segments.map((s) => [s.startMs, s.endMs, s.text])).toEqual([
      [500, 1500, '片段10000'],
      [10_500, 11_500, '片段10000'],
      [20_500, 21_500, '片段5000'],
    ])
  })

  it.each(['model', 'baseUrl', 'apiKey', 'plan', 'invalidPlan', 'unchanged'])(
    'binds pieces and provider checkpoints to configuration and split plan: %s',
    async (change) => {
      let fail = true
      let calls = 0
      const plan = vi.fn(async () => [0, 10, 20])
      const t = setup({
        maxFileBytes: 100,
        splitter: {
          plan,
          cut: async () => ({ blob: new Blob(['piece']), mimeType: 'audio/webm' }),
        },
        transcribe: async (_input, _config, ctx) => {
          calls++
          if (calls === 2 && fail) {
            await ctx.checkpoint?.set({ taskId: 'old-task' })
            throw new ProviderError('network')
          }
          if (!fail)
            expect(ctx.checkpoint?.get()).toEqual(
              change === 'unchanged' ? { taskId: 'old-task' } : undefined,
            )
          return transcript
        },
      })
      const config = { model: 'old-model', baseUrl: 'https://old.invalid', apiKey: 'secret-old' }
      t.services.transcription = { ok: true, provider: t.transcription, config }
      await t.queue.enqueue(MEETING_ID)
      await t.settle()
      expect(calls).toBe(2)
      fail = false
      if (['model', 'baseUrl', 'apiKey'].includes(change)) {
        t.services.transcription = {
          ok: true,
          provider: t.transcription,
          config: { ...config, [change]: 'changed-secret' },
        }
      } else if (change === 'plan' || change === 'invalidPlan') {
        const job = (await t.job())!
        job.checkpoints['split:90'] = change === 'plan' ? [0, 5, 20] : [0, 10, 10]
        if (change === 'invalidPlan') plan.mockResolvedValue([0, 5, 20])
        await t.jobs.put(job)
      } else {
        t.services.transcription = {
          ok: true,
          provider: t.transcription,
          config: { apiKey: config.apiKey, baseUrl: config.baseUrl, model: config.model },
        }
      }
      t.advance(60000)
      t.queue.kick()
      await t.settle()
      expect(await t.job()).toMatchObject({ state: 'done' })
      expect(calls).toBe(change === 'unchanged' ? 3 : 4)
      for (const blob of t.work.files.values()) {
        expect(await blob.text()).not.toContain('secret-old')
        expect(await blob.text()).not.toContain('changed-secret')
      }
      expect(JSON.stringify(await t.job())).not.toContain('secret-old')
      expect(JSON.stringify(await t.job())).not.toContain('changed-secret')
    },
  )

  it('discards legacy unbound checkpoints rather than sending them to a new configuration', async () => {
    const t = setup({
      transcribe: async (_input, _config, ctx) => {
        expect(ctx.checkpoint?.get()).toBeUndefined()
        return transcript
      },
    })
    await t.jobs.put({
      meetingId: MEETING_ID,
      state: 'running',
      attempts: 1,
      checkpoints: { 'transcribe:fake-asr': { taskId: 'legacy' } },
      createdAt: 1,
      updatedAt: 1,
    })
    await t.queue.start()
    await t.settle()
    expect(await t.job()).toMatchObject({ state: 'done' })
  })

  it('does not overwrite another meeting that owns the same folder name', async () => {
    const t = setup()
    await t.folder.writeFile(`${DIR}/meeting.json`, JSON.stringify({ id: 'someone-else' }))
    const idle = t.onIdle()
    await t.queue.enqueue(MEETING_ID)
    await idle
    expect(await t.job()).toMatchObject({ state: 'done', folderDir: `${DIR} (2)` })
    expect(await t.folder.json(`${DIR}/meeting.json`)).toEqual({ id: 'someone-else' })
    expect(t.folder.files.has(`${DIR} (2)/transcript.json`)).toBe(true)
  })

  it('skips a candidate folder name occupied by a regular file', async () => {
    const t = setup()
    const read = t.folder.readFile.bind(t.folder)
    vi.spyOn(t.folder, 'readFile').mockImplementation(async (path) => {
      // `${DIR}` is a file at the root: traversing it as a directory fails like the real API.
      if (path.startsWith(`${DIR}/`)) throw new DOMException('not a directory', 'TypeMismatchError')
      return read(path)
    })
    const idle = t.onIdle()
    await t.queue.enqueue(MEETING_ID)
    await idle
    expect(await t.job()).toMatchObject({ state: 'done', folderDir: `${DIR} (2)` })
    expect(t.folder.files.has(`${DIR} (2)/meeting.json`)).toBe(true)
    expect(t.folder.writes.some((p) => p.startsWith(`${DIR}/`))).toBe(false)
  })

  it.each([
    [
      'an IO error',
      () => new DOMException('disk error', 'NotReadableError'),
      { error: { code: 'writeFailed' } },
    ],
    ['a permission loss', () => new FolderNotReadyError('prompt'), { state: 'waitingFolder' }],
  ])('does not skip a candidate folder on %s', async (_name, error, expected) => {
    const t = setup()
    const read = t.folder.readFile.bind(t.folder)
    vi.spyOn(t.folder, 'readFile').mockImplementation(async (path) => {
      if (path === `${DIR}/meeting.json`) throw error()
      return read(path)
    })
    await t.queue.enqueue(MEETING_ID)
    await t.settle()
    const job = await t.job()
    expect(job).toMatchObject(expected)
    expect(job?.state).not.toBe('done')
    expect(job?.folderDir).toBeUndefined()
    expect(t.folder.writes.some((p) => p.startsWith(`${DIR} (2)/`))).toBe(false)
    t.queue.stop()
  })

  it('rechecks a cached directory after switching to a folder owned by another meeting', async () => {
    const t = setup()
    let idle = t.onIdle()
    await t.queue.enqueue(MEETING_ID)
    await idle
    // The user selects a different root containing an identically named directory.
    t.folder.files.clear()
    const other = meeting({ id: 'other', title: 'Do not overwrite', status: 'ready' })
    await t.folder.writeFile(`${DIR}/meeting.json`, JSON.stringify(other))
    await t.folder.writeFile(`${DIR}/audio.webm`, 'unrelated audio')
    idle = t.onIdle()
    await t.queue.enqueue(MEETING_ID)
    await idle
    expect(await t.job()).toMatchObject({
      state: 'failed',
      error: { code: 'sourceDataUnavailable' },
    })
    expect(await t.folder.json(`${DIR}/meeting.json`)).toEqual(other)
    expect(await t.folder.text(`${DIR}/audio.webm`)).toBe('unrelated audio')
    expect(t.transcription.transcribe).toHaveBeenCalledTimes(1)
  })

  it('reserves a partial directory before a failed write so another job cannot adopt it', async () => {
    const first = setup()
    const write = first.folder.writeFile.bind(first.folder)
    vi.spyOn(first.folder, 'writeFile').mockImplementation(async (path, data) => {
      if (path.endsWith('/summary.md')) throw new Error('disk unavailable')
      await write(path, data)
    })
    await first.queue.enqueue(MEETING_ID)
    await first.settle()
    first.queue.stop()
    expect(first.folder.files.has(`${DIR}/meeting.json`)).toBe(false)
    expect(await first.folder.json(`${DIR}/.huilu-owner.json`)).toMatchObject({ id: MEETING_ID })
    vi.mocked(first.folder.writeFile).mockImplementation(write)
    const second = setup({ meeting: meeting({ id: 'second' }) })
    second.deps.folder = first.folder
    const idle = second.onIdle()
    await second.queue.enqueue('second')
    await idle
    expect(await second.jobs.get('second')).toMatchObject({
      state: 'done',
      folderDir: `${DIR} (2)`,
    })
    expect(await first.folder.json(`${DIR}/.huilu-owner.json`)).toMatchObject({ id: MEETING_ID })
  })

  it('preserves unowned partial artifacts instead of mixing them into a new meeting', async () => {
    const t = setup()
    await t.folder.writeFile(`${DIR}/transcript.json`, 'unrelated partial transcript')
    const idle = t.onIdle()
    await t.queue.enqueue(MEETING_ID)
    await idle
    expect(await t.job()).toMatchObject({ state: 'done', folderDir: `${DIR} (2)` })
    expect(await t.folder.text(`${DIR}/transcript.json`)).toBe('unrelated partial transcript')
  })

  it.each(['notes.md', 'video.webm', 'audio.m4a', 'empty-subdirectory/'])(
    'does not claim a directory containing unrelated %s',
    async (name) => {
      const t = setup()
      if (name.endsWith('/')) t.folder.directories.add(`${DIR}/${name}`)
      else await t.folder.writeFile(`${DIR}/${name}`, 'untouched')
      await t.queue.enqueue(MEETING_ID)
      await t.settle()
      expect(await t.job()).toMatchObject({ state: 'done', folderDir: `${DIR} (2)` })
      expect(t.folder.files.has(`${DIR}/.huilu-owner.json`)).toBe(false)
      if (!name.endsWith('/')) expect(await t.folder.text(`${DIR}/${name}`)).toBe('untouched')
    },
  )

  it.each(['transcript.json', 'summary.json', 'summary.md'])(
    'repairs empty and partial %s after a failed or silently incomplete write',
    async (name) => {
      for (const partial of ['', '{"partial":', '# cut off']) {
        const t = setup()
        const write = t.folder.writeFile.bind(t.folder)
        let failed = false
        vi.spyOn(t.folder, 'writeFile').mockImplementation(async (path, data) => {
          if (path === `${DIR}/${name}` && !failed) {
            failed = true
            await write(path, partial)
            if (partial !== '# cut off') throw new Error('disk full')
            return
          }
          await write(path, data)
        })
        await t.queue.enqueue(MEETING_ID)
        await t.settle()
        expect(await t.job()).toMatchObject({ state: 'queued', error: { code: 'writeFailed' } })
        expect(t.folder.files.has(`${DIR}/meeting.json`)).toBe(false)
        t.advance(60000)
        t.queue.kick()
        await t.settle()
        expect(await t.job()).toMatchObject({ state: 'done' })
        expect(Transcript.parse(await t.folder.json(`${DIR}/transcript.json`))).toEqual(transcript)
        expect(Summary.safeParse(await t.folder.json(`${DIR}/summary.json`)).success).toBe(true)
        expect(await t.folder.text(`${DIR}/summary.md`)).toContain('## 待办事项')
        expect(t.transcription.transcribe).toHaveBeenCalledTimes(1)
        expect(t.llm.generateObject).toHaveBeenCalledTimes(1)
      }
    },
  )

  it('repairs a partial summary backfill even with an existing ready meeting.json', async () => {
    const t = setup({ services: { llm: { ok: false, issue: 'notConfigured' } } })
    await t.queue.enqueue(MEETING_ID)
    await t.settle()
    t.services.llm = { ok: true, provider: t.llm, config: {} }
    const write = t.folder.writeFile.bind(t.folder)
    let failed = false
    vi.spyOn(t.folder, 'writeFile').mockImplementation(async (path, data) => {
      if (path.endsWith('/summary.md') && !failed) {
        failed = true
        await write(path, '# truncated')
        throw new Error('disk full')
      }
      await write(path, data)
    })
    await t.queue.enqueue(MEETING_ID)
    await t.settle()
    expect(await t.job()).toMatchObject({ state: 'queued' })
    t.advance(60000)
    t.queue.kick()
    await t.settle()
    expect(await t.job()).toMatchObject({ state: 'done' })
    expect(await t.folder.text(`${DIR}/summary.md`)).toContain('## 待办事项')
    expect(t.folder.files.has(`${DIR}/summary.previous.md`)).toBe(false)
    expect(t.llm.generateObject).toHaveBeenCalledTimes(1)

    const editedSummary = { ...summary, overview: '用户修改的概要' }
    await write(`${DIR}/summary.json`, JSON.stringify(editedSummary))
    await write(`${DIR}/summary.md`, '# 用户自行整理的纪要')
    await t.queue.enqueue(MEETING_ID)
    await t.settle()
    expect(await t.folder.json(`${DIR}/summary.json`)).toEqual(editedSummary)
    expect(await t.folder.text(`${DIR}/summary.md`)).toBe('# 用户自行整理的纪要')
    expect(t.llm.generateObject).toHaveBeenCalledTimes(1)
  })

  it('regenerates an uncommitted summary when the authoritative transcript changes before retry', async () => {
    const t = setup({ services: { llm: { ok: false, issue: 'notConfigured' } } })
    await t.queue.enqueue(MEETING_ID)
    await t.settle()
    t.services.llm = { ok: true, provider: t.llm, config: {} }
    const write = t.folder.writeFile.bind(t.folder)
    let fail = true
    vi.spyOn(t.folder, 'writeFile').mockImplementation(async (path, data) => {
      if (path.endsWith('/meeting.json') && fail) throw new Error('disk full')
      await write(path, data)
    })
    await t.queue.enqueue(MEETING_ID)
    await t.settle()
    expect(await t.job()).toMatchObject({ state: 'queued' })
    await write(
      `${DIR}/transcript.json`,
      JSON.stringify({ ...transcript, segments: [{ ...transcript.segments[0]!, text: '新输入' }] }),
    )
    vi.mocked(t.llm.generateObject).mockImplementation(async (request) => {
      expect(request.prompt).toContain('新输入')
      return request.schema.parse({ ...summary, overview: '新输入的概要' })
    })
    fail = false
    t.advance(60000)
    t.queue.kick()
    await t.settle()
    expect(await t.job()).toMatchObject({ state: 'done' })
    expect((await t.folder.json(`${DIR}/summary.json`)).overview).toBe('新输入的概要')
    expect(await t.folder.text(`${DIR}/summary.md`)).toContain('新输入的概要')
    expect(t.llm.generateObject).toHaveBeenCalledTimes(2)
  })

  it.each(['permission', 'missing', 'corruptTranscript', 'corruptMetadata', 'wrongOwner'])(
    'never falls back to cached data for an unavailable completed source: %s',
    async (reason) => {
      const t = setup({ services: { llm: { ok: false, issue: 'notConfigured' } } })
      await t.queue.enqueue(MEETING_ID)
      await t.settle()
      t.services.llm = { ok: true, provider: t.llm, config: {} }
      if (reason === 'permission') t.folder.ready = false
      if (reason === 'missing') t.folder.files.clear()
      if (reason === 'corruptTranscript') await t.folder.writeFile(`${DIR}/transcript.json`, '{bad')
      if (reason === 'corruptMetadata') await t.folder.writeFile(`${DIR}/meeting.json`, '{bad')
      if (reason === 'wrongOwner')
        await t.folder.writeFile(`${DIR}/.huilu-owner.json`, '{"id":"other"}')
      t.folder.writes = []
      await t.queue.enqueue(MEETING_ID)
      await t.settle()
      expect(await t.job()).toMatchObject(
        reason === 'permission'
          ? { state: 'waitingFolder' }
          : { state: 'failed', error: { code: 'sourceDataUnavailable', retryable: false } },
      )
      expect(t.llm.generateObject).not.toHaveBeenCalled()
      expect(t.folder.writes).toEqual([])
      if (reason === 'permission') {
        t.folder.ready = true
        await t.queue.onFolderAuthorized()
        await t.settle()
        expect(await t.job()).toMatchObject({ state: 'done' })
      }
    },
  )

  it('detects edits made while generating a follow-up summary before writing anything', async () => {
    const t = setup({ services: { llm: { ok: false, issue: 'notConfigured' } } })
    await t.queue.enqueue(MEETING_ID)
    await t.settle()
    vi.mocked(t.llm.generateObject).mockImplementation(async (request) => {
      await t.folder.writeFile(
        `${DIR}/transcript.json`,
        JSON.stringify({ ...transcript, segments: [] }),
      )
      return request.schema.parse(summary)
    })
    t.services.llm = { ok: true, provider: t.llm, config: {} }
    await t.queue.enqueue(MEETING_ID)
    await t.settle()
    expect(await t.job()).toMatchObject({
      state: 'failed',
      error: { code: 'sourceDataUnavailable' },
    })
    expect(t.folder.files.has(`${DIR}/summary.json`)).toBe(false)
  })

  it('keeps speaker names and titles the user edited in the folder', async () => {
    const t = setup()
    const edited = {
      ...meeting({ title: '改过的标题', status: 'ready' }),
      speakers: [{ id: '0', name: '王经理' }],
    }
    await t.folder.writeFile(`${DIR}/meeting.json`, JSON.stringify(edited))
    const idle = t.onIdle()
    await t.queue.enqueue(MEETING_ID)
    await idle
    const written = Meeting.parse(await t.folder.json(`${DIR}/meeting.json`))
    expect(written).toMatchObject({
      title: '改过的标题',
      speakers: [{ id: '0', name: '王经理' }],
      providers: { transcription: 'fake-asr', llm: 'fake-llm' },
    })
  })

  it('skips the summary for an empty transcript instead of letting the model invent one', async () => {
    const t = setup({ transcribe: async () => ({ language: 'zh', segments: [] }) })
    const idle = t.onIdle()
    await t.queue.enqueue(MEETING_ID)
    await idle
    expect(await t.job()).toMatchObject({
      state: 'done',
      summary: { state: 'skipped', reason: 'emptyTranscript' },
    })
    expect(t.llm.generateObject).not.toHaveBeenCalled()
  })

  it('is idempotent: enqueueing an active job twice runs it once', async () => {
    const t = setup()
    const idle = t.onIdle()
    await Promise.all([t.queue.enqueue(MEETING_ID), t.queue.enqueue(MEETING_ID)])
    await idle
    expect(t.transcription.transcribe).toHaveBeenCalledTimes(1)
    // 已有任务时录制结束的自动加入不会让已完成的任务重跑
    await t.queue.enqueue(MEETING_ID, { auto: true })
    await t.settle()
    expect(t.transcription.transcribe).toHaveBeenCalledTimes(1)
  })
})

it('retries folder reconciliation before queue startup when saving an authorized job fails', async () => {
  const t = setup()
  t.deps.startRetryMs = 5
  await t.jobs.put({
    meetingId: MEETING_ID,
    state: 'waitingFolder',
    attempts: 1,
    checkpoints: {},
    createdAt: 1,
    updatedAt: 1,
  })
  vi.spyOn(t.jobs, 'put').mockRejectedValueOnce(new Error('idb write failed'))
  const idle = t.onIdle()
  await expect(t.queue.onFolderAuthorized()).rejects.toThrow('idb write failed')
  await idle
  expect(await t.job()).toMatchObject({ state: 'done' })
  t.queue.stop()
})
