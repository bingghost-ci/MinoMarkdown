// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { RemoteSettingsView } from '../src/app/components/RemoteSettings'
import { useRemoteViewing, type RemoteTransport, type RemoteView } from '../src/app/remoteViewing'
import type { Language } from '../src/app/i18n'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** Stands in for `remote/service.rs`: the same commands, the same state, and `remote-changed` on demand. */
function fakeService() {
  const view: RemoteView = {
    enabled: false, keepAwake: false, awakeHeld: false, computerName: '书房的 Mac',
    status: { running: false, port: 0, addresses: [], fingerprint: '' },
    folders: [], openFolders: [{ id: 'f'.repeat(24), name: 'Notes', path: '/Users/someone/Notes' }], devices: [{ id: 'phone-0000000000000001', name: 'Pixel 6', pairedAt: 1_765_000_000, lastSeen: 0 }],
  }
  const calls: string[] = []
  let changed: (() => void) | null = null
  let failNext: string | null = null
  const sync = () => {
    view.status = view.enabled ? { running: true, port: 53847, addresses: ['192.168.1.160', 'fd00::1'], fingerprint: 'a'.repeat(64) } : { running: false, port: 0, addresses: [], fingerprint: '' }
    view.awakeHeld = view.enabled && view.keepAwake
  }
  const transport: RemoteTransport = {
    async invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
      calls.push(command)
      if (failNext) { const code = failNext; failNext = null; throw code }
      if (command === 'remote_set_enabled') view.enabled = args!.enabled as boolean
      if (command === 'remote_set_keep_awake') view.keepAwake = args!.keepAwake as boolean
      if (command === 'remote_share_open_folder') {
        const folder = view.openFolders.find((item) => item.id === args!.id)!
        view.openFolders = view.openFolders.filter((item) => item !== folder)
        view.folders = [...view.folders, { ...folder, id: 'share-000000000001' }]
      }
      if (command === 'remote_unshare_folder') view.folders = view.folders.filter((item) => item.id !== args!.id)
      if (command === 'remote_remove_device') view.devices = view.devices.filter((item) => item.id !== args!.id)
      if (command === 'remote_pairing') {
        if (!view.status.running) throw 'REMOTE_OFF'
        return { code: 'ABCDEFGHJK', svg: '<svg xmlns="http://www.w3.org/2000/svg"/>', seconds: 120 } as T
      }
      sync()
      return structuredClone(view) as T
    },
    subscribe: (onChange) => { changed = onChange; return () => { changed = null } },
  }
  return { view, calls, transport, changedOnTheMac: () => changed?.(), failNext: (code: string) => { failNext = code } }
}

let root: Root | null = null
let host: HTMLElement | null = null
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = null; host = null })

async function show(service: ReturnType<typeof fakeService>, language: Language = 'zh-CN') {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  function Page() { return createElement(RemoteSettingsView, { language, remote: useRemoteViewing(service.transport) }) }
  await act(async () => { root!.render(createElement(Page)) })
  return host
}
const toggles = (page: HTMLElement) => [...page.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
const button = (page: HTMLElement, text: string) => [...page.querySelectorAll('button')].find((item) => item.textContent === text)!
const click = async (element: HTMLElement) => { await act(async () => { element.click() }) }

describe('phone viewing settings', () => {
  it('starts off, and turning it on shows where phones connect and lets a code be shown', async () => {
    const service = fakeService()
    const page = await show(service)
    const [enable, awake] = toggles(page)
    expect(enable.checked).toBe(false)
    expect(awake.checked).toBe(false)
    expect(button(page, '显示配对二维码').disabled).toBe(true)
    expect(page.textContent).not.toContain('192.168.1.160')

    await click(enable)
    expect(service.calls).toContain('remote_set_enabled')
    expect(page.textContent).toContain('192.168.1.160:53847')
    expect(page.textContent).toContain('[fd00::1]:53847')
    await click(button(page, '显示配对二维码'))
    const image = page.querySelector('.remote-pairing img') as HTMLImageElement
    expect(image.src.startsWith('data:image/svg+xml')).toBe(true)
    expect(page.textContent).toContain('ABCDEFGHJK')
    expect(page.textContent).toMatch(/1[12]\d 秒后失效/)

    // Turning it off withdraws the code from the page as Rust withdraws it from the server.
    await click(toggles(page)[0])
    expect(page.querySelector('.remote-pairing')).toBeNull()
    expect(page.textContent).not.toContain('192.168.1.160')
  })

  it('shares open folders, removes folders and phones, and keeps the Mac awake only when asked', async () => {
    const service = fakeService()
    const page = await show(service)
    expect(page.textContent).toContain('还没有共享文件夹')
    await click(button(page, 'Notes'))
    expect(page.querySelector('.remote-list li strong')?.textContent).toBe('Notes')
    expect(page.textContent).toContain('/Users/someone/Notes')
    await click(page.querySelectorAll<HTMLButtonElement>('.remote-list')[0].querySelector('button')!)
    expect(page.textContent).toContain('还没有共享文件夹')

    expect(page.textContent).toContain('Pixel 6')
    await click(page.querySelectorAll<HTMLButtonElement>('.remote-list')[1].querySelector('button')!)
    expect(page.textContent).toContain('还没有配对的手机')

    await click(toggles(page)[1])
    expect(page.textContent).not.toContain('正在阻止空闲睡眠')
    await click(toggles(page)[0])
    expect(page.textContent).toContain('正在阻止空闲睡眠')
  })

  it('reads the state again when the Mac says it changed, and names errors in the page language', async () => {
    const service = fakeService()
    const page = await show(service, 'en-US')
    expect(page.textContent).toContain('Turn On Phone Viewing')
    service.view.devices = [...service.view.devices, { id: 'phone-0000000000000002', name: 'Second phone', pairedAt: 1_765_000_100, lastSeen: 1_765_000_200 }]
    await act(async () => { service.changedOnTheMac() })
    expect(page.textContent).toContain('Second phone')

    service.failNext('TOO_MANY_SHARES')
    await click(button(page, 'Add Folder…'))
    expect(page.querySelector('[role="alert"]')?.textContent).toBe('That did not work: At most 32 folders can be shared')
  })
})
