import { ipcMain, type BrowserWindow } from 'electron'
import type { Events, Requests } from '../shared/ipc'
import { origin } from './security'

export type Handlers = {
  [K in keyof Requests]: (
    ...args: Parameters<Requests[K]>
  ) => ReturnType<Requests[K]> | Promise<ReturnType<Requests[K]>>
}

export function registerIpc(handlers: Handlers, engine: () => BrowserWindow | undefined) {
  for (const channel of Object.keys(handlers) as (keyof Requests)[]) {
    const engineOnly = channel.startsWith('engine.') || channel === 'capture.grant'
    const handle = handlers[channel] as (...args: unknown[]) => unknown
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      const frame = event.senderFrame
      if (!frame || frame !== event.sender.mainFrame || frame.origin !== origin)
        throw new Error('Invalid IPC origin')
      if (engineOnly && event.sender !== engine()?.webContents)
        throw new Error('Only the recorder can access this channel')
      return handle(...args)
    })
  }
}

export function send<K extends keyof Events>(
  win: BrowserWindow | undefined,
  channel: K,
  value: Events[K],
) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, value)
}
