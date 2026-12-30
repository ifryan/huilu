import { ProcessingQueue } from '@huilu/pipeline'
import { IdbJobStore, isActive, type ProcessingJob } from '@huilu/pipeline/jobs'
import { audioHasSignal, createMediabunnySplitter } from '@huilu/pipeline/mediabunny'
import {
  RecordingStore,
  type RecorderController,
  type RecorderStatus,
  type RecordingManifest,
} from '@huilu/recorder'
import { recordingSource, resolveServices } from '@/lib/processing'
import { dataFolderAuthorizedSetting, llmSetting, transcriptionSetting } from '@/lib/settings'
import { hasHostPermission } from '@/platform'
import { dataFolder, opfs } from '@/platform/storage'
import { resultNotice } from './result-notice'
import { createContinuations, stoppedContinuations } from './continuation'

export const store = new RecordingStore(() => navigator.storage.getDirectory())
const source = recordingSource(store)
const jobs = new IdbJobStore()
const continuations = createContinuations(store, dataFolder, {
  changed: (meetingId) =>
    window.huilu.invoke('engine.result', { meetingId, title: meetingId }).catch(logQueueError),
  detached: (meetingId, title) =>
    window.huilu
      .invoke('engine.result', { meetingId, title, notice: 'detached' })
      .catch(logQueueError),
})
const queue = new ProcessingQueue({
  continuations,
  jobs,
  source,
  work: opfs,
  folder: dataFolder,
  services: async () => {
    const [transcription, llm] = await Promise.all([
      transcriptionSetting.getValue(),
      llmSetting.getValue(),
    ])
    return resolveServices({ transcription, llm }, hasHostPermission)
  },
  autoTitle: (meeting) => /^Meeting_\d{8}_\d{6}$/.test(meeting.title),
  splitter: createMediabunnySplitter(),
  audioHasSignal,
  onChange: notifyResult,
})

// OPFS 收尾和 IndexedDB 入队之间可能退出。只重试仍有标记的会议，未配置时跳过的旧录音留给用户手动转写。
const PENDING = 'huilu.pending-processing.'
export function markPending(id: string) {
  localStorage.setItem(PENDING + id, '1')
}

export function clearPending(id: string) {
  localStorage.removeItem(PENDING + id)
}

export async function recordingFinished(result: NonNullable<RecorderStatus['lastResult']>) {
  if (!result.saved) clearPending(result.id)
  const processing = result.saved && (await enqueueRecording(result.id, result.continues))
  await window.huilu.invoke('engine.saved', result, processing)
}

export async function startProcessing(controller: RecorderController) {
  // enqueue 本身会唤醒队列。先恢复录制并持久化入队，再统一恢复中断的任务。
  queue.stop()
  const pending = new Set(
    Object.keys(localStorage)
      .filter((key) => key.startsWith(PENDING))
      .map((key) => key.slice(PENDING.length)),
  )
  const interrupted = await controller.listUnfinished().catch((error: unknown) => {
    console.error('[huilu] could not list interrupted recordings', error)
    return []
  })
  for (const { id } of interrupted) {
    pending.delete(id)
    await recoverRecording(controller, id).catch((error: unknown) =>
      console.error('[huilu] could not recover recording', id, error),
    )
  }
  const scheduled = new Set<string>()
  const stopped = await stoppedContinuations(store).catch((error: unknown) => {
    console.error('[huilu] could not list continuations', error)
    return []
  })
  for (const { id, target } of stopped) {
    pending.delete(id)
    try {
      // 一场会议只需排队一次。确认已入队后才清除各段的待处理标记。
      if (!scheduled.has(target.id)) {
        const job = await jobs.get(target.id)
        if (!job?.merge || !isActive(job)) await queue.append(target.id, target.folderDir)
        scheduled.add(target.id)
      }
      clearPending(id)
    } catch (error) {
      console.error('[huilu] could not restore continuation', target.id, id, error)
    }
  }
  for (const id of pending) {
    try {
      if (await jobs.get(id)) clearPending(id)
      else await enqueueRecording(id, (await (await store.open(id))?.readManifest())?.continues)
    } catch (error) {
      console.error('[huilu] could not check pending recording', id, error)
    }
  }
  dataFolderAuthorizedSetting.watch((value) => {
    if (value) void queue.onFolderAuthorized().catch(logQueueError)
  })
  window.addEventListener('pagehide', () => queue.stop())
  await queue.start().catch(logQueueError)
}

export async function recoverRecording(controller: RecorderController, id: string) {
  markPending(id)
  const meeting = await controller.recover(id)
  if (meeting) await enqueueRecording(id, (await (await store.open(id))?.readManifest())?.continues)
  else clearPending(id)
  return { saved: !!meeting }
}

export async function processMeeting(id: string) {
  await queue.start().catch(logQueueError)
  return queue.enqueue(id)
}

async function enqueueRecording(id: string, continues?: RecordingManifest['continues']) {
  try {
    if (continues) {
      await queue.append(continues.id, continues.folderDir)
      clearPending(id)
      return true
    }
    const result = await queue.enqueue(id, { auto: true })
    clearPending(id)
    return result.queued && isActive(result.job)
  } catch (error) {
    console.error('[huilu] could not enqueue recording', id, error)
    return false
  }
}

async function notifyResult(job: ProcessingJob) {
  if (job.state !== 'failed' && job.state !== 'waitingFolder' && job.state !== 'done') return
  const { meetingId } = job
  try {
    const notice = resultNotice(job, localStorage)
    const meeting = notice && (await source.readMeeting(meetingId).catch(() => undefined))
    // 补写文件夹时仍要刷新结果页和历史列表。
    await window.huilu.invoke('engine.result', {
      meetingId,
      title: meeting?.title ?? meetingId,
      notice,
    })
  } catch (error) {
    // 通知失败不应把一次成功的转写改成失败或触发重新计费。
    console.warn('[huilu] result notification failed', error)
  }
}

function logQueueError(error: unknown) {
  console.error('[huilu] processing queue recovery failed', error)
}
