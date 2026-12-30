import { describe, expect, it } from 'vitest'
import { formatShortcut, isValidShortcut, shortcutFromEvent } from './shortcut'

const unmodified = { ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }

describe('shortcutFromEvent', () => {
  it('uses the physical key when Option changes the typed character', () => {
    const event = { ...unmodified, altKey: true, shiftKey: true, key: '‰', code: 'KeyR' }
    expect(shortcutFromEvent(event)).toBe('Alt+Shift+R')
  })

  it('keeps the same modifier order for letters, digits and named keys', () => {
    const modifiers = { ...unmodified, ctrlKey: true, metaKey: true }
    expect(shortcutFromEvent({ ...modifiers, code: 'Digit4' })).toBe('Control+Super+4')
    expect(shortcutFromEvent({ ...modifiers, code: 'ArrowUp' })).toBe('Control+Super+Up')
    expect(shortcutFromEvent({ ...modifiers, code: 'Period' })).toBe('Control+Super+.')
    expect(shortcutFromEvent({ ...modifiers, code: 'F12' })).toBe('Control+Super+F12')
  })

  it('rejects unmodified, incomplete and unsupported combinations', () => {
    expect(shortcutFromEvent({ ...unmodified, code: 'KeyR' })).toBeNull()
    expect(shortcutFromEvent({ ...unmodified, altKey: true, code: 'AltLeft' })).toBeNull()
    expect(shortcutFromEvent({ ...unmodified, metaKey: true, code: 'Unidentified' })).toBeNull()
  })
})

describe('isValidShortcut', () => {
  it.each(['Alt+Shift+R', 'Control+Space', 'Super+F24', 'Shift+1'])('accepts %s', (shortcut) => {
    expect(isValidShortcut(shortcut)).toBe(true)
  })

  it.each([
    '',
    'R',
    'Alt',
    'Alt+Shift',
    'Alt+',
    'Alt++R',
    'R+Alt',
    'Alt+Alt+R',
    'Control+F25',
    'Bad+R',
    'Super+KeyA',
    'Super+R+T',
  ])('rejects %s', (shortcut) => {
    expect(isValidShortcut(shortcut)).toBe(false)
  })
})

it('shows platform-specific key labels', () => {
  expect(formatShortcut('Alt+Shift+R', true)).toBe('⌥⇧R')
  expect(formatShortcut('Control+Super+Up', true)).toBe('⌃⌘↑')
  expect(formatShortcut('Alt+Shift+R', false)).toBe('Alt+Shift+R')
  expect(formatShortcut('Control+Super+Up', false)).toBe('Ctrl+Win+Up')
})
