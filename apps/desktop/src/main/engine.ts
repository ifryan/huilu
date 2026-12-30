import { BrowserWindow } from 'electron'
import type { EngineClient, EngineCommand, EngineCommands, EngineReply } from '../shared/ipc'
import { send } from './ipc'
import { loadPage, webPreferences } from './security'

interface Pending {
  command: EngineCommand
  complete(reply: EngineReply): void
}

export class EngineWindow {
  window?: BrowserWindow
  #ready = false
  #sequence = 0
  #pending = new Map<number, Pending>()

  constructor(private readonly interrupted: () => void) {}

  create() {
    const win = new BrowserWindow({
      show: false,
      skipTaskbar: true,
      webPreferences: { ...webPreferences, backgroundThrottling: false },
    })
    this.window = win
    win.webContents.on('render-process-gone', () => {
      if (this.window !== win) return
      this.window = undefined
      this.#ready = false
      this.interrupted()
      for (const id of this.#pending.keys()) {
        this.reply({ id, ok: false, error: 'RecordingInterruptedError' })
      }
      win.destroy()
      this.create()
    })
    loadPage(win, 'engine')
  }

  destroy() {
    const win = this.window
    this.window = undefined
    win?.destroy()
  }

  ready() {
    this.#ready = true
    for (const { command } of this.#pending.values()) send(this.window, 'engine.command', command)
  }

  reply(reply: EngineReply) {
    const item = this.#pending.get(reply.id)
    this.#pending.delete(reply.id)
    item?.complete(reply)
  }

  call: EngineClient = <K extends keyof EngineCommands>(
    name: K,
    ...args: Parameters<EngineCommands[K]>
  ) =>
    new Promise<ReturnType<EngineCommands[K]>>((resolve, reject) => {
      const id = ++this.#sequence
      const command = { id, name, args } as EngineCommand
      this.#pending.set(id, {
        command,
        complete(reply) {
          if (reply.ok) resolve(reply.value as ReturnType<EngineCommands[K]>)
          else reject(new Error(reply.error))
        },
      })
      if (this.#ready) send(this.window, 'engine.command', command)
    })
}
