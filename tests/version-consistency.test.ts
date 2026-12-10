import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')

/** The version is written in the files CLAUDE.md lists; a release with them out of step would report two versions. */
describe('version', () => {
  it('is the same in every file that records it', () => {
    const packageJson = JSON.parse(read('package.json')).version as string
    const lock = JSON.parse(read('package-lock.json'))
    const tauri = JSON.parse(read('src-tauri/tauri.conf.json')).version as string
    const cargo = /^\[package\][^[]*?^version\s*=\s*"([^"]+)"/m.exec(read('src-tauri/Cargo.toml'))?.[1]
    const cargoLock = /\[\[package\]\]\nname = "mino-markdown"\nversion = "([^"]+)"/.exec(read('src-tauri/Cargo.lock'))?.[1]
    const protocol = /^\[package\][^[]*?^version\s*=\s*"([^"]+)"/m.exec(read('crates/remote-protocol/Cargo.toml'))?.[1]
    const protocolLock = /\[\[package\]\]\nname = "mino-remote-protocol"\nversion = "([^"]+)"/.exec(read('src-tauri/Cargo.lock'))?.[1]
    // Mino Reader, the Android app (T143), is released with the desktop app and carries its version.
    const reader = JSON.parse(read('mobile/src-tauri/tauri.conf.json')).version as string
    const readerCargo = /^\[package\][^[]*?^version\s*=\s*"([^"]+)"/m.exec(read('mobile/src-tauri/Cargo.toml'))?.[1]
    const readerLock = /\[\[package\]\]\nname = "mino-reader"\nversion = "([^"]+)"/.exec(read('mobile/src-tauri/Cargo.lock'))?.[1]
    const name = JSON.parse(read('package.json')).name as string
    expect(packageJson).toMatch(/^\d+\.\d+\.\d+/)
    expect([lock.version, lock.packages[''].version, tauri, cargo, cargoLock, protocol, protocolLock, reader, readerCargo, readerLock]).toEqual(Array(10).fill(packageJson))
    expect(lock.name).toBe(name)
  })
})
