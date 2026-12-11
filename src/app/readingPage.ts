import { mermaidSourcesAsync, renderExportAsync } from '../core/markdown/analysisClient'
import { mayContainMermaid } from '../core/markdown/diagrams'
import { buildExportStyle } from '../features/export/exportStyle'
import type { FontFace } from '../features/reading/fontFaces'
import type { ResolvedImage } from '../features/export/renderHtml'
import type { DocumentScript } from '../features/reading/script'
import type { ReadingStyle } from '../features/reading/styles'
import { documentTypography, layoutScript, type ReadingSettings } from './readingSettings'

export type ReadingPageInput = {
  /** The Markdown, or the plain text of a text or source file whose body is `bodyHtml`. */
  source: string
  /** The finished body of a text or source file, from its own renderer; the source is then not parsed as Markdown. */
  bodyHtml?: string
  title: string
  /** Each image the document names, by the address written in it. */
  images: ReadonlyMap<string, ResolvedImage>
  settings: ReadingSettings
  style: ReadingStyle
  script: DocumentScript
  /** As `buildExportStyle` takes it: `html` for a saved page, whose fonts have the smaller budget; `print` for a page only shown. */
  mode: 'html' | 'print' | 'pdf'
  /** Reads a bundled font or paper layer by its built path: `read_app_asset` in the app, the phone's cache or the Mac in Mino Reader. */
  readAsset: (path: string) => Promise<Uint8Array>
  /** Leave out images that cannot be read, as a page shown for reading does; an export fails on them. */
  skipMissingImages?: boolean
  /** Called with the diagrams' sources and their font before they are drawn: the phone loads that font into its own page first. */
  beforeDiagrams?: (sources: readonly string[], fontFamily: string) => Promise<void>
  /** Return the fonts in `faces` instead of embedding them: Mino Reader adds them to its frame itself. */
  attachFonts?: boolean
}

export type ReadingPage = { html: string; paper: string; omittedHtml: number; failedDiagrams: number; fontFallback: boolean; /** With `attachFonts`, the faces to add to the page. */ faces: FontFace[] }

/**
 * A complete, self-contained page of a document in the reading settings: what HTML export, Export PDF and Print
 * hand on (T106), and what Mino Reader shows (T145). Styles, fonts, paper, images, formulas and diagrams are all
 * inside the page, which loads nothing.
 */
export async function renderReadingPage(input: ReadingPageInput): Promise<ReadingPage> {
  const { settings, style } = input
  const markdown = input.bodyHtml === undefined ? input.source : ''
  const sources = mayContainMermaid(markdown) ? await mermaidSourcesAsync(markdown) : []
  const diagramFont = sources.length ? (await import('../features/diagrams/looks')).diagramFontFamily(settings.diagramStyle, settings.diagramFont) : ''
  const look = await buildExportStyle({
    diagrams: sources.length ? { fontFamily: diagramFont, text: sources.join('\n') } : undefined,
    style, typography: documentTypography(settings, style, input.script), exportStyle: settings.exportStyle, pdfMode: settings.pdfMode, pageSize: settings.pageSize, pageMargin: settings.pageMargin,
    text: `${input.title}\n${input.source}`, mode: input.mode, readAsset: input.readAsset, attachFonts: input.attachFonts,
  })
  if (sources.length) await input.beforeDiagrams?.(sources, diagramFont)
  const diagrams = sources.length ? await (await import('../features/diagrams/mermaid')).renderDiagramsForExport(sources, look.diagramStyleId, { look: settings.diagramStyle, line: settings.diagramLine, curve: settings.diagramCurve, fill: settings.diagramFill, colors: settings.diagramColors, custom: settings.diagramCustomColors, font: settings.diagramFont }) : new Map<string, string>()
  const rendered = await renderExportAsync(markdown, input.title, new Map(input.images), diagrams, { stylesheet: look.stylesheet, fontsEmbedded: look.fontsEmbedded, captions: settings.imageCaptions, lang: layoutScript(settings, input.script) === 'latin' ? 'en' : 'zh-CN', bodyHtml: input.bodyHtml, skipMissingImages: input.skipMissingImages })
  const html = rendered.hasMath ? (await import('../features/export/katexStyles')).embedMathStyles(rendered.html) : rendered.html
  return { html, paper: look.paper, omittedHtml: rendered.omittedHtml, failedDiagrams: rendered.failedDiagrams, fontFallback: look.fontFallback, faces: look.faces }
}
