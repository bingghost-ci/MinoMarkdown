import { useEffect, useRef } from 'react'
import { activeStyle } from '../../src/app/readingSettings'
import type { ReaderApi, RemoteDocument } from './api'
import { readingSettingsFor, type usePhoneLook } from './look'
import { nameOf, type Reader } from './useReader'

/** A document fetched ahead is fetched again after this long, in case it changed on the Mac. */
const FRESH_MS = 5 * 60_000

/**
 * The documents open in Mino on a connected Mac are fetched ahead, one at a time, while the phone is not reading
 * (T148): the phone then keeps their offline copies and images, and their pages are drawn in memory, so opening one
 * shows it at once and it can be read when the Mac is away. A PDF is read a piece at a time and is not fetched.
 */
export function usePrefetch(api: ReaderApi, reader: Reader, phoneLook: ReturnType<typeof usePhoneLook>) {
  const fetched = useRef(new Map<string, number>())
  const running = useRef(false)
  const reading = reader.screen.kind === 'file'
  const wanted = reading ? [] : reader.computers.filter((computer) => reader.reach[computer.id]?.state === 'online').flatMap((computer) =>
    reader.openFilesOf(computer.id).map((file) => ({ id: computer.id, computer: computer.name, root: file.root, path: file.path })))
  const signature = JSON.stringify(wanted.map((file) => [file.id, file.root.id, file.path]))
  useEffect(() => {
    if (running.current || wanted.length === 0) return
    const due = wanted.filter((file) => Date.now() - (fetched.current.get(JSON.stringify([file.id, file.root.id, file.path])) ?? 0) > FRESH_MS)
    if (due.length === 0) return
    running.current = true
    void (async () => {
      const { renderDocumentPage } = await import('./page')
      for (const file of due) {
        fetched.current.set(JSON.stringify([file.id, file.root.id, file.path]), Date.now())
        try {
          const document = await api.request<RemoteDocument>(file.id, 'file', { root: file.root.id, path: file.path }, { computer: file.computer, rootName: file.root.name })
          if (document.kind === 'pdf') continue
          const settings = readingSettingsFor(reader.infos[file.id]?.reading ?? {}, phoneLook.look)
          await renderDocumentPage(api, { id: file.id, root: file.root.id, path: file.path, name: nameOf(file.path), document }, settings, activeStyle(settings, phoneLook.systemDark))
        } catch {
          // Fetched again when the reader opens it.
        }
      }
    })().finally(() => { running.current = false })
  }, [signature])
}
