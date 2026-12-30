import { BrowserWindow, desktopCapturer, screen, shell, systemPreferences } from 'electron'
import type { EngineClient } from '../shared/ipc'
import type {
  CaptureSource,
  DisplayInfo,
  PermissionKind,
  Permissions,
  SourceList,
} from '../shared/recording'
import type { VideoTarget } from '../shared/settings'
import { rankWindows } from '../shared/sources'
import { isMac } from './security'

export function displays(): DisplayInfo[] {
  const primary = screen.getPrimaryDisplay().id
  return screen.getAllDisplays().map(({ id, label }) => ({
    id: String(id),
    name: label,
    primary: id === primary,
  }))
}

const noThumbnail = { width: 0, height: 0 }

export async function windowIds() {
  const windows = await desktopCapturer.getSources({
    types: ['window'],
    thumbnailSize: noThumbnail,
  })
  return windows.map(({ id }) => id)
}

function screenDenied() {
  return isMac && systemPreferences.getMediaAccessStatus('screen') !== 'granted'
}

export async function sources(target?: VideoTarget): Promise<SourceList> {
  const screens = displays()
  const list = await desktopCapturer
    .getSources({
      types: target ? [target.kind] : ['screen', 'window'],
      thumbnailSize: target ? noThumbnail : { width: 320, height: 180 },
    })
    .catch((error: unknown) => {
      if (screenDenied()) return []
      throw error
    })
  const own = new Set(
    BrowserWindow.getAllWindows().map((win) => win.getMediaSourceId().split(':')[1]),
  )
  const items: CaptureSource[] = []
  let index = 0
  for (const source of list) {
    const { id, name, thumbnail } = source
    const kind = id.startsWith('screen:') ? 'screen' : 'window'
    if (kind === 'window' && (id.endsWith(':1') || own.has(id.split(':')[1]))) continue
    const displayId = kind === 'screen' ? source.display_id || screens[index]?.id : undefined
    if (kind === 'screen') index++
    items.push({
      id,
      kind,
      name: (displayId && screens.find((d) => d.id === displayId)?.name) || name,
      displayId,
      thumbnail: target || thumbnail.isEmpty() ? undefined : thumbnail.toDataURL(),
    })
  }
  return { displays: screens, sources: rankWindows(items), screenDenied: screenDenied() }
}

export class CapturePermissions {
  // macOS 没有独立查询「仅系统录音」的接口，以实际打开的音轨为准。
  #audio: Permissions['systemAudio'] = 'unknown'

  status(): Permissions {
    return {
      microphone: isMac ? systemPreferences.getMediaAccessStatus('microphone') : 'unknown',
      screen: isMac ? systemPreferences.getMediaAccessStatus('screen') : 'unknown',
      systemAudio: this.#audio,
    }
  }

  audio(available: boolean) {
    this.#audio = available ? 'granted' : 'denied'
  }

  async request(permission: PermissionKind, engine: EngineClient) {
    if (
      permission === 'microphone' &&
      isMac &&
      systemPreferences.getMediaAccessStatus('microphone') === 'not-determined'
    ) {
      const granted = await systemPreferences.askForMediaAccess('microphone')
      return { ...this.status(), microphone: granted ? 'granted' : 'denied' } satisfies Permissions
    }
    if (permission === 'screen') await sources({ kind: 'screen' })
    if (permission === 'systemAudio') this.audio(await engine('probeAudio'))
    return this.status()
  }

  async open(permission: PermissionKind) {
    const microphone = permission === 'microphone'
    if (isMac) {
      const section = microphone ? 'Microphone' : 'ScreenCapture'
      await shell.openExternal(
        `x-apple.systempreferences:com.apple.preference.security?Privacy_${section}`,
      )
    } else if (process.platform === 'win32') {
      await shell.openExternal(microphone ? 'ms-settings:privacy-microphone' : 'ms-settings:sound')
    }
  }
}
