import { lazy, Suspense, useMemo, useState, type CSSProperties, type ReactNode } from 'react'
import { ChevronLeft, ChevronRight, FileText, Folder, FolderOpen, History, Laptop, ListTree, QrCode, RefreshCw, Search, WifiOff, X } from 'lucide-react'
import { activeStyle } from '../../src/app/readingSettings'
import { styleVariables } from '../../src/features/reading/css'
import { isTauri } from '@tauri-apps/api/core'
import { tauriReaderApi, type ReaderApi } from './api'
import { language, messageFor, t } from './messages'
import { placeKey } from './memory'
import { nameOf, useReader, type Reader, type Screen } from './useReader'
import { readingSettingsFor, usePhoneLook } from './look'
import { Appearance } from './Appearance'
import type { Heading } from './Reading'

// The renderers (Markdown, code, PDF, diagrams) load with the first file opened.
const Reading = lazy(() => import('./Reading'))

const api: ReaderApi | null = isTauri() ? tauriReaderApi : null

/** Mino Reader (T143–T146): home with the files read lately and the paired computers, then a computer's shared folders and their files. */
export function App() {
  if (!api) return <main className="screen"><p className="hint">{t('在同一个 Wi‑Fi 里阅读电脑上的 Mino 共享的文件夹。')}</p></main>
  return <ReaderApp api={api} />
}

export function ReaderApp({ api }: { api: ReaderApi }) {
  const reader = useReader(api)
  const phoneLook = usePhoneLook()
  const { screen } = reader
  return <main className={screen.kind === 'file' ? 'screen is-reading' : 'screen'}>
    {reader.error && <div className="error" role="alert"><p>{messageFor(reader.error)}</p>
      <div className="row">{(screen.kind === 'folder' || screen.kind === 'file') && <button type="button" onClick={reader.retry}>{t('重试')}</button>}<button type="button" onClick={reader.dismissError}>×</button></div></div>}
    {screen.kind === 'home' && <Home reader={reader} />}
    {screen.kind === 'computer' && <Computer reader={reader} id={screen.id} />}
    {screen.kind === 'folder' && <FolderView key={placeKey(screen.id, screen.root.id, screen.path)} reader={reader} />}
    {screen.kind === 'file' && <FileView api={api} reader={reader} screen={screen} phoneLook={phoneLook} />}
  </main>
}

function Header({ reader, title, children }: { reader: Reader; title: string; children?: ReactNode }) {
  return <header className="bar"><button type="button" className="back" aria-label={t('返回')} onClick={reader.back}><ChevronLeft aria-hidden="true" /></button><h1>{title}</h1>{children}</header>
}

function Home({ reader }: { reader: Reader }) {
  const [manual, setManual] = useState(false)
  const [text, setText] = useState('')
  return <>
    <section className="welcome">
      <h1>Mino 阅读</h1>
      <p>{t('在同一个 Wi‑Fi 里阅读电脑上的 Mino 共享的文件夹。')}</p>
      <button type="button" className="primary" disabled={reader.pairing} onClick={() => void reader.scanAndPair()}><QrCode aria-hidden="true" />{t('扫码连接电脑')}</button>
      {reader.pairing ? <p className="hint" role="status">{t('正在等待电脑确认…请在电脑上点“允许”。')}</p> : <p className="hint">{t('在电脑上打开 Mino 的“设置 → 手机查看”，打开开关后扫描页面上的二维码。')}</p>}
      <details open={manual} onToggle={(event) => setManual((event.target as HTMLDetailsElement).open)}>
        <summary>{t('手动输入配对内容')}</summary>
        <form onSubmit={(event) => { event.preventDefault(); void reader.pairWith(text) }}>
          <textarea value={text} rows={3} spellCheck={false} autoCapitalize="off" aria-label={t('手动输入配对内容')} placeholder="mino-reader:{…}" onChange={(event) => setText(event.target.value)} />
          <button type="submit" disabled={reader.pairing || !text.trim()}>{t('配对')}</button>
        </form>
      </details>
    </section>
    {reader.recent.length > 0 && <section>
      <h2>{t('最近阅读')}</h2>
      <ul className="list">{reader.recent.map((file) => <li key={placeKey(file.id, file.root.id, file.path)}>
        <button type="button" onClick={() => reader.openRecent(file)}><History aria-hidden="true" /><span><strong>{nameOf(file.path)}</strong><small>{[file.computer, file.root.name, ...file.path.split('/').slice(0, -1)].filter(Boolean).join(' › ')}</small></span><ChevronRight aria-hidden="true" /></button>
      </li>)}</ul>
    </section>}
    {reader.computers.length > 0 && <section>
      <h2>{t('我的电脑')}</h2>
      <ul className="list">{reader.computers.map((computer) => <li key={computer.id}>
        <button type="button" disabled={reader.connecting !== null} onClick={() => void reader.openComputer(computer.id)}>
          <Laptop aria-hidden="true" /><span><strong>{computer.name}</strong><small>{reader.connecting === computer.id ? t('正在连接…') : computer.address ? `${t('上次连接：')}${computer.address}` : ''}</small></span><ChevronRight aria-hidden="true" />
        </button>
        {reader.error && reader.connecting === null && <AddressForm reader={reader} id={computer.id} />}
      </li>)}</ul>
    </section>}
  </>
}

/** Shown under a computer after a failure: an address typed by hand, tried right away. */
function AddressForm({ reader, id }: { reader: Reader; id: string }) {
  const [address, setAddress] = useState('')
  return <details className="address"><summary>{t('手动填写地址')}</summary>
    <form onSubmit={(event) => { event.preventDefault(); void reader.setAddress(id, address) }}>
      <input type="text" inputMode="decimal" value={address} placeholder="192.168.1.8:53847" aria-label={t('电脑的 IP 地址')} onChange={(event) => setAddress(event.target.value)} />
      <button type="submit" disabled={!address.trim()}>{t('保存')}</button>
    </form>
    <button type="button" className="danger" onClick={() => void reader.forget(id)}>{t('删除这台电脑')}</button>
  </details>
}

function Computer({ reader, id }: { reader: Reader; id: string }) {
  const info = reader.infos[id]
  const name = info?.name ?? reader.computers.find((computer) => computer.id === id)?.name ?? ''
  return <>
    <Header reader={reader} title={name} />
    <h2>{t('共享的文件夹')}</h2>
    {info && info.roots.length === 0 && <p className="hint">{t('这台电脑还没有共享文件夹。请在电脑的“手机查看”里添加。')}</p>}
    <ul className="list">{info?.roots.map((root) => <li key={root.id}><button type="button" onClick={() => reader.openRoot(id, root)}><FolderOpen aria-hidden="true" /><span><strong>{root.name}</strong></span><ChevronRight aria-hidden="true" /></button></li>)}</ul>
  </>
}

function FolderView({ reader }: { reader: Reader }) {
  const { screen, found } = reader
  const [query, setQuery] = useState(found?.query ?? '')
  const [searching, setSearching] = useState(found !== null)
  if (screen.kind !== 'folder') return null
  const close = () => { setSearching(false); setQuery(''); reader.clearSearch() }
  return <>
    <Header reader={reader} title={screen.path ? nameOf(screen.path) : screen.root.name}>
      <button type="button" className="tool" aria-label={t('搜索')} aria-pressed={searching} onClick={() => searching ? close() : setSearching(true)}>{searching ? <X aria-hidden="true" /> : <Search aria-hidden="true" />}</button>
    </Header>
    {searching && <form className="search" role="search" onSubmit={(event) => { event.preventDefault(); void reader.search(query) }}>
      <input type="search" value={query} autoFocus enterKeyHint="search" placeholder={`${t('在这里搜索：')}${screen.root.name}`} aria-label={t('搜索')} onChange={(event) => setQuery(event.target.value)} />
      <button type="submit" disabled={!query.trim() || (found !== null && found.results === null)}>{t('搜索')}</button>
    </form>}
    {searching && found ? <SearchResultsView reader={reader} folder={screen.path} /> : <Entries reader={reader} />}
  </>
}

/** What the computer found, within the folder on screen. */
function SearchResultsView({ reader, folder }: { reader: Reader; folder: string }) {
  const { found } = reader
  if (!found) return null
  if (!found.results) return <p className="hint" role="status">{t('搜索中…')}</p>
  const hits = folder ? found.results.hits.filter((hit) => hit.path.startsWith(`${folder}/`)) : found.results.hits
  return <>
    {hits.length === 0 && <p className="hint" role="status">{t('没有找到。')}</p>}
    <ul className="list hits">{hits.map((hit) => <li key={`${hit.path}:${hit.line}:${hit.occurrence}`}>
      <button type="button" onClick={() => reader.openHit(hit)}><FileText aria-hidden="true" /><span><strong>{hit.name}</strong><small>{hit.path} · {t('第 {n} 行').replace('{n}', String(hit.line))}</small><small className="snippet">{hit.snippet}</small></span></button>
    </li>)}</ul>
    {found.results.truncated && <p className="hint">{t('结果太多，只列出了前面的一部分。')}</p>}
  </>
}

function Entries({ reader }: { reader: Reader }) {
  const { listing } = reader
  return <>
    {listing && !listing.loading && listing.entries.length === 0 && <p className="hint">{t('空文件夹')}</p>}
    {!listing && <p className="hint" role="status">{t('读取中…')}</p>}
    <ul className="list">{listing?.entries.map((entry) => <li key={entry.name}><button type="button" onClick={() => reader.openEntry(entry)}>{entry.directory ? <Folder aria-hidden="true" /> : <FileText aria-hidden="true" />}<span><strong>{entry.name}</strong></span>{entry.directory && <ChevronRight aria-hidden="true" />}</button></li>)}</ul>
    {listing?.nextOffset != null && <button type="button" className="more" disabled={listing.loading} onClick={reader.loadMore}>{t('加载更多')}</button>}
  </>
}

/** When an offline copy was kept, in the phone's language. */
const savedAt = (seconds: number) => new Date(seconds * 1000).toLocaleString(language() === 'en' ? 'en' : 'zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })

/**
 * A file in the reading settings (T145): the computer's, with the phone's own changes from the “阿” panel. The
 * screen takes the reading style's colors, so the bar sits on the page like the desktop's chrome.
 */
function FileView({ api, reader, screen, phoneLook }: { api: ReaderApi; reader: Reader; screen: Extract<Screen, { kind: 'file' }>; phoneLook: ReturnType<typeof usePhoneLook> }) {
  const { opened } = reader
  const [headings, setHeadings] = useState<Heading[]>([])
  const [panel, setPanel] = useState<'contents' | 'look' | null>(null)
  const reading = reader.infos[screen.id]?.reading
  const settings = useMemo(() => readingSettingsFor(reading ?? {}, phoneLook.look), [reading, phoneLook.look])
  const style = activeStyle(settings, phoneLook.systemDark)
  const document = opened?.document ?? null
  const target = useMemo(() => document && { id: screen.id, root: screen.root.id, path: screen.path, name: nameOf(screen.path), document }, [document])
  return <div className="reading-screen" style={styleVariables(style) as CSSProperties}>
    <Header reader={reader} title={nameOf(screen.path)}>
      <button type="button" className="tool" aria-label={t('目录')} disabled={headings.length === 0} onClick={() => setPanel('contents')}><ListTree aria-hidden="true" /></button>
      <button type="button" className="tool look" aria-label={t('阅读设置')} onClick={() => setPanel('look')}>{t('阿')}</button>
    </Header>
    {opened?.saved != null && <div className="notice" role="status"><WifiOff aria-hidden="true" /><span>{t('离线副本，可能不是最新')}<small>{t('保存于 ')}{savedAt(opened.saved)}</small></span><button type="button" onClick={reader.retry}>{t('重新连接')}</button></div>}
    {opened?.changed && <button type="button" className="notice is-action" onClick={reader.retry}><RefreshCw aria-hidden="true" /><span>{t('文件已更新，点此刷新')}</span></button>}
    {!target ? <p className="hint reading-message" role="status">{t('读取中…')}</p>
      : <Suspense fallback={<p className="hint reading-message" role="status">{t('排版中…')}</p>}><Reading api={api} target={target} positionKey={placeKey(screen.id, screen.root.id, screen.path)} settings={settings} style={style} onHeadings={setHeadings} /></Suspense>}
    {panel === 'look' && <Appearance settings={settings} style={style} systemDark={phoneLook.systemDark} changed={Object.keys(phoneLook.look).length > 0} onChange={phoneLook.change} onClose={() => setPanel(null)} />}
    {panel === 'contents' && <div className="sheet-backdrop" onClick={(event) => { if (event.target === event.currentTarget) setPanel(null) }}>
      <nav className="sheet contents" aria-label={t('目录')}><ul>{headings.map((heading, index) => <li key={index} style={{ paddingLeft: `${(heading.level - 1) * 0.875}rem` }}>
        <button type="button" onClick={() => { setPanel(null); heading.go() }}>{heading.text}</button>
      </li>)}</ul></nav>
    </div>}
  </div>
}
