// A single `~` is text in Mino (`GFM_OPTIONS` in core/markdown/gfm.ts): only `~~x~~` strikes. These keep the editor
// to that rule both ways, so a range such as `1~2万亿` is neither struck while typing nor escaped on save.

/** The part of Milkdown's strikethrough input rule that also strikes `~x~`; a test checks the rule still has it. */
export const MILKDOWN_STRIKE_MARKER = '(~{1,2})'
/** The rule for `~~x~~` only. It has no lookbehind, which the WebKit of macOS 12 cannot parse. */
export const STRICT_STRIKE_RULE = /(~~)([^~](?:.*?[^~])?)\1$/

/**
 * Escapes the tildes of serialized text that could open or close strikethrough. With single-tilde strikethrough off
 * only a run of exactly two does (a run of three or more never does), so a lone `~` and `~~~` are written as typed.
 * A run at the text's edge also escapes its outer tilde when `before` or `after` ends or starts with one, which would
 * lengthen a neighboring `~~` or join it into a pair.
 * Expects text whose other escapes are done; an escape pair (`\x`) is passed over whole.
 */
export function guardTildes(text: string, before: string, after: string): string {
  if (!text.includes('~')) return text
  let result = ''
  let index = 0
  while (index < text.length) {
    const char = text[index]
    if (char === '\\') { result += text.slice(index, index + 2); index += 2; continue }
    if (char !== '~') { result += char; index++; continue }
    let end = index
    while (text[end] === '~') end++
    const length = end - index
    const first = index === 0 && before.endsWith('~')
    const last = end === text.length && after.startsWith('~')
    // The tildes left bare between the escaped ones; a pair of them is escaped at its start.
    const bare = length - (first ? 1 : 0) - (last && length > (first ? 1 : 0) ? 1 : 0)
    for (let position = index; position < end; position++) {
      const escape = (position === index && (first || bare === 2)) || (position === end - 1 && last) || (first && bare === 2 && position === index + 1)
      result += escape ? '\\~' : '~'
    }
    index = end
  }
  return result
}
