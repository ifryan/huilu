import { app, dialog, powerMonitor, type Event } from 'electron'
import type { Translate } from './menus'
import type { RecorderService } from './recorder-service'

export function handleQuit(
  recorder: RecorderService,
  translate: () => Translate,
  cleanup: () => void,
) {
  let quitting = false
  let confirming = false

  const finish = () => {
    quitting = true
    cleanup()
  }
  const saveAndQuit = async () => {
    if (quitting) return
    quitting = true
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
      cleanup()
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
    if (quitting) return
    const { state } = recorder.status()
    if (state === 'idle') return finish()
    event.preventDefault()
    if (state === 'stopping') void saveAndQuit()
    else if (!confirming) void confirm()
  })
  const shutdown = (event?: Event) => {
    if (recorder.status().state === 'idle') return
    event?.preventDefault()
    void saveAndQuit()
  }
  powerMonitor.on('shutdown', shutdown)
  if (process.platform === 'win32') {
    app.on('browser-window-created', (_event, win) => win.on('query-session-end', shutdown))
  }
}
