import { Plugin, PluginKey, type Transaction } from '@milkdown/kit/prose/state'
import type { Node as ProseNode } from '@milkdown/kit/prose/model'
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view'
import { INLINE_TAGS, loneTag, RENAMED } from '../../core/markdown/htmlFragments'
import { htmlWrapper, wrapperContexts, type HtmlWrapper } from '../../core/markdown/htmlWrappers'
import { isHtmlTag } from './htmlFragments'

/** A decoration to make: a whole block gets `className`; a run of text is wrapped in `nodeName`. */
export type FoundHtml = { from: number; to: number; className?: string; nodeName?: string }

const CONTAINERS = new Set(['blockquote', 'bullet_list', 'ordered_list', 'list_item'])
const htmlValue = (node: ProseNode) => node.type.name === 'html' ? String(node.attrs.value ?? '') : null

/** The wrapper a block is: a paragraph holding nothing but one wrapper fragment, such as `<div align="center">`. */
function blockWrapper(node: ProseNode): HtmlWrapper | null {
  if (node.type.name !== 'paragraph' || node.childCount !== 1) return null
  const value = htmlValue(node.firstChild!)
  return value === null ? null : htmlWrapper(value)
}

/** A paragraph of markup alone (`<a name="top"></a>`, a comment): nothing in it is drawn. */
function isTagLine(node: ProseNode): boolean {
  if (node.type.name !== 'paragraph' || node.childCount === 0) return false
  let only = true
  node.forEach((child) => { const value = htmlValue(child); if (value === null || !isHtmlTag(value)) only = false })
  return only
}

/** Pairs of inline tags in a text block, such as `<kbd>`…`</kbd>`: the text between is wrapped as the tag would. */
function inlinePairs(node: ProseNode, start: number, items: FoundHtml[]): void {
  const open: { tag: string; end: number }[] = []
  node.forEach((child, offset) => {
    const value = htmlValue(child)
    const found = value === null ? null : loneTag(value)
    if (!found || !INLINE_TAGS.has(found.tag)) return
    const at = start + offset
    if (!found.closing) { open.push({ tag: found.tag, end: at + child.nodeSize }); return }
    const index = open.map((entry) => entry.tag).lastIndexOf(found.tag)
    if (index < 0) return
    const { tag, end } = open[index]
    open.length = index
    if (at > end) items.push(tag === 'a' ? { from: end, to: at, nodeName: 'span', className: 'mino-html-a' } : { from: end, to: at, nodeName: RENAMED[tag] ?? tag })
  })
}

/**
 * Raw HTML layout in the editor (see core/markdown/htmlWrappers.ts and inlineTags.ts), drawn with decorations only:
 * a line of markup alone is folded away in reading mode and shown small while writing, the blocks between a wrapper
 * pair take its alignment (and a mark when folded in a `details`), and text between a pair of inline tags is drawn
 * as that tag. The blocks of the document, quotes and list items are looked at, and the text blocks that hold HTML.
 */
export function findHtmlLayout(doc: ProseNode): FoundHtml[] {
  const items: FoundHtml[] = []
  const scan = (parent: ProseNode, start: number) => {
    const blocks: { node: ProseNode; pos: number }[] = []
    parent.forEach((node, offset) => blocks.push({ node, pos: start + offset }))
    const wrappers = blocks.map(({ node }) => blockWrapper(node))
    const contexts = wrappers.some(Boolean) ? wrapperContexts(wrappers) : []
    blocks.forEach(({ node, pos }, index) => {
      const to = pos + node.nodeSize
      const wrapper = wrappers[index]
      const context = contexts[index]
      const classes = [
        wrapper?.open && wrapper.summary ? 'mino-html-summary-line' : wrapper || isTagLine(node) ? 'mino-html-tag-line' : '',
        context?.align && !wrapper ? `mino-align-${context.align}` : '',
        context?.inDetails ? 'mino-in-details' : '',
      ].filter(Boolean)
      if (classes.length) items.push({ from: pos, to, className: classes.join(' ') })
      if (node.isTextblock) inlinePairs(node, pos + 1, items)
      else if (CONTAINERS.has(node.type.name)) scan(node, pos + 1)
      else if (!node.isAtom) node.descendants((child, offset) => { if (child.isTextblock) { inlinePairs(child, pos + 2 + offset, items); return false } return true })
    })
  }
  scan(doc, 0)
  return items
}

function decorations(doc: ProseNode): DecorationSet {
  const found = findHtmlLayout(doc)
  if (!found.length) return DecorationSet.empty
  return DecorationSet.create(doc, found.map(({ from, to, className, nodeName }) => nodeName
    ? Decoration.inline(from, to, { nodeName, ...(className ? { class: className } : {}) })
    : Decoration.node(from, to, { class: className! })))
}

function hasHtml(doc: { descendants: ProseNode['descendants'] }): boolean {
  let found = false
  doc.descendants((node) => { if (node.type.name === 'html') found = true; return !found })
  return found
}

/** Whether a transaction put raw HTML into the document. */
function addsHtml(tr: Transaction): boolean {
  return tr.steps.some((step) => {
    const slice = (step as { slice?: { content: ProseNode['content'] } }).slice
    return !!slice && hasHtml(slice.content)
  })
}

type State = { decorations: DecorationSet; html: boolean }
const key = new PluginKey<State>('mino-html-layout')

/** A document without raw HTML pays one scan when it opens and a check of what each edit inserts. */
export const htmlLayoutPlugin = new Plugin<State>({
  key,
  state: {
    init: (_, state) => hasHtml(state.doc) ? { decorations: decorations(state.doc), html: true } : { decorations: DecorationSet.empty, html: false },
    apply: (tr, previous) => {
      if (!tr.docChanged) return previous
      if (previous.html || addsHtml(tr)) return { decorations: decorations(tr.doc), html: hasHtml(tr.doc) }
      return previous
    },
  },
  props: { decorations: (state) => key.getState(state)?.decorations },
})
