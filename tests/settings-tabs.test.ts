import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const quoted = (list: string | undefined) => [...(list ?? '').matchAll(/['"]([a-z]+)['"]/g)].map((match) => match[1])

/** Rust opens the settings window at a page it names, so both sides must know the same pages (T142 added `remote`). */
describe('settings pages', () => {
  it('are the same in the settings window and in Rust', () => {
    const page = quoted(/const tabs: readonly SettingsTab\[\] = \[([^\]]+)\]/.exec(read('src/app/useSettingsWindow.ts'))?.[1])
    const rust = quoted(/const SETTINGS_TABS: &\[&str\] = &\[([^\]]+)\]/.exec(read('src-tauri/src/windows.rs'))?.[1])
    const type = quoted(/export type SettingsTab = ([^\n]+)/.exec(read('src/app/useDocumentWorkspace.ts'))?.[1])
    expect(page).toContain('remote')
    expect(rust).toEqual(page)
    expect(type).toEqual(page)
  })
})
