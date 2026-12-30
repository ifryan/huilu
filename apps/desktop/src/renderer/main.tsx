import {
  createHashHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import { mount } from '@/lib/mount'
import { ContinueRecording } from '@/components/ContinueRecording'
import { HomePage } from '@/routes/HomePage'
import { Layout } from '@/routes/Layout'
import { HistoryPage } from '@/routes/HistoryPage'
import { OnboardingPage } from '@/routes/OnboardingPage'
import { RecordingPage } from '@/routes/RecordingPage'
import { ResultPage } from '@/routes/ResultPage'
import { SettingsPage } from '@/routes/SettingsPage'

const root = createRootRoute({ component: Layout })
const getParentRoute = () => root
const routeTree = root.addChildren([
  createRoute({ getParentRoute, path: '/', component: HomePage }),
  createRoute({ getParentRoute, path: '/recording', component: RecordingPage }),
  createRoute({
    getParentRoute,
    path: '/meeting/$meetingId',
    component: () => (
      <ResultPage
        historyPath="/history"
        hideCompletedSummary
        actions={(doc) => <ContinueRecording doc={doc} />}
      />
    ),
  }),
  createRoute({ getParentRoute, path: '/history', component: HistoryPage }),
  createRoute({ getParentRoute, path: '/settings', component: SettingsPage }),
  createRoute({ getParentRoute, path: '/onboarding', component: OnboardingPage }),
])
const router = createRouter({ routeTree, history: createHashHistory() })

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}

void mount(<RouterProvider router={router} />)
