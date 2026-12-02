// Raw HTML in a Markdown file, as READMEs write it: `<p align="center"><a href="…"><img src="logo.svg"></a></p>`,
// `<h1 align="center">`, `<details>`, a small table, `<br>`. The editor, the preview and exports show such a
// fragment drawn when it is made only of the tags below; anything else (a script, a form, an SVG, an unknown tag)
// is refused whole, and the caller keeps its old behaviour: the editor shows the source, the preview leaves it out.
//
// This is a small single-pass reader of exactly that subset, not an HTML parser: it needs no DOM, so the analysis
// worker can use it, and it costs one scan of the fragment. Only the attributes listed in `attributesOf` are read,
// so no style, event handler or class ever reaches a page. Links are drawn but never followed in the editor, and the
// preview's sanitizer checks their addresses again. Images load only from beside the document (see `resolve`).

export type HtmlAlign = 'left' | 'center' | 'right'
export type HtmlAttributes = { align?: HtmlAlign; href?: string; title?: string; src?: string; alt?: string; width?: string; height?: string; colspan?: string; rowspan?: string; open?: true }
export type HtmlPiece =
  | { type: 'text'; value: string }
  | { type: 'element'; tag: string; attrs: HtmlAttributes; children: HtmlPiece[] }

const MAX_FRAGMENT = 20_000
const MAX_IMAGES = 64
const MAX_DEPTH = 32
/** Tags with no content; `source` and `wbr` are read and dropped (a `picture` shows its `img`). */
const VOID = new Set(['br', 'hr', 'img', 'source', 'wbr'])
/** Tags that lay out a block; inside a paragraph they are drawn as spans. */
export const BLOCK_TAGS = new Set(['p', 'div', 'center', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'details', 'summary', 'blockquote', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'hr'])
/** Tags that only mark a run of text. */
export const INLINE_TAGS = new Set(['span', 'a', 'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'del', 'ins', 'small', 'code', 'tt', 'kbd', 'mark', 'sub', 'sup', 'abbr', 'picture'])
const ROWS = new Set(['table', 'thead', 'tbody', 'tfoot', 'tr', 'ul', 'ol'])
const TAG = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:\s+[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/y
const ATTRIBUTE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
/** A fragment that is one opening or closing tag and nothing else: half of a pair, which the callers match up. */
const LONE_TAG = /^\s*<\/?([a-zA-Z][a-zA-Z0-9]*)(?:\s[^<>]*)?\/?>\s*$/
const SIZE = /^\d{1,5}(?:%|px)?$/
const SPAN = /^\d{1,3}$/
const ALIGN = /^(?:left|center|right)$/i
const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

function decode(value: string): string {
  if (!value.includes('&')) return value
  return value.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,6});/gi, (whole, body: string) => {
    if (body[0] !== '#') return NAMED[body.toLowerCase()] ?? whole
    const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : whole
  })
}

function rawAttributes(source: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const match of source.matchAll(ATTRIBUTE)) {
    const name = match[1].toLowerCase()
    if (!found.has(name)) found.set(name, decode(match[2] ?? match[3] ?? match[4] ?? ''))
  }
  return found
}

/** The attributes kept for a tag; every other attribute is dropped. */
export function attributesOf(tag: string, source: string): HtmlAttributes {
  const attrs: HtmlAttributes = {}
  if (!source.trim()) return attrs
  const found = rawAttributes(source)
  const align = found.get('align')?.trim()
  if (align && ALIGN.test(align) && (BLOCK_TAGS.has(tag) || tag === 'span')) attrs.align = align.toLowerCase() as HtmlAlign
  const title = found.get('title')
  if (title && (tag === 'a' || tag === 'abbr' || tag === 'img')) attrs.title = title
  if (tag === 'a') {
    const href = found.get('href')?.trim()
    if (href) attrs.href = href
  } else if (tag === 'img') {
    attrs.src = (found.get('src') ?? '').trim()
    attrs.alt = found.get('alt') ?? ''
    for (const size of ['width', 'height'] as const) {
      const given = found.get(size)?.trim()
      if (given && SIZE.test(given)) attrs[size] = given.replace(/px$/, '')
    }
  } else if (tag === 'td' || tag === 'th') {
    for (const span of ['colspan', 'rowspan'] as const) {
      const given = found.get(span)?.trim()
      if (given && SPAN.test(given) && given !== '1') attrs[span] = given
    }
  } else if (tag === 'details' && found.has('open')) attrs.open = true
  return attrs
}

/** Whether a tag is one the reader knows. */
export function isKnownTag(tag: string): boolean {
  return VOID.has(tag) || BLOCK_TAGS.has(tag) || INLINE_TAGS.has(tag)
}

/**
 * A fragment that is one opening or closing tag of a pair, such as `<kbd>`, `<a href="x">` or `</div>`, with the
 * attributes kept; null for anything else, a void tag such as `<br>` included.
 */
export function loneTag(value: string): { tag: string; closing: boolean; attrs: HtmlAttributes } | null {
  if (value.length > 2_000 || !LONE_TAG.test(value)) return null
  TAG.lastIndex = value.length - value.trimStart().length
  const match = TAG.exec(value)
  const tag = match?.[2].toLowerCase()
  if (!match || !tag || VOID.has(tag)) return null
  return { tag, closing: !!match[1], attrs: match[1] ? {} : attributesOf(tag, match[3]) }
}

/**
 * The pieces of a fragment made only of the known tags, comments and text, or null. A fragment of comments alone
 * gives no pieces. Half of a pair (`<kbd>`, `</div>`) is null: those are matched up by `htmlWrappers.ts` and
 * `inlineTags.ts`. Like a browser, a closing tag also closes the open tags inside it, a stray one is ignored, and
 * what is still open at the end closes there.
 */
export function parseHtmlFragment(value: string): HtmlPiece[] | null {
  if (value.length > MAX_FRAGMENT || loneTag(value)) return null
  const root: HtmlPiece[] = []
  const stack: Extract<HtmlPiece, { type: 'element' }>[] = []
  const into = () => stack.length ? stack[stack.length - 1].children : root
  let images = 0
  let at = 0
  while (at < value.length) {
    const open = value.indexOf('<', at)
    const textEnd = open < 0 ? value.length : open
    if (textEnd > at) {
      const text = value.slice(at, textEnd)
      const parent = stack[stack.length - 1]
      if (!(parent && ROWS.has(parent.tag) && !text.trim())) into().push({ type: 'text', value: decode(text) })
      at = textEnd
      continue
    }
    if (value.startsWith('<!--', at)) {
      const end = value.indexOf('-->', at + 4)
      if (end < 0) return null
      at = end + 3
      continue
    }
    TAG.lastIndex = at
    const match = TAG.exec(value)
    if (!match) return null
    at = TAG.lastIndex
    const [, closing, rawName, attributeSource] = match
    const tag = rawName.toLowerCase()
    if (!isKnownTag(tag)) return null
    if (closing) {
      if (VOID.has(tag)) continue
      const index = stack.map((element) => element.tag).lastIndexOf(tag)
      if (index >= 0) stack.length = index
      continue
    }
    if (tag === 'source' || tag === 'wbr') continue
    if (tag === 'img' && ++images > MAX_IMAGES) return null
    const element: Extract<HtmlPiece, { type: 'element' }> = { type: 'element', tag, attrs: attributesOf(tag, attributeSource), children: [] }
    into().push(element)
    if (VOID.has(tag)) continue
    if (stack.length >= MAX_DEPTH) return null
    stack.push(element)
  }
  return root
}

/** Every image address in the pieces, in order. */
export function htmlImageSources(pieces: readonly HtmlPiece[]): string[] {
  const found: string[] = []
  const walk = (list: readonly HtmlPiece[]) => {
    for (const piece of list) {
      if (piece.type !== 'element') continue
      if (piece.tag === 'img') found.push(piece.attrs.src ?? '')
      else walk(piece.children)
    }
  }
  walk(pieces)
  return found
}

/** What stands in for an image that may not be loaded or was not found: its alternative text in brackets. */
export function missingImageText(alt: string | null | undefined): string {
  return `[图片: ${alt || '未命名'}]`
}

/** A relative address of a file beside the document (`images/a.svg`, `./a.png`, `../images/a.png`, `/Users/…/a.png`), or null for anything else. */
export function localHtmlImagePath(src: string): string | null {
  if (/^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith('//') || src.startsWith('#') || /[?#]/.test(src)) return null
  return localAssetPath(src)
}

/** The most folders an image path may name; `MAX_ASSET_PARTS` in `documents.rs` is the same limit. */
const MAX_ASSET_PARTS = 32

/**
 * The decoded path of a local image: below the document's folder, after leading `../` steps, or absolute. Null
 * when it names more than `MAX_ASSET_PARTS` folders or a part of it (after the leading steps) is empty, `.` or
 * `..`, or holds a backslash, a colon or a NUL. Rust checks the path again before reading, and reads one outside
 * the document's folder only inside an open folder that holds the document.
 */
export function localAssetPath(url: string): string | null {
  const raw = url.startsWith('./') ? url.slice(2) : url
  let decoded: string
  try { decoded = decodeURIComponent(raw) } catch { return null }
  const absolute = decoded.startsWith('/')
  let rest = absolute ? decoded.slice(1) : decoded
  let ups = 0
  if (!absolute) while (rest.startsWith('../')) { rest = rest.slice(3); ups++ }
  const parts = rest.split('/')
  if (ups + parts.length > MAX_ASSET_PARTS || parts.some((part) => !part || part === '.' || part === '..' || part.includes('\\') || part.includes('\0') || part.includes(':'))) return null
  return decoded
}

const DATA_IMAGE = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=\s]+$/

/** Inline image data a page may show as it is. SVG data is left out: only files beside the document may be SVG. */
export function isInlineImageData(src: string): boolean {
  return DATA_IMAGE.test(src)
}

type HastProperties = Record<string, string | number | boolean | string[]>
type Hast = { type: 'element'; tagName: string; properties: HastProperties; children: Hast[] } | { type: 'text'; value: string }

export const RENAMED: Record<string, string> = { center: 'div', strike: 's', tt: 'code', picture: 'span' }

/**
 * The pieces as HTML syntax-tree nodes. `resolve` gives the address an image loads from, or null to show its alt text
 * instead. Inside an inline fragment every block box is a `span`; otherwise `center` becomes a centered `div`.
 */
export function htmlPiecesToHast(pieces: readonly HtmlPiece[], resolve: (src: string) => string | null, inline: boolean): Hast[] {
  return pieces.map((piece): Hast => {
    if (piece.type === 'text') return { type: 'text', value: piece.value }
    const { tag, attrs } = piece
    if (tag === 'img') {
      const src = resolve(attrs.src ?? '')
      if (src === null) return { type: 'element', tagName: 'span', properties: { className: ['mino-html-missing'] }, children: [{ type: 'text', value: missingImageText(attrs.alt) }] }
      const properties: Record<string, string> = { src, alt: attrs.alt ?? '' }
      if (attrs.title) properties.title = attrs.title
      if (attrs.width) properties.width = attrs.width
      if (attrs.height) properties.height = attrs.height
      return { type: 'element', tagName: 'img', properties, children: [] }
    }
    const properties: HastProperties = {}
    const align = tag === 'center' ? 'center' : attrs.align
    if (align) properties.align = align
    if (attrs.href) properties.href = attrs.href
    if (attrs.title) properties.title = attrs.title
    if (attrs.colspan) properties.colSpan = Number(attrs.colspan)
    if (attrs.rowspan) properties.rowSpan = Number(attrs.rowspan)
    if (attrs.open) properties.open = true
    const tagName = inline && BLOCK_TAGS.has(tag) && tag !== 'hr' ? 'span' : RENAMED[tag] ?? tag
    return { type: 'element', tagName, properties, children: htmlPiecesToHast(piece.children, resolve, inline) }
  })
}

type MdNode = { type: string; value?: string; children?: MdNode[]; data?: Record<string, unknown> }

/**
 * A remark plugin: raw HTML nodes made of the known subset become those elements, through `resolve` for images;
 * other raw HTML is left alone (and the sanitizer then leaves it out). Wrapper tags on lines of their own and pairs
 * of inline tags are matched up before, by `remarkHtmlWrappers` and `remarkInlineTags`.
 */
export function remarkHtmlFragments(resolve: (src: string) => string | null) {
  return () => (tree: MdNode) => {
    const walk = (node: MdNode, inline: boolean) => {
      if (!node.children) return
      for (let index = 0; index < node.children.length; index++) {
        const child = node.children[index]
        if (child.type === 'html' && child.value) {
          const pieces = parseHtmlFragment(child.value)
          // A fragment of comments alone leaves nothing behind.
          if (pieces?.length === 0) { node.children.splice(index--, 1); continue }
          if (pieces) {
            node.children[index] = { type: 'minoHtml', data: { hName: inline ? 'span' : 'div', hChildren: htmlPiecesToHast(pieces, resolve, inline) } }
            continue
          }
        }
        walk(child, inline || child.type === 'paragraph' || child.type === 'heading' || child.type === 'tableCell')
      }
    }
    walk(tree, false)
  }
}
