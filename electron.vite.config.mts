import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'
import { resolve } from 'node:path'

export default defineConfig({
  main: {},
  preload: {},
  renderer: {
    plugins: [react()],
    build: {
      rollupOptions: {
        // popout.html is the empty page that a popped-out panel is drawn into.
        input: { index: resolve(__dirname, 'src/renderer/index.html'), popout: resolve(__dirname, 'src/renderer/popout.html') }
      }
    }
  }
})
