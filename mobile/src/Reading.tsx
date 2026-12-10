import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import PdfView, { type PdfBridge, type PdfHandle } from '../../src/features/pdf/PdfView'
import { styleVariables } from '../../src/features/reading/css'
import type { ReadingStyle } from '../../src/features/reading/styles'
import type { ReadingSettings } from '../../src/app/readingSettings'
import type { ReaderApi } from './api'
import { messageFor, t } from './messages'
import { renderDocumentPage, type PageTarget } from './page'
import { readingPosition, savePosition } from './memory'

/** A heading of the page or an entry of a PDF's outline, for the contents list. */
export type Heading = { level: number; text: string; go: () => void }

/** `positionKey` names the file for the place the reader left it (T146). */
type Props = { api: ReaderApi; target: PageTarget; positionKey: string; settings: ReadingSettings; style: ReadingStyle; onHeadings: (headings: Heading[]) => void }
/** How long the page must be still before where the reader is gets written down. */
const POSITION_SAVE_MS = 600

/** The reading view of a file (T145), loaded with its renderers when the first file is opened. */
export default function Reading(props: Props) {
  return props.target.document.kind === 'pdf' ? <PdfReading {...props} /> : <PageReading {...props} />
}

/**
 * Markdown, text and source files as the desktop's exported page, in a frame of their own: the page carries its CSP
 * (nothing may load), the frame runs no script of its own, and this page only reads its headings and follows its
 * links within it.
 */
function PageReading({ api, target, positionKey, settings, style, onHeadings }: Props) {
  const [html, setHtml] = useState<string | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  // Where the reader is, as a fraction of the page: kept when the page is drawn again in another style or size, and
  // remembered for the next time the file is opened.
  const position = useRef(0)
  const positionOf = useRef<string | null>(null)
  if (positionOf.current !== positionKey) {
    positionOf.current = positionKey
    const stored = readingPosition(positionKey)
    position.current = typeof stored === 'number' ? stored : 0
  }
  const saveTimer = useRef(0)
  useEffect(() => () => window.clearTimeout(saveTimer.current), [])

  useEffect(() => {
    let current = true
    setFailed(null)
    renderDocumentPage(api, target, settings, style).then((page) => {
      if (!current) return
      const scroller = frame.current?.contentDocument?.scrollingElement
      if (scroller && scroller.scrollHeight > 0) position.current = scroller.scrollTop / scroller.scrollHeight
      setHtml(page.html)
    }, (reason: unknown) => { if (current) setFailed(reason instanceof Error ? reason.message : String(reason)) })
    return () => { current = false }
  }, [api, target, settings, style])

  function loaded() {
    const document = frame.current?.contentDocument
    if (!document) return
    // On a phone the page is the screen: a short document's page still reaches the bottom.
    const fill = document.createElement('style')
    fill.textContent = '.mino-page{box-sizing:border-box;min-height:100vh}'
    document.head.append(fill)
    const scroller = document.scrollingElement
    if (scroller) scroller.scrollTop = position.current * scroller.scrollHeight
    document.defaultView?.addEventListener('scroll', () => {
      if (!scroller || scroller.scrollHeight <= 0) return
      position.current = Math.min(1, scroller.scrollTop / scroller.scrollHeight)
      window.clearTimeout(saveTimer.current)
      saveTimer.current = window.setTimeout(() => savePosition(positionKey, Math.round(position.current * 10000) / 10000), POSITION_SAVE_MS)
    }, { passive: true })
    onHeadings(Array.from(document.querySelectorAll<HTMLElement>('.mino-doc :is(h1, h2, h3, h4)')).flatMap((element) => {
      const text = element.textContent?.trim() ?? ''
      return text ? [{ level: Number(element.tagName[1]), text, go: () => element.scrollIntoView() }] : []
    }))
    // A link to a place in the page goes there; any other link stays where it is: the phone opens nothing outside.
    document.addEventListener('click', (event) => {
      const link = (event.target as Element | null)?.closest?.('a')
      if (!link) return
      event.preventDefault()
      const href = link.getAttribute('href') ?? ''
      if (!href.startsWith('#')) return
      let id = href.slice(1)
      try { id = decodeURIComponent(id) } catch { /* the address as written */ }
      ;(document.getElementById(id) ?? document.getElementById(`user-content-${id}`))?.scrollIntoView()
    })
  }

  if (failed) return <p className="hint reading-message" role="alert">{messageFor(failed)}</p>
  return <>
    {html === null && <p className="hint reading-message" role="status">{t('排版中…')}</p>}
    {html !== null && <iframe ref={frame} className="reading-frame" title={target.name} sandbox="allow-same-origin" srcDoc={html} onLoad={loaded} />}
  </>
}

/** A PDF in the desktop's PDF view; its bytes come from the Mac a range at a time, its outline is the contents. */
function PdfReading({ api, target, positionKey, style, onHeadings }: Props) {
  const handle = useRef<PdfHandle | null>(null)
  const bridge = useMemo<PdfBridge>(() => ({
    source: {
      size: target.document.size,
      read: (offset, length) => api.range(target.id, target.root, target.path, target.document.revision, offset, length),
      readAsset: (path) => api.asset(null, path),
    },
    loadPosition: async () => { const stored = readingPosition(positionKey); return typeof stored === 'object' ? stored : null },
    savePosition: (position) => savePosition(positionKey, position),
    register: (next) => { handle.current = next },
    onOutline: (items) => onHeadings(items.map((item) => ({ level: item.level, text: item.text, go: () => handle.current?.goToPage(item.target) }))),
    onPages: () => undefined,
    openLink: () => undefined,
    onStatus: () => undefined,
  }), [api, target, positionKey])
  return <div className="pdf-host" style={styleVariables(style) as CSSProperties}><PdfView bridge={bridge} name={target.name} dark={style.dark} t={t} /></div>
}
