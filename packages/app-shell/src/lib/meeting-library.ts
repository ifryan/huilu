import { migrateMeeting, type Meeting } from '@huilu/core'
import { IdbJobStore } from '@huilu/pipeline/jobs'
import { extensionForMime, type LocalRecording } from '@huilu/recorder'
import {
  IdbHandleStore,
  LocalFolderStorageAdapter,
  editMeeting,
  type MeetingEdit,
  type FolderHandle,
  MeetingIndex,
  readMeetingDocument,
  scanMeetings,
  type MeetingDocument,
  type MeetingEntry,
} from '@huilu/storage'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createContext, useContext, useEffect, useMemo } from 'react'
import { opfs } from '@/platform/storage'
import {
  listRecordings,
  openRecordingTrack,
  recordingManifest,
  useLocalRecordings,
} from '@/lib/library'
import { dataFolderAuthorizedSetting } from '@/lib/settings'

const index = new MeetingIndex()
const handles = new IdbHandleStore()
const jobs = new IdbJobStore()
let lastRoot: FolderHandle | undefined
async function currentRoot(): Promise<FolderHandle | undefined> {
  const root = await handles.get()
  if (root && lastRoot && (await root.isSameEntry(lastRoot))) return lastRoot
  lastRoot = root
  return root
}
export const meetingLibraryKey = ['meetingLibrary'] as const
// 授权和预热期间还没有 manifest，桌面端从点击开录起就保护原会议。
export const ContinuingMeeting = createContext<string | undefined>(undefined)
export interface LibraryItem {
  pendingContinuation?: boolean
  key: string
  id?: string
  title: string
  meeting?: Meeting
  folder?: MeetingEntry
  local?: LocalRecording
  available: boolean
  root?: FolderHandle
  archived: boolean
}
export interface LibrarySnapshot {
  items: LibraryItem[]
  folderUnavailable: boolean
  scanFailed: boolean
}

async function loadFolderLibrary() {
  const [root, cached] = await Promise.all([currentRoot(), index.read().catch(() => undefined)])
  let entries: MeetingEntry[] = []
  let available = false
  let scanFailed = false
  if (root) {
    try {
      if (cached && Array.isArray(cached.entries) && (await root.isSameEntry(cached.root))) {
        entries = cached.entries.map((entry) => {
          if (
            !entry ||
            typeof entry.key !== 'string' ||
            typeof entry.dir !== 'string' ||
            (entry.issue !== undefined &&
              entry.issue !== 'damaged' &&
              entry.issue !== 'duplicate') ||
            (!entry.meeting && entry.issue !== 'damaged')
          )
            throw new Error('invalidIndex')
          return { ...entry, meeting: entry.meeting ? migrateMeeting(entry.meeting) : undefined }
        })
      }
    } catch {
      // The index is disposable: invalid handles or old cache shapes cannot block source reads.
      entries = []
    }
    const folder = LocalFolderStorageAdapter.forHandle(root)
    if (await folder.isReady()) {
      try {
        entries = await scanMeetings(folder)
        available = true
        await index.replace({ root, entries }).catch(() => {
          scanFailed = true
        })
      } catch {
        scanFailed = true
      }
    }
  }
  return { entries, root, available, scanFailed }
}

function combineLibrary(
  { entries, root, available, scanFailed }: Awaited<ReturnType<typeof loadFolderLibrary>>,
  local: LocalRecording[],
  continuing?: string,
): LibrarySnapshot {
  const parents = new Set(local.flatMap((r) => (r.continues ? [r.continues] : [])))
  if (continuing) parents.add(continuing)
  const byId = new Map(local.filter((r) => !r.continues).map((r) => [r.id, r]))
  const items: LibraryItem[] = entries.map((entry) => {
    const recording = entry.meeting && byId.get(entry.meeting.id)
    if (entry.meeting) byId.delete(entry.meeting.id)
    return {
      key: `folder:${entry.key}`,
      id: entry.meeting?.id,
      pendingContinuation: !!entry.meeting && parents.has(entry.meeting.id),
      title: entry.meeting?.title ?? entry.dir,
      meeting: entry.meeting,
      folder: entry,
      // 只在数据文件夹里的会议首次续录时，暂存目录会先于 manifest 出现。
      local: recording?.state === 'damaged' && parents.has(recording.id) ? undefined : recording,
      available,
      root,
      archived: entry.meeting?.archived ?? false,
    }
  })
  for (const recording of byId.values())
    items.push({
      key: `local:${recording.id}`,
      id: recording.id,
      pendingContinuation: parents.has(recording.id),
      title: recording.title,
      local: recording,
      available: true,
      archived: recording.archived ?? false,
    })
  items.sort(
    (a, b) =>
      (b.meeting ? Date.parse(b.meeting.createdAt) : (b.local?.startedAt ?? 0)) -
      (a.meeting ? Date.parse(a.meeting.createdAt) : (a.local?.startedAt ?? 0)),
  )
  return { items, folderUnavailable: !!root && !available, scanFailed }
}

export async function loadLibrary(): Promise<LibrarySnapshot> {
  const [folder, local] = await Promise.all([loadFolderLibrary(), listRecordings()])
  return combineLibrary(folder, local)
}

export function useMeetingLibrary() {
  const client = useQueryClient()
  const continuing = useContext(ContinuingMeeting)
  // Folder scans happen on entry/focus, explicit refresh, and invalidation.
  // The polling query only reads OPFS recordings; it never rebuilds the folder index.
  const folder = useQuery({ queryKey: meetingLibraryKey, queryFn: loadFolderLibrary })
  const local = useLocalRecordings()
  useEffect(
    () =>
      dataFolderAuthorizedSetting.watch(() => {
        void client.invalidateQueries({ queryKey: meetingLibraryKey })
      }),
    [client],
  )
  const data = useMemo(
    () =>
      folder.data && local.data ? combineLibrary(folder.data, local.data, continuing) : undefined,
    [folder.data, local.data, continuing],
  )
  return {
    data,
    isLoading: folder.isLoading || local.isLoading,
    isFetching: folder.isFetching || local.isFetching,
    error: folder.error ?? local.error,
    refetch: () => Promise.all([folder.refetch(), local.refetch()]),
  }
}
export interface ResultDocument extends MeetingDocument {
  pendingContinuation?: boolean
  dir: string
  source: 'folder' | 'local'
  local?: LocalRecording
  readOnly: boolean
  root?: FolderHandle
}
export async function loadResult(id: string): Promise<ResultDocument> {
  const library = await loadLibrary()
  const item = library.items.find((r) => r.id === id)
  if (item?.folder?.issue === 'duplicate') throw new Error('duplicateMeeting')
  const job = await jobs.get(id)
  const pendingContinuation = item?.pendingContinuation || !!job?.merge
  // 本机未完成的续录和没有失效标记的旧版数据仍需参考任务状态。
  const hideOldSummary =
    job?.append?.transcribed && (job.folderCommitted || job.summary?.state !== 'done')
  if (item?.folder || job?.folderCommitted || job?.state === 'done') {
    const root = item?.root ?? (await currentRoot())
    if (!root) throw new Error('folderUnavailable')
    const folder = LocalFolderStorageAdapter.forHandle(root)
    if (!(await folder.isReady())) throw new Error('folderUnavailable')
    // Never silently substitute stale intermediate text for a missing/corrupt final record.
    const dir = item?.folder?.dir ?? job?.folderDir
    if (!dir) throw new Error('missingMeeting')
    const document = await readMeetingDocument(folder, dir, id)
    return {
      ...document,
      // 另一宿主可能已经补完纪要，本机任务无法反映这次提交。
      ...(hideOldSummary && !document.meeting.providers.llm && { summary: undefined }),
      pendingContinuation,
      dir,
      source: 'folder',
      root,
      local: item?.local,
      readOnly: !!item?.folder?.issue || pendingContinuation,
    }
  }
  if (!item?.local) throw new Error('missingMeeting')
  return {
    ...(await readMeetingDocument(opfs, id, id)),
    ...(hideOldSummary && { summary: undefined }),
    pendingContinuation,
    dir: id,
    source: 'local',
    local: item.local,
    readOnly: true,
  }
}

/** Use the metadata of the actual media source, including legacy OPFS recordings. */
export function resultMediaInfo(doc: ResultDocument, kind: 'audio' | 'video') {
  if (doc.source === 'folder') return doc.meeting.media?.[kind]
  const track = doc.local?.tracks[kind]
  return track && track.chunks > 0 ? track : undefined
}

export async function resultMedia(
  doc: ResultDocument,
  kind: 'audio' | 'video',
): Promise<Blob | undefined> {
  const info = resultMediaInfo(doc, kind)
  if (!info) return undefined
  if (doc.source === 'folder') {
    if (!doc.root) throw new Error('folderUnavailable')
    const folder = LocalFolderStorageAdapter.forHandle(doc.root)
    const blob = await folder.readFile(`${doc.dir}/${kind}.${extensionForMime(info.mimeType)}`)
    return blob?.slice(0, blob.size, info.mimeType.split(';')[0])
  }
  return doc.local ? openRecordingTrack(doc.local, kind) : undefined
}

export async function saveResultEdit(doc: ResultDocument, edit: MeetingEdit): Promise<Meeting> {
  if (doc.pendingContinuation) throw new Error('meetingBusy')
  const current = await handles.get()
  if (doc.readOnly || !doc.root || !current || !(await current.isSameEntry(doc.root)))
    throw new Error('folderChanged')
  return editMeeting(
    LocalFolderStorageAdapter.forHandle(doc.root),
    doc.dir,
    doc.meeting.id,
    edit,
    assertEditable,
  )
}

/** Called inside the same cross-context lock used to reserve pipeline work. */
async function assertEditable(meeting: Meeting): Promise<void> {
  const [job, manifest] = await Promise.all([jobs.get(meeting.id), recordingManifest(meeting.id)])
  if (
    meeting.status === 'recording' ||
    (manifest && manifest.state !== 'stopped') ||
    job?.merge ||
    (job && ['queued', 'running', 'waitingFolder'].includes(job.state)) ||
    (await listRecordings()).some((r) => r.continues === meeting.id)
  )
    throw new Error('meetingBusy')
}

export async function saveLibraryEdit(item: LibraryItem, edit: MeetingEdit): Promise<Meeting> {
  if (item.pendingContinuation) throw new Error('meetingBusy')
  if (!item.id || !item.available || item.folder?.issue) throw new Error('unavailableMeeting')
  if (item.folder) {
    const current = await handles.get()
    if (!item.root || !current || !(await current.isSameEntry(item.root)))
      throw new Error('folderChanged')
    if (!(await LocalFolderStorageAdapter.forHandle(item.root).isReady()))
      throw new Error('folderUnavailable')
  }
  // Re-resolve from source: a local record may have completed while its dialog was open.
  const fresh = (await loadLibrary()).items.find((r) => r.key === item.key)
  if (fresh && !fresh.available) throw new Error('folderUnavailable')
  if (!fresh || fresh.id !== item.id || fresh.folder?.issue) throw new Error('editConflict')
  if (fresh.folder) {
    const current = await handles.get()
    if (
      !item.root ||
      !fresh.root ||
      !current ||
      !(await current.isSameEntry(item.root)) ||
      !(await fresh.root.isSameEntry(item.root))
    )
      throw new Error('folderChanged')
    return editMeeting(
      LocalFolderStorageAdapter.forHandle(item.root),
      fresh.folder.dir,
      item.id,
      edit,
      async (meeting) => {
        const current = await handles.get()
        if (!current || !(await current.isSameEntry(item.root!))) throw new Error('folderChanged')
        await assertEditable(meeting)
      },
    )
  }
  const job = await jobs.get(item.id)
  if (job?.folderCommitted || job?.state === 'done') throw new Error('folderUnavailable')
  return editMeeting(opfs, item.id, item.id, edit, async (meeting) => {
    await assertEditable(meeting)
    const latest = await jobs.get(meeting.id)
    if (latest?.folderCommitted || latest?.state === 'done') throw new Error('folderUnavailable')
  })
}
