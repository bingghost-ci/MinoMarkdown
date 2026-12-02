import { attributesOf, htmlPiecesToHast, loneTag, parseHtmlFragment, type HtmlAlign, type HtmlPiece } from './htmlFragments'

// A README often wraps Markdown in a box written on lines of its own:
//
//   <div align="center">                <details>
//                                       <summary>更多</summary>
//   ![logo](logo.svg)
//   [English](README.en.md)             隐藏的说明
//
//   </div>                              </details>
//
// Each tag is a raw HTML fragment of its own, so the editor showed it as source and the preview dropped it. A
// fragment that is exactly one opening or closing `div`, `p` or `center` tag, or a `details` opening with its
// `summary`, is a wrapper: the editor folds its line away and the preview and exports put the blocks between the
// pair in that box. The source is untouched.

export type { HtmlAlign }
const WRAPPER_TAGS = new Set(['div', 'p', 'center', 'details'])
export type HtmlWrapper =
  | { open: true; tag: string; align?: HtmlAlign; summary?: HtmlPiece[]; expanded?: true }
  | { open: false; tag: string }

const DETAILS = /^\s*<details(\s[^<>]*)?>\s*<summary(?:\s[^<>]*)?>([\s\S]*?)<\/summary>\s*$/i

/** The wrapper a raw HTML fragment is, or null when it is anything else. */
export function htmlWrapper(value: string): HtmlWrapper | null {
  if (value.length > 2_000) return null
  const details = DETAILS.exec(value)
  if (details) {
    const summary = parseHtmlFragment(details[2])
    return summary ? { open: true, tag: 'details', summary, ...(attributesOf('details', details[1] ?? '').open ? { expanded: true } : {}) } : null
  }
  const found = loneTag(value)
  if (!found || !WRAPPER_TAGS.has(found.tag)) return null
  const { tag, attrs } = found
  if (found.closing) return { open: false, tag }
  const align = tag === 'center' ? 'center' : attrs.align
  return { open: true, tag, ...(align ? { align } : {}), ...(attrs.open ? { expanded: true } : {}) }
}

/** Where a block sits among wrappers: the alignment of the innermost box that sets one, and whether it is folded in a `details`. */
export type WrapperContext = { align?: HtmlAlign; inDetails: boolean }

/**
 * The context of each item in a row of sibling blocks, where `wrappers[i]` is what item `i` is as a wrapper (or
 * null). As in HTML, a closing tag closes the boxes opened inside it, a stray one is ignored, and a box still open
 * reaches to the end of the row. A wrapper's own context is the one around it.
 */
export function wrapperContexts(wrappers: readonly (HtmlWrapper | null)[]): WrapperContext[] {
  const stack: { tag: string; context: WrapperContext }[] = []
  const current = (): WrapperContext => stack[stack.length - 1]?.context ?? { inDetails: false }
  return wrappers.map((wrapper) => {
    const around = current()
    if (wrapper?.open) {
      const align = wrapper.align ?? around.align
      stack.push({ tag: wrapper.tag, context: { ...(align ? { align } : {}), inDetails: around.inDetails || wrapper.tag === 'details' } })
    } else if (wrapper) {
      const index = stack.map((entry) => entry.tag).lastIndexOf(wrapper.tag)
      if (index >= 0) stack.length = index
    }
    return around
  })
}

type MdNode = { type: string; value?: string; children?: MdNode[]; data?: Record<string, unknown> }

function box(wrapper: Extract<HtmlWrapper, { open: true }>): MdNode {
  if (wrapper.tag !== 'details') return { type: 'minoHtmlBox', data: { hName: 'div', hProperties: wrapper.align ? { align: wrapper.align } : {} }, children: [] }
  const summary: MdNode = { type: 'minoHtmlSummary', data: { hName: 'summary', hChildren: htmlPiecesToHast(wrapper.summary ?? [], () => null, true) } }
  return { type: 'minoHtmlBox', data: { hName: 'details', hProperties: wrapper.expanded ? { open: true } : {} }, children: [summary] }
}

/** A remark plugin: wrapper fragments among the blocks of the document, a quote or a list item become the boxes they open. */
export function remarkHtmlWrappers() {
  return (tree: MdNode) => {
    const visit = (parent: MdNode) => {
      const children = parent.children
      if (!children) return
      if ((parent.type === 'root' || parent.type === 'blockquote' || parent.type === 'listItem') && children.some((child) => child.type === 'html')) {
        const out: MdNode[] = []
        const stack: { tag: string; node: MdNode }[] = []
        for (const child of children) {
          const wrapper = child.type === 'html' && child.value ? htmlWrapper(child.value) : null
          const into = stack.length ? stack[stack.length - 1].node.children! : out
          if (!wrapper) { into.push(child); continue }
          if (wrapper.open) {
            const node = box(wrapper)
            into.push(node)
            stack.push({ tag: wrapper.tag, node })
            continue
          }
          const index = stack.map((entry) => entry.tag).lastIndexOf(wrapper.tag)
          if (index >= 0) stack.length = index
        }
        parent.children = out
      }
      for (const child of parent.children ?? []) visit(child)
    }
    visit(tree)
  }
}
