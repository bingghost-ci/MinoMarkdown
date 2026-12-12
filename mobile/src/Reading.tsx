import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import PdfView, { type PdfBridge, type PdfHandle } from '../../src/features/pdf/PdfView'
import { styleVariables } from '../../src/features/reading/css'
import type { ReadingStyle } from '../../src/features/reading/styles'
import type { ReadingSettings } from '../../src/app/readingSettings'
import type { ReaderApi } from './api'
import { messageFor, t } from './messages'
import { attachFonts, renderDocumentPage, type PageTarget } from './page'
import type { ReadingPage } from '../../src/app/readingPage'
import { putPage, showFrame } from './frame'
import { readingPosition, savePosition } from './memory'
import { BAR_BOTTOM } from './speech'

/** A heading of the page or an entry of a PDF's outline, for the contents list; `passed` says the reader is past it. */
export type Heading = { level: number; text: string; go: () => void; passed?: () => boolean }
/** How far down the page the reader is (0 to 1), and which way they last scrolled. */
export type Progress = { fraction: number; direction: 'up' | 'down' | null }
/** A page put in the reading frame, ready to read: a new object each time, though the frame's document stays the same. */
export type ShownPage = { document: Document }

/** `positionKey` names the file for the place the reader left it (T146). */
type Props = {
  api: ReaderApi; target: PageTarget; positionKey: string; settings: ReadingSettings; style: ReadingStyle
  onHeadings: (headings: Heading[]) => void; onProgress?: (progress: Progress) => void; onTap?: () => void
  /** The viewer opened or closed: the bars stay out of its way. */
  onZoom?: (open: boolean) => void
  /** A page is in the frame with its fonts (null when none is): reading aloud reads it (T149). */
  onPage?: (page: ShownPage | null) => void
}
/** How long the page must be still before where the reader is gets written down. */
const POSITION_SAVE_MS = 600
/** Scrolling less than this does not count as going up or down: a finger at rest still moves a little. */
const SCROLL_SLACK = 12
/** How long after the page loads its own movement is not taken for the reader's. */
const SETTLE_MS = 1000
/** The longest a page waits for its fonts before it is shown in a fallback. */
const FONT_WAIT_MS = 2500

/**
 * Added to the page in its frame (T148): room above and below the text for the bars that slide over it, and the
 * viewer a diagram, image, formula or table opens in, where it can be pinched and moved.
 */
const PHONE_CSS = `.mino-page{box-sizing:border-box;min-height:100vh;padding-top:calc(28px + 3.5rem);padding-bottom:calc(48px + 4rem)}
.mino-zoom{position:fixed;inset:0;z-index:2147483647;overflow:hidden;background:var(--surface,#fff);touch-action:none;-webkit-user-select:none;user-select:none}
.mino-zoom-stage{position:absolute;left:0;top:0;transform-origin:0 0;padding:16px;box-sizing:border-box;width:max-content;max-width:none}
.mino-zoom-stage>*{margin:0!important;max-width:none!important}
.mino-zoom-stage svg{max-width:none!important;height:auto}
.mino-zoom-close{position:fixed;top:12px;right:12px;width:44px;height:44px;border:0;border-radius:22px;background:rgb(0 0 0/.55);color:#fff;font:400 26px/44px system-ui;text-align:center}
.mino-zoom-hint{position:fixed;left:0;right:0;bottom:16px;margin:0;color:rgb(128 128 128);font:13px system-ui;text-align:center;pointer-events:none}`

/** What a tap opens in the viewer: a diagram, an image, a displayed formula or a table. */
const ZOOMABLE = '.mermaid-diagram, img, .katex-display, table'

/** The reading view of a file (T145), loaded with its renderers when the first file is opened. */
export default function Reading(props: Props) {
  return props.target.document.kind === 'pdf' ? <PdfReading {...props} /> : <PageReading {...props} />
}

/**
 * Markdown, text and source files as the desktop's exported page, in a frame of their own: the page carries its CSP
 * (nothing may load), the frame runs no script of its own, and this page only reads its headings and follows its
 * links within it.
 */
function PageReading({ api, target, positionKey, settings, style, onHeadings, onProgress, onTap, onZoom, onPage }: Props) {
  // The page is hidden until its fonts are in, so it is not seen in a fallback font and then moving.
  const [shown, setShown] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  // The listeners of the page on show, dropped when another takes its place.
  const listening = useRef<AbortController | null>(null)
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
  const zoomed = useRef<(() => void) | null>(null)
  useEffect(() => () => window.clearTimeout(saveTimer.current), [])
  // The shared frame is over this screen while it is open (blank until a page is in), and hidden after.
  useEffect(() => {
    showFrame({ hidden: false, visible: false })
    return () => { listening.current?.abort(); showFrame({ hidden: true, visible: false }); onPage?.(null) }
  }, [])
  // The back gesture closes the viewer first: opening it added an entry to the page's history.
  useEffect(() => {
    const onPop = () => { const close = zoomed.current; zoomed.current = null; if (close) { close(); onZoom?.(false) } }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  useEffect(() => {
    let current = true
    setFailed(null)
    renderDocumentPage(api, target, settings, style).then((page) => {
      if (current) show(page)
    }, (reason: unknown) => { if (current) setFailed(reason instanceof Error ? reason.message : String(reason)) })
    return () => { current = false }
  }, [api, target, settings, style])

  /** Puts the page in the frame, and shows it once its fonts are in. */
  function show(page: ReadingPage) {
    listening.current?.abort()
    const controller = new AbortController()
    listening.current = controller
    setShown(false)
    showFrame({ hidden: false, visible: false, background: page.paper })
    const document = putPage(page.html, target.name)
    // On a phone the page is the screen: a short document's page still reaches the bottom, under the bars.
    const phone = document.createElement('style')
    phone.textContent = PHONE_CSS
    document.head.append(phone)
    void Promise.race([attachFonts(api, target.id, document, page.faces), new Promise((done) => window.setTimeout(done, FONT_WAIT_MS))]).then(() => {
      if (controller.signal.aborted) return
      ready(document, controller.signal)
      showFrame({ hidden: false, visible: true })
      onPage?.({ document })
      setShown(true)
    })
  }

  /** The page with its fonts: back to where the reader was, and listened to until another page takes its place. */
  function ready(document: Document, signal: AbortSignal) {
    const scroller = document.scrollingElement
    if (!scroller) return
    scroller.scrollTop = position.current * scroller.scrollHeight
    const fraction = () => { const room = scroller.scrollHeight - scroller.clientHeight; return room > 0 ? Math.min(1, Math.max(0, scroller.scrollTop / room)) : 1 }
    let last = scroller.scrollTop
    // The page still settles for a moment (fonts, the place restored): what it moves then is not the reader scrolling.
    const settled = Date.now() + SETTLE_MS
    onProgress?.({ fraction: fraction(), direction: null })
    document.defaultView?.addEventListener('scroll', () => {
      if (scroller.scrollHeight <= 0) return
      position.current = Math.min(1, scroller.scrollTop / scroller.scrollHeight)
      const moved = scroller.scrollTop - last
      if (Math.abs(moved) >= SCROLL_SLACK) { onProgress?.({ fraction: fraction(), direction: Date.now() < settled ? null : moved > 0 ? 'down' : 'up' }); last = scroller.scrollTop }
      window.clearTimeout(saveTimer.current)
      saveTimer.current = window.setTimeout(() => savePosition(positionKey, Math.round(position.current * 10000) / 10000), POSITION_SAVE_MS)
    }, { passive: true, signal })
    const goTo = (element: Element) => { scroller.scrollTop += element.getBoundingClientRect().top - BAR_BOTTOM }
    onHeadings(Array.from(document.querySelectorAll<HTMLElement>('.mino-doc :is(h1, h2, h3, h4)')).flatMap((element) => {
      const text = element.textContent?.trim() ?? ''
      return text ? [{ level: Number(element.tagName[1]), text, go: () => goTo(element), passed: () => element.getBoundingClientRect().top <= BAR_BOTTOM + 8 }] : []
    }))
    document.addEventListener('click', (event) => {
      const element = event.target instanceof document.defaultView!.Element ? event.target : null
      // A link to a place in the page goes there; any other link stays where it is: the phone opens nothing outside.
      const link = element?.closest('a')
      if (link) {
        event.preventDefault()
        const href = link.getAttribute('href') ?? ''
        if (!href.startsWith('#')) return
        let id = href.slice(1)
        try { id = decodeURIComponent(id) } catch { /* the address as written */ }
        const place = document.getElementById(id) ?? document.getElementById(`user-content-${id}`)
        if (place) goTo(place)
        return
      }
      if (element?.closest('.mino-zoom')) return
      const zoomable = element?.closest<HTMLElement>(ZOOMABLE)
      // A table opens only when it is wider than the page; a narrow one is read where it is.
      if (zoomable && (zoomable.tagName !== 'TABLE' || zoomable.scrollWidth > (zoomable.parentElement?.clientWidth ?? 0) + 4)) { openViewer(document, zoomable); return }
      // A tap on the text (not the end of a selection) shows or hides the bars.
      if (!document.getSelection()?.toString()) onTap?.()
    }, { signal })
  }

  /** Shows a copy of `element` over the page, inside the frame, to pinch and move; the back gesture closes it. */
  function openViewer(document: Document, element: HTMLElement) {
    const view = document.defaultView
    if (!view || zoomed.current) return
    const overlay = document.createElement('div')
    overlay.className = 'mino-zoom'
    const stage = document.createElement('div')
    stage.className = 'mino-zoom-stage mino-doc'
    stage.append(element.cloneNode(true))
    const close = document.createElement('button')
    close.className = 'mino-zoom-close'
    close.type = 'button'
    close.textContent = '×'
    close.setAttribute('aria-label', t('关闭'))
    const hint = document.createElement('p')
    hint.className = 'mino-zoom-hint'
    hint.textContent = t('双指缩放，拖动查看；双击放大或还原')
    overlay.append(stage, close, hint)
    document.body.append(overlay)
    // Fitted to the screen at first, then moved and scaled by the fingers.
    const fit = () => {
      const width = stage.offsetWidth || 1
      const height = stage.offsetHeight || 1
      const scale = Math.min(view.innerWidth / width, view.innerHeight / height, 2)
      return { scale, x: (view.innerWidth - width * scale) / 2, y: (view.innerHeight - height * scale) / 2 }
    }
    let place = fit()
    const draw = () => { stage.style.transform = `translate(${place.x}px, ${place.y}px) scale(${place.scale})` }
    draw()
    const pointers = new Map<number, { x: number; y: number }>()
    let lastTap = 0
    const spread = () => { const [a, b] = [...pointers.values()]; return { distance: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } }
    overlay.addEventListener('pointerdown', (event) => {
      if (event.target === close) return
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
      if (pointers.size !== 1) return
      const now = Date.now()
      if (now - lastTap < 300) {
        const fitted = fit()
        place = place.scale > fitted.scale * 1.05 ? fitted : { scale: place.scale * 2, x: event.clientX - (event.clientX - place.x) * 2, y: event.clientY - (event.clientY - place.y) * 2 }
        draw()
      }
      lastTap = now
    })
    overlay.addEventListener('pointermove', (event) => {
      const before = pointers.get(event.pointerId)
      if (!before) return
      if (pointers.size === 1) {
        place = { ...place, x: place.x + event.clientX - before.x, y: place.y + event.clientY - before.y }
        pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
      } else {
        const was = spread()
        pointers.set(event.pointerId, { x: event.clientX, y: event.clientY })
        const now = spread()
        const factor = Math.min(8 / place.scale, Math.max(0.2 / place.scale, now.distance / Math.max(1, was.distance)))
        place = { scale: place.scale * factor, x: now.x - (was.x - place.x) * factor, y: now.y - (was.y - place.y) * factor }
      }
      draw()
    })
    const lift = (event: PointerEvent) => { pointers.delete(event.pointerId) }
    overlay.addEventListener('pointerup', lift)
    overlay.addEventListener('pointercancel', lift)
    zoomed.current = () => overlay.remove()
    onZoom?.(true)
    window.history.pushState({ depth: window.history.state?.depth ?? 0, zoom: true }, '')
    close.addEventListener('click', () => window.history.back())
  }

  if (failed) return <p className="hint reading-message" role="alert">{messageFor(failed)}</p>
  return <>
    {!shown && <p className="hint reading-message" role="status">{t('排版中…')}</p>}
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
