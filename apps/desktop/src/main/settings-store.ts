import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  settingsSchema,
  type SettingKey,
  type Settings,
  type SettingsChange,
} from '../shared/settings'

/** 小型配置只在主进程串行写入，不让两个窗口同时改设置时互相覆盖。 */
export class SettingsStore {
  readonly #file: string
  #data: Settings

  constructor(
    directory: string,
    private readonly changed?: (change: SettingsChange) => void,
  ) {
    mkdirSync(directory, { recursive: true })
    this.#file = join(directory, 'settings.json')
    this.#data = this.#read()
  }

  #read(): Settings {
    if (existsSync(this.#file)) {
      const contents = readFileSync(this.#file, 'utf8')
      try {
        return settingsSchema.parse(JSON.parse(contents))
      } catch {
        renameSync(this.#file, this.#file + '.bak')
      }
    }
    return settingsSchema.parse({})
  }

  get data(): Settings {
    return this.#data
  }

  set<K extends SettingKey>(key: K, value: Settings[K]) {
    const next = settingsSchema.shape[key].parse(value)
    const data = { ...this.#data, [key]: next }
    const tmp = this.#file + '.tmp'
    try {
      writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
      renameSync(tmp, this.#file)
    } finally {
      rmSync(tmp, { force: true })
    }
    const oldValue = this.#data[key]
    this.#data = data
    this.changed?.({ key, value: next, oldValue } as SettingsChange)
  }
}
