import { useEffect, useRef, useState } from 'react'
import type { ComputerView, Entry, Info, ListPage, Nearby, OfflineEntry, ReaderApi, RemoteDocument, Root, SearchHit, SearchResults } from './api'
import { forgetComputer, forgetRecent, isAway, knownInfos, placeKey, recentFiles, rememberInfo, rememberRecent, type Recent } from './memory'

/**
 * Mino Reader's state (T144, T146, T148): the paired computers and whether each answers now, the Macs on the
 * Wi-Fi to pair with, the files read lately, the screen stack (home › folder tree › file, and the offline
 * documents) and what each screen has loaded. The phone's back gesture walks the stack through the page's history.
 */
/** A file beside the one being read: in the same folder, or open in Mino as well. */
export type Sibling = { root: Root; path: string }

export type Screen =
  | { kind: 'home' }
  | { kind: 'folder'; id: string; root: Root }
  /** `opened`: reached from the documents open in Mino, whose order the previous and next file then follow. */
  | { kind: 'file'; id: string; root: Root; path: string; opened?: boolean }
  | { kind: 'offline' }

/** One folder of a tree, as far as it has been listed. */
export type Branch = { entries: Entry[]; nextOffset: number | null; loading: boolean }
/** A shared folder's tree: its folders listed so far, by path (`''` is the top), and the ones open. */
export type Tree = { key: string; branches: Record<string, Branch>; expanded: string[] }
/** Whether a paired computer answers: `away` carries the code it failed with. */
export type Reach = { state: 'connecting' } | { state: 'online' } | { state: 'away'; code: string }
/**
 * The file on screen: `saved` is when its offline copy was kept, when the computer was away and that copy is shown;
 * `changed` says the computer's file is no longer the one shown.
 */
export type Opened = { key: string; document: RemoteDocument | null; saved: number | null; changed: boolean }
/** A search in a shared folder, from the tree it was made on. */
export type Found = { key: string; query: string; results: SearchResults | null }
/** How long to wait before watching a file again after the computer did not answer. */
const WATCH_RETRY_MS = 10_000
/** How often the home screen looks for Macs again and retries the paired ones that were away. */
const RETRY_MS = 8000

export const join = (path: string, name: string) => path ? `${path}/${name}` : name
export const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1)
export const parentOf = (path: string) => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
const keyOf = (screen: Screen) => screen.kind === 'folder' ? placeKey(screen.id, screen.root.id, '') : screen.kind === 'file' ? placeKey(screen.id, screen.root.id, screen.path) : screen.kind

export function useReader(api: ReaderApi) {
  const [computers, setComputers] = useState<ComputerView[]>([])
  const [reach, setReach] = useState<Record<string, Reach>>({})
  const [nearby, setNearby] = useState<Nearby[] | null>(null)
  const [looking, setLooking] = useState(false)
  const [stack, setStack] = useState<Screen[]>([{ kind: 'home' }])
  const [infos, setInfos] = useState<Record<string, Info>>(knownInfos)
  const [recent, setRecent] = useState<Recent[]>(recentFiles)
  const [tree, setTree] = useState<Tree | null>(null)
  const [opened, setOpened] = useState<Opened | null>(null)
  const [found, setFound] = useState<Found | null>(null)
  const [offline, setOffline] = useState<OfflineEntry[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pairing, setPairing] = useState(false)
  const stackRef = useRef(stack)
  stackRef.current = stack
  const treeRef = useRef(tree)
  treeRef.current = tree
  const screen = stack[stack.length - 1]

  /** Asks a computer who it is: the folders it shares now. Done for every paired one when the app starts. */
  /** `quiet` retries without showing “connecting”: a Mac still away keeps saying so instead of flickering. */
  async function connect(id: string, quiet = false) {
    if (!quiet) setReach((current) => ({ ...current, [id]: { state: 'connecting' } }))
    try {
      const info = await api.request<Info>(id, 'info', {})
      setInfos((current) => ({ ...current, [id]: info }))
      rememberInfo(id, info)
      setReach((current) => ({ ...current, [id]: { state: 'online' } }))
      setComputers(await api.computers())
    } catch (reason) {
      setReach((current) => ({ ...current, [id]: { state: 'away', code: String(reason) } }))
    }
  }

  async function lookAround(quiet = false) {
    if (!quiet) setLooking(true)
    try { setNearby(await api.nearby()) } catch { if (!quiet) setNearby([]) } finally { if (!quiet) setLooking(false) }
  }

  // On the home screen, and whenever the app comes back to the front, the phone keeps looking: a Mac that turns
  // phone viewing on later, wakes up or comes back to the Wi-Fi shows up, a paired one connects, and the documents
  // open in Mino are brought up to date, with no tap.
  const latest = useRef({ computers, reach, home: true })
  latest.current = { computers, reach, home: stack[stack.length - 1]?.kind === 'home' }
  useEffect(() => {
    const retry = () => {
      const { computers: paired, reach: now, home } = latest.current
      if (!home || document.visibilityState !== 'visible') return
      paired.filter((computer) => { const state = now[computer.id]; return state?.state === 'online' || (state?.state === 'away' && state.code === 'UNREACHABLE') }).forEach((computer) => void connect(computer.id, true))
      if (!paired.some((computer) => now[computer.id]?.state === 'online')) void lookAround(true)
    }
    const timer = window.setInterval(retry, RETRY_MS)
    const onVisible = () => { if (document.visibilityState === 'visible') retry() }
    document.addEventListener('visibilitychange', onVisible)
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', onVisible) }
  }, [api])

  useEffect(() => {
    void (async () => {
      try {
        const paired = await api.computers()
        setComputers(paired)
        paired.forEach((computer) => void connect(computer.id))
      } catch (reason) { setError(String(reason)) }
      void lookAround()
    })()
  }, [api])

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
  /** Puts another file in place of the one on screen (the next or previous one): back still goes to the tree. */
  function replace(next: Screen) {
    setError(null)
    if (next.kind === 'file') setOpened(null)
    setStack((current) => [...current.slice(0, -1), next])
  }
  const back = () => { if (stackRef.current.length > 1) window.history.back() }

  /** Pairs with a Mac by its password, then reads what it shares. */
  async function pair(address: string, password: string): Promise<boolean> {
    setPairing(true)
    setError(null)
    try {
      const computer = await api.pair(address.trim(), password)
      setComputers(await api.computers())
      setNearby((current) => current?.map((mac) => mac.id === computer.id ? { ...mac, paired: true } : mac) ?? current)
      await connect(computer.id)
      return true
    } catch (reason) { setError(String(reason)); return false } finally { setPairing(false) }
  }

  // A shared folder's tree loads a folder the first time it is opened, a page at a time.
  async function loadBranch(target: Extract<Screen, { kind: 'folder' }>, path: string, offset: number) {
    const key = keyOf(target)
    const update = (change: (branch: Branch | undefined) => Branch) => setTree((current) => {
      const base = current?.key === key ? current : { key, branches: {}, expanded: [] }
      return { ...base, branches: { ...base.branches, [path]: change(base.branches[path]) } }
    })
    update((branch) => ({ entries: offset === 0 ? [] : branch?.entries ?? [], nextOffset: branch?.nextOffset ?? null, loading: true }))
    try {
      const page = await api.request<ListPage>(target.id, 'list', { root: target.root.id, path, offset })
      update((branch) => ({ entries: offset === 0 ? page.entries : [...(branch?.entries ?? []), ...page.entries], nextOffset: page.nextOffset, loading: false }))
    } catch (reason) {
      setError(String(reason))
      update((branch) => ({ entries: branch?.entries ?? [], nextOffset: branch?.nextOffset ?? null, loading: false }))
    }
  }

  function toggle(path: string) {
    if (screen.kind !== 'folder') return
    const current = treeRef.current
    const open = current?.expanded.includes(path) ?? false
    setTree((tree) => tree && { ...tree, expanded: open ? tree.expanded.filter((other) => other !== path) : [...tree.expanded, path] })
    if (!open && !current?.branches[path]) void loadBranch(screen, path, 0)
  }

  /** A file from the computer, or its offline copy when the computer is away; either way it goes to the recent list. */
  async function loadFile(target: Extract<Screen, { kind: 'file' }>) {
    const key = keyOf(target)
    setOpened({ key, document: null, saved: null, changed: false })
    const computer = infos[target.id]?.name ?? computers.find((known) => known.id === target.id)?.name ?? ''
    const show = (document: RemoteDocument, saved: number | null) => {
      setOpened((current) => current?.key === key ? { key, document, saved, changed: false } : current)
      setRecent(rememberRecent({ id: target.id, computer, root: target.root, path: target.path, at: Date.now() }))
    }
    let answered = false
    let copyShown: RemoteDocument | null = null
    // The copy kept on the phone is shown at once, while the Mac is asked; its answer replaces it only if the file
    // changed, so the page on show is not drawn again.
    void api.offline(target.id, target.root.id, target.path).then((copy) => { if (copy && !answered) { copyShown = copy.document; show(copy.document, copy.saved) } }, () => undefined)
    try {
      const document = await api.request<RemoteDocument>(target.id, 'file', { root: target.root.id, path: target.path }, { computer, rootName: target.root.name })
      answered = true
      setReach((current) => ({ ...current, [target.id]: { state: 'online' } }))
      const shownCopy = copyShown as RemoteDocument | null
      if (shownCopy && shownCopy.revision === document.revision) setOpened((current) => current?.key === key ? { ...current, saved: null } : current)
      else show(document, null)
    } catch (reason) {
      answered = true
      if (isAway(reason)) setReach((current) => ({ ...current, [target.id]: { state: 'away', code: String(reason) } }))
      if (copyShown && isAway(reason)) return
      const copy = isAway(reason) ? await api.offline(target.id, target.root.id, target.path).catch(() => null) : null
      if (copy) show(copy.document, copy.saved)
      else setError(String(reason))
    }
  }

  async function loadOffline() {
    try { setOffline(await api.offlineList()) } catch (reason) { setError(String(reason)) }
  }

  // Each screen loads what it shows when it comes to the front, also after going back to it.
  const screenKey = keyOf(screen)
  useEffect(() => {
    if (screen.kind === 'folder' && treeRef.current?.key !== screenKey) { setTree({ key: screenKey, branches: {}, expanded: [] }); void loadBranch(screen, '', 0) }
    if (screen.kind === 'file' && opened?.key !== screenKey) void loadFile(screen)
    if (screen.kind === 'offline') void loadOffline()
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

  /** Searches the shared folder on screen; the computer does the searching. */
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
  function openCopy(entry: OfflineEntry) { push({ kind: 'file', id: entry.id, root: { id: entry.root, name: entry.rootName }, path: entry.path }) }
  function openRoot(id: string, root: Root) { push({ kind: 'folder', id, root }) }
  function openFile(path: string) { if (screen.kind === 'folder') push({ kind: 'file', id: screen.id, root: screen.root, path }) }
  /** The documents open in Mino on computer `id`, each with its folder; one whose folder is not listed is left out. */
  function openFilesOf(id: string): Sibling[] {
    const info = infos[id]
    return (info?.openFiles ?? []).flatMap((file) => { const root = info?.roots.find((candidate) => candidate.id === file.root); return root ? [{ root, path: file.path }] : [] })
  }
  function openOpened(id: string, file: Sibling) { push({ kind: 'file', id, root: file.root, path: file.path, opened: true }) }

  /** The files beside the one on screen, in the order its folder lists them, as far as the tree has loaded it. */
  /** Reached from the documents open in Mino, the others open there; else the files of its folder in the tree. */
  function siblings(): { previous: Sibling | null; next: Sibling | null } {
    const none = { previous: null, next: null }
    if (screen.kind !== 'file') return none
    let files: Sibling[]
    if (screen.opened) files = openFilesOf(screen.id)
    else {
      if (treeRef.current?.key !== placeKey(screen.id, screen.root.id, '')) return none
      const folder = parentOf(screen.path)
      files = (treeRef.current.branches[folder]?.entries ?? []).filter((entry) => !entry.directory).map((entry) => ({ root: screen.root, path: join(folder, entry.name) }))
    }
    const index = files.findIndex((file) => file.root.id === screen.root.id && file.path === screen.path)
    if (index < 0) return none
    return { previous: files[index - 1] ?? null, next: files[index + 1] ?? null }
  }
  function openSibling(file: Sibling) { if (screen.kind === 'file') replace({ ...screen, root: file.root, path: file.path }) }

  function retry() {
    setError(null)
    if (screen.kind === 'folder') void loadBranch(screen, '', 0)
    if (screen.kind === 'file') void loadFile(screen)
  }

  async function forget(id: string) {
    try {
      await api.forget(id)
      setRecent(forgetComputer(id))
      setInfos(({ [id]: _gone, ...others }) => others)
      setComputers(await api.computers())
      setNearby((current) => current?.map((mac) => mac.id === id ? { ...mac, paired: false } : mac) ?? current)
      if (stackRef.current.length > 1) window.history.go(-(stackRef.current.length - 1))
    } catch (reason) { setError(String(reason)) }
  }

  async function setAddress(id: string, address: string) {
    setError(null)
    try {
      await api.setAddress(id, address)
      setComputers(await api.computers())
      await connect(id)
    } catch (reason) { setError(String(reason)) }
  }

  /** Whether computer `id` answers now and lets this phone move its files to the Trash. */
  const canDelete = (id: string) => infos[id]?.canDelete === true && reach[id]?.state === 'online'

  /**
   * Moves a file or folder to the computer's Trash (T148), then forgets it on the phone too: its offline copies,
   * its place in the recent list and in the tree. Mino on the computer closes it if it was open.
   */
  async function trash(id: string, root: Root, path: string): Promise<boolean> {
    try { await api.request(id, 'trash', { root: root.id, path }) } catch (reason) { setError(String(reason)); return false }
    const inside = (other: string) => other === path || other.startsWith(`${path}/`)
    const copies = (await api.offlineList().catch(() => [])).filter((copy) => copy.id === id && copy.root === root.id && inside(copy.path))
    if (copies.length > 0) await api.offlineDelete(copies.map((copy) => ({ id, root: root.id, path: copy.path }))).catch(() => undefined)
    setRecent(forgetRecent(recentFiles().filter((file) => file.id === id && file.root.id === root.id && inside(file.path)).map((file) => ({ id, root: root.id, path: file.path }))))
    const parent = parentOf(path)
    setTree((current) => current?.key !== placeKey(id, root.id, '') ? current : {
      ...current,
      branches: Object.fromEntries(Object.entries(current.branches).filter(([folder]) => !inside(folder)).map(([folder, branch]) => [folder, folder === parent ? { ...branch, entries: branch.entries.filter((entry) => join(parent, entry.name) !== path) } : branch])),
      expanded: current.expanded.filter((folder) => !inside(folder)),
    })
    void connect(id, true)
    return true
  }

  async function deleteCopies(entries: OfflineEntry[]) {
    try {
      const places = entries.map(({ id, root, path }) => ({ id, root, path }))
      await api.offlineDelete(places)
      setRecent(forgetRecent(places))
      await loadOffline()
    } catch (reason) { setError(String(reason)) }
  }
  async function clearCopies() {
    try { await api.offlineClear(); setRecent(forgetRecent(null)); await loadOffline() } catch (reason) { setError(String(reason)) }
  }

  const currentTree = screen.kind === 'folder' && tree?.key === screenKey ? tree : null
  return {
    computers, reach, nearby, looking, recent, screen, depth: stack.length, infos, tree: currentTree,
    opened: screen.kind === 'file' && opened?.key === screenKey ? opened : null,
    found: screen.kind === 'folder' && found?.key === screenKey ? found : null,
    offline, error, pairing,
    back, pair, connect, canDelete, trash, lookAround, openRoot, toggle, openFile, openRecent, openCopy, openHit, search, retry, forget, setAddress, siblings, openSibling, openFilesOf, openOpened,
    deleteCopies, clearCopies,
    openOffline: () => push({ kind: 'offline' }),
    clearSearch: () => setFound(null),
    loadMore: (path: string) => { if (screen.kind === 'folder' && tree?.branches[path]?.nextOffset != null) void loadBranch(screen, path, tree.branches[path].nextOffset!) },
    dismissError: () => setError(null),
  }
}
export type Reader = ReturnType<typeof useReader>
