import { describe, expect, it } from 'vitest'
import { barFace } from './bar-face'
import type { BarNotice } from './recording'

const background = { active: true, mainVisible: true, mainFocused: false, hidden: false }
const hidden = { kind: 'hidden' }
const session = { kind: 'session' }

describe('barFace', () => {
  it('shows the current session unless the main window is visible and focused', () => {
    expect(barFace(background)).toEqual(session)
    expect(barFace({ ...background, mainVisible: false })).toEqual(session)
    expect(barFace({ ...background, mainFocused: true })).toEqual(hidden)
    expect(barFace({ ...background, mainVisible: false, mainFocused: true })).toEqual(session)
  })

  it('prioritizes the current session and its hide action over an earlier notice', () => {
    const input = { ...background, notice: { kind: 'saved', processing: true } } as const
    expect(barFace(input)).toEqual(session)
    expect(barFace({ ...input, hidden: true })).toEqual(hidden)
  })

  it('hides the bar between sessions when there is no notice', () => {
    expect(barFace({ ...background, active: false })).toEqual(hidden)
  })

  it('links to the detached recording even when the user is looking at the original', () => {
    const notice: BarNotice = { kind: 'detached', meetingId: 'new', title: '已另存' }
    expect(barFace({ ...background, active: false, mainFocused: true, notice })).toEqual(notice)
  })

  const notices: BarNotice[] = [
    { kind: 'saved', processing: false },
    { kind: 'ready', meetingId: 'meeting', title: '周会' },
    { kind: 'error', message: 'ScreenPermissionError' },
  ]
  it.each(notices)('shows $kind only when the main window is unfocused', (notice) => {
    const idle = { ...background, active: false, hidden: true, notice }
    expect(barFace(idle)).toEqual(notice)
    expect(barFace({ ...idle, mainFocused: true })).toEqual(hidden)
  })
})
