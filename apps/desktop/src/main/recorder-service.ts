import {
  RecorderBusyError,
  SILENT_PEAK,
  type RecorderStatus,
  type SessionStatus,
} from '@huilu/recorder'
import type { EngineClient } from '../shared/ipc'
import type {
  Continuation,
  DesktopStatus,
  PickerMode,
  ResolvedTarget,
  SourceList,
  StartRequest,
} from '../shared/recording'
import type { CaptureTarget, Settings, VideoTarget } from '../shared/settings'
import { resolveTarget } from '../shared/sources'
import { WindowWatcher } from './window-watcher'

const CONFIRM_MS = 3_000
const SILENCE_PROMPT_MS = 10 * 60_000
const SILENCE_STOP_MS = 30 * 60_000

interface RecorderServiceDeps {
  settings(): Settings
  sources(target: VideoTarget): Promise<SourceList>
  windowIds(): Promise<string[]>
  engine: EngineClient
  saveTarget(target: CaptureTarget): void
  picker(mode: PickerMode, continuing?: Continuation): void
  active(active: boolean): void
  changed(status: DesktopStatus): void
  notify(reason: 'silent' | 'auto-stopped'): void
}

const sessionFlags = {
  confirming: false,
  sourceLost: false,
  silentPrompt: false,
  barHidden: false,
}

export class RecorderService {
  #status: DesktopStatus
  readonly #watcher: WindowWatcher
  #starting?: Promise<DesktopStatus>
  #stopping?: Promise<DesktopStatus>
  #confirmation?: ReturnType<typeof setTimeout>
  #sleepPause?: Promise<DesktopStatus>
  #silentSince = 0
  #active = false
  #videoEnded = false

  constructor(private readonly deps: RecorderServiceDeps) {
    const { target, microphone, systemAudio } = deps.settings().desktop
    this.#status = { state: 'idle', target, microphone, systemAudio, ...sessionFlags }
    this.#watcher = new WindowWatcher(
      () => deps.windowIds(),
      (missing) => this.#set({ sourceLost: this.#videoEnded || missing }),
    )
  }

  status() {
    return this.#status
  }

  async toggle() {
    return this.#status.state === 'idle' ? this.start() : this.requestStop()
  }

  async start({
    target,
    microphoneOnly = false,
    continuing,
  }: StartRequest = {}): Promise<DesktopStatus> {
    if (this.#status.state !== 'idle' || this.#starting) {
      throw new RecorderBusyError('A recording is already in progress')
    }
    const { desktop, recordingPrefs } = this.deps.settings()
    if (microphoneOnly) {
      continuing ??= this.#status.continuing
      target ??= this.#status.target
    }
    if (continuing?.mode === 'audio') target = { kind: 'audio' }
    if (continuing?.mode === 'video' && (!target || target.kind === 'audio')) {
      this.deps.picker('continue', continuing)
      return this.#status
    }
    this.#silentSince = 0
    this.#set({
      ...sessionFlags,
      state: 'starting',
      target: target ?? desktop.target,
      continuing,
      sourceName: undefined,
      error: undefined,
      systemAudio: !microphoneOnly && desktop.systemAudio,
      microphone: microphoneOnly || desktop.microphone,
    })
    this.#starting = this.#begin(recordingPrefs, desktop.microphoneDeviceId)
    try {
      return await this.#starting
    } finally {
      this.#starting = undefined
    }
  }

  async #begin(prefs: Settings['recordingPrefs'], deviceId?: string) {
    const { target, systemAudio, microphone, continuing } = this.#status
    let screenDenied = false
    let status: RecorderStatus
    try {
      if (continuing && !systemAudio && !microphone) throw new Error('NoAudioSourceError')
      const selection = await this.#resolve(target)
      const { resolved } = selection
      if ('needsPicker' in resolved) {
        this.#idle()
        if (continuing) this.deps.picker('continue', continuing)
        else this.deps.picker(resolved.needsPicker)
        return this.#status
      }
      const video = 'sourceId' in resolved ? resolved : undefined
      this.#set({ target: resolved.target, sourceName: video?.name })
      if (this.#status.state === 'idle') return this.#status
      screenDenied = selection.screenDenied
      status = await this.deps.engine('start', {
        ...(continuing && { continuing }),
        mode: video ? 'video' : 'audio',
        source: video?.target.kind ?? 'screen',
        streamId: video?.sourceId ?? '',
        sourceAudio: systemAudio,
        sourceAudioRequested: systemAudio,
        microphone: { enabled: microphone, deviceId },
        quality: prefs.quality,
        language: prefs.language,
      })
    } catch (error) {
      return this.#idle(this.#status.error ?? captureError(error, screenDenied))
    }
    if (status.state === 'idle') return this.#idle(status.lastResult?.error, status.lastResult)
    if (status.state === 'recording' || status.state === 'paused') {
      this.#active = true
      this.deps.active(true)
      const error = this.#remember(this.#status.target)
      if (error) this.#set({ error })
    }
    this.update(status)
    return this.#status
  }

  async pause() {
    this.#sleepPause = undefined
    return this.#status.state === 'recording' ? this.#command('pause') : this.#status
  }

  async resume() {
    this.#sleepPause = undefined
    return this.#status.state === 'paused' ? this.#command('resume') : this.#status
  }

  async suspend() {
    if (this.#status.state !== 'recording') return
    this.#sleepPause = this.#command('pause')
    await this.#sleepPause
  }

  async wake() {
    // 睡眠前发出的暂停命令，可能要到唤醒后才能收到引擎回复。
    const pausing = this.#sleepPause
    if (!pausing) return
    await pausing
    if (this.#sleepPause === pausing) await this.resume()
  }

  async requestStop(): Promise<DesktopStatus> {
    if (!this.#canControl()) return this.#status
    if (this.#status.confirming) return this.stop()
    this.#confirmation = setTimeout(() => this.#set({ confirming: false }), CONFIRM_MS)
    return this.#set({ confirming: true })
  }

  async stop(): Promise<DesktopStatus> {
    // 退出或关机时，必须让尚在请求权限的 start 先完成，再交给引擎收尾。
    if (this.#starting) await this.#starting
    if (this.#stopping) return this.#stopping
    if (this.#status.state === 'idle') return this.#status
    this.#stopping = this.#command('stop')
    try {
      return await this.#stopping
    } finally {
      this.#stopping = undefined
    }
  }

  async #command(name: 'pause' | 'resume' | 'stop') {
    const { state } = this.#status
    if (name === 'stop') {
      clearTimeout(this.#confirmation)
      this.#set({ state: 'stopping', confirming: false, silentPrompt: false })
    }
    try {
      this.update(await this.deps.engine(name))
    } catch (error) {
      if (this.#status.state !== 'idle') this.#set({ state, error: String(error) })
    }
    return this.#status
  }

  videoEnded() {
    this.#videoEnded = true
    this.#set({ sourceLost: true })
  }

  async switchSource(target: VideoTarget, sessionId = this.#status.session?.id) {
    const current = () => this.#canControl() && this.#status.session?.id === sessionId
    if (!sessionId || !current() || this.#status.target.kind === 'audio') return this.#status
    let screenDenied = false
    try {
      const selection = await this.#resolve(target)
      if (!current()) return this.#status
      const { resolved } = selection
      if (!('sourceId' in resolved)) {
        return this.#set({ error: 'CaptureFailedError: Window no longer available' })
      }
      screenDenied = selection.screenDenied
      await this.deps.engine('switchSource', resolved.sourceId, sessionId)
      if (!current()) return this.#status
      this.#videoEnded = false
      return this.#set({
        target: resolved.target,
        sourceName: resolved.name,
        sourceLost: false,
        error: this.#remember(resolved.target),
      })
    } catch (error) {
      if (!current()) return this.#status
      return this.#set({ error: captureError(error, screenDenied) })
    }
  }

  async #resolve(
    target: CaptureTarget,
  ): Promise<{ resolved: ResolvedTarget; screenDenied: boolean }> {
    if (target.kind === 'audio') {
      return { resolved: resolveTarget(target, [], []), screenDenied: false }
    }
    const { sources, displays, screenDenied } = await this.deps.sources(target)
    if (screenDenied && !sources.some((source) => source.kind === target.kind)) {
      if (target.kind === 'screen') throw new Error('ScreenPermissionError')
      // macOS 首次请求权限时可能无法列出窗口，仍可用上次的 ID 尝试取流。
      return { resolved: { target, sourceId: target.sourceId, name: target.title }, screenDenied }
    }
    return { resolved: resolveTarget(target, sources, displays), screenDenied }
  }

  #remember(target: CaptureTarget) {
    if (target.kind === 'window') this.#watcher.start(target.sourceId)
    else this.#watcher.stop()
    if (this.#status.continuing) return
    try {
      this.deps.saveTarget(target)
    } catch (error) {
      // 取流已成功，设置写入失败不能把正在录制的会话回退为空闲。
      return String(error)
    }
  }

  keepRecording() {
    this.#silentSince = this.#status.session?.elapsedMs ?? 0
    clearTimeout(this.#confirmation)
    this.#set({ silentPrompt: false, confirming: false })
  }

  dismissError() {
    this.#set({ error: undefined, ...(this.#status.state === 'idle' && { continuing: undefined }) })
  }

  hideBar(hidden: boolean) {
    this.#set({ barHidden: hidden })
  }

  interrupted() {
    if (this.#status.state !== 'idle') this.#idle('RecordingInterruptedError')
  }

  update(status: RecorderStatus) {
    if (status.state === 'idle') {
      // 引擎就绪时的初始 idle 可能早于主进程完成选源。
      if (this.#status.state === 'starting') return
      const error = this.#status.state === 'idle' ? this.#status.error : status.lastResult?.error
      this.#idle(error, status.lastResult)
      return
    }
    if (this.#status.state === 'stopping' && status.state !== 'stopping') return
    if (status.state === 'stopping') {
      clearTimeout(this.#confirmation)
      this.#set({ ...status, confirming: false, silentPrompt: false })
      return
    }
    if (
      status.state !== 'recording' ||
      !status.session ||
      !(this.#status.systemAudio || this.#status.microphone)
    ) {
      this.#set(status)
      return
    }
    const { session } = status
    const quietMs = this.#silenceMs(session)
    if (quietMs >= SILENCE_STOP_MS) {
      this.#silentSince = session.elapsedMs
      void this.stop().then(({ lastResult }) => {
        if (lastResult?.saved && lastResult.id === session.id) this.deps.notify('auto-stopped')
      })
      return
    }
    const silentPrompt = quietMs >= SILENCE_PROMPT_MS
    const shouldNotify = silentPrompt && !this.#status.silentPrompt
    this.#set({ ...status, silentPrompt })
    if (shouldNotify) this.deps.notify('silent')
  }

  #silenceMs(session: SessionStatus) {
    // elapsedMs 排除暂停，inputSilence 还能捕捉两次状态推送之间的短促声音。
    const { elapsedMs, inputSilence, inputLevels, audioLevel } = session
    if ((audioLevel ?? 0) > SILENT_PEAK) this.#silentSince = elapsedMs
    for (const name of ['system', 'microphone'] as const) {
      const enabled = name === 'system' ? this.#status.systemAudio : this.#status.microphone
      if (!enabled) continue
      if ((inputLevels?.[name] ?? 0) > SILENT_PEAK) this.#silentSince = elapsedMs
      const silence = inputSilence?.[name]
      if (silence) this.#silentSince = Math.max(this.#silentSince, elapsedMs - silence.ms)
    }
    return elapsedMs - this.#silentSince
  }

  #canControl() {
    return this.#status.state === 'recording' || this.#status.state === 'paused'
  }

  #idle(error?: string, lastResult = this.#status.lastResult) {
    this.#watcher.stop()
    this.#videoEnded = false
    clearTimeout(this.#confirmation)
    this.#sleepPause = undefined
    if (this.#active) {
      this.#active = false
      this.deps.active(false)
    }
    return this.#set({
      ...sessionFlags,
      state: 'idle',
      session: undefined,
      lastResult,
      error,
      continuing: error ? this.#status.continuing : undefined,
    })
  }

  #set(patch: Partial<DesktopStatus>) {
    this.#status = { ...this.#status, ...patch }
    this.deps.changed(this.#status)
    return this.#status
  }
}

function captureError(error: unknown, screenDenied: boolean) {
  const message = String(error)
  if (
    screenDenied &&
    !/AudioUnavailableError|NoAudioSourceError|MicrophonePermissionError|MicrophoneTimeoutError|InsufficientStorageError|ContinuationUnavailableError/.test(
      message,
    )
  ) {
    return 'ScreenPermissionError'
  }
  return message
}
