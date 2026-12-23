import { existsSync, renameSync } from 'node:fs'
import path from 'node:path'

const SHORTCUT = 'Video Generating App.lnk'
const OLD_SHORTCUTS = ['Story Creator.lnk', 'Storyframe.lnk']

/**
 * Update app changes the code but not the desktop shortcut, so a shortcut made under an earlier
 * name is renamed here. Only one that opens this copy of the app (its arguments hold the code
 * folder) is touched, and never over an existing file.
 */
export function renameOldShortcut(desktop: string, appDir: string, readArgs: (file: string) => string): void {
  const link = path.join(desktop, SHORTCUT)
  for (const name of OLD_SHORTCUTS) {
    const old = path.join(desktop, name)
    try {
      if (existsSync(link)) return
      if (existsSync(old) && readArgs(old).replace(/"/g, '').toLowerCase() === appDir.toLowerCase()) renameSync(old, link)
    } catch {
      /* The shortcut still works under its old name. */
    }
  }
}
