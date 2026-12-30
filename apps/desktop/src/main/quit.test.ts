import { createTranslator } from '@huilu/i18n/translator'
import { app, dialog, powerMonitor } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DesktopStatus } from '../shared/recording'
import { handleQuit } from './quit'

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  return {
    app: Object.assign(new EventEmitter(), { quit: vi.fn() }),
    powerMonitor: new EventEmitter(),
    dialog: { showMessageBox: vi.fn() },
  }
})

function setup(state: DesktopStatus['state']) {
  const status: DesktopStatus = {
    state,
    target: { kind: 'audio' },
    microphone: true,
    systemAudio: false,
    confirming: false,
    sourceLost: false,
    silentPrompt: false,
    barHidden: false,
  }
  const saved = Promise.withResolvers<DesktopStatus>()
  const stop = vi.fn(() => saved.promise)
  const cleanup = vi.fn()
  handleQuit({ status: () => status, stop }, () => createTranslator('zh-CN'), cleanup)
  function quit() {
    const preventDefault = vi.fn()
    app.emit('before-quit', { preventDefault })
    return preventDefault
  }
  return { quit, stop, cleanup, status, saved }
}

describe('handleQuit', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    app.removeAllListeners()
    powerMonitor.removeAllListeners()
    vi.clearAllMocks()
    vi.useRealTimers()
  })

  it('blocks repeated quit requests until the confirmed stop has finished', async () => {
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 0, checkboxChecked: false })
    const { quit, stop, saved, cleanup, status } = setup('recording')
    expect(quit()).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(0)
    expect(stop).toHaveBeenCalledOnce()
    status.state = 'idle'
    expect(quit()).toHaveBeenCalledOnce()
    expect(dialog.showMessageBox).toHaveBeenCalledOnce()
    expect(cleanup).not.toHaveBeenCalled()
    expect(app.quit).not.toHaveBeenCalled()
    saved.resolve(status)
    await vi.advanceTimersByTimeAsync(0)
    expect(cleanup).toHaveBeenCalledBefore(vi.mocked(app.quit))
    expect(app.quit).toHaveBeenCalledOnce()
    expect(quit()).not.toHaveBeenCalled()
    expect(cleanup).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('shares one 15-second deadline between an in-progress stop and shutdown', async () => {
    const { quit, stop, cleanup } = setup('stopping')
    expect(quit()).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(14_999)
    const preventDefault = vi.fn()
    powerMonitor.emit('shutdown', { preventDefault })
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(quit()).toHaveBeenCalledOnce()
    expect(stop).toHaveBeenCalledOnce()
    expect(app.quit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(app.quit).toHaveBeenCalledOnce()
    expect(quit()).not.toHaveBeenCalled()
    expect(cleanup).toHaveBeenCalledOnce()
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
  })

  it('lets an idle app quit immediately and cleans up once', () => {
    const { quit, stop, cleanup } = setup('idle')
    expect(quit()).not.toHaveBeenCalled()
    expect(quit()).not.toHaveBeenCalled()
    expect(cleanup).toHaveBeenCalledOnce()
    expect(stop).not.toHaveBeenCalled()
    expect(app.quit).not.toHaveBeenCalled()
  })
})
