import { useTranslation } from '@huilu/i18n'
import { Button } from '@huilu/ui'
import { useMutation } from '@tanstack/react-query'
import { CircleDot } from 'lucide-react'
import { useStatus } from '@/lib/desktop'
import { desktopErrorText } from '@/lib/errors'
import { resultMediaInfo, type ResultDocument } from '@/lib/meeting-library'

export function ContinueRecording({ doc }: { doc: ResultDocument }) {
  const { t } = useTranslation()
  const active = useStatus((status) => status.state !== 'idle')
  const { meeting, local } = doc
  const { id, title, mode, durationMs } = meeting
  const start = useMutation({
    mutationFn: () =>
      window.huilu.invoke('recorder.start', {
        continuing: {
          id,
          title,
          mode,
          durationMs,
          folderDir: doc.source === 'folder' ? doc.dir : undefined,
        },
      }),
  })
  if (
    meeting.archived ||
    !resultMediaInfo(doc, 'audio') ||
    local?.state === 'damaged' ||
    local?.state === 'unfinished' ||
    doc.warnings.length > 0
  )
    return null
  const reason = active
    ? t('desktop.continuation.busy')
    : doc.pendingContinuation
      ? t('desktop.continuation.merging')
      : undefined
  return (
    <div className="flex flex-col items-end gap-1" title={reason}>
      <Button
        variant="outline"
        disabled={!!reason || start.isPending}
        onClick={() => start.mutate()}
      >
        <CircleDot aria-hidden="true" />
        {t(mode === 'video' ? 'desktop.continuation.video' : 'desktop.continuation.audio')}
      </Button>
      {reason && (
        <span role="status" className="text-caption text-muted-foreground">
          {reason}
        </span>
      )}
      {start.error && (
        <span role="alert" className="text-caption text-error">
          {desktopErrorText(t, String(start.error))}
        </span>
      )}
    </div>
  )
}
