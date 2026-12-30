import { registries } from '@huilu/core'
import { RECORDINGS_DIR } from '@huilu/recorder'
import { IdbHandleStore, LocalFolderStorageAdapter, OpfsStorageAdapter } from '@huilu/storage'

// 主窗口和引擎在同一源下，持久化句柄与 OPFS 分片都无需跨 IPC 传递。
export const dataFolder = new LocalFolderStorageAdapter(new IdbHandleStore())
export const opfs = new OpfsStorageAdapter({ base: RECORDINGS_DIR })

for (const adapter of [dataFolder, opfs]) {
  if (!registries.storage.has(adapter.id)) registries.storage.register(adapter)
}
