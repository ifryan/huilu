import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  app,
  BrowserWindow,
  globalShortcut,
  powerMonitor,
  powerSaveBlocker,
  protocol,
} from 'electron'
import { createTranslator, detectLocale } from '@huilu/i18n/translator'
import { resultMeetingId, type DesktopStatus } from '../shared/recording'
import type { DesktopPrefs } from '../shared/settings'
import { CapturePermissions, displays, sources, windowIds } from './capture'
import { EngineWindow } from './engine'
import { FloatingBar } from './floating-bar'
import { registerIpc, send } from './ipc'
import { MainWindow } from './main-window'
import { DesktopMenus } from './menus'
import { DesktopNotifications } from './notifications'
import { handleQuit } from './quit'
import { RecorderService } from './recorder-service'
import { installSession, isMac } from './security'
import { SettingsStore } from './settings-store'
import { RecordingShortcut } from './shortcuts'

const userData = process.env.HUILU_USER_DATA
  ? resolve(process.env.HUILU_USER_DATA)
  : join(app.getPath('appData'), app.isPackaged ? 'HuiLu' : 'HuiLu Dev')
mkdirSync(userData, { recursive: true })
app.setPath('userData', userData)
app.setName('HuiLu')
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
  },
])

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('window-all-closed', () => {})
  void start()
}

async function start() {
  const systemLocale = detectLocale(app.getPreferredSystemLanguages())
  const settings = new SettingsStore(userData, (change) => {
    if (change.key === 'locale') {
      t = createTranslator(change.value ?? systemLocale)
      menus.language(t)
    }
    for (const win of BrowserWindow.getAllWindows()) send(win, 'settings.changed', change)
  })
  const locale = settings.data.locale ?? systemLocale
  app.commandLine.appendSwitch('lang', locale)
  // 主窗口和悬浮条在首次显示前处于隐藏状态。避免 Chromium 降低渲染进程优先级，拖慢高负载下的首次显示。
  app.commandLine.appendSwitch('disable-renderer-backgrounding')
  await app.whenReady()
  if (isMac) app.setActivationPolicy('accessory')
  if (process.platform === 'win32') app.setAppUserModelId('app.huilu.desktop')
  let t = createTranslator(locale)
  const prefs = () => settings.data.desktop
  const permissions = new CapturePermissions()
  const engine: EngineWindow = new EngineWindow(() => recorder.interrupted())
  const grant = installSession(
    () => settings.data,
    () => engine.window,
  )
  let blocker: number | undefined
  let lastError: string | undefined
  let closing = false
  const recorder: RecorderService = new RecorderService({
    settings: () => settings.data,
    sources,
    windowIds,
    engine: engine.call,
    saveTarget: (target) => {
      patch({ target })
    },
    picker: (mode, continuing) => main.open({ kind: 'picker', mode, continuing }),
    active: (active) => {
      if (active && blocker === undefined)
        blocker = powerSaveBlocker.start('prevent-app-suspension')
      if (!active && blocker !== undefined) {
        powerSaveBlocker.stop(blocker)
        blocker = undefined
      }
    },
    changed,
    notify: (reason) => notifications.silence(reason),
  })
  const shortcut = new RecordingShortcut(
    () => prefs().shortcut,
    () => {
      void recorder.toggle()
    },
  )
  const main: MainWindow = new MainWindow(
    () => {
      if (!closing) bar.refresh()
    },
    () => {
      if (!closing) shortcut.editing(false)
    },
  )
  const bar = new FloatingBar(
    main,
    () => recorder.status(),
    () => prefs().barPosition,
    (barPosition) => {
      patch({ barPosition })
    },
  )
  const menus = new DesktopMenus(t, recorder, main, () => ({
    ...prefs(),
    shortcut: shortcut.registered,
  }))
  const notifications = new DesktopNotifications(main, bar, recorder, () => t)

  function changed(status: DesktopStatus) {
    if (closing) return
    menus.update()
    if (!status.silentPrompt) notifications.clearReminder()
    if (status.error && status.error !== lastError && status.state === 'idle') {
      bar.notify({ kind: 'error', message: status.error })
    }
    lastError = status.error
    bar.refresh()
    send(main.window, 'recorder.changed', status)
    send(bar.window, 'recorder.changed', status)
  }

  function patch(changes: Partial<DesktopPrefs>) {
    const current = prefs()
    const next = { ...current, ...changes }
    if (current.shortcut !== next.shortcut) shortcut.change(next.shortcut)
    if (current.launchAtLogin !== next.launchAtLogin) {
      app.setLoginItemSettings({
        openAtLogin: next.launchAtLogin,
        ...(process.platform === 'win32' && { args: ['--login'] }),
      })
    }
    settings.set('desktop', next)
    return next
  }

  registerIpc(
    {
      'settings.get': (key) => settings.data[key],
      'settings.set': (key, value) => settings.set(key, value),
      'desktop.patch': patch,
      'shortcut.registered': () => shortcut.registered,
      'shortcut.edit': (editing) => {
        main.window?.webContents.setIgnoreMenuShortcuts(editing)
        shortcut.editing(editing)
      },
      'permissions.get': () => permissions.status(),
      'permissions.request': (kind) => permissions.request(kind, engine.call),
      'permissions.open': (kind) => permissions.open(kind),
      'sources.list': () => sources(),
      'displays.list': displays,
      'recorder.status': () => recorder.status(),
      'recorder.start': (request) => recorder.start(request),
      'recorder.pause': () => recorder.pause(),
      'recorder.resume': () => recorder.resume(),
      'recorder.requestStop': () => recorder.requestStop(),
      'recorder.keepRecording': () => recorder.keepRecording(),
      'recorder.switchSource': ({ target, sessionId }) => recorder.switchSource(target, sessionId),
      'recorder.dismissError': () => recorder.dismissError(),
      'bar.hide': () => recorder.hideBar(true),
      'bar.resize': (width, height) => bar.resize(width, height),
      'bar.face': () => bar.face,
      'app.open': (view) => main.open(view),
      'app.ready': () => main.ready(),
      'app.viewing': (id) => {
        main.viewing = id
      },
      'meeting.process': (id) => engine.call('process', id),
      'recordings.list': () => engine.call('listUnfinished'),
      'recordings.recover': (id) => engine.call('recover', id),
      'recordings.discard': (id) => engine.call('discard', id),
      'capture.grant': grant,
      'engine.ready': () => engine.ready(),
      'engine.reply': (reply) => engine.reply(reply),
      'engine.status': (status) => recorder.update(status),
      'engine.videoEnded': () => recorder.videoEnded(),
      'engine.saved': (result, processing) => {
        send(main.window, 'meeting.changed', resultMeetingId(result))
        if (!result.error && result.saved) bar.notify({ kind: 'saved', processing })
      },
      'engine.result': (result) => {
        send(main.window, 'meeting.changed', result.meetingId)
        notifications.result(result)
      },
      'engine.audio': (available) => permissions.audio(available),
    },
    () => engine.window,
  )

  handleQuit(
    recorder,
    () => t,
    () => {
      closing = true
      globalShortcut.unregisterAll()
      menus.destroy()
      bar.destroy()
      engine.destroy()
    },
  )
  powerMonitor.on('suspend', () => {
    void recorder.suspend()
  })
  powerMonitor.on('resume', () => {
    void recorder.wake()
  })
  app.on('second-instance', () => main.open())
  app.on('activate', () => main.open())

  engine.create()
  shortcut.editing(false)
  const atLogin = isMac
    ? app.getLoginItemSettings().wasOpenedAtLogin
    : process.argv.includes('--login')
  if (!atLogin) {
    main.open(settings.data.onboarded ? undefined : { kind: 'navigate', path: '/onboarding' })
  }
}
