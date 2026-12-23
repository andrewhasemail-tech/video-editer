import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { renameOldShortcut } from '../src/main/shortcut'

describe('desktop shortcut from an earlier app name', () => {
  let desktop: string
  const at = (name: string): string => path.join(desktop, name)
  beforeEach(() => {
    desktop = mkdtempSync(path.join(tmpdir(), 'desktop-'))
    writeFileSync(at('Story Creator.lnk'), 'old')
  })
  afterEach(() => rmSync(desktop, { recursive: true, force: true }))

  it('is renamed when it opens this copy of the app', () => {
    renameOldShortcut(desktop, 'C:\\code\\app', () => '"C:\\code\\app"')
    expect(existsSync(at('Story Creator.lnk'))).toBe(false)
    expect(readFileSync(at('Video Generating App.lnk'), 'utf8')).toBe('old')
  })

  it('is left alone when it opens something else', () => {
    renameOldShortcut(desktop, 'C:\\code\\app', () => '"C:\\code\\other"')
    expect(existsSync(at('Story Creator.lnk'))).toBe(true)
  })

  it('never replaces a shortcut that already has the new name', () => {
    writeFileSync(at('Video Generating App.lnk'), 'new')
    renameOldShortcut(desktop, 'C:\\code\\app', () => '"C:\\code\\app"')
    expect(readFileSync(at('Video Generating App.lnk'), 'utf8')).toBe('new')
  })
})
