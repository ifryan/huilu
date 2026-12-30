import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { DesktopBridge, Events, Requests } from '../shared/ipc'

const requests: Record<keyof Requests, true> = {
  'settings.get': true,
  'settings.set': true,
  'desktop.patch': true,
  'shortcut.edit': true,
  'shortcut.registered': true,
  'permissions.get': true,
  'permissions.request': true,
  'permissions.open': true,
  'sources.list': true,
  'displays.list': true,
  'recorder.status': true,
  'recorder.start': true,
  'recorder.pause': true,
  'recorder.resume': true,
  'recorder.requestStop': true,
  'recorder.keepRecording': true,
  'recorder.switchSource': true,
  'recorder.dismissError': true,
  'bar.hide': true,
  'bar.resize': true,
  'bar.face': true,
  'app.open': true,
  'app.ready': true,
  'app.viewing': true,
  'meeting.process': true,
  'recordings.list': true,
  'recordings.recover': true,
  'recordings.discard': true,
  'capture.grant': true,
  'engine.ready': true,
  'engine.reply': true,
  'engine.status': true,
  'engine.videoEnded': true,
  'engine.saved': true,
  'engine.result': true,
  'engine.audio': true,
}
const events: Record<keyof Events, true> = {
  'settings.changed': true,
  'recorder.changed': true,
  'bar.changed': true,
  'app.view': true,
  'meeting.changed': true,
  'engine.command': true,
}

// 只把业务数据交给页面，Electron 的事件对象留在隔离的 preload 里。
const bridge: DesktopBridge = {
  isMac: process.platform === 'darwin',
  invoke(channel, ...args) {
    if (!Object.hasOwn(requests, channel)) throw new Error('Invalid IPC request')
    return ipcRenderer.invoke(channel, ...args)
  },
  on(channel, listener) {
    if (!Object.hasOwn(events, channel)) throw new Error('Invalid IPC event')
    const receive = (_event: IpcRendererEvent, value: Events[typeof channel]) => listener(value)
    ipcRenderer.on(channel, receive)
    return () => {
      ipcRenderer.removeListener(channel, receive)
    }
  },
}

contextBridge.exposeInMainWorld('huilu', bridge)
