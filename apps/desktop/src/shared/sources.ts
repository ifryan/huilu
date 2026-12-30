import type { CaptureSource, DisplayInfo, ResolvedTarget } from './recording'
import type { CaptureTarget } from './settings'

export function resolveTarget(
  saved: CaptureTarget,
  sources: CaptureSource[],
  displays: DisplayInfo[],
): ResolvedTarget {
  if (saved.kind === 'audio') return { target: saved }

  if (saved.kind === 'window') {
    const windows = sources.filter((source) => source.kind === 'window')
    let found = windows.find((source) => source.id === saved.sourceId)
    if (!found) {
      const matches = windows.filter((source) => source.name === saved.title)
      if (matches.length === 1) found = matches[0]
    }
    if (!found) return { needsPicker: 'window-gone' }
    return {
      target: { kind: 'window', sourceId: found.id, title: found.name },
      sourceId: found.id,
      name: found.name,
    }
  }

  const screens = sources.filter((source) => source.kind === 'screen')
  const primary = displays.find((display) => display.primary)
  const screen =
    (saved.displayId && screens.find((source) => source.displayId === saved.displayId)) ||
    (primary && screens.find((source) => source.displayId === primary.id)) ||
    screens[0]
  if (!screen) throw new Error('CaptureFailedError: No screen is available')
  const display = displays.find((display) => display.id === screen.displayId)
  return {
    target: { kind: 'screen', displayId: screen.displayId },
    sourceId: screen.id,
    name: display?.name || screen.name,
  }
}

const MEETING_TITLE =
  /腾讯会议|騰訊會議|飞书|飛書|钉钉|釘釘|\b(zoom|teams|feishu|lark|dingtalk|voov|tencent meeting|webex|google meet)\b|^meet\s*[-–—]/i

export function rankWindows(sources: CaptureSource[]): CaptureSource[] {
  const meetings: CaptureSource[] = []
  const others: CaptureSource[] = []
  for (const source of sources) {
    if (source.kind === 'window' && MEETING_TITLE.test(source.name)) meetings.push(source)
    else others.push(source)
  }
  return [...meetings, ...others]
}
