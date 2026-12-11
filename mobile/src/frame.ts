/**
 * The one frame every document is read in (T148). It is made once and never moved or reloaded: a new page replaces
 * the content of the same document, so the fonts added to it (a whole Chinese face is 15 MB to decode) are decoded
 * once while the app runs, not once per page. It sits over the reading screen, under its bars and sheets, and is
 * hidden while no document is read.
 *
 * The frame is sandboxed with no scripts; this page writes into it, as it may because the sandbox keeps its origin.
 * Each page brings its own CSP in its head, so it loads nothing.
 */
let frame: HTMLIFrameElement | null = null
/** The faces added to the frame's document, by key, as they load: each is added and decoded once. */
let faces = new Map<string, Promise<void>>()

function made(): HTMLIFrameElement {
  if (frame?.isConnected && frame.contentDocument) return frame
  frame = document.createElement('iframe')
  frame.className = 'reading-frame'
  frame.setAttribute('sandbox', 'allow-same-origin')
  frame.style.display = 'none'
  document.body.append(frame)
  // A standards-mode document to put pages in: an empty frame's own document has no doctype.
  const page = frame.contentDocument!
  page.open()
  page.write('<!doctype html><html><head></head><body></body></html>')
  page.close()
  faces = new Map()
  return frame
}

/** The frame, made if need be. */
export function readingFrame(): HTMLIFrameElement { return made() }

/** Puts a whole page (`<!doctype html><html>…`) in the frame in place of the one there, and returns its document. */
export function putPage(html: string, title: string): Document {
  const target = made()
  target.title = title
  const page = target.contentDocument!
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  page.replaceChild(page.importNode(parsed.documentElement, true), page.documentElement)
  return page
}

/** Shows or hides the frame: `hidden` while no document is read, `visible` false while a page waits for its fonts. */
export function showFrame(state: { hidden: boolean; visible: boolean; background?: string }) {
  const target = made()
  target.style.display = state.hidden ? 'none' : ''
  target.style.visibility = state.visible ? '' : 'hidden'
  if (state.background !== undefined) target.style.background = state.background
}

/**
 * A face in the frame, by a key naming its file and how it is registered: added by `add` the first time, and the
 * same loading awaited after that. One that failed is tried again with the next page.
 */
export function frameFace(key: string, add: () => Promise<void>): Promise<void> {
  let loading = faces.get(key)
  if (!loading) {
    loading = add().catch(() => { faces.delete(key) })
    faces.set(key, loading)
  }
  return loading
}
