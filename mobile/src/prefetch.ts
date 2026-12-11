import { useEffect, useRef } from 'react'
import { activeStyle } from '../../src/app/readingSettings'
import { kindOfName } from '../../src/features/document/kinds'
import type { Root, ReaderApi, RemoteDocument } from './api'
import { readingSettingsFor, type usePhoneLook } from './look'
import { join, nameOf, type Reader } from './useReader'

/** A document fetched ahead is fetched again after this long, in case it changed on the Mac. */
const FRESH_MS = 5 * 60_000
/** At most this many files of the folders open in the tree are fetched ahead at a time, the newest folder first. */
const FOLDER_FILES = 40

/** A document to fetch ahead; `draw` also lays its page out in memory (the documents open in Mino). */
type Job = { id: string; computer: string; root: Root; path: string; draw: boolean }
const jobKey = (job: Job) => JSON.stringify([job.id, job.root.id, job.path])

/**
 * Documents are fetched ahead, one at a time, while the phone is not reading (T148), so opening one shows the copy
 * kept on the phone at once and it can be read when the Mac is away: the documents open in Mino on a connected Mac,
 * whose pages are also laid out in memory, and the files of the folders open in the tree, with their images. The
 * phone's Rust keeps the copies (`file` and `image` answers); a PDF is read a piece at a time and is not fetched.
 */
export function usePrefetch(api: ReaderApi, reader: Reader, phoneLook: ReturnType<typeof usePhoneLook>) {
  const fetched = useRef(new Map<string, number>())
  const queue = useRef<Job[]>([])
  const running = useRef(false)
  const latest = useRef({ reader, phoneLook })
  latest.current = { reader, phoneLook }
  const { screen, tree } = reader
  const reading = screen.kind === 'file'

  const wanted: Job[] = []
  if (!reading) {
    for (const computer of reader.computers) {
      if (reader.reach[computer.id]?.state !== 'online') continue
      for (const file of reader.openFilesOf(computer.id)) wanted.push({ id: computer.id, computer: computer.name, root: file.root, path: file.path, draw: true })
    }
    if (screen.kind === 'folder' && tree) {
      const computer = reader.computers.find((known) => known.id === screen.id)?.name ?? ''
      const folders = [...tree.expanded].reverse().concat('')
      const files = folders.flatMap((folder) => (tree.branches[folder]?.entries ?? [])
        .filter((entry) => !entry.directory && kindOfName(entry.name) !== null && kindOfName(entry.name) !== 'pdf')
        .map((entry) => ({ id: screen.id, computer, root: screen.root, path: join(folder, entry.name), draw: false })))
      wanted.push(...files.slice(0, FOLDER_FILES))
    }
  }
  const signature = JSON.stringify(wanted.map((job) => [jobKey(job), job.draw]))

  useEffect(() => {
    const now = Date.now()
    const queued = new Set(queue.current.map(jobKey))
    queue.current.push(...wanted.filter((job) => !queued.has(jobKey(job)) && now - (fetched.current.get(jobKey(job)) ?? 0) > FRESH_MS))
    if (running.current || reading || queue.current.length === 0) return
    running.current = true
    void (async () => {
      const { fetchAhead } = await import('./page')
      // Reading comes first: the queue waits while a file is on screen and goes on when the phone is back.
      while (queue.current.length > 0 && latest.current.reader.screen.kind !== 'file') {
        const job = queue.current.shift()!
        fetched.current.set(jobKey(job), Date.now())
        try {
          const document = await api.request<RemoteDocument>(job.id, 'file', { root: job.root.id, path: job.path }, { computer: job.computer, rootName: job.root.name })
          if (document.kind === 'pdf') continue
          const { reader: now, phoneLook: look } = latest.current
          const settings = readingSettingsFor(now.infos[job.id]?.reading ?? {}, look.look)
          await fetchAhead(api, { id: job.id, root: job.root.id, path: job.path, name: nameOf(job.path), document }, job.draw ? { settings, style: activeStyle(settings, look.systemDark) } : null)
        } catch {
          // Fetched again when the reader opens it.
        }
      }
    })().finally(() => { running.current = false })
  }, [signature, reading])
}
