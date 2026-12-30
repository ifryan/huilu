import { describe, expect, it } from 'vitest'
import type { CaptureSource, DisplayInfo } from './recording'
import { rankWindows, resolveTarget } from './sources'

const displays: DisplayInfo[] = [
  { id: '2', name: '外接屏幕', primary: false },
  { id: '1', name: '内建屏幕', primary: true },
]
const screens: CaptureSource[] = [
  { kind: 'screen', id: 'screen:2', displayId: '2', name: 'Screen 2' },
  { kind: 'screen', id: 'screen:1', displayId: '1', name: 'Screen 1' },
]
const saved = { kind: 'window', sourceId: 'window:1', title: '周会' } as const
const other: CaptureSource = { kind: 'window', id: 'window:2', name: '周会' }

describe('resolveTarget', () => {
  it('needs no screen sources for audio', () => {
    expect(resolveTarget({ kind: 'audio' }, [], [])).toEqual({ target: { kind: 'audio' } })
  })

  it('keeps the selected display and uses its actual capture id', () => {
    const target = { kind: 'screen', displayId: '2' } as const
    expect(resolveTarget(target, [other, ...screens], displays)).toEqual({
      target,
      sourceId: 'screen:2',
      name: '外接屏幕',
    })
  })

  it.each([undefined, 'disconnected'])('falls back to the primary screen for %s', (displayId) => {
    expect(resolveTarget({ kind: 'screen', displayId }, screens, displays)).toEqual({
      target: { kind: 'screen', displayId: '1' },
      sourceId: 'screen:1',
      name: '内建屏幕',
    })
  })

  it('can use an unlabelled display and never substitutes a window for a screen', () => {
    const source: CaptureSource = { kind: 'screen', id: 'screen:0', name: 'Screen' }
    expect(resolveTarget({ kind: 'screen' }, [other, source], [])).toMatchObject({
      sourceId: source.id,
      name: source.name,
    })
    expect(() => resolveTarget({ kind: 'screen' }, [other], displays)).toThrow('CaptureFailedError')
  })

  it('prefers a matching id even if a different window has the old title', () => {
    const renamed = { ...other, id: saved.sourceId, name: '周会（共享中）' }
    expect(resolveTarget(saved, [other, renamed], [])).toEqual({
      target: { ...saved, title: renamed.name },
      sourceId: saved.sourceId,
      name: renamed.name,
    })
  })

  it('updates the saved id for a single exact title match', () => {
    expect(resolveTarget(saved, [other, { ...other, kind: 'screen' }], [])).toEqual({
      target: { ...saved, sourceId: other.id },
      sourceId: other.id,
      name: saved.title,
    })
  })

  it('asks for a new selection on ambiguous or inexact titles', () => {
    const gone = { needsPicker: 'window-gone' }
    expect(resolveTarget(saved, [other, { ...other, id: 'window:3' }], [])).toEqual(gone)
    expect(resolveTarget(saved, [{ ...other, name: '周会 ' }], [])).toEqual(gone)
    expect(resolveTarget(saved, [], [])).toEqual(gone)
  })
})

it('ranks meeting titles first without changing the order within either group', () => {
  const names = [
    'Notes',
    '腾讯会议',
    'Zoomed photo',
    'Roadmap | Microsoft TEAMS',
    '飞书会议',
    'Zoom Workplace',
    '钉钉',
    'Google Meet',
    'Cisco Webex',
    'Meet - abc-defg-hij',
    'Calendar',
  ]
  const windows = names.map((name, index) => ({ ...other, name, id: String(index) }))
  expect(rankWindows(windows).map((source) => source.name)).toEqual([
    '腾讯会议',
    'Roadmap | Microsoft TEAMS',
    '飞书会议',
    'Zoom Workplace',
    '钉钉',
    'Google Meet',
    'Cisco Webex',
    'Meet - abc-defg-hij',
    'Notes',
    'Zoomed photo',
    'Calendar',
  ])
  expect(windows.map((source) => source.name)).toEqual(names)
})
