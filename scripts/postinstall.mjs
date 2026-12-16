// Electron 45+ no longer downloads its binary during `npm install`; it ships an
// `install-electron` step instead. Run it here so `npm install && npm run dev` just works.
// Set ELECTRON_SKIP_BINARY_DOWNLOAD=1 to skip (CI type-checks and tests without Electron).
import { spawnSync } from 'node:child_process'

if (process.env.ELECTRON_SKIP_BINARY_DOWNLOAD) {
  console.log('postinstall: ELECTRON_SKIP_BINARY_DOWNLOAD is set, not downloading Electron')
  process.exit(0)
}
const res = spawnSync('npx', ['--no-install', 'install-electron'], { stdio: 'inherit', shell: process.platform === 'win32' })
process.exit(res.status ?? 1)
