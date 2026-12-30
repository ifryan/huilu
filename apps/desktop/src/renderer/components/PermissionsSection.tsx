import { useTranslation } from '@huilu/i18n'
import { Button, RefreshCw } from '@huilu/ui'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { Section, StatusPill } from '@/components/Section'
import type { PermissionKind } from '../../shared/recording'

const PERMISSIONS = ['microphone', 'systemAudio', 'screen'] as const
const permissionsKey = ['permissions'] as const

export function PermissionsSection({ onReady }: { onReady?: (ready: boolean) => void }) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const { data, refetch, error, isFetching } = useQuery({
    queryKey: permissionsKey,
    queryFn: () => window.huilu.invoke('permissions.get'),
  })
  const action = useMutation({
    mutationFn: async ({ kind, open }: { kind: PermissionKind; open?: boolean }) => {
      if (open) return window.huilu.invoke('permissions.open', kind)
      const permissions = await window.huilu.invoke('permissions.request', kind)
      client.setQueryData(permissionsKey, permissions)
      if (kind === 'microphone') await client.invalidateQueries({ queryKey: ['microphones'] })
    },
  })

  useEffect(() => {
    const refresh = () => void refetch()
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [refetch])

  useEffect(() => {
    onReady?.(PERMISSIONS.every((kind) => data?.[kind] === 'granted'))
  }, [data, onReady])

  return (
    <Section
      title={t('desktop.permissions.title')}
      aside={
        <Button
          size="sm"
          variant="ghost"
          aria-label={t('desktop.permissions.refresh')}
          title={t('desktop.permissions.refresh')}
          disabled={action.isPending || isFetching}
          onClick={() => {
            action.reset()
            void refetch()
          }}
        >
          <RefreshCw aria-hidden="true" />
        </Button>
      }
    >
      {PERMISSIONS.map((kind) => {
        const status = data?.[kind] ?? 'unknown'
        const blocked = status === 'denied' || status === 'restricted'
        const audio = kind === 'systemAudio'
        return (
          <div key={kind} className="flex min-h-8 flex-wrap items-center gap-2">
            <span className="text-body font-medium">{t(`desktop.permissions.${kind}`)}</span>
            <StatusPill tone={blocked ? 'warning' : status === 'granted' ? 'success' : 'neutral'}>
              {t(`desktop.permissions.status.${status}`)}
            </StatusPill>
            <div className="ml-auto flex flex-wrap justify-end gap-2">
              {(audio || (!blocked && status !== 'granted')) && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!data || action.isPending}
                  onClick={() => action.mutate({ kind })}
                >
                  {audio ? t('desktop.permissions.checkAudio') : t('desktop.permissions.request')}
                </Button>
              )}
              {blocked && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={action.isPending}
                  onClick={() => action.mutate({ kind, open: true })}
                >
                  {t('desktop.permissions.open')}
                </Button>
              )}
            </div>
          </div>
        )
      })}
      {(error || action.error) && (
        <p role="alert" className="text-danger text-body2">
          {t('desktop.permissions.failed')}
        </p>
      )}
    </Section>
  )
}
