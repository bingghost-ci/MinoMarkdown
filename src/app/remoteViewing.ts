import { useEffect, useRef, useState } from 'react'
import { invoke, isTauri } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { untilCleanup } from './subscription'

/**
 * Phone viewing's settings page (T142), loaded with that page. Rust owns the state (`remote/service.rs`); this
 * asks for it, sends the user's changes and reads it again when Rust says it changed (`remote-changed`), so the
 * settings window and a dialog over a document show the same thing.
 */
export type RemoteFolder = { id: string; name: string; path: string }
export type RemoteDevice = { id: string; name: string; pairedAt: number; lastSeen: number }
export type RemoteView = {
  enabled: boolean
  keepAwake: boolean
  awakeHeld: boolean
  /** Whether phones can pair: the password itself never leaves Rust. */
  passwordSet: boolean
  /** Whether the folders open in Mino's windows are shared too (T148). */
  shareOpen: boolean
  /** Whether a paired phone may move a file or folder it reads to the Trash (T148). */
  allowDelete: boolean
  computerName: string
  status: { running: boolean; port: number; addresses: string[]; fingerprint: string }
  folders: RemoteFolder[]
  openFolders: RemoteFolder[]
  devices: RemoteDevice[]
}

/** The page's commands; tests give their own. */
export type RemoteTransport = { invoke: <T>(command: string, args?: Record<string, unknown>) => Promise<T>; subscribe: (onChange: () => void) => () => void }

export const tauriRemoteTransport: RemoteTransport = {
  invoke: (command, args) => invoke(command, args),
  subscribe: (onChange) => untilCleanup(listen('remote-changed', onChange)),
}

export function useRemoteViewing(transport: RemoteTransport | null = isTauri() ? tauriRemoteTransport : null) {
  const [view, setView] = useState<RemoteView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const transportRef = useRef(transport)

  useEffect(() => {
    const current = transportRef.current
    if (!current) return
    const refresh = () => void current.invoke<RemoteView>('remote_view').then(setView, (reason: unknown) => setError(String(reason)))
    refresh()
    return current.subscribe(refresh)
  }, [])

  async function run<T>(command: string, args?: Record<string, unknown>): Promise<T | null> {
    const current = transportRef.current
    if (!current) return null
    setBusy(true)
    setError(null)
    try { return await current.invoke<T>(command, args) } catch (reason) { setError(String(reason)); return null } finally { setBusy(false) }
  }
  async function change(command: string, args?: Record<string, unknown>) {
    const next = await run<RemoteView>(command, args)
    if (next) setView(next)
    return next !== null
  }

  return {
    available: transport !== null,
    view, error, busy,
    setEnabled: (enabled: boolean) => change('remote_set_enabled', { enabled }),
    setKeepAwake: (keepAwake: boolean) => change('remote_set_keep_awake', { keepAwake }),
    pickFolder: () => change('remote_pick_folder'),
    shareOpenFolder: (id: string) => change('remote_share_open_folder', { id }),
    unshareFolder: (id: string) => change('remote_unshare_folder', { id }),
    removeDevice: (id: string) => change('remote_remove_device', { id }),
    setPassword: (password: string) => change('remote_set_password', { password }),
    setShareOpen: (shareOpen: boolean) => change('remote_set_share_open', { shareOpen }),
    setAllowDelete: (allowDelete: boolean) => change('remote_set_allow_delete', { allowDelete }),
  }
}
export type RemoteViewing = ReturnType<typeof useRemoteViewing>
