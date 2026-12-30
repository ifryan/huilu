import type { BarFace, BarNotice } from './recording'

export function barFace(input: {
  active: boolean
  mainVisible: boolean
  mainFocused: boolean
  hidden: boolean
  notice?: BarNotice
}): BarFace {
  if (input.active) {
    if (input.hidden || (input.mainVisible && input.mainFocused)) return { kind: 'hidden' }
    return { kind: 'session' }
  }
  if (input.notice && (!input.mainFocused || input.notice.kind === 'detached')) return input.notice
  return { kind: 'hidden' }
}
