import { BLOCK_TAGS, isKnownTag, loneTag, missingImageText, parseHtmlFragment, RENAMED, type HtmlPiece } from '../../core/markdown/htmlFragments'
import { htmlWrapper } from '../../core/markdown/htmlWrappers'
import { htmlImageSource } from './assetUrl'

// Raw HTML stays raw text in the document; the editor only draws a picture of it (see core/markdown/htmlFragments.ts).

export { htmlImageSource }

function append(pieces: readonly HtmlPiece[], assetKey: string, out: HTMLElement): void {
  for (const piece of pieces) {
    if (piece.type === 'text') { out.append(piece.value); continue }
    const { tag, attrs } = piece
    if (tag === 'img') {
      const src = htmlImageSource(attrs.src ?? '', assetKey)
      if (src === null) {
        const missing = document.createElement('span')
        missing.className = 'mino-html-missing'
        missing.textContent = missingImageText(attrs.alt)
        out.append(missing)
        continue
      }
      const image = document.createElement('img')
      image.src = src
      image.alt = attrs.alt ?? ''
      image.draggable = false
      image.decoding = 'async'
      image.loading = 'lazy'
      if (attrs.title) image.title = attrs.title
      if (attrs.width) image.style.width = /%$/.test(attrs.width) ? attrs.width : `${attrs.width}px`
      if (attrs.height) image.style.height = /%$/.test(attrs.height) ? attrs.height : `${attrs.height}px`
      out.append(image)
      continue
    }
    // A link is drawn as one but never followed here: the editor has no navigation for raw HTML.
    const element = document.createElement(tag === 'a' ? 'span' : RENAMED[tag] ?? tag)
    if (tag === 'a') {
      element.className = 'mino-html-a'
      if (attrs.href) element.title = attrs.href
    } else if (attrs.title) element.title = attrs.title
    const align = tag === 'center' ? 'center' : attrs.align
    if (align) element.style.textAlign = align
    if (attrs.colspan) element.setAttribute('colspan', attrs.colspan)
    if (attrs.rowspan) element.setAttribute('rowspan', attrs.rowspan)
    if (attrs.open) element.setAttribute('open', '')
    append(piece.children, assetKey, element)
    out.append(element)
  }
}

/**
 * Whether a raw HTML fragment is only markup with nothing to draw: half of a pair of known tags (`<kbd>`, `</div>`,
 * a `<div align="center">` line) or comments. The editor folds it away while reading and shows it small while writing.
 */
export function isHtmlTag(value: string): boolean {
  const wrapper = htmlWrapper(value)
  if (wrapper) return !(wrapper.open && wrapper.summary)
  const lone = loneTag(value)
  if (lone) return isKnownTag(lone.tag)
  return parseHtmlFragment(value)?.length === 0
}

/**
 * The editor's view of a raw HTML node. The node keeps its source untouched, so saving writes it back byte for
 * byte; what is drawn is built from the pieces only. Anything outside the known subset shows its source, as
 * Milkdown's own rendering does.
 */
export function htmlNodeView(value: string, assetKey: string): { dom: HTMLElement; ignoreMutation?: () => boolean } {
  const dom = document.createElement('span')
  dom.dataset.type = 'html'
  dom.dataset.value = value
  if (isHtmlTag(value)) {
    dom.className = 'mino-html-tag'
    dom.textContent = value
    return { dom }
  }
  const wrapper = htmlWrapper(value)
  const pieces = wrapper?.open && wrapper.summary ? wrapper.summary : parseHtmlFragment(value)
  if (!pieces) { dom.textContent = value; return { dom } }
  dom.contentEditable = 'false'
  dom.className = wrapper ? 'mino-html mino-html-summary' : pieces.some((piece) => piece.type === 'element' && BLOCK_TAGS.has(piece.tag)) ? 'mino-html is-block' : 'mino-html'
  dom.title = value
  append(pieces, assetKey, dom)
  return { dom, ignoreMutation: () => true }
}
