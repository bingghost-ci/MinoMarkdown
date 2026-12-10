// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { ReaderApp } from '../mobile/src/App'
import type { ComputerView, ListPage, ReaderApi } from '../mobile/src/api'
import { messageFor } from '../mobile/src/messages'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// The screens follow the phone's language; these tests read the Chinese text.
beforeAll(() => { Object.defineProperty(window.navigator, 'language', { value: 'zh-CN', configurable: true }) })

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
      if (operation === 'file') return { kind: 'markdown', size: 5, revision: 'r', text: `# ${body.path}` } as T
      throw 'INVALID_REQUEST'
    },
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
    expect(page.querySelector('.plain')?.textContent).toBe('# 笔记/c.md')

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
