import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsStore } from './settings-store'

describe('SettingsStore', () => {
  let directory: string
  let path: string

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'huilu-settings-'))
    path = join(directory, 'settings.json')
  })
  afterEach(() => rmSync(directory, { recursive: true, force: true }))

  it('defaults missing settings and backs up malformed files verbatim', () => {
    const broken = '{"locale":'
    writeFileSync(path, broken)
    const store = new SettingsStore(directory)
    expect(store.data.desktop.shortcut).toBe('Alt+Shift+R')
    expect(store.data.desktop.target).toEqual({ kind: 'audio' })
    expect(readFileSync(path + '.bak', 'utf8')).toBe(broken)
    store.set('locale', 'en')
    expect(new SettingsStore(directory).data.locale).toBe('en')
    expect(readFileSync(path + '.bak', 'utf8')).toBe(broken)
  })

  it('backs up valid JSON that has an invalid settings shape', () => {
    writeFileSync(path, '{"onboarded":"yes"}')
    expect(new SettingsStore(directory).data.onboarded).toBe(false)
    expect(existsSync(path + '.bak')).toBe(true)
  })

  it('atomically replaces a private file before notifying readers', () => {
    const changed = vi.fn(() => expect(new SettingsStore(directory).data).toEqual(store.data))
    const store = new SettingsStore(directory, changed)
    store.set('onboarded', true)
    const first = statSync(path)
    store.set('locale', 'en')
    const second = statSync(path)
    if (process.platform !== 'win32') {
      expect(first.mode & 0o777).toBe(0o600)
      expect(second.mode & 0o777).toBe(0o600)
      expect(second.ino).not.toBe(first.ino)
    }
    expect(changed).toHaveBeenLastCalledWith({ key: 'locale', value: 'en', oldValue: null })
    expect(readdirSync(directory)).toEqual(['settings.json'])
    expect(new SettingsStore(directory).data.onboarded).toBe(true)
  })
})
