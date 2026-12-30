import { app, BrowserWindow } from 'electron'
import type { ViewRequest } from '../shared/recording'
import { send } from './ipc'
import { isMac, loadPage, webPreferences } from './security'

export class MainWindow {
  window?: BrowserWindow
  viewing?: string
  #ready = false
  #pending?: ViewRequest
  #blurTimer?: ReturnType<typeof setTimeout>
  #focused = false

  constructor(
    private readonly focusChanged: () => void,
    private readonly onClosed: () => void,
  ) {}

  get focused() {
    return this.#focused
  }

  get visible() {
    return !!this.window?.isVisible() && !this.window.isMinimized()
  }

  open(view?: ViewRequest) {
    if (this.window) {
      if (this.window.isMinimized()) this.window.restore()
      this.window.show()
      this.window.focus()
      if (view) {
        if (this.#ready) send(this.window, 'app.view', view)
        else this.#pending = view
      }
      return
    }

    if (isMac) app.setActivationPolicy('regular')
    this.#pending = view
    const win = new BrowserWindow({
      width: 1100,
      height: 760,
      minWidth: 860,
      minHeight: 560,
      show: false,
      title: 'HuiLu',
      titleBarStyle: isMac ? 'hiddenInset' : 'default',
      autoHideMenuBar: !isMac,
      webPreferences,
    })
    this.window = win
    win.once('ready-to-show', () => win.show())
    win.on('focus', () => this.#focus(true))
    win.on('blur', () => {
      clearTimeout(this.#blurTimer)
      this.#blurTimer = setTimeout(() => this.#focus(false), 300)
    })
    win.on('minimize', () => this.#focus(false))
    win.on('hide', () => this.#focus(false))
    win.on('closed', () => {
      this.window = undefined
      this.#ready = false
      this.viewing = undefined
      if (isMac) app.setActivationPolicy('accessory')
      this.#focus(false)
      this.onClosed()
    })
    loadPage(win, 'index')
  }

  #focus(focused: boolean) {
    clearTimeout(this.#blurTimer)
    this.#focused = focused
    this.focusChanged()
  }

  ready() {
    this.#ready = true
    const view = this.#pending
    this.#pending = undefined
    return view
  }
}
