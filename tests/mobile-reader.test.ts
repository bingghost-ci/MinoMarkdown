// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { ReaderApp } from '../mobile/src/App'
import type { ComputerView, ListPage, ReaderApi, RemoteDocument } from '../mobile/src/api'
import { messageFor } from '../mobile/src/messages'
import { imageRequest, sniffImage } from '../mobile/src/page'
import { readingSettingsFor, validLook } from '../mobile/src/look'
import { dayNightOf, themeFor } from '../mobile/src/Appearance'
import { forgetComputer, isAway, MAX_RECENT, readingPosition, recentFiles, rememberRecent, savePosition } from '../mobile/src/memory'
import { renderExport } from '../src/features/export/renderHtml'

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// This jsdom page has no storage of its own; the phone keeps its look, recent files and positions in the webview's.
const stored = new Map<string, string>()
// The screens follow the phone's language; these tests read the Chinese text.
beforeAll(() => {
  Object.defineProperty(window.navigator, 'language', { value: 'zh-CN', configurable: true })
  Object.defineProperty(window, 'localStorage', { configurable: true, value: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value) } } })
})

/**
 * Stands in for `reader.rs` and a Mac sharing one folder with a subfolder and two pages of files. `state.away` makes
 * the Mac unreachable, with the copies of what was read before; `change()` answers the pending `watch`.
 */
function fakeApi(options: { scan?: string | null; failInfo?: string } = {}) {
  const computers: ComputerView[] = []
  const calls: string[] = []
  const tree: Record<string, ListPage[]> = {
    '': [{ entries: [{ name: '笔记', directory: true }, { name: 'a.md', directory: false }], nextOffset: 2 }, { entries: [{ name: 'b.md', directory: false }], nextOffset: null }],
    '笔记': [{ entries: [{ name: 'c.md', directory: false }], nextOffset: null }],
  }
  let failInfo = options.failInfo ?? null
  const state = { away: false, version: 1 }
  const copies = new Map<string, RemoteDocument>()
  let watching: ((changed: unknown[]) => void)[] = []
  const change = () => { state.version += 1; const pending = watching; watching = []; pending.forEach((answer) => answer([{}])) }
  const api: ReaderApi = {
    async computers() { return computers.map((computer) => ({ ...computer })) },
    async pair(text) {
      calls.push(`pair ${text}`)
      if (!text.startsWith('mino-reader:')) throw 'INVALID_PAIRING'
      const computer = { id: 'mac-1', name: '书房的 Mac', address: '192.168.1.160:53847' }
      computers.push(computer)
      return computer
    },
    async forget(id) { calls.push(`forget ${id}`); computers.splice(computers.findIndex((computer) => computer.id === id), 1) },
    async setAddress(id, address) { calls.push(`address ${id} ${address}`); failInfo = null; return computers[0] },
    async request<T>(id: string, operation: string, body: Record<string, unknown>): Promise<T> {
      calls.push(`${operation} ${JSON.stringify(body)}`)
      if (state.away) throw 'UNREACHABLE'
      if (operation === 'watch') return new Promise((answer) => { watching.push((changed) => answer({ changed } as T)) })
      if (operation === 'search') return { hits: [{ path: 'b.md', name: 'b.md', line: 3, snippet: '找到的一行', occurrence: 0 }, { path: '笔记/c.md', name: 'c.md', line: 1, snippet: '另一行', occurrence: 0 }], truncated: false, skipped: 0 } as T
      if (operation === 'info') {
        if (failInfo) throw failInfo
        return { name: '书房的 Mac', protocol: 1, computerId: id, reading: {}, roots: [{ id: 'root-1', name: 'Notes' }] } as T
      }
      if (operation === 'list') return tree[body.path as string][(body.offset as number) === 0 ? 0 : 1] as T
      if (operation === 'file') {
        const document: RemoteDocument = { kind: 'markdown', size: 5, revision: `r${state.version}`, text: `# ${body.path} v${state.version}\n\n## 第二节\n\n![图](pic%20one.png)\n\n![缺](gone.png)` }
        copies.set(`${id}|${body.root}|${body.path}`, document)
        return document as T
      }
      throw 'INVALID_REQUEST'
    },
    async image(id, root, document, reference) {
      calls.push(`image ${id} ${root} ${document} ${reference}`)
      if (reference === 'gone.png') throw 'NOT_FOUND'
      return PNG
    },
    async range() { throw 'INVALID_RANGE' },
    // No font comes from the Mac in these tests: the page then uses the system's fonts.
    async asset() { throw 'NOT_FOUND' },
    async scan() { return options.scan === undefined ? 'mino-reader:{}' : options.scan },
    async offline(id, root, path) { const document = copies.get(`${id}|${root}|${path}`); return document ? { saved: 1_765_400_000, document } : null },
  }
  return { api, calls, computers, state, change }
}

let root: Root | null = null
let host: HTMLElement | null = null
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = null; host = null; window.history.replaceState(null, ''); stored.clear() })

async function show(api: ReaderApi) {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => { root!.render(createElement(ReaderApp, { api })) })
  return host
}
const button = (page: HTMLElement, text: string) => [...page.querySelectorAll('button')].find((item) => item.textContent?.includes(text))!
const click = async (element: HTMLElement) => { await act(async () => { element.click() }) }
/** The phone's back gesture: the page's history goes back and `popstate` arrives. */
async function goBack() { await act(async () => { window.history.back(); await new Promise((resolve) => window.addEventListener('popstate', resolve, { once: true })) }) }

describe('Mino Reader reading page', () => {
  it('knows an image by its bytes and asks for it against the document or the top of the shared folder', () => {
    expect(sniffImage(PNG)).toBe('image/png')
    expect(sniffImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg')
    expect(sniffImage(new TextEncoder().encode('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBe('image/svg+xml')
    expect(sniffImage(new TextEncoder().encode('<html><script>'))).toBeNull()
    expect(imageRequest('笔记/c.md', 'assets/a.png')).toEqual({ document: '笔记/c.md', reference: 'assets/a.png' })
    expect(imageRequest('笔记/c.md', '/assets/a.png')).toEqual({ document: '', reference: 'assets/a.png' })
    expect(imageRequest('c.md', 'https://example.com/a.png')).toBeNull()
    expect(imageRequest('c.md', 'data:image/png;base64,AA==')).toBeNull()
  })

  it('reads with the computer’s settings and the phone’s own changes, dropping anything invalid', () => {
    expect(validLook({ theme: 'nope', dayTheme: 'dark', nightTheme: 'dark', layout: 'academic', editorFontSize: 99 })).toEqual({ nightTheme: 'dark', layout: 'academic' })
    const settings = readingSettingsFor({ theme: 'paper', editorFontSize: 18, codeFont: 42, unknown: true }, { editorFontSize: 16 })
    expect([settings.theme, settings.editorFontSize, settings.codeFont]).toEqual(['paper', 16, 'auto'])
    expect('unknown' in settings).toBe(false)
    expect(dayNightOf('system')).toBe('system')
    expect(dayNightOf('midnight')).toBe('night')
    expect(themeFor('day', { dayTheme: 'xuan', nightTheme: 'dark' })).toEqual({ theme: 'xuan' })
  })

  it('a page being read leaves out an image it cannot have; an export still stops', async () => {
    const markdown = '![缺](gone.png)\n\n正文'
    await expect(renderExport(markdown, 't', async () => null)).rejects.toThrow('图片无法内嵌')
    const page = await renderExport(markdown, 't', async () => null, new Map(), { skipMissingImages: true })
    expect(page.html).toContain('正文')
    expect(page.html).not.toContain('gone.png')
  })

  it('remembers recent files and reading positions within limits, and forgets a computer whole', () => {
    expect(isAway('UNREACHABLE')).toBe(true)
    expect(isAway('CERTIFICATE_MISMATCH')).toBe(true)
    expect(isAway('NOT_FOUND')).toBe(false)
    const root = { id: 'root-1', name: 'Notes' }
    for (let index = 0; index < MAX_RECENT + 5; index += 1) rememberRecent({ id: index % 2 ? 'mac-1' : 'mac-2', computer: 'Mac', root, path: `${index}.md`, at: index })
    rememberRecent({ id: 'mac-1', computer: 'Mac', root, path: '23.md', at: 99 })
    const recent = recentFiles()
    expect(recent).toHaveLength(MAX_RECENT)
    expect(recent.map((file) => file.path).slice(0, 3)).toEqual(['23.md', '24.md', '22.md'])

    savePosition('mac-1|root-1|a.md', 0.42)
    savePosition('mac-1|root-1|b.pdf', { page: 3, offset: 0.5 })
    savePosition('mac-2|root-1|a.md', 0.1)
    savePosition('mac-1|root-1|bad.md', 7)
    expect(readingPosition('mac-1|root-1|a.md')).toBe(0.42)
    expect(readingPosition('mac-1|root-1|b.pdf')).toEqual({ page: 3, offset: 0.5 })
    expect(readingPosition('mac-1|root-1|bad.md')).toBeNull()
    stored.set('mino-reader-positions', '{broken')
    expect(readingPosition('mac-1|root-1|a.md')).toBeNull()
    savePosition('mac-1|root-1|a.md', 0.42)
    savePosition('mac-2|root-1|a.md', 0.1)

    expect(forgetComputer('mac-1').every((file) => file.id === 'mac-2')).toBe(true)
    expect(readingPosition('mac-1|root-1|a.md')).toBeNull()
    expect(readingPosition('mac-2|root-1|a.md')).toBe(0.1)
  })
})

describe('Mino Reader', () => {
  it('pairs from a scanned code, then walks shared folders, pages and files, and back', async () => {
    const { api, calls } = fakeApi()
    const page = await show(api)
    await click(button(page, '扫码连接电脑'))
    expect(calls[0]).toBe('pair mino-reader:{}')
    expect(page.querySelector('.bar h1')?.textContent).toBe('书房的 Mac')
    await click(button(page, 'Notes'))
    expect([...page.querySelectorAll('.list strong')].map((item) => item.textContent)).toEqual(['笔记', 'a.md'])
    await click(button(page, '加载更多'))
    expect([...page.querySelectorAll('.list strong')].map((item) => item.textContent)).toEqual(['笔记', 'a.md', 'b.md'])
    await click(button(page, '笔记'))
    expect(calls.at(-1)).toBe('list {"root":"root-1","path":"笔记","offset":0}')
    await click(button(page, 'c.md'))
    // The page is the desktop's exported page: the image the Mac gave is inside it, the missing one is left out.
    const frame = () => page.querySelector<HTMLIFrameElement>('iframe.reading-frame')
    await vi.waitFor(() => expect(frame()?.getAttribute('srcdoc')).toContain('笔记/c.md v1</h1>'), { timeout: 15000 })
    expect(calls).toContain('image mac-1 root-1 笔记/c.md pic one.png')
    expect(frame()!.getAttribute('srcdoc')).toContain('src="data:image/png;base64,')
    expect(frame()!.getAttribute('srcdoc')).not.toContain('gone.png')
    expect(frame()!.getAttribute('sandbox')).toBe('allow-same-origin')

    // The “阿” panel: night is the phone's own choice, kept for the next start, and the page is drawn again.
    await click(page.querySelector<HTMLElement>('.tool.look')!)
    await click(button(page, '夜间'))
    expect(JSON.parse(window.localStorage.getItem('mino-reader-look')!)).toEqual({ theme: 'dark' })
    await vi.waitFor(() => expect(frame()?.getAttribute('srcdoc')).toContain('color-scheme:dark'), { timeout: 15000 })
    await click(button(page, '恢复电脑上的设置'))
    expect(window.localStorage.getItem('mino-reader-look')).toBe('{}')

    await goBack()
    expect(page.querySelector('.bar h1')?.textContent).toBe('笔记')
    await goBack()
    await goBack()
    expect(page.querySelector('.bar h1')?.textContent).toBe('书房的 Mac')
    await goBack()
    expect(page.textContent).toContain('我的电脑')
  })

  it('reads an offline copy from the recent list, says when the file changed, and searches a folder', async () => {
    const { api, calls, state, change } = fakeApi()
    const page = await show(api)
    const frame = () => page.querySelector<HTMLIFrameElement>('iframe.reading-frame')
    await click(button(page, '扫码连接电脑'))
    await click(button(page, 'Notes'))
    await click(button(page, 'a.md'))
    await vi.waitFor(() => expect(frame()?.getAttribute('srcdoc')).toContain('a.md v1</h1>'), { timeout: 15000 })
    await goBack()
    await goBack()
    await goBack()
    expect(page.textContent).toContain('最近阅读')
    expect(page.querySelector('.list small')?.textContent).toBe('书房的 Mac › Notes')

    // The Mac is away: the copy read before is shown, marked as such, and nothing is watched.
    state.away = true
    await click(button(page, 'a.md'))
    await vi.waitFor(() => expect(frame()?.getAttribute('srcdoc')).toContain('a.md v1</h1>'), { timeout: 15000 })
    expect(page.querySelector('.notice')?.textContent).toContain('离线副本，可能不是最新')

    // Back again: the file is read from the Mac and watched; a change there offers a refresh.
    state.away = false
    await click(button(page, '重新连接'))
    await vi.waitFor(() => expect(calls).toContain('watch {"files":[{"root":"root-1","path":"a.md","revision":"r1"}]}'))
    expect(page.querySelector('.notice')).toBeNull()
    await act(async () => { change() })
    await click(button(page, '文件已更新，点此刷新'))
    await vi.waitFor(() => expect(frame()?.getAttribute('srcdoc')).toContain('a.md v2</h1>'), { timeout: 15000 })
    expect(page.querySelector('.notice')).toBeNull()

    // The search runs on the Mac; in a subfolder only what is inside it is listed.
    await goBack()
    await click(button(page, '上次连接'))
    await click(button(page, 'Notes'))
    await click(button(page, '笔记'))
    await click(page.querySelector<HTMLElement>('.bar .tool')!)
    const input = page.querySelector<HTMLInputElement>('.search input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '一行')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click(page.querySelector<HTMLElement>('.search button')!)
    expect(calls).toContain('search {"root":"root-1","query":"一行"}')
    expect([...page.querySelectorAll('.hits strong')].map((item) => item.textContent)).toEqual(['c.md'])
    await click(button(page, 'c.md'))
    await vi.waitFor(() => expect(frame()?.getAttribute('srcdoc')).toContain('笔记/c.md v2</h1>'), { timeout: 15000 })
    // Back on the folder, the results are still there.
    await goBack()
    expect([...page.querySelectorAll('.hits strong')].map((item) => item.textContent)).toEqual(['c.md'])
  })

  it('says what to do when the code is not Mino’s, and lets an address be typed when the Mac cannot be reached', async () => {
    const { api, calls, computers } = fakeApi({ scan: 'https://example.com', failInfo: 'UNREACHABLE' })
    computers.push({ id: 'mac-1', name: '书房的 Mac', address: null })
    const page = await show(api)
    await click(button(page, '扫码连接电脑'))
    expect(page.querySelector('[role="alert"]')?.textContent).toContain('这不是 Mino 的配对二维码')

    await click(button(page, '×'))
    expect(page.querySelector('[role="alert"]')).toBeNull()
    await click(button(page, '书房的 Mac'))
    expect(page.querySelector('[role="alert"]')?.textContent).toContain('连不上这台电脑')
    const input = page.querySelector<HTMLInputElement>('.address input')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, '10.0.2.2:53847')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click(button(page, '保存'))
    expect(calls).toContain('address mac-1 10.0.2.2:53847')
    expect(page.querySelector('.bar h1')?.textContent).toBe('书房的 Mac')
  })

  it('a backed-out scan changes nothing, and every error code has a sentence', async () => {
    const { api, calls } = fakeApi({ scan: null })
    const page = await show(api)
    await click(button(page, '扫码连接电脑'))
    expect(calls).toEqual([])
    expect(page.querySelector('[role="alert"]')).toBeNull()
    for (const code of ['UNREACHABLE', 'CERTIFICATE_MISMATCH', 'UNAUTHORIZED', 'PAIRING_DENIED', 'PAIRING_CLOSED', 'UPGRADE_DESKTOP', 'UPGRADE_MOBILE', 'CAMERA_DENIED', 'NOT_FOUND', 'OUT_OF_SCOPE']) {
      expect(messageFor(code, 'zh')).not.toContain(code)
      expect(messageFor(code, 'en')).not.toContain(code)
    }
    expect(messageFor('SOMETHING_NEW', 'zh')).toContain('SOMETHING_NEW')
  })
})
