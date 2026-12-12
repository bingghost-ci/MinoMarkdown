import { lazy, Suspense, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { ChevronDown, ChevronLeft, ChevronRight, FileText, Folder, FolderOpen, ListTree, RefreshCw, Search, Trash, X } from 'lucide-react'
import { activeStyle } from '../../src/app/readingSettings'
import { styleVariables } from '../../src/features/reading/css'
import { isTauri } from '@tauri-apps/api/core'
import { tauriReaderApi, type ReaderApi } from './api'
import { messageFor, t } from './messages'
import { placeKey } from './memory'
import { join, nameOf, useReader, type Reader, type Screen } from './useReader'
import { readingSettingsFor, usePhoneLook } from './look'
import { Appearance } from './Appearance'
import { Home } from './Home'
import { OfflineView } from './Offline'
import { usePrefetch } from './prefetch'
import type { Heading, Progress, ShownPage } from './Reading'
import { ListenButton, ListeningBar, ListeningSheet, SleepSheet, useListening } from './Listening'
import { BAR_BOTTOM, tauriSpeechApi } from './speech'

// The renderers (Markdown, code, PDF, diagrams) load with the first file opened.
const Reading = lazy(() => import('./Reading'))

const api: ReaderApi | null = isTauri() ? tauriReaderApi : null

/** Mino Reader (T143–T148): home with the computers and the files read lately, a shared folder's tree, a file, and the documents kept on the phone. */
export function App() {
  if (!api) return <main className="screen"><p className="hint">{t('在同一个 Wi‑Fi 里阅读电脑上的 Mino 共享的文件夹。')}</p></main>
  return <ReaderApp api={api} />
}

/** `syncAfterMs`: when the copy of whole folders starts (`prefetch.ts`); tests that do not want it pass `Infinity`. */
export function ReaderApp({ api, syncAfterMs }: { api: ReaderApi; syncAfterMs?: number }) {
  const reader = useReader(api)
  const phoneLook = usePhoneLook()
  const syncing = usePrefetch(api, reader, phoneLook, syncAfterMs)
  const { screen } = reader
  return <main className={screen.kind === 'file' ? 'screen is-reading' : 'screen'}>
    {reader.error && <div className="error" role="alert"><p>{messageFor(reader.error)}</p>
      <div className="row">{(screen.kind === 'folder' || screen.kind === 'file') && <button type="button" onClick={reader.retry}>{t('重试')}</button>}<button type="button" onClick={reader.dismissError}>×</button></div></div>}
    {screen.kind === 'home' && <Home reader={reader} syncing={syncing} />}
    {screen.kind === 'folder' && <FolderView key={placeKey(screen.id, screen.root.id, '')} reader={reader} />}
    {screen.kind === 'file' && <FileView api={api} reader={reader} screen={screen} phoneLook={phoneLook} />}
    {screen.kind === 'offline' && <OfflineView reader={reader} />}
  </main>
}

function Header({ reader, title, children }: { reader: Reader; title: string; children?: ReactNode }) {
  return <header className="bar"><button type="button" className="back" aria-label={t('返回')} onClick={reader.back}><ChevronLeft aria-hidden="true" /></button><h1>{title}</h1>{children}</header>
}

function FolderView({ reader }: { reader: Reader }) {
  const { screen, found } = reader
  const [query, setQuery] = useState(found?.query ?? '')
  const [searching, setSearching] = useState(found !== null)
  if (screen.kind !== 'folder') return null
  const close = () => { setSearching(false); setQuery(''); reader.clearSearch() }
  return <>
    <Header reader={reader} title={screen.root.name}>
      <button type="button" className="tool" aria-label={t('搜索')} aria-pressed={searching} onClick={() => searching ? close() : setSearching(true)}>{searching ? <X aria-hidden="true" /> : <Search aria-hidden="true" />}</button>
    </Header>
    {searching && <form className="search" role="search" onSubmit={(event) => { event.preventDefault(); void reader.search(query) }}>
      <input type="search" value={query} autoFocus enterKeyHint="search" placeholder={`${t('在这里搜索：')}${screen.root.name}`} aria-label={t('搜索')} onChange={(event) => setQuery(event.target.value)} />
      <button type="submit" disabled={!query.trim() || (found !== null && found.results === null)}>{t('搜索')}</button>
    </form>}
    {searching && found ? <SearchResultsView reader={reader} /> : <TreeView reader={reader} />}
  </>
}

/** What the computer found in the shared folder. */
function SearchResultsView({ reader }: { reader: Reader }) {
  const { found } = reader
  if (!found) return null
  if (!found.results) return <p className="hint" role="status">{t('搜索中…')}</p>
  const { hits } = found.results
  return <>
    {hits.length === 0 && <p className="hint" role="status">{t('没有找到。')}</p>}
    <ul className="list hits">{hits.map((hit) => <li key={`${hit.path}:${hit.line}:${hit.occurrence}`}>
      <button type="button" onClick={() => reader.openHit(hit)}><FileText aria-hidden="true" /><span><strong>{hit.name}</strong><small>{hit.path} · {t('第 {n} 行').replace('{n}', String(hit.line))}</small><small className="snippet">{hit.snippet}</small></span></button>
    </li>)}</ul>
    {found.results.truncated && <p className="hint">{t('结果太多，只列出了前面的一部分。')}</p>}
  </>
}

/**
 * The whole of a shared folder as a tree (T148), as the desktop's sidebar shows it: a folder opens in place, a
 * file opens for reading, and coming back finds the tree as it was left.
 */
function TreeView({ reader }: { reader: Reader }) {
  const { tree, screen } = reader
  // A long press on a file or folder offers to delete it on the computer, when the computer allows it (T148).
  const [asking, setAsking] = useState<{ path: string; directory: boolean } | null>(null)
  const top = tree?.branches['']
  if (screen.kind !== 'folder') return null
  if (!top || (top.loading && top.entries.length === 0)) return <p className="hint" role="status">{t('读取中…')}</p>
  if (top.entries.length === 0 && top.nextOffset == null) return <p className="hint">{t('空文件夹')}</p>
  const deletable = reader.canDelete(screen.id)
  return <>
    <ul className="tree" role="tree">{branchItems(reader, '', 0, deletable ? (path, directory) => setAsking({ path, directory }) : null)}</ul>
    {deletable && <p className="hint tree-hint">{t('长按文件或文件夹，可以在电脑上删除。')}</p>}
    {asking && <TrashSheet name={nameOf(asking.path)} directory={asking.directory} onCancel={() => setAsking(null)} onConfirm={() => void reader.trash(screen.id, screen.root, asking.path).then(() => setAsking(null))} />}
  </>
}

/** Asks before a file or folder goes to the computer's Trash. */
function TrashSheet({ name, directory, onCancel, onConfirm }: { name: string; directory: boolean; onCancel: () => void; onConfirm: () => void }) {
  return <div className="sheet-backdrop" onClick={(event) => { if (event.target === event.currentTarget) onCancel() }}>
    <section className="sheet confirm" role="alertdialog" aria-label={t('在电脑上删除')}>
      <p>{(directory ? t('把文件夹“{name}”和其中的全部文件移到电脑的废纸篓？') : t('把“{name}”移到电脑的废纸篓？')).replace('{name}', name)}</p>
      <p className="hint">{t('电脑上和手机上的都会删除，可以在电脑的废纸篓里找回。')}</p>
      <div className="row"><button type="button" onClick={onCancel}>{t('取消')}</button><button type="button" className="danger-fill" onClick={onConfirm}>{t('删除')}</button></div>
    </section>
  </div>
}

type AskTrash = ((path: string, directory: boolean) => void) | null

function branchItems(reader: Reader, path: string, depth: number, askTrash: AskTrash): ReactNode {
  const branch = reader.tree?.branches[path]
  if (!branch) return null
  const indent = { '--depth': depth } as CSSProperties
  return <>
    {branch.entries.map((entry) => {
      const child = join(path, entry.name)
      // Android's WebView sends `contextmenu` for a long press.
      const onContextMenu = askTrash ? (event: { preventDefault: () => void }) => { event.preventDefault(); askTrash(child, entry.directory) } : undefined
      if (!entry.directory) return <li key={entry.name} role="treeitem" style={indent}><button type="button" onClick={() => reader.openFile(child)} onContextMenu={onContextMenu}><span className="twisty" /><FileText aria-hidden="true" /><span className="name">{entry.name}</span></button></li>
      const open = reader.tree?.expanded.includes(child) ?? false
      const loading = open && reader.tree?.branches[child]?.loading && !reader.tree.branches[child].entries.length
      return <li key={entry.name} role="treeitem" aria-expanded={open} style={indent}>
        <button type="button" onClick={() => reader.toggle(child)} onContextMenu={onContextMenu}><span className="twisty">{open ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}</span>{open ? <FolderOpen aria-hidden="true" /> : <Folder aria-hidden="true" />}<span className="name">{entry.name}</span></button>
        {open && <ul role="group">{loading ? <li className="tree-note" style={{ '--depth': depth + 1 } as CSSProperties}>{t('读取中…')}</li>
          : reader.tree?.branches[child]?.entries.length === 0 ? <li className="tree-note" style={{ '--depth': depth + 1 } as CSSProperties}>{t('空文件夹')}</li>
          : branchItems(reader, child, depth + 1, askTrash)}</ul>}
      </li>
    })}
    {branch.nextOffset != null && <li className="tree-note" style={indent}><button type="button" className="more" disabled={branch.loading} onClick={() => reader.loadMore(path)}>{t('加载更多')}</button></li>}
  </>
}

/**
 * A file in the reading settings (T145, T148): the computer's, with the phone's own changes from the “阿” panel.
 * The page takes the whole screen; the bars slide away once the reader scrolls and come back only with a tap, at the
 * top or at the end (scrolling back up leaves them away: they would cover the lines being read), and the bottom one carries the progress and the files before and after this one.
 */
function FileView({ api, reader, screen, phoneLook }: { api: ReaderApi; reader: Reader; screen: Extract<Screen, { kind: 'file' }>; phoneLook: ReturnType<typeof usePhoneLook> }) {
  const { opened } = reader
  const [headings, setHeadings] = useState<Heading[]>([])
  const [panel, setPanel] = useState<'contents' | 'look' | 'listening' | 'sleep' | null>(null)
  const [shownPage, setShownPage] = useState<ShownPage | null>(null)
  const [chrome, setChrome] = useState(true)
  const [zooming, setZooming] = useState(false)
  const [progress, setProgress] = useState<Progress | null>(null)
  const [trashing, setTrashing] = useState(false)
  const reading = reader.infos[screen.id]?.reading
  const settings = useMemo(() => readingSettingsFor(reading ?? {}, phoneLook.look), [reading, phoneLook.look])
  const style = activeStyle(settings, phoneLook.systemDark)
  const document = opened?.document ?? null
  const target = useMemo(() => document && { id: screen.id, root: screen.root.id, path: screen.path, name: nameOf(screen.path), document }, [document])
  const { previous, next } = reader.siblings()
  const pdf = document?.kind === 'pdf'
  const listening = useListening(tauriSpeechApi, shownPage, nameOf(screen.path), placeKey(screen.id, screen.root.id, screen.path), BAR_BOTTOM)
  // Source files are not read aloud: code makes no sense spoken.
  const speakable = tauriSpeechApi !== null && !pdf && document?.kind !== 'code'
  useEffect(() => { setChrome(true); setProgress(null) }, [screen.path])
  // A sheet adds an entry to the page's history at the same depth, so the back gesture closes it before the file.
  const sheetOpen = panel !== null
  useEffect(() => {
    if (!sheetOpen) return
    window.history.pushState({ depth: window.history.state?.depth ?? 0, sheet: true }, '')
    const onPop = () => setPanel(null)
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [sheetOpen])
  const closePanel = () => window.history.back()
  const onProgress = (value: Progress) => {
    setProgress(value)
    if (value.direction !== null && value.fraction > 0.02 && value.fraction < 0.98) setChrome(false)
    if (value.fraction >= 0.98 || (value.direction === 'up' && value.fraction <= 0)) setChrome(true)
  }
  const shown = !zooming && (chrome || panel !== null || pdf)
  return <div className={`reading-screen${shown ? '' : ' is-immersed'}${zooming ? ' is-zooming' : ''}${pdf ? ' is-pdf' : ''}${listening.active ? ' is-listening' : ''}`} style={styleVariables(style) as CSSProperties}>
    <div className="reading-top">
      <Header reader={reader} title={nameOf(screen.path)}>
        {speakable && <ListenButton listening={listening} disabled={shownPage === null} />}
        <button type="button" className="tool" aria-label={t('目录')} disabled={headings.length === 0} onClick={() => setPanel('contents')}><ListTree aria-hidden="true" /></button>
        <button type="button" className="tool look" aria-label={t('阅读设置')} onClick={() => setPanel('look')}>{t('阿')}</button>
        {reader.canDelete(screen.id) && <button type="button" className="tool" aria-label={t('在电脑上删除')} onClick={() => setTrashing(true)}><Trash aria-hidden="true" /></button>}
      </Header>
      {opened?.changed && <button type="button" className="notice is-action" onClick={reader.retry}><RefreshCw aria-hidden="true" /><span>{t('文件已更新，点此刷新')}</span></button>}
    </div>
    {!target ? <p className="hint reading-message" role="status">{t('读取中…')}</p>
      : <Suspense fallback={<p className="hint reading-message" role="status">{t('排版中…')}</p>}><Reading api={api} target={target} positionKey={placeKey(screen.id, screen.root.id, screen.path)} settings={settings} style={style} onHeadings={setHeadings} onProgress={onProgress} onTap={() => setChrome((current) => !current)} onZoom={setZooming} onPage={setShownPage} /></Suspense>}
    {!pdf && <footer className="reading-foot">
      <button type="button" className="sibling" disabled={!previous} onClick={() => previous && reader.openSibling(previous)}><ChevronLeft aria-hidden="true" /><span>{previous ? nameOf(previous.path) : ''}</span></button>
      <span className="percent" aria-label={t('阅读进度')}>{progress ? `${Math.round(progress.fraction * 100)}%` : ''}</span>
      <button type="button" className="sibling is-next" disabled={!next} onClick={() => next && reader.openSibling(next)}><span>{next ? nameOf(next.path) : ''}</span><ChevronRight aria-hidden="true" /></button>
    </footer>}
    {!pdf && progress && <div className="progress-line" style={{ '--progress': progress.fraction } as CSSProperties} aria-hidden="true" />}
    {panel === 'look' && <Appearance settings={settings} style={style} systemDark={phoneLook.systemDark} changed={Object.keys(phoneLook.look).length > 0} onChange={phoneLook.change} onClose={closePanel} />}
    {speakable && !zooming && <ListeningBar listening={listening} onSettings={() => setPanel('listening')} onSleep={() => setPanel('sleep')} />}
    {panel === 'listening' && <ListeningSheet listening={listening} onClose={closePanel} />}
    {panel === 'sleep' && <SleepSheet listening={listening} onClose={closePanel} />}
    {panel === 'contents' && <Contents headings={headings} onClose={closePanel} />}
    {trashing && <TrashSheet name={nameOf(screen.path)} directory={false} onCancel={() => setTrashing(false)} onConfirm={() => void reader.trash(screen.id, screen.root, screen.path).then((done) => { setTrashing(false); if (done) reader.back() })} />}
  </div>
}

/** The headings of the page, the one being read marked and brought into view. */
function Contents({ headings, onClose }: { headings: Heading[]; onClose: () => void }) {
  // At the top of the page the reader is in the first section.
  const current = useMemo(() => Math.max(0, headings.reduce((found, heading, index) => heading.passed?.() ? index : found, -1)), [headings])
  const list = useRef<HTMLUListElement>(null)
  useEffect(() => { list.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'center' }) }, [])
  return <div className="sheet-backdrop" onClick={(event) => { if (event.target === event.currentTarget) onClose() }}>
    <nav className="sheet contents" aria-label={t('目录')}><ul ref={list}>{headings.map((heading, index) => <li key={index} style={{ paddingLeft: `${(heading.level - 1) * 0.875}rem` }}>
      <button type="button" aria-current={index === current} onClick={() => { onClose(); heading.go() }}>{heading.text}</button>
    </li>)}</ul></nav>
  </div>
}
