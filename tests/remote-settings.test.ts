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
    enabled: false, keepAwake: false, awakeHeld: false, passwordSet: false, shareOpen: false, allowDelete: true, computerName: '书房的 Mac',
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
      if (command === 'remote_set_password') {
        if ([...(args!.password as string)].length < 4) throw 'INVALID_PASSWORD'
        view.passwordSet = true
        view.enabled = true
      }
      if (command === 'remote_set_share_open') view.shareOpen = args!.shareOpen as boolean
      if (command === 'remote_set_allow_delete') view.allowDelete = args!.allowDelete as boolean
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
  it('starts off, and turning it on shows where phones connect; a password lets phones pair', async () => {
    const service = fakeService()
    const page = await show(service)
    const [enable] = toggles(page)
    expect(enable.checked).toBe(false)
    expect(page.textContent).not.toContain('192.168.1.160')
    expect(page.textContent).toContain('还没有设置密码，手机连不上')
    expect(page.textContent).not.toContain('二维码')

    await click(enable)
    expect(service.calls).toContain('remote_set_enabled')
    expect(page.textContent).toContain('192.168.1.160:53847')
    expect(page.textContent).toContain('[fd00::1]:53847')

    const field = page.querySelector<HTMLInputElement>('.remote-password input')!
    expect(field.type).toBe('password')
    const type = async (text: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, text)
        field.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    await type('123')
    expect(button(page, '设置密码').disabled).toBe(true)
    await type('书房 1234')
    await click(button(page, '设置密码'))
    expect(service.calls).toContain('remote_set_password')
    expect(page.textContent).toContain('密码已保存')
    expect(field.value).toBe('')
    expect(button(page, '更换密码')).toBeTruthy()

    await click(toggles(page)[0])
    expect(page.textContent).not.toContain('192.168.1.160')
  })

  it('shares open folders, removes folders and phones, and keeps the Mac awake only when asked', async () => {
    const service = fakeService()
    const page = await show(service)
    expect(page.textContent).toContain('还没有共享文件夹')
    // With open folders shared by themselves, Notes is listed as open, with nothing to press.
    await click(toggles(page)[1])
    expect(service.calls).toContain('remote_set_share_open')
    expect(page.querySelector('.remote-list li.is-open strong')?.textContent).toBe('Notes')
    expect(page.querySelector('.remote-list li.is-open button')).toBeNull()
    await click(toggles(page)[1])
    expect(page.querySelector('.remote-list li.is-open')).toBeNull()
    await click(button(page, 'Notes'))
    expect(page.querySelector('.remote-list li strong')?.textContent).toBe('Notes')
    expect(page.textContent).toContain('/Users/someone/Notes')
    await click(page.querySelectorAll<HTMLButtonElement>('.remote-list')[0].querySelector('button')!)
    expect(page.textContent).toContain('还没有共享文件夹')

    expect(page.textContent).toContain('Pixel 6')
    await click(page.querySelectorAll<HTMLButtonElement>('.remote-list')[1].querySelector('button')!)
    expect(page.textContent).toContain('还没有连接过的手机')

    await click(toggles(page)[2])
    expect(page.textContent).not.toContain('正在阻止空闲睡眠')
    await click(toggles(page)[0])
    expect(page.textContent).toContain('正在阻止空闲睡眠')

    // Phones may delete until the user turns it off.
    expect(toggles(page)[3].checked).toBe(true)
    await click(toggles(page)[3])
    expect(service.calls).toContain('remote_set_allow_delete')
    expect(service.view.allowDelete).toBe(false)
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
