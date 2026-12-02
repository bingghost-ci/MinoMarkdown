// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { htmlImageSource, htmlNodeView, isHtmlTag } from '../src/features/editor/htmlFragments'
import { prepareMarkdown, composeVisualMarkdown } from '../src/core/markdown/codec'

const key = 'a'.repeat(32)

describe('raw HTML in the editor', () => {
  it('draws a centered image beside the document through the asset scheme', () => {
    const { dom } = htmlNodeView('<p align="center"><img src="images/modules.svg" alt="Jarvis 代码分层" width="860"></p>', key)
    expect(dom.className).toBe('mino-html is-block')
    expect(dom.contentEditable).toBe('false')
    expect((dom.querySelector('p') as HTMLElement).style.textAlign).toBe('center')
    const image = dom.querySelector('img')!
    expect(image.getAttribute('src')).toBe(`mino-asset://localhost/${key}/images/modules.svg`)
    expect(image.alt).toBe('Jarvis 代码分层')
    expect(image.style.width).toBe('860px')
  })

  it('handles a bare image, <center>, line breaks and several images', () => {
    expect(htmlNodeView('<img src="./a.png">', key).dom.querySelector('img')?.getAttribute('src')).toBe(`mino-asset://localhost/${key}/a.png`)
    const many = htmlNodeView('<center><img src="a.png"><br><img src="b%20c.png" width="50%"></center>', key).dom
    expect(many.querySelectorAll('img')).toHaveLength(2)
    expect((many.querySelectorAll('img')[1] as HTMLElement).style.width).toBe('50%')
  })

  it('draws README layout: linked badges, headings, tables, pictures and text marks', () => {
    const badges = htmlNodeView('<p align="center">\n<a href="LICENSE"><img src="https://img.shields.io/x" alt="license"></a>\n<a href="https://x.dev"><b>站点</b></a></p>', key).dom
    // A link is drawn, never followed: no anchor element and no address but in the tooltip.
    expect(badges.querySelector('a')).toBeNull()
    expect(badges.querySelector('.mino-html-a')?.getAttribute('title')).toBe('LICENSE')
    expect(badges.textContent).toContain('[图片: license]')
    expect(badges.querySelector('b')?.textContent).toBe('站点')
    expect((htmlNodeView('<h1 align="center">Java2Java</h1>', key).dom.querySelector('h1') as HTMLElement).style.textAlign).toBe('center')
    const table = htmlNodeView('<table>\n<tr><td colspan="2">一</td></tr>\n</table>', key).dom
    expect(table.querySelector('td')?.getAttribute('colspan')).toBe('2')
    expect(htmlNodeView('<picture><source srcset="https://x/d.png"><img src="l.png"></picture>', key).dom.innerHTML).not.toContain('source')
    expect(htmlNodeView('<hr>', key).dom.querySelector('hr')).not.toBeNull()
    expect(htmlNodeView('<br>', key).dom.querySelector('br')).not.toBeNull()
  })

  it('shows half of a pair and comments as markup, and the source of anything unknown', () => {
    for (const value of ['<kbd>', '</kbd>', '<div align="center">', '</div>', '<a name="top">', '<!-- 注释 -->', '</details>']) {
      expect(isHtmlTag(value), value).toBe(true)
      expect(htmlNodeView(value, key).dom.className, value).toBe('mino-html-tag')
    }
    for (const value of ['<img src="a.png" onerror="alert(1)"><script>alert(1)</script>', '<svg onload="x()"></svg>', '<iframe src="x"></iframe>', '<form><input></form>', '<style>p{}</style>', '<foo>']) {
      const { dom } = htmlNodeView(value, key)
      expect(dom.className, value).toBe('')
      expect(dom.textContent, value).toBe(value)
    }
    const summary = htmlNodeView('<details>\n<summary>展开 <b>更多</b></summary>', key).dom
    expect(summary.className).toBe('mino-html mino-html-summary')
    expect(summary.textContent).toBe('展开 更多')
  })

  it('never copies event handlers, styles or other attributes', () => {
    const { dom } = htmlNodeView('<p align="center" style="background:url(https://x)" onclick="x()" class="x"><img src="a.png" onerror="x()" style="filter:url(https://x)" width="10;color:red"><a href="javascript:x()" target="_top">x</a></p>', key)
    expect(dom.innerHTML).not.toMatch(/onerror|onclick|https:|color:red|class="x"|target|href/)
    // The address of a link is only its tooltip.
    expect(dom.querySelector('.mino-html-a')?.getAttribute('title')).toBe('javascript:x()')
  })

  it('loads nothing remote: such images show their alt text', () => {
    for (const src of ['https://example.com/a.png', '//example.com/a.png', 'file:///a.png', 'javascript:alert(1)', 'a/../../outside.png', 'data:image/svg+xml;base64,PHN2Zz4=']) {
      expect(htmlImageSource(src, key), src).toBeNull()
    }
    const { dom } = htmlNodeView('<img src="https://example.com/a.png" alt="远程">', key)
    expect(dom.querySelector('img')).toBeNull()
    expect(dom.textContent).toBe('[图片: 远程]')
    expect(htmlImageSource('data:image/png;base64,iVBORw0KGgo=', key)).toBe('data:image/png;base64,iVBORw0KGgo=')
    expect(htmlImageSource('a.png', '')).toBeNull()
    // Up the tree or absolute: asked of Rust, which serves it only inside an open folder that holds the document.
    expect(htmlImageSource('../images/a.png', key)).toBe(`mino-asset://localhost/${key}~1/images/a.png`)
    expect(htmlImageSource('/etc/a.png', key)).toBe(`mino-asset://localhost/${key}~/etc/a.png`)
  })

  it('leaves the saved text unchanged', () => {
    const source = '# 1 总体结构\n\n<p align="center"><img src="images/modules.svg" alt="Jarvis 代码分层" width="860"></p>\n\n正文\n'
    const prepared = prepareMarkdown(source)
    expect(prepared.analysis.mode).toBe('visual')
    expect(composeVisualMarkdown(prepared.analysis, prepared.editorMarkdown)).toBe(source)
  })
})

import { parseHtmlFragment } from '../src/core/markdown/htmlFragments'
import { renderMarkdownPreview } from '../src/features/preview/renderMarkdownPreview'
import { renderExport } from '../src/features/export/renderHtml'
import { htmlImageFilesIn } from '../src/core/markdown/htmlImagePaths'

const DOC = '# 1 总体结构\n\n<p align="center"><img src="images/modules.svg" alt="Jarvis 代码分层" width="860"></p>\n\n正文 <img src="assets/a.png" alt="行内"> 结束\n\n<form><b>其他 HTML</b></form>\n'

describe('the shared reader of raw HTML', () => {
  it('reads the subset in one pass, keeping only known attributes, and refuses anything else whole', () => {
    expect(parseHtmlFragment('<p align="center" style="x"><img src="a.svg" alt="&quot;图&quot; &amp; 说明" width="860px" onerror="x"/></p>')).toEqual([
      { type: 'element', tag: 'p', attrs: { align: 'center' }, children: [{ type: 'element', tag: 'img', attrs: { src: 'a.svg', alt: '"图" & 说明', width: '860' }, children: [] }] },
    ])
    expect(parseHtmlFragment('<!-- note --><IMG SRC=a.png>')).toEqual([{ type: 'element', tag: 'img', attrs: { src: 'a.png', alt: '' }, children: [] }])
    expect(parseHtmlFragment('<!-- 只有注释 -->')).toEqual([])
    // Like a browser: a closing tag closes what is open inside it, a stray one is ignored, the rest closes at the end.
    expect(parseHtmlFragment('<p><b>x</p></div><i>y')).toEqual([
      { type: 'element', tag: 'p', attrs: {}, children: [{ type: 'element', tag: 'b', attrs: {}, children: [{ type: 'text', value: 'x' }] }] },
      { type: 'element', tag: 'i', attrs: {}, children: [{ type: 'text', value: 'y' }] },
    ])
    for (const value of ['<img src=a.png><!-- open', '<img src=a.png><svg onload=x>', '<script>x</script>', '<p>a < b</p>', '<kbd>', '</div>', 'x'.repeat(20_001) + '<img src=a.png>']) {
      expect(parseHtmlFragment(value), value.slice(0, 40)).toBeNull()
    }
    expect(parseHtmlFragment('<p>' + '<img src=a.png>'.repeat(65) + '</p>')).toBeNull()
    expect(parseHtmlFragment('<b>'.repeat(40) + 'x')).toBeNull()
  })

  it('lists only local files', () => {
    expect(htmlImageFilesIn('<img src="images/a.svg"><img src="https://x/a.png"><img src="a/../b.png"><img src="images/a.svg"><img src="../b.png">')).toEqual([{ url: 'images/a.svg', relative: 'images/a.svg' }, { url: '../b.png', relative: '../b.png' }])
    expect(htmlImageFilesIn(DOC)).toEqual([{ url: 'images/modules.svg', relative: 'images/modules.svg' }, { url: 'assets/a.png', relative: 'assets/a.png' }])
    expect(htmlImageFilesIn('<img src="./a%20b.png">')).toEqual([{ url: './a%20b.png', relative: 'a b.png' }])
    expect(htmlImageFilesIn('```html\n<img src="code.png">\n```\n')).toEqual([])
    expect(htmlImageFilesIn('no images here')).toEqual([])
  })

  it('shows README layout in the preview and still leaves other raw HTML out', () => {
    const html = renderMarkdownPreview(DOC, key)
    // A lone centered image becomes a figure, as a Markdown image on its own line does.
    expect(html).toContain(`<figure class="mino-figure"><img src="mino-asset://localhost/${key}/images/modules.svg" alt="Jarvis 代码分层" width="860"><figcaption>Jarvis 代码分层</figcaption></figure>`)
    expect(renderMarkdownPreview('<p align="right"><img src="a.png"> 说明</p>', key)).toContain(`<p align="right"><img src="mino-asset://localhost/${key}/a.png" alt=""> 说明</p>`)
    expect(html).toContain(`正文 <span><img src="mino-asset://localhost/${key}/assets/a.png" alt="行内"></span> 结束`)
    expect(html).not.toContain('其他 HTML')
    expect(renderMarkdownPreview('<img src="https://example.com/t.png" alt="远程">', key)).not.toContain('example.com')
    expect(renderMarkdownPreview('<p align="center"><img src="a.png"></p>')).toContain('[图片: 未命名]')
    expect(renderMarkdownPreview('<p align="center"><a href="LICENSE"><img src="https://img.shields.io/x" alt="license"></a></p>\n')).toContain('<p align="center"><a href="LICENSE"><span>[图片: license]</span></a></p>')
    expect(renderMarkdownPreview('<h1 align="center">Java2Java</h1>\n')).toContain('<h1 align="center">Java2Java</h1>')
    expect(renderMarkdownPreview('<table><tr><td colspan="2">一</td></tr></table>\n')).toContain('<td colspan="2">一</td>')
    expect(renderMarkdownPreview('第一行<br>第二行\n')).toContain('第一行<span><br></span>第二行')
    expect(renderMarkdownPreview('<!-- 注释 -->\n\n<a name="top"></a>\n\n正文\n')).toBe('<p>正文</p>')
  })

  it('embeds them in an exported page, SVG included, and shows a missing one as its alt text', async () => {
    const files = new Map([['images/modules.svg', { bytes: new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'), mime: 'image/svg+xml' }]])
    const asked: string[] = []
    const { html, omittedHtml } = await renderExport(DOC, '方案', async (url) => { asked.push(url); return files.get(url) ?? null })
    expect(html).toMatch(/<img src="data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+" alt="Jarvis 代码分层" width="860">/)
    expect(html).toContain('[图片: 行内]')
    expect(html).not.toContain('其他 HTML')
    expect(omittedHtml).toBe(1)
    expect(asked.sort()).toEqual(['assets/a.png', 'images/modules.svg'])
  })
})

describe('wrapper tags on lines of their own, such as <div align="center"> in a README', () => {
  const README = '<div align="center">\n\n![logo](logo.png)\n\n简体中文 · [English](README.en.md)\n\n## 标题\n\n</div>\n\n<details>\n<summary>更多</summary>\n\n说明\n\n</details>\n\n按 <kbd>⌘S</kbd> 保存\n'

  it('recognizes a lone opening or closing div, p or center, a details with its summary, and nothing else', async () => {
    const { htmlWrapper, wrapperContexts } = await import('../src/core/markdown/htmlWrappers')
    expect(htmlWrapper('<div align="center">')).toEqual({ open: true, tag: 'div', align: 'center' })
    expect(htmlWrapper('<DIV ALIGN=right>\n')).toEqual({ open: true, tag: 'div', align: 'right' })
    expect(htmlWrapper('<center>')).toEqual({ open: true, tag: 'center', align: 'center' })
    expect(htmlWrapper('<p>')).toEqual({ open: true, tag: 'p' })
    expect(htmlWrapper('</div>')).toEqual({ open: false, tag: 'div' })
    expect(htmlWrapper('<details open>\n<summary><b>更多</b></summary>')).toMatchObject({ open: true, tag: 'details', expanded: true, summary: [{ type: 'element', tag: 'b' }] })
    for (const value of ['<div>text</div>', '<span>', '<div onclick="x"><b>', '<kbd>', '<div align="center"><img src="a.png">']) expect(htmlWrapper(value), value).toBeNull()
    const center = { open: true, tag: 'div', align: 'center' } as const
    const plain = { open: true, tag: 'p' } as const
    const details = { open: true, tag: 'details', summary: [] } as const
    expect(wrapperContexts([null, center, null, plain, null, { open: false, tag: 'p' }, details, null, { open: false, tag: 'details' }, { open: false, tag: 'div' }, null, { open: false, tag: 'div' }])).toEqual([
      { inDetails: false }, { inDetails: false }, { align: 'center', inDetails: false }, { align: 'center', inDetails: false }, { align: 'center', inDetails: false }, { align: 'center', inDetails: false },
      { align: 'center', inDetails: false }, { align: 'center', inDetails: true }, { align: 'center', inDetails: true }, { align: 'center', inDetails: false }, { inDetails: false }, { inDetails: false },
    ])
  })

  it('puts what they wrap in their box in the preview', () => {
    const html = renderMarkdownPreview(README, key)
    expect(html).not.toMatch(/&#x3C;|&lt;/)
    expect(html).toMatch(/<div align="center">.*<p>简体中文 · <a href="README.en.md">English<\/a><\/p>\s*<h2[^>]*>标题<\/h2><\/div>/s)
    expect(html).toMatch(/<details><summary>更多<\/summary><p>说明<\/p><\/details>/)
    expect(html).toContain('<p>按 <kbd>⌘S</kbd> 保存</p>')
  })

  it('marks the tag lines, the wrapped blocks and inline pairs in the editor, keeping the source', async () => {
    const { findHtmlLayout } = await import('../src/features/editor/htmlLayout')
    const { bootMilkdown } = await import('./helpers/milkdownPipeline')
    const { parse, roundTrip } = await bootMilkdown()
    const doc = parse(README)
    const found = findHtmlLayout(doc).map(({ from, to, className, nodeName }) => nodeName ? [nodeName, doc.textBetween(from, to)] : [doc.nodeAt(from)?.type.name, doc.nodeAt(from)?.textContent, className])
    expect(found).toEqual([
      ['paragraph', '', 'mino-html-tag-line'],
      ['paragraph', '', 'mino-align-center'],
      ['paragraph', '简体中文 · English', 'mino-align-center'],
      ['heading', '标题', 'mino-align-center'],
      ['paragraph', '', 'mino-html-tag-line'],
      ['paragraph', '', 'mino-html-summary-line'],
      ['paragraph', '说明', 'mino-in-details'],
      ['paragraph', '', 'mino-html-tag-line mino-in-details'],
      ['kbd', '⌘S'],
    ])
    expect(roundTrip(README)).toBe(README)
  })
})
