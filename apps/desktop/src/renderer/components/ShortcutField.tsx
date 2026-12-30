import { useTranslation } from '@huilu/i18n'
import { Button, fieldClass } from '@huilu/ui'
import { useMutation } from '@tanstack/react-query'
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { useRegisteredShortcut } from '@/lib/desktop'
import { formatShortcut, shortcutFromEvent } from '../../shared/shortcut'

type ShortcutError = 'shortcutInvalid' | 'shortcutUnavailable' | 'saveFailed'

export function ShortcutField({ shortcut }: { shortcut: string | null }) {
  const { t } = useTranslation()
  const input = useRef<HTMLInputElement>(null)
  const [editing, setEditing] = useState(false)
  const [error, setError] = useState<ShortcutError>()
  const { data: registered, refetch } = useRegisteredShortcut()
  const message =
    error ?? (!editing && shortcut && registered === null ? 'shortcutUnavailable' : undefined)
  const save = useMutation({
    mutationFn: (value: string | null) => window.huilu.invoke('desktop.patch', { shortcut: value }),
    onMutate: () => setError(undefined),
    onError: (reason) => {
      setError(
        String(reason).includes('ShortcutUnavailableError') ? 'shortcutUnavailable' : 'saveFailed',
      )
    },
    onSettled: () => input.current?.blur(),
  })

  useEffect(() => {
    if (!editing) return
    const cancel = () => input.current?.blur()
    window.addEventListener('blur', cancel)
    void window.huilu.invoke('shortcut.edit', true).catch(() => {
      setError('saveFailed')
      cancel()
    })
    return () => {
      window.removeEventListener('blur', cancel)
      void window.huilu
        .invoke('shortcut.edit', false)
        .then(() => refetch())
        .catch(() => setError('saveFailed'))
    }
  }, [editing, refetch])

  const capture = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Tab') return
    event.preventDefault()
    if (event.repeat || save.isPending) return
    if (event.key === 'Escape') {
      event.currentTarget.blur()
      return
    }
    if (['Control', 'Alt', 'Shift', 'Meta'].includes(event.key)) return
    const next = shortcutFromEvent(event)
    if (next) save.mutate(next)
    else setError('shortcutInvalid')
  }

  return (
    <div className="flex flex-col gap-1">
      <label htmlFor="recording-shortcut" className="text-body2 font-medium">
        {t('desktop.preferences.shortcut')}
      </label>
      <div className="flex items-center gap-2">
        <input
          id="recording-shortcut"
          ref={input}
          readOnly
          className={fieldClass}
          aria-invalid={!!message}
          value={!editing && shortcut ? formatShortcut(shortcut, window.huilu.isMac) : ''}
          placeholder={
            editing
              ? t('desktop.preferences.shortcutPrompt')
              : t('desktop.preferences.shortcutEmpty')
          }
          onFocus={() => {
            setError(undefined)
            setEditing(true)
          }}
          onBlur={() => {
            setEditing(false)
            setError((current) => (current === 'shortcutInvalid' ? undefined : current))
          }}
          onKeyDown={capture}
        />
        <Button
          variant="outline"
          disabled={!shortcut || save.isPending}
          onClick={() => save.mutate(null)}
        >
          {t('desktop.preferences.clear')}
        </Button>
      </div>
      {message && (
        <p role="alert" className="text-danger text-body2">
          {t(`desktop.preferences.${message}`)}
        </p>
      )}
    </div>
  )
}
