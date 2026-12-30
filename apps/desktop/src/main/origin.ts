import { isAbsolute, relative, resolve, sep } from 'node:path'

export const APP_ORIGIN = 'app://huilu'

export function rendererAsset(root: string, url: string): string | undefined {
  const asset = new URL(url)
  if (asset.protocol !== 'app:' || asset.host !== 'huilu') return
  let name: string
  try {
    name = decodeURIComponent(asset.pathname).slice(1)
  } catch {
    return
  }
  if (name.includes('\\') || name.includes('\0') || name.includes(':')) return
  const path = resolve(root, name)
  const part = relative(root, path)
  if (!part || part === '..' || part.startsWith('..' + sep) || isAbsolute(part)) return
  return path
}
