import {
  RecorderBusyError,
  SourceAudioUnavailableError,
  type RecorderStatus,
  type SessionStatus,
} from '@huilu/recorder'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EngineCommands } from '../shared/ipc'
import { displayedDuration, resultMeetingId, type SourceList } from '../shared/recording'
import { sessionAlert } from '../shared/session-alert'
import { DEFAULT_DESKTOP_PREFS, settingsSchema, type DesktopPrefs } from '../shared/settings'
import { RecorderService } from './recorder-service'

const minute = 60_000
const windowTarget = { kind: 'window', sourceId: 'window:1', title: '周会' } as const
const screenTarget = { kind: 'screen', displayId: '2' } as const
const list: SourceList = {
  displays: [{ id: '2', name: '外接屏幕', primary: true }],
  sources: [
    { id: 'window:1', kind: 'window', name: '周会' },
    { id: 'window:2', kind: 'window', name: '共享画面' },
    { id: 'screen:2', kind: 'screen', displayId: '2', name: 'Screen 2' },
  ],
  screenDenied: false,
}
const saved: RecorderStatus = {
  state: 'idle',
  lastResult: {
    id: 'session',
    title: '周会',
    mode: 'audio',
    endReason: 'user',
    durationMs: 30 * minute,
    bytes: 1024,
    saved: true,
  },
}

function recording(elapsedMs: number, fields: Partial<SessionStatus> = {}): RecorderStatus {
  return {
    state: 'recording',
    session: {
      id: 'session',
      title: '周会',
      state: 'recording',
      mode: 'audio',
      videoSource: 'screen',
      warnings: [],
      bytes: 0,
      elapsedMs,
      inputLevels: { system: 0, microphone: 0 },
      ...fields,
    },
  }
}

function setup(prefs: Partial<DesktopPrefs> = {}) {
  const settings = settingsSchema.parse({ desktop: { ...DEFAULT_DESKTOP_PREFS, ...prefs } })
  const engine = vi.fn(
    async (name: keyof EngineCommands, ..._args: unknown[]): Promise<RecorderStatus | void> => {
      if (name === 'stop') return saved
      if (name === 'pause') return { state: 'paused' }
      if (name === 'switchSource') return
      return recording(0)
    },
  )
  const deps = {
    settings: () => settings,
    sources: vi.fn(async () => list),
    windowIds: vi.fn(async (): Promise<string[]> => [windowTarget.sourceId]),
    saveTarget: vi.fn(),
    picker: vi.fn(),
    active: vi.fn(),
    changed: vi.fn(),
    notify: vi.fn(),
  }
  const service = new RecorderService({
    ...deps,
    engine: (name, ...args) =>
      engine(name, ...args) as Promise<ReturnType<EngineCommands[typeof name]>>,
  })
  return { service, engine, ...deps, prefs: settings.desktop }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('RecorderService continuation', () => {
  const continuing = {
    id: 'parent',
    title: '周会',
    durationMs: 35 * minute,
    mode: 'video',
    folderDir: '周会',
  } as const

  it('starts audio directly and adds previous time only to the displayed clock', async () => {
    const { service, engine, sources, saveTarget, notify } = setup({
      target: windowTarget,
      microphone: false,
    })
    const audio = { ...continuing, mode: 'audio' as const }
    const status = await service.start({ continuing: audio })
    expect(status.target).toEqual({ kind: 'audio' })
    expect(engine).toHaveBeenCalledWith(
      'start',
      expect.objectContaining({ mode: 'audio', continuing: audio, sourceAudio: true }),
    )
    expect(sources).not.toHaveBeenCalled()
    expect(displayedDuration(status)).toBe(35 * minute)
    service.update(recording(2500))
    expect(displayedDuration(service.status())).toBe(35 * minute + 2500)
    expect(service.status().session?.elapsedMs).toBe(2500)
    expect(notify).not.toHaveBeenCalled()
    await expect(service.start({ continuing })).rejects.toBeInstanceOf(RecorderBusyError)
    expect(saveTarget).not.toHaveBeenCalled()
  })

  it('always asks for a video source and never saves the selection or a replacement', async () => {
    const { service, picker, engine, saveTarget } = setup({ target: screenTarget })
    expect((await service.start({ continuing })).state).toBe('idle')
    expect(picker).toHaveBeenCalledWith('continue', continuing)
    expect(engine).not.toHaveBeenCalled()
    await service.start({ target: windowTarget, continuing })
    expect(engine).toHaveBeenCalledWith(
      'start',
      expect.objectContaining({ streamId: windowTarget.sourceId, continuing }),
    )
    await service.switchSource(screenTarget)
    expect(service.status().target).toEqual(screenTarget)
    expect(saveTarget).not.toHaveBeenCalled()
    await service.stop()
    await service.start()
    expect(saveTarget).toHaveBeenCalledWith(screenTarget)
    expect(service.status().continuing).toBeUndefined()
  })

  it('retains the meeting and source on microphone retry, then opens the parent', async () => {
    const { service, engine, saveTarget } = setup()
    engine.mockRejectedValueOnce(new SourceAudioUnavailableError())
    const first = await service.start({ target: windowTarget, continuing })
    expect(first.error).toContain('SourceAudioUnavailableError')
    expect(first.continuing).toEqual(continuing)
    await service.start({ microphoneOnly: true })
    expect(engine).toHaveBeenLastCalledWith(
      'start',
      expect.objectContaining({
        continuing,
        streamId: windowTarget.sourceId,
        sourceAudio: false,
        microphone: { enabled: true },
      }),
    )
    expect(saveTarget).not.toHaveBeenCalled()
    engine.mockResolvedValueOnce({
      ...saved,
      lastResult: { ...saved.lastResult!, continues: { id: continuing.id } },
    })
    const stopped = await service.stop()
    expect(resultMeetingId(stopped.lastResult!)).toBe(continuing.id)
    expect(resultMeetingId(saved.lastResult!)).toBe(saved.lastResult!.id)
    expect(stopped.continuing).toBeUndefined()
  })

  it('returns to the continuation picker if the selected window disappeared', async () => {
    const { service, picker, engine } = setup()
    await service.start({
      continuing,
      target: { kind: 'window', sourceId: 'gone', title: '不存在' },
    })
    expect(picker).toHaveBeenCalledWith('continue', continuing)
    expect(engine).not.toHaveBeenCalled()
  })
})

describe('RecorderService start', () => {
  it('reserves the session before awaiting permissions, even during engine initialization', async () => {
    const { service, engine, sources, active } = setup()
    const first = service.start()
    service.update({ state: 'idle' })
    expect(service.status().state).toBe('starting')
    await expect(service.start()).rejects.toBeInstanceOf(RecorderBusyError)
    expect((await first).state).toBe('recording')
    await expect(service.start()).rejects.toBeInstanceOf(RecorderBusyError)
    expect(engine).toHaveBeenCalledTimes(1)
    expect(engine).toHaveBeenCalledWith(
      'start',
      expect.objectContaining({
        mode: 'audio',
        streamId: '',
        sourceAudio: true,
        microphone: { enabled: true },
      }),
    )
    expect(sources).not.toHaveBeenCalled()
    expect(active.mock.calls).toEqual([[true]])
  })

  it('resolves the saved window before starting, then remembers its new id', async () => {
    const { service, engine, settings, saveTarget } = setup({
      target: { ...windowTarget, sourceId: 'old' },
      microphoneDeviceId: 'usb',
    })
    settings().recordingPrefs = {
      ...settings().recordingPrefs,
      quality: { resolution: '1080p', fps: 30 },
      language: 'en',
    }
    const status = await service.start()
    expect(status.target).toEqual(windowTarget)
    expect(status.sourceName).toBe('周会')
    expect(engine).toHaveBeenCalledWith('start', {
      mode: 'video',
      source: 'window',
      streamId: 'window:1',
      microphone: { enabled: true, deviceId: 'usb' },
      sourceAudio: true,
      sourceAudioRequested: true,
      quality: { resolution: '1080p', fps: 30 },
      language: 'en',
    })
    expect(saveTarget).toHaveBeenCalledWith(windowTarget)
  })

  it('asks for a replacement when the window is gone, without requesting permissions', async () => {
    const { service, engine, picker, saveTarget, active } = setup()
    const status = await service.start({
      target: { kind: 'window', sourceId: 'old', title: '已结束' },
    })
    expect(status.state).toBe('idle')
    expect(picker).toHaveBeenCalledWith('window-gone')
    expect(engine).not.toHaveBeenCalled()
    expect(saveTarget).not.toHaveBeenCalled()
    expect(active).not.toHaveBeenCalled()
    expect((await service.start()).state).toBe('recording')
  })

  it('tries the video source before reporting missing screen access and permits a retry', async () => {
    const { service, engine, sources, saveTarget } = setup({ microphone: false })
    sources.mockResolvedValue({ ...list, screenDenied: true })
    engine.mockRejectedValueOnce(new Error('NotAllowedError: permission denied'))
    const failure = await service.start({ target: screenTarget })
    expect(engine).toHaveBeenCalledWith('start', expect.objectContaining({ streamId: 'screen:2' }))
    expect(failure.state).toBe('idle')
    expect(failure.error).toContain('ScreenPermissionError')
    expect(saveTarget).not.toHaveBeenCalled()
    const retry = await service.start({ target: screenTarget })
    expect(retry.state).toBe('recording')
    expect(retry.error).toBeUndefined()
  })

  it('preserves a system audio error and only disables it for an explicit microphone-only retry', async () => {
    const { service, sources, engine, prefs } = setup({ microphone: false })
    sources.mockResolvedValue({ ...list, sources: [], screenDenied: true })
    engine.mockRejectedValueOnce(new SourceAudioUnavailableError())
    const failure = await service.start({ target: windowTarget })
    expect(failure.state).toBe('idle')
    expect(failure.error).toContain('SourceAudioUnavailableError')
    expect(engine).toHaveBeenCalledTimes(1)
    expect(await service.start({ microphoneOnly: true })).toMatchObject({
      state: 'recording',
      target: windowTarget,
      microphone: true,
      systemAudio: false,
    })
    expect(engine).toHaveBeenLastCalledWith(
      'start',
      expect.objectContaining({
        streamId: windowTarget.sourceId,
        microphone: { enabled: true },
        sourceAudio: false,
        sourceAudioRequested: false,
      }),
    )
    expect(prefs).toMatchObject({ systemAudio: true, microphone: false })
  })

  it.each(['MicrophonePermissionError', 'MicrophoneTimeoutError'])(
    'shows the microphone prompt until the engine returns %s, then allows another start',
    async (message) => {
      const { service, engine, sources } = setup({ systemAudio: false })
      sources.mockResolvedValue({ ...list, screenDenied: true })
      engine.mockRejectedValueOnce(new Error(message))
      const starting = service.start({ target: screenTarget })
      expect(sessionAlert(service.status())).toBe('micPermissionPrompt')
      const result = await starting
      expect(result.state).toBe('idle')
      expect(result.error).toContain(message)
      expect(sessionAlert(result)).toBeUndefined()
      service.dismissError()
      expect(service.status().error).toBeUndefined()
      expect((await service.start()).state).toBe('recording')
    },
  )

  it('distinguishes pending access, denied access and a disconnected microphone', async () => {
    const { service } = setup()
    const starting = service.start()
    expect(sessionAlert(service.status())).toBeUndefined()
    await starting
    service.update(recording(100, { missingInputs: ['microphone'], microphoneState: 'pending' }))
    expect(sessionAlert(service.status())).toBe('micPending')
    service.update(recording(300, { missingInputs: ['microphone'], microphoneState: 'denied' }))
    expect(sessionAlert(service.status())).toBe('micDenied')
    service.update(recording(500, { missingInputs: [], microphoneState: 'live' }))
    expect(sessionAlert(service.status())).toBeUndefined()
    service.update(
      recording(800, { missingInputs: ['microphone'], microphoneState: 'disconnected' }),
    )
    expect(sessionAlert(service.status())).toBe('micLost')
  })

  it('keeps the active recording if saving preferences fails', async () => {
    const { service, saveTarget } = setup()
    saveTarget.mockImplementation(() => {
      throw new Error('disk full')
    })
    const result = await service.start()
    expect(result.state).toBe('recording')
    expect(result.error).toContain('disk full')
    expect((await service.stop()).state).toBe('idle')
  })
})

describe('RecorderService controls', () => {
  it('shares a three-second stop confirmation across button and shortcut requests', async () => {
    const { service, engine, active } = setup()
    await service.toggle()
    expect((await service.requestStop()).confirming).toBe(true)
    vi.advanceTimersByTime(2_999)
    expect(service.status().confirming).toBe(true)
    vi.advanceTimersByTime(1)
    expect(service.status().confirming).toBe(false)
    expect((await service.toggle()).confirming).toBe(true)
    expect(engine).not.toHaveBeenCalledWith('stop')
    const result = await service.requestStop()
    expect(result).toMatchObject({ ...saved, confirming: false })
    expect(engine).toHaveBeenLastCalledWith('stop')
    expect(active.mock.calls).toEqual([[true], [false]])
  })

  it('waits for an in-progress start before saving once on quit', async () => {
    const { service, engine } = setup()
    const opening = service.start()
    const stopping = service.stop()
    const again = service.stop()
    await opening
    expect((await stopping).lastResult?.saved).toBe(true)
    expect((await again).state).toBe('idle')
    expect(engine.mock.calls.map(([command]) => command)).toEqual(['start', 'stop'])
  })

  it('resumes after sleep only if sleep paused the session', async () => {
    const { service, engine } = setup()
    await service.start()
    await service.suspend()
    expect(service.status().state).toBe('paused')
    await service.wake()
    expect(service.status().state).toBe('recording')
    await service.pause()
    await service.suspend()
    await service.wake()
    expect(service.status().state).toBe('paused')
    expect(engine.mock.calls.map(([name]) => name)).toEqual(['start', 'pause', 'resume', 'pause'])
  })

  it('waits for the pause reply when the system wakes before the engine replies', async () => {
    const { service, engine } = setup()
    await service.start()
    await Promise.all([service.suspend(), service.wake()])
    expect(service.status().state).toBe('recording')
    expect(engine.mock.calls.map(([name]) => name)).toEqual(['start', 'pause', 'resume'])
  })

  it('ends the session on an engine status push without waiting for a saved event', async () => {
    const { service, active, windowIds } = setup()
    await service.start({ target: windowTarget })
    service.hideBar(true)
    await service.requestStop()
    service.update({ state: 'stopping' })
    expect(service.status().confirming).toBe(false)
    service.update(saved)
    expect(service.status()).toMatchObject({ ...saved, barHidden: false, sourceLost: false })
    expect(service.status().session).toBeUndefined()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(windowIds).not.toHaveBeenCalled()
    expect(active.mock.calls).toEqual([[true], [false]])
  })

  it('clears session flags on interruption and keeps the error through engine restart', async () => {
    const { service, active } = setup()
    await service.start()
    await service.requestStop()
    service.hideBar(true)
    expect(service.status().barHidden).toBe(true)
    service.interrupted()
    service.update({ state: 'idle' })
    expect(service.status()).toMatchObject({
      state: 'idle',
      confirming: false,
      barHidden: false,
      error: 'RecordingInterruptedError',
    })
    expect(active.mock.calls).toEqual([[true], [false]])
    expect((await service.start()).error).toBeUndefined()
  })
})

describe('RecorderService windows', () => {
  it('rejects an expired picker request before enumerating sources or updating the current session', async () => {
    const { service, sources, engine, saveTarget } = setup()
    const previous = await service.start({ target: windowTarget })
    await service.stop()
    engine.mockResolvedValueOnce(recording(0, { id: 'B', mode: 'video' }))
    await service.start({ target: windowTarget })
    service.videoEnded()
    const before = service.status()
    sources.mockClear()
    engine.mockClear()
    saveTarget.mockClear()
    expect(await service.switchSource(screenTarget, previous.session!.id)).toBe(before)
    expect(service.status()).toMatchObject({
      session: { id: 'B' },
      target: windowTarget,
      sourceLost: true,
    })
    expect(sources).not.toHaveBeenCalled()
    expect(engine).not.toHaveBeenCalled()
    expect(saveTarget).not.toHaveBeenCalled()
    await service.switchSource(screenTarget, 'B')
    expect(engine).toHaveBeenCalledWith('switchSource', 'screen:2', 'B')
    expect(service.status()).toMatchObject({ target: screenTarget, sourceLost: false })
  })

  it('ignores a source list that arrives after another recording has started', async () => {
    const { service, sources, engine, saveTarget } = setup()
    await service.start({ target: windowTarget })
    const pending = Promise.withResolvers<SourceList>()
    sources.mockReturnValueOnce(pending.promise)
    const switching = service.switchSource(screenTarget)
    await service.stop()
    engine.mockResolvedValueOnce(recording(0, { id: 'B', mode: 'video' }))
    await service.start({ target: windowTarget })
    const before = service.status()
    pending.resolve(list)
    expect(await switching).toBe(before)
    expect(service.status()).toMatchObject({ session: { id: 'B' }, target: windowTarget })
    expect(engine.mock.calls.some(([name]) => name === 'switchSource')).toBe(false)
    expect(saveTarget.mock.calls).toEqual([[windowTarget], [windowTarget]])
  })

  it.each(['success', 'error'])(
    'ignores late switch %s from the previous recording',
    async (result) => {
      const { service, engine, saveTarget } = setup()
      await service.start({ target: windowTarget })
      const started = Promise.withResolvers<void>()
      const response = Promise.withResolvers<void>()
      engine.mockImplementationOnce(() => {
        started.resolve()
        return response.promise
      })
      const switching = service.switchSource(screenTarget)
      await started.promise
      expect(engine).toHaveBeenLastCalledWith('switchSource', 'screen:2', 'session')
      await service.stop()
      engine.mockResolvedValueOnce(recording(0, { id: 'B', mode: 'video' }))
      await service.start({ target: windowTarget })
      service.videoEnded()
      const before = service.status()
      if (result === 'success') response.resolve()
      else response.reject(new Error('old request'))
      expect(await switching).toBe(before)
      expect(service.status()).toMatchObject({
        session: { id: 'B' },
        target: windowTarget,
        sourceLost: true,
      })
      expect(saveTarget.mock.calls).toEqual([[windowTarget], [windowTarget]])
    },
  )

  it('keeps an ended track lost when the window reappears, until a successful switch', async () => {
    const { service, engine, windowIds } = setup({ microphone: false })
    await service.start({ target: windowTarget })
    service.videoEnded()
    expect(service.status()).toMatchObject({ state: 'recording', sourceLost: true })
    expect(sessionAlert(service.status())).toBe('sourceLost')
    windowIds.mockResolvedValue([])
    await vi.advanceTimersByTimeAsync(10_000)
    windowIds.mockResolvedValue([windowTarget.sourceId])
    await vi.advanceTimersByTimeAsync(5_000)
    expect(service.status().sourceLost).toBe(true)
    expect(engine).not.toHaveBeenCalledWith('stop')

    engine.mockRejectedValueOnce(new Error('capture failed'))
    expect((await service.switchSource(screenTarget)).sourceLost).toBe(true)
    expect((await service.switchSource(screenTarget)).sourceLost).toBe(false)
    service.videoEnded()
    expect(sessionAlert(service.status())).toBe('screenLost')
    await service.stop()
    await service.start({ target: windowTarget })
    expect(service.status().sourceLost).toBe(false)
    windowIds.mockResolvedValue([])
    await vi.advanceTimersByTimeAsync(10_000)
    windowIds.mockResolvedValue([windowTarget.sourceId])
    await vi.advanceTimersByTimeAsync(5_000)
    expect(service.status().sourceLost).toBe(false)
  })

  it('allows a replacement while paused after a screen ends with only the microphone enabled', async () => {
    const { service } = setup({ systemAudio: false })
    await service.start({ target: screenTarget })
    await service.pause()
    service.videoEnded()
    expect(service.status()).toMatchObject({ state: 'paused', sourceLost: true })
    expect(sessionAlert(service.status())).toBe('screenLost')
    expect(await service.switchSource(windowTarget)).toMatchObject({
      state: 'paused',
      target: windowTarget,
      sourceLost: false,
    })
  })

  it('continues recording when a window disappears and clears the warning when it returns', async () => {
    const { service, windowIds, engine } = setup()
    await service.start({ target: windowTarget })
    windowIds.mockResolvedValue([])
    await vi.advanceTimersByTimeAsync(5_000)
    expect(service.status().sourceLost).toBe(false)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(service.status()).toMatchObject({ state: 'recording', sourceLost: true })
    expect(engine).not.toHaveBeenCalledWith('stop')
    windowIds.mockResolvedValue([windowTarget.sourceId])
    await vi.advanceTimersByTimeAsync(5_000)
    expect(service.status().sourceLost).toBe(false)
  })

  it('keeps watching the original window on failure and follows the replacement on success', async () => {
    const { service, engine, windowIds, saveTarget } = setup()
    await service.start({ target: windowTarget })
    const next = { ...windowTarget, sourceId: 'window:2', title: '共享画面' }
    engine.mockRejectedValueOnce(new Error('capture failed'))
    const failure = await service.switchSource(next)
    expect(failure.target).toEqual(windowTarget)
    expect(failure.error).toContain('capture failed')
    expect(saveTarget).toHaveBeenCalledTimes(1)
    windowIds.mockResolvedValue([next.sourceId])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(service.status().sourceLost).toBe(true)
    const success = await service.switchSource(next)
    expect(success).toMatchObject({ target: next, sourceLost: false, sourceName: '共享画面' })
    expect(success.error).toBeUndefined()
    expect(engine).toHaveBeenLastCalledWith('switchSource', next.sourceId, 'session')
    expect(saveTarget).toHaveBeenLastCalledWith(next)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(service.status().sourceLost).toBe(false)
    await service.switchSource(screenTarget)
    windowIds.mockClear()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(windowIds).not.toHaveBeenCalled()
  })

  it('does not add video to an audio-only session', async () => {
    const { service, engine, sources } = setup()
    await service.start()
    await service.switchSource(screenTarget)
    expect(engine).toHaveBeenCalledTimes(1)
    expect(sources).not.toHaveBeenCalled()
    expect(service.status().target).toEqual({ kind: 'audio' })
  })

  it('retains the current screen if the selected replacement has already closed', async () => {
    const { service, engine, saveTarget } = setup()
    await service.start({ target: screenTarget })
    const status = await service.switchSource({ kind: 'window', sourceId: 'old', title: '已结束' })
    expect(status.target).toEqual(screenTarget)
    expect(status.error).toContain('CaptureFailedError')
    expect(engine).toHaveBeenCalledTimes(1)
    expect(saveTarget).toHaveBeenCalledTimes(1)
  })
})

describe('RecorderService silence', () => {
  it.each([
    { systemAudio: true, microphone: false },
    { systemAudio: false, microphone: true },
    { systemAudio: true, microphone: true },
  ])('warns after 15 seconds of silence on every enabled input (%o)', async (prefs) => {
    const { service } = setup(prefs)
    await service.start()
    const quiet = (ms: number) => ({ ms, digital: false })
    service.update(
      recording(15_000, {
        inputSilence: {
          system: prefs.systemAudio ? quiet(14_999) : undefined,
          microphone: prefs.microphone ? quiet(prefs.systemAudio ? 15_000 : 14_999) : undefined,
        },
      }),
    )
    expect(sessionAlert(service.status())).toBeUndefined()
    service.update(
      recording(15_001, {
        inputSilence: {
          system: prefs.systemAudio ? quiet(15_000) : undefined,
          microphone: prefs.microphone ? quiet(15_000) : undefined,
        },
      }),
    )
    expect(sessionAlert(service.status())).toBe('silent')
  })

  it('prioritizes a digitally silent microphone over the general silence hint', async () => {
    const { service } = setup({ systemAudio: false })
    await service.start()
    service.update(
      recording(15_000, { inputSilence: { microphone: { ms: 15_000, digital: true } } }),
    )
    expect(sessionAlert(service.status())).toBe('micSilent')
  })

  it('prompts once at ten minutes and only reports automatic saving after a successful stop', async () => {
    const { service, notify, engine } = setup()
    await service.start()
    service.update(recording(10 * minute - 1))
    expect(service.status().silentPrompt).toBe(false)
    service.update(recording(10 * minute))
    expect(service.status().silentPrompt).toBe(true)
    service.update(recording(30 * minute - 1))
    expect(notify.mock.calls).toEqual([['silent']])
    expect(engine).not.toHaveBeenCalledWith('stop')
    service.update(recording(30 * minute))
    expect(engine).toHaveBeenLastCalledWith('stop')
    expect(notify.mock.calls).toEqual([['silent']])
    await vi.advanceTimersByTimeAsync(0)
    expect(service.status().state).toBe('idle')
    expect(notify.mock.calls).toEqual([['silent'], ['auto-stopped']])
  })

  it('resets both thresholds when continuing and excludes time spent paused', async () => {
    const { service, notify } = setup({ microphone: false })
    await service.start()
    service.update(recording(10 * minute, { inputLevels: { system: 0, microphone: 0.2 } }))
    expect(service.status().silentPrompt).toBe(true)
    service.keepRecording()
    expect(service.status().silentPrompt).toBe(false)
    await service.pause()
    await vi.advanceTimersByTimeAsync(60 * minute)
    expect(service.status().state).toBe('paused')
    await service.resume()
    service.update(recording(20 * minute - 1))
    expect(service.status().silentPrompt).toBe(false)
    service.update(recording(20 * minute))
    expect(notify.mock.calls).toEqual([['silent'], ['silent']])
    service.update(recording(40 * minute - 1))
    expect(service.status().state).toBe('recording')
    service.update(recording(40 * minute))
    await vi.advanceTimersByTimeAsync(0)
    expect(service.status().state).toBe('idle')
  })

  it.each(['microphone', 'system'])('resets when %s becomes audible', async (input) => {
    const { service } = setup()
    await service.start()
    service.update(recording(11 * minute))
    expect(service.status().silentPrompt).toBe(true)
    service.update(recording(12 * minute, { inputLevels: { [input]: 0.1 } }))
    expect(service.status().silentPrompt).toBe(false)
    service.update(recording(22 * minute - 1))
    expect(service.status().silentPrompt).toBe(false)
    service.update(recording(22 * minute))
    expect(service.status().silentPrompt).toBe(true)
  })

  it('counts short sounds detected by the peak sampler between state updates', async () => {
    const { service } = setup()
    await service.start()
    service.update(
      recording(10 * minute, {
        inputSilence: {
          microphone: { ms: 50, digital: false },
          system: { ms: 10 * minute, digital: true },
        },
      }),
    )
    expect(service.status().silentPrompt).toBe(false)
    service.update(recording(20 * minute))
    expect(service.status().silentPrompt).toBe(true)
  })

  it('does not apply the silence timeout to intentionally muted video', async () => {
    const { service, engine, notify } = setup({ microphone: false, systemAudio: false })
    await service.start({ target: screenTarget })
    service.update(recording(45 * minute, { mode: 'video' }))
    expect(service.status().state).toBe('recording')
    expect(sessionAlert(service.status())).toBeUndefined()
    expect(engine).not.toHaveBeenCalledWith('stop')
    expect(notify).not.toHaveBeenCalled()
  })

  it('reports a save failure instead of notifying that the session was saved', async () => {
    const { service, engine, notify } = setup()
    await service.start()
    engine.mockResolvedValueOnce({
      state: 'idle',
      lastResult: { ...saved.lastResult!, saved: false, error: 'write failed' },
    })
    service.update(recording(30 * minute))
    await vi.advanceTimersByTimeAsync(0)
    expect(service.status().error).toBe('write failed')
    expect(notify).not.toHaveBeenCalledWith('auto-stopped')
  })
})
