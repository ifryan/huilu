import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'electron-vite'

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url))

export default defineConfig({
  main: {
    build: {
      outDir: 'dist/main',
      externalizeDeps: false,
      rolldownOptions: {
        input: here('./src/main/index.ts'),
        output: { format: 'es', entryFileNames: 'index.js' },
      },
    },
  },
  preload: {
    build: {
      outDir: 'dist/preload',
      externalizeDeps: false,
      rolldownOptions: {
        input: here('./src/preload/index.ts'),
        output: { format: 'cjs', entryFileNames: 'index.cjs' },
      },
    },
  },
  renderer: {
    root: here('./src/renderer/'),
    server: { host: '127.0.0.1' },
    plugins: [
      {
        name: 'huilu-desktop-host',
        enforce: 'pre',
        resolveId(id) {
          if (!id.startsWith('@/')) return
          for (const base of ['./src/renderer/', '../../packages/app-shell/src/']) {
            for (const suffix of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
              const path = here(base + id.slice(2) + suffix)
              if (existsSync(path)) return path
            }
          }
        },
      },
      tailwindcss(),
    ],
    build: {
      outDir: here('./dist/renderer/'),
      rolldownOptions: {
        input: {
          index: here('./src/renderer/index.html'),
          bar: here('./src/renderer/bar.html'),
          engine: here('./src/renderer/engine.html'),
        },
      },
    },
  },
})
