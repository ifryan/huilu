import { globalShortcut } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { RecordingShortcut } from './shortcuts'

vi.mock('electron', () => ({ globalShortcut: { register: vi.fn(), unregister: vi.fn() } }))

describe('RecordingShortcut', () => {
  it('reports a startup conflict and publishes only a successfully registered replacement', () => {
    let saved = 'Alt+Shift+R'
    const shortcut = new RecordingShortcut(() => saved, vi.fn())
    vi.mocked(globalShortcut.register).mockReturnValueOnce(false).mockReturnValue(true)
    shortcut.editing(false)
    expect(shortcut.registered).toBeNull()
    shortcut.editing(true)
    shortcut.change('Alt+Shift+M')
    saved = 'Alt+Shift+M'
    expect(shortcut.registered).toBeNull()
    shortcut.editing(false)
    expect(shortcut.registered).toBe(saved)
    shortcut.change(null)
    expect(shortcut.registered).toBeNull()
  })

  it('leaves the original shortcut active when a new one cannot be registered', () => {
    const shortcut = new RecordingShortcut(() => 'Alt+Shift+R', vi.fn())
    vi.mocked(globalShortcut.register).mockReturnValue(true)
    shortcut.editing(false)
    vi.mocked(globalShortcut.register).mockReturnValueOnce(false)
    expect(() => shortcut.change('Control+R')).toThrow('ShortcutUnavailableError')
    expect(shortcut.registered).toBe('Alt+Shift+R')
  })
})
