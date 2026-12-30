import { mappedTranscript, migrateMeeting } from '@huilu/core'
import { withMeetingLock } from '@huilu/storage'
import {
  Meeting,
  Summary,
  Transcript,
  generalSummaryTemplate,
  type Checkpoint,
  type LlmProvider,
  type StorageAdapter,
  type TranscriptionProvider,
} from '@huilu/core'
import {
  ProviderError,
  describeErrorBody,
  isQuotaExceededDetail,
  isRetryable,
  redactSecrets,
} from '@huilu/providers'
import { FolderNotReadyError, WriteVerificationError } from '@huilu/storage'
import { fingerprint } from './fingerprint'
import { mergeContinuation, sliceStartMs } from './continuation'
import { meetingFolderName } from './folder'
import {
  isActive,
  type EnqueueResult,
  type JobError,
  type JobStore,
  type PipelineErrorCode,
  type ProcessingJob,
  type StepId,
  type SummarySkipReason,
} from './jobs'
import type { AudioSplitter } from './split'
import { buildSummaryPrompt, normalizeSummary, renderSummaryMarkdown } from './summary'
import { mergeTranscripts, speakersFromTranscript, summaryLocale } from './transcript'

/** 处理管线自己的错误（配置缺失、没有音频……），服务商错误用 ProviderError */
export class PipelineError extends Error {
  override name = 'PipelineError'
  constructor(
    readonly code: PipelineErrorCode,
    readonly retryable = false,
    detail?: string,
  ) {
    super(detail ?? code)
  }
}

/** 磁盘上的 manifest 可能已经指向新媒体，必须保留待核对的续录段。 */
export class ContinuationCommitUncertainError extends Error {
  override name = 'ContinuationCommitUncertainError'
}

/** 录制在 OPFS 中的内容（由平台层基于 @huilu/recorder 的 RecordingStore 实现） */
export interface MeetingSource {
  readMeeting(id: string): Promise<Meeting | undefined>
  writeMeeting(id: string, meeting: Meeting): Promise<void>
  /** 转写音频轨；没有录到音频分片时为 undefined */
  readAudio(id: string): Promise<{ blob: Blob; mimeType: string } | undefined>
  /** 需要一并写进数据文件夹的音视频文件，例如 audio.webm、video.mp4 */
  readMedia(id: string): Promise<{ name: string; blob: Blob }[]>
}

export type ServiceIssue = 'notConfigured' | 'unknownProvider' | 'hostPermission'

export type ResolvedService<P> =
  { ok: true; provider: P; config: unknown } | { ok: false; issue: ServiceIssue }

/** 当前生效的转写 / 大模型服务（每次执行步骤前重新读取，设置变化立即生效；未知服务商不回退到默认） */
export interface ResolvedServices {
  transcription: ResolvedService<TranscriptionProvider>
  llm: ResolvedService<LlmProvider>
}

type Files = Pick<StorageAdapter, 'readFile' | 'writeFile'>
type DataFolder = Files & Pick<StorageAdapter, 'isReady' | 'isDirectoryEmpty' | 'snapshot'>

interface MeetingOwner {
  id: string
  pending?: string
  markdownComplete?: boolean
  markdownFingerprint?: string
  summaryStale?: boolean
}

interface MeetingInput {
  meeting: Meeting
  transcript?: Transcript
}

function inputFingerprint({ meeting, transcript }: MeetingInput) {
  return fingerprint({ meeting, transcript })
}

export interface Continuations {
  pending(meetingId: string): Promise<string[]>
  committed?(meetingId: string, partId: string): Promise<boolean>
  join(
    meeting: Meeting,
    partId: string,
    options: {
      folderDir?: string
      folder?: Pick<StorageAdapter, 'readFile'>
      signal: AbortSignal
      onProgress(p: number): void
    },
  ): Promise<{ startMs: number; commit(): Promise<void> }>
  remove(partId: string): Promise<void>
  detach(partId: string): Promise<void>
  sliceAudio(blob: Blob, fromMs: number): Promise<{ blob: Blob; startMs: number }>
  changed?(meetingId: string): void | Promise<void>
}

export interface ProcessingDeps {
  continuations?: Continuations
  jobs: JobStore
  source: MeetingSource
  /** 中间结果（OPFS，路径以会议 id 开头）：逐字稿、纪要、切片结果。数据文件夹未授权时也不会丢 */
  work: Files
  /** 用户的数据文件夹 */
  folder: DataFolder
  services(): Promise<ResolvedServices>
  /** 纪要生成后，是否允许用其标题替换尚未提交到数据文件夹的本机会议名称 */
  autoTitle?(meeting: Meeting): boolean
  splitter?: AudioSplitter
  /** 本地解码检查；仅全程接近数字静音时返回 false，不判断是否为人声。 */
  audioHasSignal?(blob: Blob, signal: AbortSignal, fromSeconds?: number): Promise<boolean>
  now?: () => number
  /** 启动恢复（读取任务 / 检查文件夹权限）失败后多久自动重试，默认 5 秒 */
  startRetryMs?: number
  /** 队列读写任务存储（IndexedDB）失败后重新执行的起始间隔，按次数翻倍，上限 1 分钟；默认 1 秒 */
  storageRetryMs?: number
  /** 任务有变化（状态、进度）时回调，用于通知界面刷新 */
  onChange?: (job: ProcessingJob) => void | Promise<void>
  /** 队列里没有待执行的任务了：后台据此关闭空闲的离屏文档 */
  onIdle?: () => void
}

/** 自动执行的最多次数（含第一次）；之后停在 failed，由用户手动重试 */
export const MAX_AUTO_ATTEMPTS = 4

/** 自动重试的等待时间：20s、40s、80s……最多 10 分钟；服务商给了 Retry-After 时取较大者 */
export function retryDelayMs(attempts: number, retryAfterMs?: number): number {
  const backoff = Math.min(10 * 60_000, 20_000 * 2 ** Math.max(0, attempts - 1))
  return Math.max(backoff, retryAfterMs ?? 0)
}

const WORK = {
  transcript: (id: string) => `${id}/transcript.json`,
  summary: (id: string) => `${id}/summary.json`,
  addition: (id: string) => `${id}/pieces/continuation.json`,
  piece: (id: string, i: number) => `${id}/pieces/${String(i).padStart(3, '0')}.json`,
}

/** 旧版本持久化为 rateLimited、实际是结构化余额 / 欠费错误码的任务（排队重试中或已失败） */
function isLegacyQuotaError(job: ProcessingJob): boolean {
  return (
    (job.state === 'queued' || job.state === 'failed') &&
    job.error?.code === 'rateLimited' &&
    isQuotaExceededDetail(job.error.detail)
  )
}

/** 旧版本保存的原始响应 JSON → 「码: 说明」，并去掉可能的凭据 */
function readableDetail(detail: string | undefined): string | undefined {
  if (!detail) return undefined
  const { code, message } = describeErrorBody(detail.trim())
  return redactSecrets(code && message ? `${code}: ${message}` : detail).slice(0, 300)
}

/** 路径上某一段的类型不对：期望目录却是文件，或反过来 */
const isTypeMismatch = (e: unknown) =>
  typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'TypeMismatchError'
const OCCUPIED = Symbol('occupied')
const permissionError = (error: unknown) =>
  error instanceof DOMException &&
  (error.name === 'NotAllowedError' || error.name === 'SecurityError')

/** 切片上限：留出余量，避免编码 / 封装开销让切片刚好超限 */
const SPLIT_MARGIN = 0.9

async function readJson<T>(
  files: Files,
  path: string,
  parse: (v: unknown) => T,
): Promise<T | undefined> {
  const blob = await files.readFile(path)
  if (!blob) return undefined
  try {
    return parse(JSON.parse(await blob.text()))
  } catch {
    // 损坏的中间结果当作不存在，重新生成
    return undefined
  }
}

const toJson = (value: unknown) => JSON.stringify(value, null, 2)

function parseTranscript(value: unknown) {
  const transcript = Transcript.parse(value)
  if (
    transcript.segments.some(
      (s, i, all) => s.endMs < s.startMs || (i > 0 && s.startMs < all[i - 1]!.startMs),
    )
  )
    throw new Error('Invalid transcript timeline')
  return transcript
}

export interface EnqueueOptions {
  /**
   * auto：录制刚结束时自动加入。只处理 status 为 processing、有转写音频、且已配置转写服务的会议；
   * 否则保持原样，等用户在历史记录中「补转写」
   */
  auto?: boolean
}

/**
 * 会后处理队列：转写 → 纪要 → 写入数据文件夹，在离屏文档中执行。
 *
 * - 一次只执行一个任务：避免并发上传、并发计费
 * - 每一步的结果先写 OPFS（transcript.json / summary.json），已完成的步骤不会重做；
 *   服务商的中间状态（上传地址、任务号、切片）写进任务断点，重试时不重复上传 / 计费
 * - 数据文件夹未授权：停在 waitingFolder，授权后 onFolderAuthorized() 补写
 * - 可重试的错误（限流、网络、服务端）自动退避重试，其余停在 failed 等用户处理
 */
export class ProcessingQueue {
  #pumping = false
  #kickAgain = false
  #timer?: ReturnType<typeof setTimeout>
  #current?: {
    meetingId: string
    controller: AbortController
    folder?: DataFolder
  }
  /** 启动恢复成功完成后才为 true；失败时保持 false，下次 start() / 定时重试会重新恢复 */
  #reconciled = false
  #starting?: Promise<void>
  #retryTimer?: ReturnType<typeof setTimeout>
  #stopped = false
  /** 连续几轮执行循环因任务存储读写失败而中断，用于退避 */
  #storageFailures = 0
  /** 执行中途因存储失败中断、可能仍被持久化为 running 的任务：下一轮先改回 queued */
  #stranded = new Set<string>()
  /** 运行期间收到的续录请求，直到确认没有待接段或已重新入队才移除。 */
  #deferredAppends = new Map<string, string | undefined>()

  constructor(private readonly deps: ProcessingDeps) {}

  #now() {
    return (this.deps.now ?? Date.now)()
  }

  // 一轮处理只取一次句柄。首次转写仍可在未选目录时完成，重试时再取当前目录。
  async #folder(): Promise<DataFolder> {
    const run = this.#current!
    if (run.folder) return run.folder
    const { folder } = this.deps
    const fixed = (await folder.snapshot?.()) ?? folder
    if (!(await fixed.isReady())) throw new FolderNotReadyError('prompt')
    run.folder = fixed
    return fixed
  }

  /**
   * 离屏文档启动时调用：上次没跑完（running）的任务改回 queued 并继续。
   * 恢复失败（读取任务 / 检查文件夹权限出错）时抛出并定时重试，再次调用 start() 也会重试；
   * 已恢复后再调用只触发队列。并发调用共用同一次恢复，不会重复退还尝试次数
   */
  start(): Promise<void> {
    this.#stopped = false
    if (this.#reconciled) {
      this.kick()
      return Promise.resolve()
    }
    this.#starting ??= this.#reconcile()
      .finally(() => (this.#starting = undefined))
      .then(() => this.kick())
    return this.#starting
  }

  async #reconcile(): Promise<void> {
    clearTimeout(this.#retryTimer)
    try {
      for (const listed of await this.deps.jobs.list()) {
        // 部分恢复后重试：已改回 queued 的不会再退还；本进程正在执行的不是中断遗留
        if (listed.meetingId === this.#current?.meetingId) continue
        const job = await this.deps.jobs.get(listed.meetingId)
        if (job?.state === 'running') {
          await this.#save({ ...job, state: 'queued', attempts: Math.max(0, job.attempts - 1) })
        } else if (job?.state === 'waitingFolder' && (await this.deps.folder.isReady())) {
          await this.#save({ ...job, state: 'queued', nextAttemptAt: undefined })
        } else if (job && isLegacyQuotaError(job)) {
          // 旧版本把余额不足 / 欠费（如智谱 1113）当作限流排了自动重试：改为需要用户处理的失败，
          // 取消重试计划；逐字稿等中间结果保留，处理好账户后手动重试从出错的步骤继续
          await this.#markFailed(job, {
            ...job.error!,
            code: 'quotaExceeded',
            detail: readableDetail(job.error!.detail),
          })
        }
      }
    } catch (e) {
      if (!this.#stopped) {
        this.#retryTimer = setTimeout(() => {
          this.start().catch((err: unknown) => {
            console.warn('[huilu] processing queue recovery failed again', err)
          })
        }, this.deps.startRetryMs ?? 5000)
      }
      throw e
    }
    this.#reconciled = true
  }

  /** 是否还有需要离屏文档保持运行的任务 */
  async isBusy(): Promise<boolean> {
    if (this.#current || this.#deferredAppends.size) return true
    return (await this.deps.jobs.list()).some(isActive)
  }

  list(): Promise<ProcessingJob[]> {
    return this.deps.jobs.list()
  }

  /**
   * 加入队列 / 手动重试。已在队列中或正在执行时直接返回现有任务；
   * 失败或已完成的任务重新排队：保留断点和 OPFS 中的中间结果，只补做缺少的步骤
   */
  async enqueue(meetingId: string, options: EnqueueOptions = {}): Promise<EnqueueResult> {
    return withMeetingLock(meetingId, () => this.#enqueue(meetingId, options))
  }

  /** 正在运行的任务持有自己的副本，等它最后一次落盘后才能重新排队。 */
  async append(meetingId: string, folderDir?: string): Promise<void> {
    if (!this.deps.continuations) throw new Error('Continuations are unavailable')
    if (this.#current?.meetingId === meetingId) {
      this.#deferredAppends.set(meetingId, folderDir)
      return
    }
    await withMeetingLock(meetingId, async () => {
      const existing = await this.deps.jobs.get(meetingId)
      if (this.#current?.meetingId === meetingId) {
        this.#deferredAppends.set(meetingId, folderDir)
        return
      }
      const now = this.#now()
      const committed = existing?.folderCommitted || existing?.state === 'done'
      // 启动时先恢复续录，原任务的 running 可能是上次退出留下的。
      if (existing?.state === 'running') {
        existing.state = 'queued'
        existing.attempts = Math.max(0, existing.attempts - 1)
      }
      await this.#save({
        checkpoints: {},
        createdAt: now,
        ...existing,
        meetingId,
        merge: existing?.merge ?? { previous: existing },
        folderDir: folderDir ?? existing?.folderDir,
        folderCommitted: committed || !!folderDir,
        state: 'queued',
        step: 'merge',
        attempts: 0,
        updatedAt: now,
        nextAttemptAt: undefined,
        finishedAt: undefined,
        error: undefined,
        progress: undefined,
      })
      this.kick()
    })
  }

  async #enqueue(meetingId: string, options: EnqueueOptions): Promise<EnqueueResult> {
    const meeting = await this.deps.source.readMeeting(meetingId)
    if (!meeting) return { queued: false, reason: 'meetingNotFound' }
    const existing = await this.deps.jobs.get(meetingId)
    const committed = existing?.folderCommitted || existing?.state === 'done'
    const final =
      committed && existing?.folderDir && (await this.deps.folder.isReady())
        ? await readJson(this.deps.folder, `${existing.folderDir}/meeting.json`, (v) =>
            Meeting.parse(v),
          )
        : undefined
    if ((final ?? meeting).archived) return { queued: false, reason: 'archived' }
    // 只有视频、没有转写音频（或旧数据标为 failed 且无音频）：不可转写，不上传静音
    if (!meeting.media?.audio || !(await this.deps.source.readAudio(meetingId))) {
      return { queued: false, reason: 'noAudio' }
    }
    if (options.auto) {
      if (meeting.status !== 'processing') return { queued: false, reason: 'notProcessing' }
      if (!(await this.deps.services()).transcription.ok) {
        return { queued: false, reason: 'notConfigured' }
      }
    }
    if (existing && isActive(existing)) return { queued: true, job: existing }
    if (options.auto && existing) return { queued: true, job: existing }

    const now = this.#now()
    const job: ProcessingJob = {
      checkpoints: {},
      createdAt: now,
      ...existing,
      folderCommitted: existing?.folderCommitted || existing?.state === 'done',
      meetingId,
      state: 'queued',
      attempts: 0,
      nextAttemptAt: undefined,
      error: undefined,
      progress: undefined,
      finishedAt: undefined,
      updatedAt: now,
    }
    await this.#save(job)
    try {
      if (meeting.status !== 'processing') {
        await this.deps.source.writeMeeting(meetingId, { ...meeting, status: 'processing' })
      }
    } finally {
      this.kick()
    }
    return { queued: true, job }
  }

  /** 数据文件夹重新授权后：等待写入的任务重新排队 */
  async onFolderAuthorized(): Promise<void> {
    this.#reconciled = false
    await this.start()
  }

  /** 停止正在执行的任务（离屏文档关闭前）；任务回到 queued，下次启动时继续 */
  stop(): void {
    this.#stopped = true
    clearTimeout(this.#timer)
    clearTimeout(this.#retryTimer)
    this.#current?.controller.abort()
  }

  /** 检查队列并执行到期的任务；并发调用只会有一个执行循环 */
  kick(): void {
    if (this.#stopped) return
    if (this.#pumping) {
      this.#kickAgain = true
      return
    }
    void this.#pump()
  }

  async #pump(): Promise<void> {
    this.#pumping = true
    clearTimeout(this.#timer)
    try {
      do {
        this.#kickAgain = false
        await this.#requeueStranded()
        while (!this.#stopped) {
          const now = this.#now()
          const queued = (await this.deps.jobs.list())
            .filter((j) => j.state === 'queued')
            .sort((a, b) => a.createdAt - b.createdAt)
          const due = queued.find((j) => (j.nextAttemptAt ?? 0) <= now)
          if (!due) {
            const next = Math.min(...queued.map((j) => j.nextAttemptAt ?? now))
            if (queued.length > 0) {
              this.#timer = setTimeout(() => this.kick(), Math.max(1000, next - now))
            }
            break
          }
          // 启动恢复进行中：不开始新任务，恢复完成后会再次触发队列
          if (this.#starting) break
          await this.#run(due)
        }
      } while (this.#kickAgain)
      this.#storageFailures = 0
    } catch (e) {
      // 任务存储读写或续录扫描失败：没有新的定时器或 kick 时队列会一直停住，
      // 按次数退避后重新执行（有上限，不会忙循环）
      this.#storageFailures++
      console.error('[huilu] processing queue failed', e)
      if (!this.#stopped) {
        const delay = Math.min(
          60_000,
          (this.deps.storageRetryMs ?? 1000) * 2 ** (this.#storageFailures - 1),
        )
        clearTimeout(this.#timer)
        this.#timer = setTimeout(() => this.kick(), delay)
      }
    } finally {
      this.#pumping = false
    }
    if (!(await this.isBusy().catch(() => true))) this.deps.onIdle?.()
  }

  async #save(job: ProcessingJob): Promise<void> {
    job.updatedAt = this.#now()
    // 进度保存不阻塞处理，通知应使用这次写入的状态。
    const snapshot = this.deps.onChange ? structuredClone(job) : job
    await this.deps.jobs.put(snapshot)
    await this.deps.onChange?.(snapshot)
  }

  #checkpoint(job: ProcessingJob, key: string): Checkpoint {
    return {
      get: () => job.checkpoints[key],
      set: async (value) => {
        job.checkpoints[key] = value
        await this.#save(job)
      },
    }
  }

  #progress(job: ProcessingJob, from: number, to: number) {
    return (p: number) => {
      job.progress = from + (to - from) * Math.min(1, Math.max(0, p))
      void this.#save(job).catch(() => {})
    }
  }

  async #step(job: ProcessingJob, step: StepId) {
    // 已被停止就不再开始下一步
    this.#current?.controller.signal.throwIfAborted()
    job.step = step
    job.progress = undefined
    await this.#save(job)
  }

  async #run(job: ProcessingJob): Promise<void> {
    const controller = new AbortController()
    this.#current = { meetingId: job.meetingId, controller }
    job.state = 'running'
    job.attempts += 1
    job.nextAttemptAt = undefined
    try {
      // 标记 running 失败时任务仍是 queued；记录失败 / 完成时写入失败则可能停在 running
      await this.#save(job)
      try {
        await this.#process(job, controller.signal)
      } catch (e) {
        await this.#fail(job, e, controller.signal)
      }
    } catch (e) {
      this.#stranded.add(job.meetingId)
      throw e
    } finally {
      this.#current = undefined
      await this.#flushDeferredAppends()
    }
  }

  async #flushDeferredAppends() {
    for (const [id, folderDir] of this.#deferredAppends) {
      if ((await this.deps.continuations!.pending(id)).length) await this.append(id, folderDir)
      this.#deferredAppends.delete(id)
    }
  }

  /** 上一轮因存储失败中断的任务：仍是 running 的改回 queued（本进程没有在执行它），重新排队 */
  async #requeueStranded(): Promise<void> {
    for (const meetingId of this.#stranded) {
      const job = await this.deps.jobs.get(meetingId)
      if (job?.state === 'running') {
        await this.#save({ ...job, state: 'queued', nextAttemptAt: undefined, progress: undefined })
      }
      this.#stranded.delete(meetingId)
    }
    await this.#flushDeferredAppends()
  }

  /** 返回 true 时本轮已经结束（全部另存，或尚未配置转写的本机录音）。 */
  async #mergePending(job: ProcessingJob, parts: Continuations, signal: AbortSignal) {
    const id = job.meetingId
    const pending = await parts.pending(id)
    if (!pending.length && !job.merge) return false
    const merge: NonNullable<ProcessingJob['merge']> = (job.merge ??= {
      previous: { ...job, state: 'queued' },
    })
    await this.#step(job, 'merge')

    // manifest.parts 是切换的凭据。中断时可能刚切换完，还来不及删续录或写数据文件夹。
    if (merge.partId && !pending.includes(merge.partId)) {
      if (!parts.committed || (await parts.committed(id, merge.partId)))
        await this.#publishJoined(job)
      else delete merge.partId
    }
    for (const [index, partId] of pending.entries()) {
      signal.throwIfAborted()
      try {
        const { meeting } = await this.#original(job)
        if (!meeting || meeting.archived || meeting.id !== id)
          throw new PipelineError('meetingNotFound')
        const staged = await parts.join(meeting, partId, {
          folderDir: job.folderCommitted ? job.folderDir : undefined,
          folder: job.folderCommitted ? await this.#folder() : undefined,
          signal,
          onProgress: this.#progress(job, index / pending.length, (index + 1) / pending.length),
        })
        signal.throwIfAborted()
        // 上一次已写过逐字稿、只缺纪要时，不再为那一段付费。
        const from = job.append && !job.append.transcribed ? job.append.fromMs : staged.startMs
        job.append = { fromMs: Math.min(from, staged.startMs) }
        merge.partId = partId
        await this.#save(job)
        signal.throwIfAborted()
        await staged.commit()
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof ContinuationCommitUncertainError) throw error
        if (error instanceof FolderNotReadyError || (job.folderCommitted && permissionError(error)))
          throw error
        // 未切换的段可以安全另存。已切换后的清理、回写失败只能重试，不能再生成一份。
        if (!merge.merged) job.append = merge.previous?.append
        delete merge.partId
        await this.#save(job)
        await parts.detach(partId)
        await this.enqueue(partId, { auto: true })
        continue
      }
      signal.throwIfAborted()
      await parts.remove(partId)
      signal.throwIfAborted()
      await this.#publishJoined(job)
    }
    if (!merge.merged) {
      if (merge.previous) await this.deps.jobs.put(merge.previous)
      else await this.deps.jobs.delete(id)
      await parts.changed?.(id)
      return true
    }

    const { transcript } = await this.#original(job)
    if (!transcript) {
      const service = !merge.previous && (await this.deps.services()).transcription
      if (service && !service.ok && service.issue === 'notConfigured') {
        await this.deps.jobs.delete(id)
        await parts.changed?.(id)
        return true
      }
      delete job.append
    }
    delete job.merge
    await this.#save(job)
    await parts.changed?.(id)
    return false
  }

  async #original(job: ProcessingJob) {
    if (job.folderCommitted) return this.#authoritative(job, await this.#folder(), true)
    const meeting = await this.deps.source.readMeeting(job.meetingId)
    const file = await this.deps.work.readFile(WORK.transcript(job.meetingId))
    // 续录时，已有的原文损坏不能当作从未转写，否则会按整场再次收费。
    if (!file && (job.summary || meeting?.providers.transcription))
      throw new PipelineError('sourceDataUnavailable')
    return { meeting, transcript: file && parseTranscript(JSON.parse(await file.text())) }
  }

  async #publishJoined(job: ProcessingJob) {
    const id = job.meetingId
    const local = await this.deps.source.readMeeting(id)
    if (!local) throw new PipelineError('meetingNotFound')
    if (job.folderCommitted) {
      const folder = await this.#folder()
      const { meeting } = await this.#authoritative(job, folder, true)
      const dir = job.folderDir!
      await this.#writeMedia(folder, job, dir, await this.deps.source.readMedia(id))
      await folder.writeFile(
        `${dir}/meeting.json`,
        toJson({
          ...meeting,
          durationMs: local.durationMs,
          media: local.media,
          markers: local.markers,
        }),
      )
    }
    job.checkpoints.appendPart = job.merge!.partId
    job.merge!.merged = true
    delete job.merge!.partId
    await this.#save(job)
  }

  async #appendTranscript(
    job: ProcessingJob,
    meeting: Meeting,
    original: Transcript,
    signal: AbortSignal,
  ) {
    const id = meeting.id
    const { fromMs } = job.append!
    const part = job.checkpoints.appendPart
    // 写回用户目录时可能丢失授权。先在本机保存已对齐的新增段，重试时只需补写。
    let addition = await readJson(this.deps.work, WORK.addition(id), (v) => {
      const data = v as { part: unknown; transcript: unknown }
      if (!part || data.part !== part) throw new Error('Different continuation')
      return Transcript.parse(data.transcript)
    })
    if (!addition) {
      const audio = await this.deps.source.readAudio(id)
      if (!audio) throw new PipelineError('noAudio')
      const service = (await this.deps.services()).transcription
      const diarization = service.ok && service.provider.capabilities.diarization
      const from = sliceStartMs(fromMs, diarization)
      const { blob, startMs } = await this.deps.continuations!.sliceAudio(audio.blob, from)
      try {
        const transcript = await this.#transcribe(
          job,
          meeting,
          signal,
          { blob, mimeType: audio.mimeType },
          meeting.durationMs - startMs,
          service,
          Math.max(0, fromMs - startMs),
        )
        const merged = mergeContinuation(
          meeting,
          original,
          transcript,
          fromMs,
          startMs,
          diarization,
        )
        // 保存已经对齐的新增段。写过发言人表后重试，不能把刚分配的编号又当成冲突。
        addition = { ...merged, segments: merged.segments.filter((s) => s.startMs >= fromMs) }
      } catch (error) {
        if (error instanceof PipelineError && error.code === 'silentAudio') return
        throw error
      }
      await this.deps.work.writeFile(WORK.addition(id), toJson({ part, transcript: addition }))
    }
    if (!addition.segments.length) return
    const merged = {
      ...original,
      segments: [...original.segments.filter((s) => s.startMs < fromMs), ...addition.segments],
    }
    const locale = summaryLocale(meeting.language, merged)
    const speakers = [...meeting.speakers]
    for (const speaker of speakersFromTranscript(mappedTranscript(meeting, merged), locale)) {
      if (!speakers.some((s) => s.id === speaker.id)) {
        const name = locale.startsWith('zh') ? '发言人' : 'Speaker'
        speakers.push({ id: speaker.id, name: `${name} ${speakers.length + 1}` })
      }
    }
    const updated: Meeting = {
      ...meeting,
      speakers,
      providers: { transcription: job.transcriptionProviderId ?? meeting.providers.transcription },
    }
    const content = toJson(merged)
    await this.deps.work.writeFile(WORK.transcript(id), content)
    await this.deps.source.writeMeeting(id, updated)
    if (job.folderCommitted) {
      await withMeetingLock(id, async () => {
        const folder = await this.#folder()
        const current = await this.#authoritative(job, folder)
        if (
          (await inputFingerprint(current)) !==
          (await inputFingerprint({ meeting, transcript: original }))
        ) {
          throw new PipelineError('sourceDataUnavailable')
        }
        // 先让其他宿主停止使用旧纪要，再发布新逐字稿。保留 Markdown 指纹供补写时核对。
        await folder.writeFile(
          `${job.folderDir}/.huilu-owner.json`,
          toJson({ ...current.owner, summaryStale: true }),
        )
        await folder.writeFile(`${job.folderDir}/transcript.json`, content)
        await folder.writeFile(`${job.folderDir}/meeting.json`, toJson(updated))
      })
    }
    job.append!.transcribed = true
    // 媒体接上不代表有新结果。静音续录沿用上一份逐字稿的通知标识。
    job.checkpoints.transcriptPart = part
    delete job.summary
    await this.#save(job)
    await this.deps.continuations!.changed?.(id)
    return { meeting: updated, transcript: merged }
  }

  async #process(job: ProcessingJob, signal: AbortSignal): Promise<void> {
    const id = job.meetingId
    const parts = this.deps.continuations
    if (parts && (await this.#mergePending(job, parts, signal))) return

    const local = await this.deps.source.readMeeting(id)
    if (!local) throw new PipelineError('meetingNotFound')
    if (!local.media?.audio) throw new PipelineError('noAudio')

    // 完成目录中的用户修改是权威来源。合并关系只用于纪要，不写回原始逐字稿。
    let meeting: Meeting = local
    let authoritative: (MeetingInput & { owner?: MeetingOwner }) | undefined
    if (job.folderCommitted) {
      await this.#step(job, job.append && !job.append.transcribed ? 'transcribe' : 'summarize')
      authoritative = await this.#authoritative(job, await this.#folder())
      meeting = authoritative.meeting
    }
    let raw = authoritative
      ? authoritative.transcript
      : await readJson(this.deps.work, WORK.transcript(id), (v) => Transcript.parse(v))
    let noSpeech = false
    if (!raw) {
      if (job.append) throw new PipelineError('sourceDataUnavailable')
      await this.#step(job, 'transcribe')
      const audio = await this.deps.source.readAudio(id)
      if (!audio) throw new PipelineError('noAudio')
      raw = await this.#transcribe(job, meeting, signal, audio, meeting.durationMs)
      await this.deps.work.writeFile(WORK.transcript(id), toJson(raw))
    } else if (job.append && !job.append.transcribed) {
      if (!authoritative) await this.#step(job, 'transcribe')
      const updated = await this.#appendTranscript(job, meeting, raw, signal)
      if (updated) {
        meeting = updated.meeting
        raw = updated.transcript
        if (authoritative) authoritative = updated
      } else {
        // 静音不会撤销上一段的待处理状态。明确跳过的纪要仍等用户补生成。
        if (job.checkpoints.transcriptPart && job.summary?.state === 'skipped') {
          job.append.transcribed = true
          noSpeech = true
        } else if (raw.segments.length && (!job.summary || authoritative?.owner?.summaryStale)) {
          // 首次转写后的纪要也可能失败，已生成的纪要也可能尚未写入共享目录。
          job.append.transcribed = true
        } else {
          delete job.append
          noSpeech = true
        }
        // 只有接缝标记和时长变了，保留原来的逐字稿和纪要（包括手工编辑）。
        if (noSpeech && job.folderCommitted) return this.#complete(job)
      }
    }
    const rawTranscript = raw
    const transcript =
      authoritative || job.append ? mappedTranscript(meeting, rawTranscript) : rawTranscript
    const locale = summaryLocale(meeting.language, transcript)
    const speakers = speakersFromTranscript(transcript, locale).map(
      (speaker) => meeting.speakers.find((s) => s.id === speaker.id) ?? speaker,
    )
    const summaryInputFor = (source: Meeting) =>
      fingerprint({ prompt: buildSummaryPrompt(source, transcript, speakers, locale), locale })
    const summaryInput = await summaryInputFor(meeting)

    // 2. 纪要（大模型未配置时跳过，只保存逐字稿；配置后可再次处理补上纪要）
    let summary = await readJson(this.deps.work, WORK.summary(id), (v) => Summary.parse(v))
    if (job.append) {
      if (summary && job.checkpoints.summaryInput !== summaryInput) {
        // 提示词包含时长。静音续录前已生成的纪要仅在其余输入完全一致时可直接补写。
        if (
          job.summary?.state === 'done' &&
          authoritative?.owner?.summaryStale &&
          job.checkpoints.summaryInput ===
            (await summaryInputFor({ ...meeting, durationMs: job.append.fromMs }))
        )
          job.checkpoints.summaryInput = summaryInput
        else summary = undefined
      }
    } else if (authoritative) {
      // 已提交的纪要保留；失败补写留下的 OPFS 纪要仅在输入未变时复用。
      const saved =
        meeting.providers?.llm && !authoritative.owner?.summaryStale
          ? await readJson(await this.#folder(), `${job.folderDir}/summary.json`, (v) =>
              Summary.parse(v),
            )
          : undefined
      summary = saved ?? (job.checkpoints.summaryInput === summaryInput ? summary : undefined)
    }
    if (summary) {
      job.summary = { state: 'done' }
    } else if (noSpeech) {
      job.summary ??= { state: 'skipped', reason: 'emptyTranscript' }
    } else {
      await this.#step(job, 'summarize')
      const result = await this.#summarize(job, meeting, transcript, speakers, locale, signal)
      if ('skipped' in result) {
        job.summary = { state: 'skipped', reason: result.skipped }
      } else {
        summary = result.summary
        await this.deps.work.writeFile(WORK.summary(id), toJson(summary))
        job.checkpoints.summaryInput = summaryInput
        await this.#save(job)
        job.summary = { state: 'done' }
      }
    }

    // 本机结果在等待文件夹授权时就可以查看。
    if (!job.folderCommitted && summary?.title && this.deps.autoTitle?.(meeting)) {
      meeting = { ...meeting, title: summary.title }
      await this.deps.source.writeMeeting(id, meeting)
      // 标题也是提示词的一部分。补写目录时，不能因刚生成的标题再次请求全文纪要。
      if (job.append) job.checkpoints.summaryInput = await summaryInputFor(meeting)
    }

    // 3. 写入数据文件夹
    await this.#step(job, 'write')
    const done: Meeting = {
      ...meeting,
      status: 'ready',
      speakers: meeting.speakers.length > 0 ? meeting.speakers : speakers,
      providers: {
        ...meeting.providers,
        ...(job.transcriptionProviderId ? { transcription: job.transcriptionProviderId } : {}),
        ...(job.summary.state === 'done' && job.llmProviderId ? { llm: job.llmProviderId } : {}),
      },
    }
    await withMeetingLock(id, async () => {
      const folder = await this.#folder()
      if (authoritative) {
        const current = await this.#authoritative(job, folder)
        if ((await inputFingerprint(current)) !== (await inputFingerprint(authoritative))) {
          throw new PipelineError('sourceDataUnavailable')
        }
      }
      await this.#write(folder, job, done, rawTranscript, summary, locale)
    })
    await this.deps.source.writeMeeting(id, done)
    if (summary) delete job.append
    await this.#complete(job)
  }

  async #complete(job: ProcessingJob) {
    job.folderCommitted = true
    job.state = 'done'
    job.error = undefined
    job.progress = undefined
    job.finishedAt = this.#now()
    await this.#save(job)
  }

  async #authoritative(
    job: ProcessingJob,
    folder: DataFolder,
    merging = false,
  ): Promise<MeetingInput & { owner: MeetingOwner }> {
    if (!job.folderDir) throw new PipelineError('sourceDataUnavailable')
    const meeting = await readJson(folder, `${job.folderDir}/meeting.json`, (v) =>
      merging ? migrateMeeting(v) : Meeting.parse(v),
    )
    const transcript = await readJson(folder, `${job.folderDir}/transcript.json`, parseTranscript)
    const owner = await this.#owner(folder, job.folderDir, job.meetingId)
    if (!meeting || meeting.id !== job.meetingId || meeting.status !== 'ready') {
      throw new PipelineError('sourceDataUnavailable')
    }
    if (!transcript) {
      // 从未转写的会议可以整场转写。已生成过的逐字稿丢失或损坏时不能默默重新计费。
      const untranscribed =
        (merging || job.checkpoints.appendPart) && !meeting.providers.transcription
      if (!untranscribed || (await folder.readFile(`${job.folderDir}/transcript.json`))) {
        throw new PipelineError('sourceDataUnavailable')
      }
    }
    return { meeting, transcript, owner }
  }

  async #owner(folder: DataFolder, dir: string, id: string): Promise<MeetingOwner> {
    const file = await folder.readFile(`${dir}/.huilu-owner.json`)
    if (!file) return { id }
    const text = await file.text()
    try {
      const owner = JSON.parse(text) as MeetingOwner
      if (owner?.id === id) return owner
    } catch {
      // 损坏的归属记录不能视作可接管的旧版目录。
    }
    throw new PipelineError('sourceDataUnavailable')
  }

  async #transcribe(
    job: ProcessingJob,
    meeting: Meeting,
    signal: AbortSignal,
    audio: { blob: Blob; mimeType: string },
    durationMs: number,
    resolved?: ResolvedServices['transcription'],
    signalFromMs = 0,
  ): Promise<Transcript> {
    if (this.deps.audioHasSignal) {
      let hasSignal: boolean
      try {
        hasSignal =
          signalFromMs > 0
            ? await this.deps.audioHasSignal(audio.blob, signal, signalFromMs / 1000)
            : await this.deps.audioHasSignal(audio.blob, signal)
      } catch {
        signal.throwIfAborted()
        throw new PipelineError('audioInspectionFailed')
      }
      signal.throwIfAborted()
      if (!hasSignal) throw new PipelineError('silentAudio')
    }
    const service = resolved ?? (await this.deps.services()).transcription
    if (!service.ok) {
      throw new PipelineError(
        service.issue === 'notConfigured'
          ? 'transcriptionNotConfigured'
          : service.issue === 'unknownProvider'
            ? 'unknownProvider'
            : 'hostPermission',
      )
    }
    const { provider, config } = service
    job.transcriptionProviderId = provider.id
    const input = {
      mimeType: audio.mimeType,
      durationMs,
      language: meeting.language,
    }
    const max = provider.capabilities.maxFileBytes
    const binding = await fingerprint({
      version: 1,
      provider: provider.id,
      config,
      input,
      size: audio.blob.size,
      ...(job.append ? { part: job.checkpoints.appendPart, fromMs: job.append.fromMs } : {}),
      max,
    })
    if (job.checkpoints.transcriptionBinding !== binding) {
      // Legacy unbound checkpoints cannot prove configuration identity either.
      for (const key of Object.keys(job.checkpoints)) {
        if (key.startsWith('transcribe:') || key.startsWith('split:')) delete job.checkpoints[key]
      }
      job.checkpoints.transcriptionBinding = binding
      await this.#save(job)
    }
    if (!max || audio.blob.size <= max) {
      return provider.transcribe({ ...input, blob: audio.blob }, config, {
        signal,
        onProgress: this.#progress(job, 0, 1),
        checkpoint: this.#checkpoint(job, `transcribe:${provider.id}`),
      })
    }

    // 超过单文件上限：按静音点切片，逐片转写后按偏移合并时间轴
    const splitter = this.deps.splitter
    if (!splitter) throw new PipelineError('splitFailed', false, 'no splitter')
    const splitKey = `split:${Math.floor(max * SPLIT_MARGIN)}`
    let cuts = job.checkpoints[splitKey] as number[] | undefined
    const validCuts = (value: unknown): value is number[] =>
      Array.isArray(value) &&
      value.length >= 2 &&
      value[0] === 0 &&
      value.every((cut, i) => Number.isFinite(cut) && (i === 0 || cut > value[i - 1]))
    if (!validCuts(cuts)) {
      try {
        cuts = await splitter.plan(audio.blob, Math.floor(max * SPLIT_MARGIN))
      } catch (e) {
        throw new PipelineError('splitFailed', false, e instanceof Error ? e.message : String(e))
      }
      if (!validCuts(cuts)) throw new PipelineError('splitFailed', false, 'invalid split plan')
      await this.#checkpoint(job, splitKey).set(cuts)
    }
    const pieceBinding = await fingerprint({ binding, cuts })
    const count = cuts.length - 1
    const pieces: { transcript: Transcript; offsetMs: number }[] = []
    for (let i = 0; i < count; i++) {
      const offsetMs = Math.round(cuts[i]! * 1000)
      const path = WORK.piece(meeting.id, i)
      const cached = await readJson(this.deps.work, path, (v) => {
        const p = v as { binding?: unknown; transcript?: unknown }
        if (p.binding !== pieceBinding) throw new Error('different transcription input')
        return Transcript.parse(p.transcript)
      })
      if (cached) {
        pieces.push({ transcript: cached, offsetMs })
        continue
      }
      let piece: { blob: Blob; mimeType: string }
      try {
        piece = await splitter.cut(audio.blob, cuts[i]!, cuts[i + 1]!)
      } catch (e) {
        throw new PipelineError('splitFailed', false, e instanceof Error ? e.message : String(e))
      }
      const transcript = await provider.transcribe(
        {
          ...input,
          ...piece,
          durationMs: Math.round((cuts[i + 1]! - cuts[i]!) * 1000),
        },
        config,
        {
          signal,
          onProgress: this.#progress(job, i / count, (i + 1) / count),
          checkpoint: this.#checkpoint(job, `transcribe:${provider.id}:${pieceBinding}:${i}`),
        },
      )
      await this.deps.work.writeFile(
        path,
        toJson({ binding: pieceBinding, transcript: Transcript.parse(transcript) }),
      )
      pieces.push({ transcript, offsetMs })
    }
    return mergeTranscripts(pieces, meeting.language)
  }

  async #summarize(
    job: ProcessingJob,
    meeting: Meeting,
    transcript: Transcript,
    speakers: ReturnType<typeof speakersFromTranscript>,
    locale: string,
    signal: AbortSignal,
  ): Promise<{ summary: Summary } | { skipped: SummarySkipReason }> {
    // 没有识别出任何内容（例如全程静音）：不让大模型凭空生成
    if (transcript.segments.length === 0) return { skipped: 'emptyTranscript' }
    const service = (await this.deps.services()).llm
    if (!service.ok) return { skipped: service.issue }
    const { provider, config } = service
    job.llmProviderId = provider.id
    const template = generalSummaryTemplate
    const raw = await provider.generateObject(
      {
        system: template.systemPrompt(locale),
        prompt: buildSummaryPrompt(meeting, transcript, speakers, locale),
        schema: template.outputSchema,
      },
      config,
      { signal, onProgress: this.#progress(job, 0, 1) },
    )
    return { summary: normalizeSummary(raw, speakers, meeting.durationMs) }
  }

  /** Verify ownership on every write, including after the user changes folders. */
  async #folderDir(folder: DataFolder, job: ProcessingJob, meeting: Meeting): Promise<string> {
    const base = meetingFolderName(meeting)
    const candidates = [
      ...(job.folderDir ? [job.folderDir] : []),
      ...Array.from({ length: 99 }, (_, i) => (i === 0 ? base : `${base} (${i + 1})`)),
    ]
    // 候选名已被普通文件占用（或 meeting.json 是目录）时读取会抛 TypeMismatchError：
    // 视为别人的内容，换下一个后缀；权限 / IO 等其他错误照常抛出
    const probe = async (path: string): Promise<Blob | undefined | typeof OCCUPIED> => {
      try {
        return await folder.readFile(path)
      } catch (e) {
        if (isTypeMismatch(e)) return OCCUPIED
        throw e
      }
    }
    for (const dir of new Set(candidates)) {
      const metadata = await probe(`${dir}/meeting.json`)
      if (metadata === OCCUPIED) continue
      const reservation = await probe(`${dir}/.huilu-owner.json`)
      if (reservation === OCCUPIED) continue
      const ownedByMeeting = async (blob: Blob) => {
        try {
          return (JSON.parse(await blob.text()) as { id?: unknown }).id === meeting.id
        } catch {
          return false
        }
      }
      if (metadata && !(await ownedByMeeting(metadata))) continue
      if (reservation && !(await ownedByMeeting(reservation))) continue
      if (!metadata && !reservation) {
        // 必须枚举目录：任意文件名、其他媒体后缀和空子目录都属于已有内容。
        if (!(await folder.isDirectoryEmpty(dir))) continue
      }
      // Reserve before writing artifacts: another job must not adopt this
      // directory if writing fails before the final meeting.json commit.
      if (!reservation) {
        await folder.writeFile(`${dir}/.huilu-owner.json`, toJson({ id: meeting.id }))
      }
      job.folderDir = dir
      await this.#save(job)
      return dir
    }
    throw new PipelineError('writeFailed', false, `no free folder name for ${base}`)
  }

  async #writeMedia(
    folder: DataFolder,
    job: ProcessingJob,
    dir: string,
    media: Awaited<ReturnType<MeetingSource['readMedia']>>,
  ) {
    const total = media.reduce((sum, m) => sum + m.blob.size, 0) || 1
    let written = 0
    for (const { name, blob } of media) {
      const path = `${dir}/${name}`
      const existing = await folder.readFile(path)
      // 其他设备可能已续录。普通补处理只有在文件缺失时才能使用本机副本。
      if (!existing || ((!job.folderCommitted || job.merge) && existing.size !== blob.size)) {
        await folder.writeFile(path, blob)
      }
      written += blob.size
      if (job.step === 'write') this.#progress(job, 0, 0.9)(written / total)
    }
  }

  /**
   * 写入顺序：音视频 → 逐字稿 → 纪要 → meeting.json（最后写，有它才算一场完整的会议）。
   * 可重复执行：大小相同的音视频不再重写；合法 JSON 与已提交的 Markdown 编辑保留
   * （数据文件夹是唯一的真实数据，用户以后在结果页的修改不能被重新处理冲掉）
   */
  async #write(
    folder: DataFolder,
    job: ProcessingJob,
    meeting: Meeting,
    transcript: Transcript,
    summary: Summary | undefined,
    locale: string,
  ): Promise<void> {
    const media = await this.deps.source.readMedia(job.meetingId)
    const dir = await this.#folderDir(folder, job, meeting)
    const existing = await readJson(folder, `${dir}/meeting.json`, (v) => Meeting.parse(v))
    const ownerPath = `${dir}/.huilu-owner.json`
    const owner = await this.#owner(folder, dir, meeting.id)
    const pendingMarkdown = owner.pending === 'summary.md'
    const writeVerified = async (name: string, content: string) => {
      // 先持久化意图，避免已完成会议补纪要失败后把半截 Markdown 当成用户编辑。
      owner.pending = name
      await folder.writeFile(ownerPath, toJson(owner))
      await folder.writeFile(`${dir}/${name}`, content)
      if ((await (await folder.readFile(`${dir}/${name}`))?.text()) !== content) {
        throw new PipelineError('writeFailed', true, `incomplete ${name}`)
      }
      delete owner.pending
      if (name === 'summary.json') delete owner.summaryStale
      if (name === 'summary.md') {
        owner.markdownComplete = true
        owner.markdownFingerprint = await fingerprint(content)
      }
      await folder.writeFile(ownerPath, toJson(owner))
    }
    await this.#writeMedia(folder, job, dir, media)
    // 已提交的续录在转写结束时就写过原始逐字稿，补生成纪要无需再写一遍。
    if (
      (job.append && !job.folderCommitted) ||
      owner.pending === 'transcript.json' ||
      !(await readJson(folder, `${dir}/transcript.json`, (v) => Transcript.parse(v)))
    ) {
      if (job.append) owner.summaryStale = true
      await writeVerified('transcript.json', toJson(transcript))
    }
    if (summary) {
      const replace =
        !!job.append || owner.summaryStale || (job.folderCommitted && !existing?.providers?.llm)
      const saved =
        replace || owner.pending === 'summary.json'
          ? undefined
          : await readJson(folder, `${dir}/summary.json`, (v) => Summary.parse(v))
      if (!saved) await writeVerified('summary.json', toJson(summary))
      const markdown = await (await folder.readFile(`${dir}/summary.md`))?.text()
      const committed =
        owner.markdownComplete || (existing?.status === 'ready' && existing.providers?.llm)
      if (replace || pendingMarkdown || !markdown?.trim() || !committed) {
        if (
          markdown?.trim() &&
          !pendingMarkdown &&
          owner.markdownFingerprint !== (await fingerprint(markdown))
        ) {
          // 其他宿主补生成纪要时也要保留手改内容。旧版缺指纹时同样备份，已有备份不能覆盖。
          for (let n = 1; ; n++) {
            const path = `${dir}/summary.previous${n === 1 ? '' : '.' + n}.md`
            if (await folder.readFile(path)) continue
            await folder.writeFile(path, markdown)
            if ((await (await folder.readFile(path))?.text()) !== markdown)
              throw new PipelineError('writeFailed', true)
            break
          }
        }
        await writeVerified(
          'summary.md',
          renderSummaryMarkdown(meeting, saved ?? summary, meeting.speakers, locale),
        )
      }
    }
    // 最后提交元数据；保留同一场会议合法的标题、发言人名和打点编辑。
    const merged: Meeting = existing
      ? {
          ...existing,
          status: meeting.status,
          media: meeting.media,
          providers: { ...existing.providers, ...meeting.providers },
          speakers: existing.speakers.length > 0 ? existing.speakers : meeting.speakers,
          ...(job.append
            ? {
                durationMs: meeting.durationMs,
                markers: meeting.markers,
                providers: meeting.providers,
                speakers: [
                  ...existing.speakers,
                  ...meeting.speakers.filter(
                    (s) => !existing.speakers.some((prev) => prev.id === s.id),
                  ),
                ],
              }
            : {}),
        }
      : meeting
    await folder.writeFile(`${dir}/meeting.json`, toJson(Meeting.parse(merged)))
    job.progress = 1
  }

  async #fail(job: ProcessingJob, e: unknown, signal: AbortSignal): Promise<void> {
    const step = job.step ?? 'transcribe'
    // 离屏文档关闭 / 主动停止：回到队列，下次启动继续，不算一次失败
    if (signal.aborted) {
      job.state = 'queued'
      job.attempts = Math.max(0, job.attempts - 1)
      await this.#save(job)
      return
    }
    // 写入途中授权被收回：浏览器抛 NotAllowedError，同样等待重新授权
    const permissionLost = (step === 'write' || job.folderCommitted) && permissionError(e)
    if (e instanceof FolderNotReadyError || permissionLost) {
      job.state = 'waitingFolder'
      job.error = undefined
      job.progress = undefined
      await this.#save(job)
      return
    }
    let error: JobError
    let retryAfterMs: number | undefined
    if (e instanceof ContinuationCommitUncertainError) {
      error = { step, code: 'writeFailed', detail: e.message, retryable: false }
    } else if (e instanceof ProviderError) {
      error = { step, code: e.code, detail: e.detail, retryable: isRetryable(e.code) }
      retryAfterMs = e.retryAfterMs
    } else if (e instanceof PipelineError) {
      error = {
        step,
        code: e.code,
        detail: e.message === e.code ? undefined : e.message,
        retryable: e.retryable,
      }
    } else {
      // 写入校验失败、OPFS 读写异常等：可能是暂时的，按可重试处理
      const detail = e instanceof Error ? `${e.name}: ${e.message}` : String(e)
      error = {
        step,
        code: e instanceof WriteVerificationError || step === 'write' ? 'writeFailed' : 'unknown',
        detail: detail.slice(0, 500),
        retryable: true,
      }
    }
    job.error = error
    job.progress = undefined
    if (error.retryable && job.attempts < MAX_AUTO_ATTEMPTS) {
      job.state = 'queued'
      job.nextAttemptAt = this.#now() + retryDelayMs(job.attempts, retryAfterMs)
      await this.#save(job)
    } else {
      await this.#markFailed(job, error)
    }
  }

  /** 停在 failed 等用户处理：不再自动重试，会议标记为失败 */
  async #markFailed(job: ProcessingJob, error: JobError): Promise<void> {
    job.state = 'failed'
    job.error = { ...error, retryable: false }
    job.progress = undefined
    job.nextAttemptAt = undefined
    job.finishedAt = this.#now()
    const meeting = await this.deps.source.readMeeting(job.meetingId).catch(() => undefined)
    if (meeting && meeting.status === 'processing' && !job.merge?.partId) {
      await this.deps.source
        .writeMeeting(job.meetingId, { ...meeting, status: 'failed' })
        .catch(() => {})
    }
    await this.#save(job)
  }
}
