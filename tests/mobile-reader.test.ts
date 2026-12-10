// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { ReaderApp } from '../mobile/src/App'
import type { ComputerView, ListPage, ReaderApi } from '../mobile/src/api'
import { messageFor } from '../mobile/src/messages'
import { imageRequest, sniffImage } from '../mobile/src/page'
import { readingSettingsFor, validLook } from '../mobile/src/look'
import { dayNightOf, themeFor } from '../mobile/src/Appearance'
import { renderExport } from '../src/features/export/renderHtml'

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// The screens follow the phone's language; these tests read the Chinese text.
beforeAll(() => {
  Object.defineProperty(window.navigator, 'language', { value: 'zh-CN', configurable: true })
  // This jsdom page has no storage of its own; the phone keeps its look in the webview's.
  const stored = new Map<string, string>()
  Object.defineProperty(window, 'localStorage', { configurable: true, value: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value) } } })
})

/** Stands in for `reader.rs` and a Mac sharing one folder with a subfolder and two pages of files. */
function fakeApi(options: { scan?: string | null; failInfo?: string } = {}) {
  const computers: ComputerView[] = []
  const calls: string[] = []
  const tree: Record<string, ListPage[]> = {
    '': [{ entries: [{ name: '笔记', directory: true }, { name: 'a.md', directory: false }], nextOffset: 2 }, { entries: [{ name: 'b.md', directory: false }], nextOffset: null }],
    '笔记': [{ entries: [{ name: 'c.md', directory: false }], nextOffset: null }],
  }
  let failInfo = options.failInfo ?? null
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
      if (operation === 'info') {
        if (failInfo) throw failInfo
        return { name: '书房的 Mac', protocol: 1, computerId: id, reading: {}, roots: [{ id: 'root-1', name: 'Notes' }] } as T
      }
      if (operation === 'list') return tree[body.path as string][(body.offset as number) === 0 ? 0 : 1] as T
      if (operation === 'file') return { kind: 'markdown', size: 5, revision: 'r', text: `# ${body.path}\n\n## 第二节\n\n![图](pic%20one.png)\n\n![缺](gone.png)` } as T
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
  }
  return { api, calls, computers }
}

let root: Root | null = null
let host: HTMLElement | null = null
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = null; host = null; window.history.replaceState(null, '') })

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
    await vi.waitFor(() => expect(frame()?.getAttribute('srcdoc')).toContain('笔记/c.md</h1>'), { timeout: 15000 })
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
