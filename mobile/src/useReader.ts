import { useEffect, useRef, useState } from 'react'
import type { ComputerView, Entry, Info, ListPage, ReaderApi, RemoteDocument, Root } from './api'

/**
 * Mino Reader's state (T144): the paired computers, the screen stack (home › computer › folder › file) and what
 * each screen has loaded. The phone's back gesture walks the stack through the page's history.
 */
export type Screen =
  | { kind: 'home' }
  | { kind: 'computer'; id: string }
  | { kind: 'folder'; id: string; root: Root; path: string }
  | { kind: 'file'; id: string; root: Root; path: string }

export type Listing = { key: string; entries: Entry[]; nextOffset: number | null; loading: boolean }
export type Opened = { key: string; document: RemoteDocument | null }

export const join = (path: string, name: string) => path ? `${path}/${name}` : name
export const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1)
const keyOf = (screen: Screen) => screen.kind === 'folder' || screen.kind === 'file' ? `${screen.id}|${screen.root.id}|${screen.path}` : screen.kind === 'computer' ? screen.id : ''

export function useReader(api: ReaderApi) {
  const [computers, setComputers] = useState<ComputerView[]>([])
  const [stack, setStack] = useState<Screen[]>([{ kind: 'home' }])
  const [infos, setInfos] = useState<Record<string, Info>>({})
  const [listing, setListing] = useState<Listing | null>(null)
  const [opened, setOpened] = useState<Opened | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pairing, setPairing] = useState(false)
  const [connecting, setConnecting] = useState<string | null>(null)
  const stackRef = useRef(stack)
  stackRef.current = stack
  const screen = stack[stack.length - 1]

  useEffect(() => { void api.computers().then(setComputers, (reason: unknown) => setError(String(reason))) }, [api])

  // The back gesture goes back a screen: each screen pushed is an entry in the page's history.
  useEffect(() => {
    const onPop = (event: PopStateEvent) => {
      const depth = typeof event.state?.depth === 'number' ? event.state.depth : 0
      setError(null)
      setStack((current) => current.slice(0, Math.max(1, Math.min(current.length, depth + 1))))
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  function push(next: Screen) {
    setError(null)
    setStack((current) => [...current, next])
    window.history.pushState({ depth: stackRef.current.length }, '')
  }
  const back = () => { if (stackRef.current.length > 1) window.history.back() }

  async function pairWith(text: string) {
    setPairing(true)
    setError(null)
    try {
      const computer = await api.pair(text.trim())
      setComputers(await api.computers())
      await openComputer(computer.id)
    } catch (reason) { setError(String(reason)) } finally { setPairing(false) }
  }

  async function scanAndPair() {
    setError(null)
    try {
      const text = await api.scan()
      if (text !== null) await pairWith(text)
    } catch (reason) { setError(String(reason)) }
  }

  async function openComputer(id: string) {
    setConnecting(id)
    setError(null)
    try {
      const info = await api.request<Info>(id, 'info', {})
      setInfos((current) => ({ ...current, [id]: info }))
      setComputers(await api.computers())
      push({ kind: 'computer', id })
    } catch (reason) { setError(String(reason)) } finally { setConnecting(null) }
  }

  async function loadListing(target: Extract<Screen, { kind: 'folder' }>, offset: number) {
    const key = keyOf(target)
    setListing((current) => current?.key === key ? { ...current, loading: true } : { key, entries: [], nextOffset: null, loading: true })
    try {
      const page = await api.request<ListPage>(target.id, 'list', { root: target.root.id, path: target.path, offset })
      setListing((current) => current?.key !== key ? current : { key, entries: offset === 0 ? page.entries : [...current.entries, ...page.entries], nextOffset: page.nextOffset, loading: false })
    } catch (reason) {
      setError(String(reason))
      setListing((current) => current?.key === key ? { ...current, loading: false } : current)
    }
  }

  async function loadFile(target: Extract<Screen, { kind: 'file' }>) {
    const key = keyOf(target)
    setOpened({ key, document: null })
    try {
      const document = await api.request<RemoteDocument>(target.id, 'file', { root: target.root.id, path: target.path })
      setOpened((current) => current?.key === key ? { key, document } : current)
    } catch (reason) { setError(String(reason)) }
  }

  // Each folder or file screen loads what it shows when it comes to the front, also after going back to it.
  const screenKey = keyOf(screen)
  useEffect(() => {
    if (screen.kind === 'folder' && listing?.key !== screenKey) void loadListing(screen, 0)
    if (screen.kind === 'file' && opened?.key !== screenKey) void loadFile(screen)
  }, [screenKey])

  function openRoot(id: string, root: Root) { push({ kind: 'folder', id, root, path: '' }) }
  function openEntry(entry: Entry) {
    if (screen.kind !== 'folder') return
    const path = join(screen.path, entry.name)
    push(entry.directory ? { kind: 'folder', id: screen.id, root: screen.root, path } : { kind: 'file', id: screen.id, root: screen.root, path })
  }
  function retry() {
    setError(null)
    if (screen.kind === 'folder') void loadListing(screen, 0)
    if (screen.kind === 'file') void loadFile(screen)
  }

  async function forget(id: string) {
    try {
      await api.forget(id)
      setComputers(await api.computers())
      if (stackRef.current.length > 1) window.history.go(-(stackRef.current.length - 1))
    } catch (reason) { setError(String(reason)) }
  }

  async function setAddress(id: string, address: string) {
    setConnecting(id)
    setError(null)
    try {
      await api.setAddress(id, address)
      setComputers(await api.computers())
      await openComputer(id)
    } catch (reason) { setError(String(reason)); setConnecting(null) }
  }

  return {
    computers, screen, depth: stack.length, infos, listing: screen.kind === 'folder' && listing?.key === screenKey ? listing : null,
    opened: screen.kind === 'file' && opened?.key === screenKey ? opened : null,
    error, pairing, connecting,
    back, scanAndPair, pairWith, openComputer, openRoot, openEntry, retry, forget, setAddress,
    loadMore: () => { if (screen.kind === 'folder' && listing?.nextOffset != null) void loadListing(screen, listing.nextOffset) },
    dismissError: () => setError(null),
  }
}
export type Reader = ReturnType<typeof useReader>
