import type { ProcessingJob } from '@huilu/pipeline/jobs'
import type { ProcessingResult } from '../../shared/ipc'

export function resultNotice(
  job: ProcessingJob,
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
): ProcessingResult['notice'] {
  if (job.state === 'failed') return 'failed'
  // 静音续录只更新媒体和接缝标记，没有生成新的文字结果。
  if (job.merge || (job.state === 'done' && job.step === 'transcribe')) return
  if (job.state !== 'done' && job.state !== 'waitingFolder') return
  // 已提交会议的补处理必须读取原目录，等待重新授权时还没有新结果。
  if (job.state === 'waitingFolder' && job.folderCommitted) return
  if (!job.summary || (job.summary.state === 'skipped' && job.summary.reason === 'emptyTranscript'))
    return
  const notice = job.summary.state === 'done' ? 'ready' : 'transcript'
  // 授权前也能再次续录。同类型的新结果仍要通知，补写同一份结果时才去重。
  const key = 'huilu.waiting-result.' + job.meetingId
  const part = job.checkpoints.transcriptPart
  const token = typeof part === 'string' ? `${notice}:${part}` : notice
  const previous = storage.getItem(key)
  if (job.state === 'waitingFolder') storage.setItem(key, token)
  else storage.removeItem(key)
  return previous === token ? undefined : notice
}
