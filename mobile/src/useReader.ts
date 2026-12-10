import { useEffect, useRef, useState } from 'react'
import type { ComputerView, Entry, Info, ListPage, ReaderApi, RemoteDocument, Root, SearchHit, SearchResults } from './api'
import { forgetComputer, isAway, knownInfos, placeKey, recentFiles, rememberInfo, rememberRecent, type Recent } from './memory'

/**
 * Mino Reader's state (T144, T146): the paired computers, the files read lately, the screen stack (home › computer ›
 * folder › file) and what each screen has loaded. The phone's back gesture walks the stack through the page's history.
 */
export type Screen =
  | { kind: 'home' }
  | { kind: 'computer'; id: string }
  | { kind: 'folder'; id: string; root: Root; path: string }
  | { kind: 'file'; id: string; root: Root; path: string }

export type Listing = { key: string; entries: Entry[]; nextOffset: number | null; loading: boolean }
/**
 * The file on screen: `saved` is when its offline copy was kept, when the computer was away and that copy is shown;
 * `changed` says the computer's file is no longer the one shown.
 */
export type Opened = { key: string; document: RemoteDocument | null; saved: number | null; changed: boolean }
/** A search in a shared folder, from the folder screen it was made on. */
export type Found = { key: string; query: string; results: SearchResults | null }
/** How long to wait before watching a file again after the computer did not answer. */
const WATCH_RETRY_MS = 10_000
/** Looking for a computer that is away takes many seconds; after this long its offline copy is shown meanwhile. */
const COPY_AFTER_MS = 2500

export const join = (path: string, name: string) => path ? `${path}/${name}` : name
export const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1)
const keyOf = (screen: Screen) => screen.kind === 'folder' || screen.kind === 'file' ? placeKey(screen.id, screen.root.id, screen.path) : screen.kind === 'computer' ? screen.id : ''

export function useReader(api: ReaderApi) {
  const [computers, setComputers] = useState<ComputerView[]>([])
  const [stack, setStack] = useState<Screen[]>([{ kind: 'home' }])
  const [infos, setInfos] = useState<Record<string, Info>>(knownInfos)
  const [recent, setRecent] = useState<Recent[]>(recentFiles)
  const [listing, setListing] = useState<Listing | null>(null)
  const [opened, setOpened] = useState<Opened | null>(null)
  const [found, setFound] = useState<Found | null>(null)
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
    // A file opened again is read again: it may have changed, or the computer may have come or gone.
    if (next.kind === 'file') setOpened(null)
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
      rememberInfo(id, info)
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

  /** A file from the computer, or its offline copy when the computer is away; either way it goes to the recent list. */
  async function loadFile(target: Extract<Screen, { kind: 'file' }>) {
    const key = keyOf(target)
    setOpened({ key, document: null, saved: null, changed: false })
    const show = (document: RemoteDocument, saved: number | null) => {
      setOpened((current) => current?.key === key ? { key, document, saved, changed: false } : current)
      const computer = infos[target.id]?.name ?? computers.find((known) => known.id === target.id)?.name ?? ''
      setRecent(rememberRecent({ id: target.id, computer, root: target.root, path: target.path, at: Date.now() }))
    }
    let answered = false
    let copyShown = false
    const meanwhile = window.setTimeout(() => {
      void api.offline(target.id, target.root.id, target.path).then((copy) => { if (copy && !answered) { copyShown = true; show(copy.document, copy.saved) } }, () => undefined)
    }, COPY_AFTER_MS)
    try {
      const document = await api.request<RemoteDocument>(target.id, 'file', { root: target.root.id, path: target.path })
      answered = true
      show(document, null)
    } catch (reason) {
      answered = true
      if (copyShown && isAway(reason)) return
      const copy = isAway(reason) ? await api.offline(target.id, target.root.id, target.path).catch(() => null) : null
      if (copy) show(copy.document, copy.saved)
      else setError(String(reason))
    } finally { window.clearTimeout(meanwhile) }
  }

  // Each folder or file screen loads what it shows when it comes to the front, also after going back to it.
  const screenKey = keyOf(screen)
  useEffect(() => {
    if (screen.kind === 'folder' && listing?.key !== screenKey) void loadListing(screen, 0)
    if (screen.kind === 'file' && opened?.key !== screenKey) void loadFile(screen)
  }, [screenKey])

  // While a file read from the computer is on screen, the computer is asked to say when it changes (`watch` answers
  // after a change or about 25 s); a failure only means asking again a little later.
  const watched = screen.kind === 'file' && opened?.key === screenKey && opened.document && opened.saved === null && !opened.changed ? opened.document : null
  useEffect(() => {
    if (!watched || screen.kind !== 'file') return
    let live = true
    const { id, root, path } = screen
    void (async () => {
      while (live) {
        try {
          const reply = await api.request<{ changed: unknown[] }>(id, 'watch', { files: [{ root: root.id, path, revision: watched.revision }] })
          if (live && reply.changed.length > 0) { setOpened((current) => current?.key === screenKey ? { ...current, changed: true } : current); return }
        } catch {
          await new Promise((resolve) => setTimeout(resolve, WATCH_RETRY_MS))
        }
      }
    })()
    return () => { live = false }
  }, [screenKey, watched?.revision])

  /** Searches the shared folder of the folder on screen; the computer does the searching. */
  async function search(query: string) {
    if (screen.kind !== 'folder' || !query.trim()) return
    const key = screenKey
    setFound({ key, query, results: null })
    try {
      const results = await api.request<SearchResults>(screen.id, 'search', { root: screen.root.id, query: query.trim() })
      setFound((current) => current?.key === key && current.query === query ? { ...current, results } : current)
    } catch (reason) {
      setError(String(reason))
      setFound((current) => current?.key === key ? null : current)
    }
  }
  function openHit(hit: SearchHit) {
    if (screen.kind === 'folder') push({ kind: 'file', id: screen.id, root: screen.root, path: hit.path })
  }
  function openRecent(file: Recent) { push({ kind: 'file', id: file.id, root: file.root, path: file.path }) }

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
      setRecent(forgetComputer(id))
      setInfos(({ [id]: _gone, ...others }) => others)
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
    computers, recent, screen, depth: stack.length, infos, listing: screen.kind === 'folder' && listing?.key === screenKey ? listing : null,
    opened: screen.kind === 'file' && opened?.key === screenKey ? opened : null,
    found: screen.kind === 'folder' && found?.key === screenKey ? found : null,
    error, pairing, connecting,
    back, scanAndPair, pairWith, openComputer, openRoot, openEntry, openRecent, openHit, search, retry, forget, setAddress,
    clearSearch: () => setFound(null),
    loadMore: () => { if (screen.kind === 'folder' && listing?.nextOffset != null) void loadListing(screen, listing.nextOffset) },
    dismissError: () => setError(null),
  }
}
export type Reader = ReturnType<typeof useReader>
