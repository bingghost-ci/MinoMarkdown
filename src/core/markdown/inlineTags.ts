import { INLINE_TAGS, loneTag, RENAMED } from './htmlFragments'

type MdNode = { type: string; value?: string; children?: MdNode[]; data?: { hName?: string; hProperties?: Record<string, string> } }

function tagOf(node: MdNode) {
  const found = node.type === 'html' && node.value ? loneTag(node.value) : null
  return found && INLINE_TAGS.has(found.tag) ? found : null
}

/**
 * Inline HTML tags that only mark a run of text (T125), such as `<kbd>Cmd</kbd>`, `<b>`, `<sub>` or
 * `<a href="…">English</a>`. Markdown keeps each tag of such a pair as a raw HTML node of its own; a pair closed in
 * the same paragraph becomes one element around the text between. Only the attributes `attributesOf` keeps are
 * carried, and the sanitizer still checks them. A tag without its partner stays raw HTML and is left out.
 */
export function remarkInlineTags() {
  return (tree: MdNode) => {
    const visit = (parent: MdNode) => {
      const children = parent.children
      if (!children) return
      // From the last opening tag back, so a pair inside another is joined first.
      for (let index = children.length - 1; index >= 0; index--) {
        const open = children[index]
        const opening = tagOf(open)
        if (!opening || opening.closing) continue
        const { tag, attrs } = opening
        const close = children.findIndex((child, at) => {
          const closing = at > index ? tagOf(child) : null
          return closing?.closing === true && closing.tag === tag
        })
        if (close < 0) continue
        const hProperties: Record<string, string> = {}
        if (attrs.href) hProperties.href = attrs.href
        if (attrs.title) hProperties.title = attrs.title
        if (attrs.align) hProperties.align = attrs.align
        const inner = children.slice(index + 1, close)
        // An anchor such as `<a name="top"></a>` marks a place and shows nothing.
        children.splice(index, close - index + 1, ...(inner.length || attrs.href ? [{ type: 'minoInlineTag', data: { hName: RENAMED[tag] ?? tag, hProperties }, children: inner }] : []))
      }
      for (const child of children) visit(child)
      parent.children = children.filter((child) => child.type !== 'paragraph' || child.children?.length)
    }
    visit(tree)
  }
}

/** A sanitizer schema that also keeps the inline tags the default one lacks. */
export function withInlineTags<T extends { tagNames?: readonly string[] | null }>(schema: T): T {
  return { ...schema, tagNames: [...(schema.tagNames ?? []), 'mark', 'u', 'small', 'abbr'] }
}
