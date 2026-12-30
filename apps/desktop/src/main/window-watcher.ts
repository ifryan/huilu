const WINDOW_POLL_MS = 5_000

export class WindowWatcher {
  #timer?: ReturnType<typeof setTimeout>

  constructor(
    private readonly windowIds: () => Promise<string[]>,
    private readonly changed: (lost: boolean) => void,
  ) {}

  start(sourceId: string) {
    this.stop()
    let misses = 0
    let lost = false
    const poll = async () => {
      const timer = this.#timer
      const ids = await this.windowIds().catch(() => undefined)
      // 枚举窗口期间可能已经结束录制或更换画面。
      if (timer !== this.#timer) return
      this.#timer = setTimeout(poll, WINDOW_POLL_MS)
      if (!ids) {
        misses = 0
        return
      }
      if (ids.includes(sourceId)) {
        misses = 0
        if (lost) {
          lost = false
          this.changed(false)
        }
      } else if (++misses === 2 && !lost) {
        lost = true
        this.changed(true)
      }
    }
    this.#timer = setTimeout(poll, WINDOW_POLL_MS)
  }

  stop() {
    clearTimeout(this.#timer)
    this.#timer = undefined
  }
}
