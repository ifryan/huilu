import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, net, protocol, session, shell, type BrowserWindow } from 'electron'
import type { Settings } from '../shared/settings'
import type { CaptureGrant } from '../shared/recording'
import { requestHeaders, responseHeaders } from './headers'
import { APP_ORIGIN, rendererAsset } from './origin'

const devServer = !app.isPackaged && process.env.ELECTRON_RENDERER_URL
export const origin = devServer ? new URL(devServer).origin : APP_ORIGIN
export const isMac = process.platform === 'darwin'

export const webPreferences = {
  preload: join(import.meta.dirname, '../preload/index.cjs'),
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
}

export function loadPage(win: BrowserWindow, page: 'index' | 'bar' | 'engine') {
  win.webContents.on('will-frame-navigate', (event) => event.preventDefault())
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url)
    return { action: 'deny' }
  })
  void win.loadURL(`${origin}/${page}.html`)
}

const allowed = new Set([
  'media',
  'display-capture',
  'fileSystem',
  'clipboard-sanitized-write',
  'persistent-storage',
  'fullscreen',
  'local-network-access',
  'loopback-network',
])

export function installSession(settings: () => Settings, engine: () => BrowserWindow | undefined) {
  const ses = session.defaultSession
  protocol.handle('app', (request) => {
    const file = rendererAsset(join(import.meta.dirname, '../renderer'), request.url)
    if (!file) return new Response(null, { status: 403 })
    return net.fetch(pathToFileURL(file).href, { headers: request.headers })
  })

  ses.setPermissionCheckHandler((_contents, permission) => allowed.has(permission))
  ses.setPermissionRequestHandler((_contents, permission, callback) =>
    callback(allowed.has(permission)),
  )
  let pending: { grant: CaptureGrant; expires: number } | undefined
  ses.setDisplayMediaRequestHandler((request, callback) => {
    if (
      !request.frame ||
      request.frame !== engine()?.webContents.mainFrame ||
      request.frame.origin !== origin
    )
      return callback(null)
    const ticket = pending
    pending = undefined
    if (!ticket || ticket.expires <= Date.now()) return callback(null)
    const { grant } = ticket
    if (grant.type === 'audio') callback({ video: request.frame, audio: 'loopback' })
    else callback({ video: { id: grant.sourceId, name: '' } })
  })

  const requestedHeaders = new Map<number, string>()
  const filter = { urls: ['https://*/*', 'http://*/*'] }
  ses.webRequest.onBeforeSendHeaders(filter, (details, callback) => {
    if ((details.initiatorOrigin ?? details.frame?.origin) !== origin) return callback({})
    const { headers, requested } = requestHeaders(
      details.url,
      details.requestHeaders,
      settings().llm,
    )
    if (requested) requestedHeaders.set(details.id, requested)
    callback({ requestHeaders: headers })
  })
  ses.webRequest.onHeadersReceived(filter, (details, callback) => {
    const requested = requestedHeaders.get(details.id)
    requestedHeaders.delete(details.id)
    if ((details.initiatorOrigin ?? details.frame?.origin) !== origin) return callback({})
    callback(
      responseHeaders(
        details.responseHeaders ?? {},
        origin,
        details.method === 'OPTIONS',
        requested,
      ),
    )
  })
  ses.webRequest.onErrorOccurred(filter, ({ id }) => requestedHeaders.delete(id))

  return (grant: CaptureGrant) => {
    pending = { grant, expires: Date.now() + 10_000 }
  }
}
