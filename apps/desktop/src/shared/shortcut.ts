type ShortcutEvent = Pick<KeyboardEvent, 'code' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'>

const MODIFIERS = new Set(['Control', 'Alt', 'Shift', 'Super'])
const NAMED_KEYS = new Map([
  ['Space', 'Space'],
  ['Enter', 'Enter'],
  ['Backspace', 'Backspace'],
  ['Delete', 'Delete'],
  ['Home', 'Home'],
  ['End', 'End'],
  ['PageUp', 'PageUp'],
  ['PageDown', 'PageDown'],
  ['ArrowUp', 'Up'],
  ['ArrowDown', 'Down'],
  ['ArrowLeft', 'Left'],
  ['ArrowRight', 'Right'],
  ['Comma', ','],
  ['Period', '.'],
  ['Slash', '/'],
  ['Semicolon', ';'],
  ['Quote', "'"],
  ['BracketLeft', '['],
  ['BracketRight', ']'],
  ['Backslash', '\\'],
  ['Backquote', '`'],
  ['Minus', '-'],
  ['Equal', '='],
])
const SPECIAL_KEYS = new Set(NAMED_KEYS.values())

export function isValidShortcut(shortcut: string): boolean {
  const modifiers = shortcut.split('+')
  const key = modifiers.pop()
  return (
    !!key &&
    (/^([A-Z0-9]|F([1-9]|1\d|2[0-4]))$/.test(key) || SPECIAL_KEYS.has(key)) &&
    modifiers.length > 0 &&
    modifiers.every((modifier) => MODIFIERS.has(modifier)) &&
    new Set(modifiers).size === modifiers.length
  )
}

export function shortcutFromEvent(event: ShortcutEvent): string | null {
  const keys: string[] = []
  if (event.ctrlKey) keys.push('Control')
  if (event.altKey) keys.push('Alt')
  if (event.shiftKey) keys.push('Shift')
  if (event.metaKey) keys.push('Super')

  // macOS 上按下 Option 后 event.key 可能是特殊字符，按物理键位保存组合键。
  const key = NAMED_KEYS.get(event.code) ?? event.code.replace(/^(Key|Digit)/, '')
  const shortcut = [...keys, key].join('+')
  return isValidShortcut(shortcut) ? shortcut : null
}

const MAC_LABELS: Record<string, string> = {
  Control: '⌃',
  Alt: '⌥',
  Shift: '⇧',
  Super: '⌘',
  Enter: '↩',
  Backspace: '⌫',
  Delete: '⌦',
  Up: '↑',
  Down: '↓',
  Left: '←',
  Right: '→',
}
const WINDOWS_LABELS: Record<string, string> = { Control: 'Ctrl', Super: 'Win' }

export function formatShortcut(shortcut: string, isMac: boolean): string {
  const labels = isMac ? MAC_LABELS : WINDOWS_LABELS
  return shortcut
    .split('+')
    .map((key) => labels[key] ?? key)
    .join(isMac ? '' : '+')
}
