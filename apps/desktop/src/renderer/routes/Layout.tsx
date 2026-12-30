import { useQueryClient } from '@tanstack/react-query'
import { Outlet, useNavigate, useRouterState } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { RecordingError } from '@/components/RecordingError'
import { Sidebar } from '@/components/Sidebar'
import { SourcePicker } from '@/components/SourcePicker'
import { useStatus } from '@/lib/desktop'
import { libraryKey } from '@/lib/library'
import { ContinuingMeeting, meetingLibraryKey } from '@/lib/meeting-library'
import { processingJobsKey } from '@/lib/processing-jobs'
import type { ViewRequest } from '../../shared/recording'

export function Layout() {
  const client = useQueryClient()
  const navigate = useNavigate()
  const path = useRouterState({ select: (state) => state.location.pathname })
  const [picker, setPicker] = useState<Extract<ViewRequest, { kind: 'picker' }>>()
  const [ready, setReady] = useState(false)
  const { active, error, continuing } = useStatus((status) => ({
    active: status.state !== 'idle',
    error: status.error,
    continuing: status.state !== 'idle' ? status.continuing?.id : undefined,
  }))

  useEffect(() => {
    const show = (view: ViewRequest) => {
      if (view.kind === 'picker') setPicker(view)
      else {
        setPicker(undefined)
        void navigate({ to: view.path })
      }
    }
    const { on, invoke } = window.huilu
    const unsubscribe = [
      on('app.view', show),
      on('recorder.changed', (status) => {
        if (status.state === 'starting' && !status.session) {
          setPicker(undefined)
          void navigate({ to: '/recording' })
        }
        if (status.state === 'idle')
          setPicker((current) => (current?.mode === 'switch' ? undefined : current))
      }),
      on('meeting.changed', (id) => {
        for (const queryKey of [
          libraryKey,
          processingJobsKey,
          meetingLibraryKey,
          ['meeting', id],
        ]) {
          void client.invalidateQueries({ queryKey })
        }
      }),
    ]
    void invoke('app.ready').then((view) => {
      if (view) show(view)
      setReady(true)
    })
    return () => unsubscribe.forEach((off) => off())
  }, [client, navigate])

  useEffect(() => {
    const id = path.startsWith('/meeting/')
      ? decodeURIComponent(path.slice('/meeting/'.length))
      : undefined
    void window.huilu.invoke('app.viewing', id)
    window.scrollTo(0, 0)
  }, [path])

  return (
    <div className="flex min-h-screen">
      <Sidebar />
      <main className="min-w-0 flex-1 px-6 pt-10 pb-7 lg:px-8">
        {window.huilu.isMac && <div className="app-drag fixed inset-x-0 top-0 z-10 h-8" />}
        {error && <RecordingError error={error} active={active} />}
        <ContinuingMeeting.Provider value={continuing}>
          {ready && <Outlet />}
        </ContinuingMeeting.Provider>
      </main>
      {picker && (
        <SourcePicker
          key={picker.mode}
          mode={picker.mode}
          continuing={picker.continuing}
          close={() => setPicker(undefined)}
        />
      )}
    </div>
  )
}
