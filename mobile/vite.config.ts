import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Mino Reader (T143): its own page, built into mobile/dist, sharing the reading code under ../src.
export default defineConfig({
  root: new URL('.', import.meta.url).pathname,
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true, target: 'es2022' },
  worker: { format: 'es' },
  clearScreen: false,
  server: { host: '127.0.0.1', port: 1421, strictPort: true },
  envPrefix: ['VITE_', 'TAURI_ENV_*'],
})
