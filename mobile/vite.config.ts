import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
// @ts-expect-error This helper uses Node APIs, and the project has no Node type definitions.
import { pdfAssets } from '../scripts/pdf-assets-plugin.mjs'
import desktop from '../vite.config'

const repository = new URL('..', import.meta.url).pathname

/**
 * The reading fonts the phone carries itself (T145): those of the default styles (Noto Serif SC and Noto Sans SC,
 * Source Serif 4, JetBrains Mono). Every other font is fetched from the Mac when a page first needs it and kept in
 * the app's cache (`reader_asset`). The built names are the desktop's, since both builds hash the same files.
 */
const CARRIED_FONTS = /\/(?:noto-serif-sc|noto-sans-sc|source-serif-4|jetbrains-mono)\//
function carriedFontsOnly(): Plugin {
  return {
    name: 'carried-fonts-only',
    apply: 'build',
    generateBundle(_options, bundle) {
      for (const [name, file] of Object.entries(bundle)) {
        if (file.type !== 'asset' || !name.endsWith('.woff2') || name.startsWith('pdfjs/')) continue
        if (!file.originalFileNames.some((source) => CARRIED_FONTS.test(source))) delete bundle[name]
      }
    },
  }
}

/** The page is `mobile/index.html` under the repository root; Tauri serves it as the app's `index.html`. */
function pageAtTop(): Plugin {
  return {
    name: 'page-at-top',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const page = bundle['mobile/index.html']
      if (page) { delete bundle['mobile/index.html']; page.fileName = 'index.html'; bundle['index.html'] = page }
    },
  }
}

// Mino Reader (T143, T145): its own page, built into mobile/dist, sharing the reading code under ../src. The root is
// the repository's, as for the desktop app, because the font tables find their files by paths from there.
export default defineConfig({
  root: repository,
  plugins: [react(), pdfAssets(), carriedFontsOnly(), pageAtTop()],
  build: { outDir: 'mobile/dist', emptyOutDir: true, target: 'es2022', rollupOptions: { input: `${repository}mobile/index.html` } },
  // The analysis worker as in the desktop app: split by language, and with the DOM-free entity decoder.
  worker: desktop.worker,
  resolve: desktop.resolve,
  clearScreen: false,
  server: { host: '127.0.0.1', port: 1421, strictPort: true },
  envPrefix: ['VITE_', 'TAURI_ENV_*'],
})
