import { useQuery, type QueryClient } from '@tanstack/react-query'
import type { BarFace, DesktopStatus, PickerMode } from '../../shared/recording'
import {
  DEFAULT_DESKTOP_PREFS,
  DEFAULT_RECORDING_PREFS,
  desktopPrefsSetting,
  recordingPrefsSetting,
} from './settings'

const bridge = window.huilu
const statusQuery = {
  queryKey: ['desktopStatus'],
  queryFn: () => bridge.invoke('recorder.status'),
  staleTime: Infinity,
}
const desktopQuery = {
  queryKey: ['desktopPrefs'],
  queryFn: desktopPrefsSetting.getValue,
  staleTime: Infinity,
}
const recordingQuery = {
  queryKey: ['recordingPrefs'],
  queryFn: recordingPrefsSetting.getValue,
  staleTime: Infinity,
}
const barQuery = {
  queryKey: ['barFace'],
  queryFn: () => bridge.invoke('bar.face'),
  staleTime: Infinity,
}

export async function connectDesktop(client: QueryClient, bar: boolean) {
  bridge.on('recorder.changed', (next) => client.setQueryData(statusQuery.queryKey, next))
  if (bar) {
    bridge.on('bar.changed', (face) => client.setQueryData(barQuery.queryKey, face))
    await client.fetchQuery(barQuery)
  } else {
    desktopPrefsSetting.watch((next) => client.setQueryData(desktopQuery.queryKey, next))
    recordingPrefsSetting.watch((next) => client.setQueryData(recordingQuery.queryKey, next))
    await Promise.all([client.fetchQuery(desktopQuery), client.fetchQuery(recordingQuery)])
  }
  await client.fetchQuery(statusQuery)
}

export function useDesktopPrefs() {
  return useQuery(desktopQuery).data ?? DEFAULT_DESKTOP_PREFS
}

export function useRegisteredShortcut() {
  return useQuery({
    queryKey: ['registeredShortcut'],
    queryFn: () => bridge.invoke('shortcut.registered'),
  })
}

export function useRecordingPrefs() {
  return useQuery(recordingQuery).data ?? DEFAULT_RECORDING_PREFS
}

export function useStatus<T = DesktopStatus>(select?: (status: DesktopStatus) => T): T {
  return useQuery({ ...statusQuery, select }).data!
}

export function useBarFace(): BarFace {
  return useQuery(barQuery).data!
}

export function openPicker(mode: PickerMode) {
  return bridge.invoke('app.open', { kind: 'picker', mode })
}
