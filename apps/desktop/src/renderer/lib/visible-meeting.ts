import type { LibraryItem } from '@/lib/meeting-library'

export function visibleMeeting(item: LibraryItem) {
  return (
    !!item.id &&
    !item.archived &&
    item.available &&
    !item.folder?.issue &&
    item.local?.state !== 'damaged' &&
    item.local?.state !== 'unfinished'
  )
}
