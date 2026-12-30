import { app, dialog, powerMonitor, type Event } from 'electron'
import type { Translate } from './menus'
import type { RecorderService } from './recorder-service'

export function handleQuit(
  recorder: Pick<RecorderService, 'status' | 'stop'>,
  translate: () => Translate,
  cleanup: () => void,
) {
  let stopping = false
  let readyToQuit = false
  let confirming = false

  const finish = () => {
    readyToQuit = true
    cleanup()
  }
  const saveAndQuit = async () => {
    if (stopping || readyToQuit) return
    stopping = true
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        recorder.stop(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 15_000)
        }),
      ])
    } finally {
      clearTimeout(timer)
      finish()
      app.quit()
    }
  }
  const confirm = async () => {
    confirming = true
    const t = translate()
    const result = await dialog.showMessageBox({
      type: 'question',
      message: t('desktop.quit.title'),
      detail: t('desktop.quit.detail'),
      buttons: [t('desktop.quit.confirm'), t('sidepanel.cancel')],
      defaultId: 1,
      cancelId: 1,
    })
    confirming = false
    if (result.response === 0) await saveAndQuit()
  }

  app.on('before-quit', (event) => {
    if (readyToQuit) return
    // 收尾期间的重复退出请求不能绕过同一次 15 秒等待。
    if (stopping) return event.preventDefault()
    const { state } = recorder.status()
    if (state === 'idle') return finish()
    event.preventDefault()
    if (state === 'stopping') void saveAndQuit()
    else if (!confirming) void confirm()
  })
  const shutdown = (event?: Event) => {
    if (readyToQuit || (!stopping && recorder.status().state === 'idle')) return
    event?.preventDefault()
    void saveAndQuit()
  }
  powerMonitor.on('shutdown', shutdown)
  if (process.platform === 'win32') {
    app.on('browser-window-created', (_event, win) => win.on('query-session-end', shutdown))
  }
}
