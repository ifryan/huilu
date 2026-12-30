import { Notification } from 'electron'
import type { ProcessingResult } from '../shared/ipc'
import type { FloatingBar } from './floating-bar'
import type { MainWindow } from './main-window'
import type { Translate } from './menus'
import type { RecorderService } from './recorder-service'

export class DesktopNotifications {
  #reminder?: Notification

  constructor(
    private readonly main: MainWindow,
    private readonly bar: FloatingBar,
    private readonly recorder: RecorderService,
    private readonly translate: () => Translate,
  ) {}

  result({ meetingId, title, notice }: ProcessingResult) {
    if (!notice) return
    if (notice !== 'detached' && this.main.window?.isFocused() && this.main.viewing === meetingId)
      return
    const t = this.translate()
    const fallback = () =>
      this.bar.notify({
        kind: notice === 'detached' ? 'detached' : 'ready',
        meetingId,
        title:
          notice === 'detached'
            ? t('desktop.notice.detached')
            : t(`desktop.notice.${notice}Title`, { title }),
      })
    if (!Notification.isSupported()) return fallback()
    const notification = new Notification({
      title: t(`desktop.notice.${notice}`),
      body: title,
    })
    notification.once('click', () =>
      this.main.open({ kind: 'navigate', path: '/meeting/' + encodeURIComponent(meetingId) }),
    )
    if (notice === 'detached') fallback()
    else notification.once('failed', fallback)
    notification.show()
  }

  clearReminder() {
    this.#reminder?.close()
    this.#reminder = undefined
  }

  silence(reason: 'silent' | 'auto-stopped') {
    if (!Notification.isSupported()) return
    const t = this.translate()
    const prompt = reason === 'silent'
    const notification = new Notification({
      title: t('app.name'),
      body: t(prompt ? 'desktop.recording.silentPrompt' : 'desktop.notice.autoStopped'),
      actions: prompt
        ? [
            { type: 'button', text: t('desktop.recording.keep') },
            { type: 'button', text: t('desktop.recording.stop') },
          ]
        : [],
    })
    if (prompt) {
      this.#reminder = notification
      notification.once('action', ({ actionIndex }) => {
        if (this.#reminder !== notification) return
        if (actionIndex === 0) this.recorder.keepRecording()
        if (actionIndex === 1) void this.recorder.stop()
      })
    }
    notification.once('click', () =>
      this.main.open({ kind: 'navigate', path: prompt ? '/recording' : '/' }),
    )
    notification.show()
  }
}
