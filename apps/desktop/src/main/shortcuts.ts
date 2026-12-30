import { globalShortcut } from 'electron'
import { isValidShortcut } from '../shared/shortcut'

export class RecordingShortcut {
  #registered?: string
  #editing = false

  constructor(
    private readonly saved: () => string | null,
    private readonly toggle: () => void,
  ) {}

  get registered() {
    return this.#registered ?? null
  }

  editing(editing: boolean) {
    this.#editing = editing
    this.#release()
    if (!editing) this.#register(this.saved())
  }

  change(next: string | null) {
    if (this.#registered === next) return
    this.#release()
    if (!this.#register(next)) {
      if (!this.#editing) this.#register(this.saved())
      throw new Error('ShortcutUnavailableError')
    }
    if (this.#editing) this.#release()
  }

  #register(shortcut: string | null) {
    if (!shortcut) return true
    if (!isValidShortcut(shortcut)) return false
    try {
      if (!globalShortcut.register(shortcut, this.toggle)) return false
    } catch {
      return false
    }
    this.#registered = shortcut
    return true
  }

  #release() {
    if (this.#registered) globalShortcut.unregister(this.#registered)
    this.#registered = undefined
  }
}
