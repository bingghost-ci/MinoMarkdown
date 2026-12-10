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
  computerName: string
  status: { running: boolean; port: number; addresses: string[]; fingerprint: string }
  folders: RemoteFolder[]
  openFolders: RemoteFolder[]
  devices: RemoteDevice[]
}
export type RemotePairing = { code: string; svg: string; seconds: number }

/** The page's commands; tests give their own. */
export type RemoteTransport = { invoke: <T>(command: string, args?: Record<string, unknown>) => Promise<T>; subscribe: (onChange: () => void) => () => void }

export const tauriRemoteTransport: RemoteTransport = {
  invoke: (command, args) => invoke(command, args),
  subscribe: (onChange) => untilCleanup(listen('remote-changed', onChange)),
}

export function useRemoteViewing(transport: RemoteTransport | null = isTauri() ? tauriRemoteTransport : null) {
  const [view, setView] = useState<RemoteView | null>(null)
  const [pairing, setPairing] = useState<(RemotePairing & { until: number }) | null>(null)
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

  // A code shown when phone viewing goes off, or once it has expired, is of no use: take it away.
  useEffect(() => {
    if (!pairing) return
    if (!view?.status.running) { setPairing(null); return }
    const left = pairing.until - Date.now()
    const timer = window.setTimeout(() => setPairing(null), Math.max(0, left))
    return () => window.clearTimeout(timer)
  }, [pairing, view?.status.running])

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
  }

  return {
    available: transport !== null,
    view, pairing, error, busy,
    setEnabled: (enabled: boolean) => change('remote_set_enabled', { enabled }),
    setKeepAwake: (keepAwake: boolean) => change('remote_set_keep_awake', { keepAwake }),
    pickFolder: () => change('remote_pick_folder'),
    shareOpenFolder: (id: string) => change('remote_share_open_folder', { id }),
    unshareFolder: (id: string) => change('remote_unshare_folder', { id }),
    removeDevice: (id: string) => change('remote_remove_device', { id }),
    showPairing: async () => {
      const next = await run<RemotePairing>('remote_pairing')
      if (next) setPairing({ ...next, until: Date.now() + next.seconds * 1000 })
    },
    hidePairing: () => setPairing(null),
  }
}
export type RemoteViewing = ReturnType<typeof useRemoteViewing>
