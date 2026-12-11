import { htmlImageFilesInAsync, imageUrlsInAsync, renderCodePreviewAsync, renderTextPreviewAsync } from '../../src/core/markdown/analysisClient'
import { localAssetPath } from '../../src/core/markdown/htmlFragments'
import { delimiterOf } from '../../src/features/document/kinds'
import type { ResolvedImage } from '../../src/features/export/renderHtml'
import { dominantScript } from '../../src/features/reading/script'
import type { ReadingStyle } from '../../src/features/reading/styles'
import { renderReadingPage, type ReadingPage } from '../../src/app/readingPage'
import type { ReadingSettings } from '../../src/app/readingSettings'
import type { ReaderApi, RemoteDocument } from './api'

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
      const font = new FontFace(face.family, new Uint8Array(await api.asset(id, face.url)), { style: face.style, weight: face.weight, ...(face.unicodeRange ? { unicodeRange: face.unicodeRange } : {}) })
      document.fonts.add(await font.load())
      loadedFaces.add(face.url)
    } catch {
      // Labels are then measured in a fallback font; the diagram still fits its width.
    }
  }))
}

/** The whole page of a Markdown, text or source file in the reading settings: the desktop's export page (T145). */
export async function renderDocumentPage(api: ReaderApi, target: PageTarget, settings: ReadingSettings, style: ReadingStyle): Promise<ReadingPage> {
  const { document } = target
  const source = document.text ?? ''
  const bodyHtml = document.kind === 'text' ? await renderTextPreviewAsync(source) : document.kind === 'code' ? await renderCodePreviewAsync(source, target.name, delimiterOf(target.name)) : undefined
  return renderReadingPage({
    source, bodyHtml, title: target.name, images: document.kind === 'markdown' ? await documentImages(api, target, source) : new Map(),
    // A page that is shown and never saved: Print's font budget, so a whole Kai face (7 MB) still fits.
    settings, style, script: dominantScript(source), mode: 'print', skipMissingImages: true,
    readAsset: (path) => api.asset(target.id, path),
    beforeDiagrams: (sources, fontFamily) => loadDiagramFonts(api, target.id, sources, fontFamily),
  })
}
