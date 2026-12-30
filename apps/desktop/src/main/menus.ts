import { join } from 'node:path'
import { app, Menu, Tray, nativeImage, type MenuItemConstructorOptions } from 'electron'
import { formatDuration } from '@huilu/app-shell/lib/recording-time'
import type { createTranslator } from '@huilu/i18n/translator'
import type { DesktopPrefs } from '../shared/settings'
import { displayedDuration } from '../shared/recording'
import { formatShortcut } from '../shared/shortcut'
import { displays } from './capture'
import type { MainWindow } from './main-window'
import type { RecorderService } from './recorder-service'
import { isMac } from './security'

export type Translate = ReturnType<typeof createTranslator>

function trayImage(recording: boolean) {
  const filename = recording ? 'recordingTemplate.png' : 'trayTemplate.png'
  const image = nativeImage.createFromPath(join(app.getAppPath(), 'resources', filename))
  if (isMac) image.setTemplateImage(true)
  return image
}

export class DesktopMenus {
  readonly #idle = trayImage(false)
  readonly #live = trayImage(true)
  readonly #tray = new Tray(this.#idle)
  #lastTime = ''
  #active = false

  constructor(
    private t: Translate,
    private readonly recorder: RecorderService,
    private readonly main: MainWindow,
    private readonly prefs: () => DesktopPrefs,
  ) {
    const show = () => this.#tray.popUpContextMenu(this.#menu())
    this.#tray.on('click', show)
    this.#tray.on('right-click', show)
    this.language(t)
  }

  language(t: Translate) {
    this.t = t
    this.#tray.setToolTip(t('app.name'))
    const settings = {
      label: t('desktop.menu.settings'),
      accelerator: 'CommandOrControl+,',
      click: () => this.main.open({ kind: 'navigate', path: '/settings' }),
    }
    const items: MenuItemConstructorOptions[] = [
      {
        label: t('app.name'),
        submenu: [
          settings,
          { type: 'separator' },
          ...(isMac ? [{ role: 'hide' as const }, { role: 'hideOthers' as const }] : []),
          { role: 'quit', label: t('desktop.menu.quit') },
        ],
      },
      { role: 'editMenu' },
      { role: 'windowMenu' },
    ]
    Menu.setApplicationMenu(Menu.buildFromTemplate(items))
  }

  update() {
    const { state } = this.recorder.status()
    const active = state !== 'idle'
    if (active !== this.#active) {
      this.#active = active
      this.#tray.setImage(active ? this.#live : this.#idle)
    }
    const time = active ? formatDuration(displayedDuration(this.recorder.status())) : ''
    if (time === this.#lastTime) return
    this.#lastTime = time
    if (isMac) this.#tray.setTitle(time, { fontType: 'monospacedDigit' })
    else
      this.#tray.setToolTip(active ? this.t('desktop.menu.elapsed', { time }) : this.t('app.name'))
  }

  #menu() {
    const t = this.t
    const { state, barHidden } = this.recorder.status()
    const items: MenuItemConstructorOptions[] = []
    if (state === 'idle') {
      const { shortcut, target } = this.prefs()
      let source = t('desktop.source.audio')
      if (target.kind === 'window') source = target.title
      if (target.kind === 'screen') {
        const screens = displays()
        source =
          screens.find((d) => d.id === target.displayId)?.name ||
          screens.find((d) => d.primary)?.name ||
          t('desktop.source.screen')
      }
      items.push(
        {
          label: shortcut
            ? t('desktop.menu.startShortcut', { source, shortcut: formatShortcut(shortcut, isMac) })
            : t('desktop.menu.start', { source }),
          click: () => {
            void this.recorder.start()
          },
        },
        {
          label: t('desktop.menu.choose'),
          click: () => this.main.open({ kind: 'picker', mode: 'start' }),
        },
      )
    } else {
      const paused = state === 'paused'
      items.push(
        {
          label: t('desktop.menu.elapsed', {
            time: formatDuration(displayedDuration(this.recorder.status())),
          }),
          enabled: false,
        },
        {
          label: t(paused ? 'desktop.recording.resume' : 'desktop.recording.pause'),
          enabled: paused || state === 'recording',
          click: () => {
            void (paused ? this.recorder.resume() : this.recorder.pause())
          },
        },
        {
          label: t('desktop.recording.stop'),
          enabled: state !== 'stopping',
          click: () => {
            void this.recorder.stop()
          },
        },
      )
      if (barHidden)
        items.push({ label: t('desktop.menu.showBar'), click: () => this.recorder.hideBar(false) })
    }
    items.push(
      { type: 'separator' },
      { label: t('desktop.menu.open'), click: () => this.main.open() },
    )
    if (state === 'idle')
      items.push({
        label: t('desktop.menu.settings'),
        click: () => this.main.open({ kind: 'navigate', path: '/settings' }),
      })
    items.push({ type: 'separator' }, { label: t('desktop.menu.quit'), click: () => app.quit() })
    return Menu.buildFromTemplate(items)
  }

  destroy() {
    this.#tray.destroy()
  }
}
