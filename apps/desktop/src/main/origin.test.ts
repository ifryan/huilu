import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { rendererAsset } from './origin'

const root = resolve('dist/renderer')

it('resolves bundled assets below the renderer directory only', () => {
  expect(rendererAsset(root, 'app://huilu/assets/main.js?v=1')).toBe(
    resolve(root, 'assets/main.js'),
  )
  for (const url of [
    'app://elsewhere/index.html',
    'app://huilu/..%2fmain/index.js',
    'app://huilu/..%5cmain%5cindex.js',
    'app://huilu/%2fetc/passwd',
    'app://huilu/bad%escape',
    'app://huilu/C:%2fsettings.json',
  ])
    expect(rendererAsset(root, url)).toBeUndefined()
})
