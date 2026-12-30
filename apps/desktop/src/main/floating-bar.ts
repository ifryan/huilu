import { BrowserWindow, screen, type Point } from 'electron'
import { barFace } from '../shared/bar-face'
import type { BarFace, BarNotice, DesktopStatus } from '../shared/recording'
import { send } from './ipc'
import type { MainWindow } from './main-window'
import { isMac, loadPage, webPreferences } from './security'

const NOTICE_MS = { saved: 4000, ready: 10_000, detached: 10_000, error: 8000 }

export class FloatingBar {
  window?: BrowserWindow
  face: BarFace = { kind: 'hidden' }
  #notice?: BarNotice
  #expiry?: ReturnType<typeof setTimeout>
  #measured = false
  #anchor?: Point

  constructor(
    private readonly main: MainWindow,
    private readonly status: () => DesktopStatus,
    private readonly savedPosition: () => Point | undefined,
    private readonly savePosition: (point: Point) => void,
  ) {
    const reposition = () => {
      const bounds = this.window?.getBounds()
      if (bounds) this.resize(bounds.width, bounds.height)
    }
    screen.on('display-added', reposition)
    screen.on('display-removed', reposition)
    screen.on('display-metrics-changed', reposition)
  }

  notify(notice: BarNotice) {
    clearTimeout(this.#expiry)
    this.#notice = notice
    this.#expiry = setTimeout(() => {
      this.#notice = undefined
      this.refresh()
    }, NOTICE_MS[notice.kind])
    this.refresh()
  }

  refresh() {
    const status = this.status()
    const active = status.state !== 'idle'
    if (active) {
      clearTimeout(this.#expiry)
      this.#notice = undefined
    }
    const face = barFace({
      active,
      mainFocused: this.main.focused,
      mainVisible: this.main.visible,
      hidden: status.barHidden,
      notice: this.#notice,
    })
    if (active || face.kind !== 'hidden') this.#create()
    if (face.kind !== this.face.kind || (this.#notice && this.#notice !== this.face)) {
      this.face = face
      send(this.window, 'bar.changed', face)
    }
    if (face.kind === 'hidden') {
      if (!active) this.destroy()
      else this.window?.hide()
    } else if (this.#measured && !this.window?.isVisible()) {
      this.window?.showInactive()
    }
  }

  #create() {
    if (this.window) return
    const win = new BrowserWindow({
      width: 300,
      height: 52,
      frame: false,
      show: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      type: isMac ? 'panel' : undefined,
      webPreferences,
    })
    win.setAlwaysOnTop(true, 'screen-saver')
    if (isMac) {
      win.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      })
    }
    win.setContentProtection(true)
    this.window = win
    const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    // 记录胶囊右下角，提示变长或缩短时保持靠近用户拖放的位置。
    this.#anchor = this.savedPosition() ?? {
      x: workArea.x + workArea.width - 24,
      y: workArea.y + workArea.height - 24,
    }
    win.on('moved', () => {
      if (!this.#measured || win.isDestroyed()) return
      const { x, y, width, height } = win.getBounds()
      const anchor = { x: x + width, y: y + height }
      if (anchor.x === this.#anchor?.x && anchor.y === this.#anchor.y) return
      this.#anchor = anchor
      this.savePosition(anchor)
    })
    loadPage(win, 'bar')
  }

  resize(width: number, height: number) {
    const win = this.window
    const anchor = this.#anchor
    if (!win || !anchor) return
    const { workArea } = screen.getDisplayNearestPoint({ x: anchor.x - 1, y: anchor.y - 1 })
    width = Math.min(Math.ceil(width), workArea.width)
    height = Math.min(Math.ceil(height), workArea.height)
    const x = Math.max(workArea.x, Math.min(anchor.x, workArea.x + workArea.width) - width)
    const y = Math.max(workArea.y, Math.min(anchor.y, workArea.y + workArea.height) - height)
    this.#anchor = { x: x + width, y: y + height }
    win.setBounds({ x, y, width, height })
    this.#measured = true
    if (this.face.kind !== 'hidden' && !win.isVisible()) win.showInactive()
  }

  destroy() {
    this.#measured = false
    this.window?.destroy()
    this.window = undefined
  }
}
