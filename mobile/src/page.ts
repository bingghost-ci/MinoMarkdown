import { htmlImageFilesInAsync, imageUrlsInAsync, renderCodePreviewAsync, renderTextPreviewAsync } from '../../src/core/markdown/analysisClient'
import { localAssetPath } from '../../src/core/markdown/htmlFragments'
import { delimiterOf } from '../../src/features/document/kinds'
import type { ResolvedImage } from '../../src/features/export/renderHtml'
import type { FontFace as FontFaceEntry } from '../../src/features/reading/fontFaces'
import { dominantScript } from '../../src/features/reading/script'
import type { ReadingStyle } from '../../src/features/reading/styles'
import { renderReadingPage, type ReadingPage } from '../../src/app/readingPage'
import type { ReadingSettings } from '../../src/app/readingSettings'
import type { ReaderApi, RemoteDocument } from './api'
import { frameFace, readingFrame } from './frame'

/** What a reading page is built from (T145): which Mac, shared folder and file, and what `file` gave for it. */
export type PageTarget = { id: string; root: string; path: string; name: string; document: RemoteDocument }

/** The type of an image by its first bytes: the Mac sends bytes only, and a page embeds them by type. */
export function sniffImage(bytes: Uint8Array): string | null {
  const starts = (...prefix: number[]) => prefix.every((byte, index) => bytes[index] === byte)
  if (starts(0x89, 0x50, 0x4e, 0x47)) return 'image/png'
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg'
  if (starts(0x47, 0x49, 0x46, 0x38)) return 'image/gif'
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp'
  const head = new TextDecoder().decode(bytes.subarray(0, 512)).trimStart()
  return /^(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!doctype svg[^>]*>\s*)?<svg[\s>]/i.test(head) ? 'image/svg+xml' : null
}

/**
 * How to ask for an image `path` shows, given its decoded address: against the document's folder, or from the top
 * of the shared folder when it starts with `/`, as the desktop reads it from the top of the open folder. The Mac
 * applies the protocol's path rules; null for an address that is not a file (a URL, `data:`).
 */
export function imageRequest(path: string, decoded: string): { document: string; reference: string } | null {
  if (!decoded || /^[a-z][a-z0-9+.-]*:/i.test(decoded)) return null
  return decoded.startsWith('/') ? { document: '', reference: decoded.slice(1) } : { document: path, reference: decoded }
}

/** The images a Markdown document shows, by the address written in it, as far as the Mac could give them. */
async function documentImages(api: ReaderApi, target: PageTarget, markdown: string): Promise<Map<string, ResolvedImage>> {
  const wanted: [string, string][] = [
    ...(await imageUrlsInAsync(markdown)).flatMap((url) => { const decoded = localAssetPath(url); return decoded === null ? [] : [[url, decoded] as [string, string]] }),
    ...(await htmlImageFilesInAsync(markdown)).map((file) => [file.url, file.relative] as [string, string]),
  ]
  const images = new Map<string, ResolvedImage>()
  await Promise.all(wanted.map(async ([url, decoded]) => {
    const request = imageRequest(target.path, decoded)
    if (!request || images.has(url)) return
    try {
      const bytes = await api.image(target.id, target.root, request.document, request.reference, target.path)
      const mime = sniffImage(bytes)
      if (mime) images.set(url, { bytes, mime })
    } catch {
      // A missing or refused image is left out of the page, as `skipMissingImages` asks.
    }
  }))
  return images
}

/**
 * The fonts' bytes, read once (from the app, its cache or the Mac) and kept while the app runs: a whole Chinese face
 * is 15 MB, and pages are drawn again with every document and every change of style.
 */
const fontBytes = new Map<string, Promise<ArrayBuffer>>()
function fontOf(api: ReaderApi, id: string, url: string): Promise<ArrayBuffer> {
  let bytes = fontBytes.get(url)
  if (!bytes) {
    bytes = api.asset(id, url).then((read) => read.buffer.slice(read.byteOffset, read.byteOffset + read.byteLength) as ArrayBuffer)
    bytes.catch(() => fontBytes.delete(url))
    fontBytes.set(url, bytes)
  }
  return bytes
}

/**
 * Fonts this phone's WebView cannot use, by file, kept across starts: Chrome refuses a face that decodes past its
 * size limit (the whole Chill Kai, 15 MB of WOFF2), so the page is drawn in the fallback at once instead of reading,
 * decoding and failing on it for every page.
 */
const BROKEN_FONTS = 'mino-reader-broken-fonts'
function brokenFonts(): Set<string> {
  try { return new Set(JSON.parse(window.localStorage.getItem(BROKEN_FONTS) ?? '[]') as string[]) } catch { return new Set() }
}
function markBroken(url: string) {
  const broken = brokenFonts()
  broken.add(url)
  try { window.localStorage.setItem(BROKEN_FONTS, JSON.stringify([...broken])) } catch { /* tried again next start */ }
}
/** The faces of a page this phone can draw. */
const usable = (faces: readonly FontFaceEntry[]) => { const broken = brokenFonts(); return faces.filter((face) => !broken.has(face.url)) }

/**
 * Adds a page's fonts to the reading frame from the bytes kept in memory, each face once while the frame lives;
 * settles when they are ready or have failed (the page then draws in a fallback font). The page's CSP does not apply
 * to a face given as bytes.
 */
export async function attachFonts(api: ReaderApi, id: string, frame: Document, faces: readonly FontFaceEntry[]): Promise<void> {
  const Face = frame.defaultView?.FontFace
  if (!Face) return
  await Promise.all(usable(faces).map((face) => frameFace(JSON.stringify([face.family, face.url, face.style, face.weight, face.unicodeRange, face.sizeAdjust]), async () => {
    const bytes = await fontOf(api, id, face.url)
    try {
      const font = new Face(face.family, bytes, { style: face.style, weight: face.weight, ...(face.unicodeRange ? { unicodeRange: face.unicodeRange } : {}), ...(face.sizeAdjust ? { sizeAdjust: face.sizeAdjust } : {}) })
      frame.fonts.add(font)
      await font.load()
    } catch (reason) {
      // Read but refused: this WebView cannot draw it, now or later.
      markBroken(face.url)
      fontBytes.delete(face.url)
      throw reason
    }
  })))
}

/** Pages drawn lately, by document, revision and look: opening one again, or one fetched ahead, shows at once. */
const pages = new Map<string, ReadingPage>()
const KEPT_PAGES = 16
export function pageKey(target: PageTarget, settings: ReadingSettings, style: ReadingStyle): string {
  return JSON.stringify([target.id, target.root, target.path, target.document.revision, style.id, settings])
}
export function keptPage(key: string): ReadingPage | undefined {
  const page = pages.get(key)
  if (page) { pages.delete(key); pages.set(key, page) }
  return page
}

const loadedFaces = new Set<string>()
/**
 * Mermaid measures labels in this page before the diagram goes into the document's frame, so the diagrams' font
 * must be here too. Their faces are loaded from bytes (`FontFace`), which the page's CSP allows.
 */
async function loadDiagramFonts(api: ReaderApi, id: string, sources: readonly string[], fontFamily: string): Promise<void> {
  const [{ bundledFaces, facesForText }, { familiesIn }] = await Promise.all([import('../../src/features/reading/fontFaces'), import('../../src/features/reading/fonts')])
  await Promise.all(facesForText(sources.join('\n'), familiesIn(fontFamily), bundledFaces, false).map(async (face) => {
    if (loadedFaces.has(face.url)) return
    try {
      const font = new FontFace(face.family, await fontOf(api, id, face.url), { style: face.style, weight: face.weight, ...(face.unicodeRange ? { unicodeRange: face.unicodeRange } : {}) })
      document.fonts.add(await font.load())
      loadedFaces.add(face.url)
    } catch {
      // Labels are then measured in a fallback font; the diagram still fits its width.
    }
  }))
}

/** The whole page of a Markdown, text or source file in the reading settings: the desktop's export page (T145). */
export async function renderDocumentPage(api: ReaderApi, target: PageTarget, settings: ReadingSettings, style: ReadingStyle): Promise<ReadingPage> {
  const key = pageKey(target, settings, style)
  const kept = keptPage(key)
  if (kept) return kept
  const { document } = target
  const source = document.text ?? ''
  const bodyHtml = document.kind === 'text' ? await renderTextPreviewAsync(source) : document.kind === 'code' ? await renderCodePreviewAsync(source, target.name, delimiterOf(target.name)) : undefined
  const page = await renderReadingPage({
    source, bodyHtml, title: target.name, images: document.kind === 'markdown' ? await documentImages(api, target, source) : new Map(),
    // A page that is shown and never saved: Print's font budget, so a whole Kai face (7 MB) still fits.
    settings, style, script: dominantScript(source), mode: 'print', skipMissingImages: true,
    readAsset: (path) => api.asset(target.id, path),
    beforeDiagrams: (sources, fontFamily) => loadDiagramFonts(api, target.id, sources, fontFamily),
    attachFonts: true,
  })
  pages.set(key, page)
  while (pages.size > KEPT_PAGES) pages.delete(pages.keys().next().value!)
  // The fonts are read now, while the page is handed on, so the frame finds them ready.
  for (const face of usable(page.faces)) void fontOf(api, target.id, face.url).catch(() => undefined)
  return page
}

/**
 * Fetches a document's images ahead, so the phone keeps them with its copy; with a look, its page is also laid out
 * and kept in memory and its fonts are put in the reading frame, so opening it shows it at once.
 */
export async function fetchAhead(api: ReaderApi, target: PageTarget, look: { settings: ReadingSettings; style: ReadingStyle } | null): Promise<void> {
  if (look) {
    const page = await renderDocumentPage(api, target, look.settings, look.style)
    const frame = readingFrame().contentDocument
    if (frame) await attachFonts(api, target.id, frame, page.faces)
  } else if (target.document.kind === 'markdown') await documentImages(api, target, target.document.text ?? '')
}
