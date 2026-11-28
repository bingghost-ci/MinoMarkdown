import type { Root } from 'mdast'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'

/**
 * Options for every GFM parser in the app, the editor's included. A single `~` is text, not strikethrough: Chinese
 * writes ranges as `1~2万亿`, and two of them in a paragraph struck out everything between. `~~x~~` still strikes.
 */
export const GFM_OPTIONS = { singleTilde: false } as const

/** One parser for plain GitHub-flavored Markdown, built once: no math, no extensions of the app's own. */
export const gfmMarkdown = unified().use(remarkParse).use(remarkGfm, GFM_OPTIONS)

/** The syntax tree of GitHub-flavored Markdown, with source positions. Parses the whole text: not for the main thread on a large document. */
export function parseGfm(markdown: string): Root {
  return gfmMarkdown.parse(markdown) as Root
}
