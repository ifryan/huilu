export async function openAppPage(path = '/') {
  await window.huilu.invoke('app.open', { kind: 'navigate', path })
}

export async function hasHostPermission(url: string) {
  const { protocol } = new URL(url)
  return protocol === 'http:' || protocol === 'https:'
}

export const requestHostPermission = hasHostPermission
