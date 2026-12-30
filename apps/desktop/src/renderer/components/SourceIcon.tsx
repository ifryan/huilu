import { Monitor } from '@huilu/ui'
import { AppWindow, AudioLines } from 'lucide-react'
import type { CaptureTarget } from '../../shared/settings'

export function SourceIcon({ kind }: { kind: CaptureTarget['kind'] }) {
  const Icon = kind === 'screen' ? Monitor : kind === 'window' ? AppWindow : AudioLines
  return <Icon aria-hidden="true" className="size-4 shrink-0" />
}
