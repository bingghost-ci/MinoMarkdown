import type { PdfPosition } from '../../src/features/pdf/PdfView'
import type { Info, Root } from './api'

/**
 * What the phone remembers between runs (T146), in the webview's storage in the app's own data folder: the files
 * read lately, where each was left, and what each computer said about itself last, so a file can be opened from
 * the recent list with the computer's look while the computer is away. The offline copies of the files themselves
 * are kept by the Rust side (`offline.rs`).
 */
export type Recent = { id: string; computer: string; root: Root; path: string; at: number }
/** How far into a page the reader was, as a fraction of its height, or a PDF's page and place on it. */
export type Position = number | PdfPosition

const RECENT_KEY = 'mino-reader-recent'
const POSITIONS_KEY = 'mino-reader-positions'
const INFOS_KEY = 'mino-reader-infos'
const FOLDS_KEY = 'mino-reader-folds'
export const MAX_RECENT = 20
export const MAX_POSITIONS = 300

/** The answers that mean the computer is not there now, so the offline copy may be shown instead. */
export const isAway = (error: unknown) => error === 'UNREACHABLE' || error === 'CERTIFICATE_MISMATCH'

export const placeKey = (id: string, root: string, path: string) => `${id}|${root}|${path}`

function load(key: string): unknown {
  try { return JSON.parse(localStorage.getItem(key) ?? 'null') } catch { return null }
}
function store(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)) } catch { /* storage full or off: only the memory is lost */ }
}
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

function validRecent(value: unknown): value is Recent {
  if (!isObject(value) || !isObject(value.root)) return false
  return typeof value.id === 'string' && typeof value.computer === 'string' && typeof value.path === 'string' && typeof value.at === 'number'
    && typeof value.root.id === 'string' && typeof value.root.name === 'string'
}

/** The files read lately, newest first. */
export function recentFiles(): Recent[] {
  const stored = load(RECENT_KEY)
  return Array.isArray(stored) ? stored.filter(validRecent).slice(0, MAX_RECENT) : []
}

/** Puts a file at the top of the recent list. */
export function rememberRecent(file: Recent): Recent[] {
  const key = placeKey(file.id, file.root.id, file.path)
  const next = [file, ...recentFiles().filter((other) => placeKey(other.id, other.root.id, other.path) !== key)].slice(0, MAX_RECENT)
  store(RECENT_KEY, next)
  return next
}

/**
 * Drops files from the recent list when their offline copies are deleted (all of them when `places` is null): the
 * list is part of what the phone keeps of them, so deleting the copies leaves no trace of those files.
 */
export function forgetRecent(places: { id: string; root: string; path: string }[] | null): Recent[] {
  const gone = places && new Set(places.map((place) => placeKey(place.id, place.root, place.path)))
  const next = gone ? recentFiles().filter((file) => !gone.has(placeKey(file.id, file.root.id, file.path))) : []
  store(RECENT_KEY, next)
  return next
}

function validPosition(value: unknown): value is Position {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 && value <= 1
  return isObject(value) && Number.isInteger(value.page) && (value.page as number) >= 1 && typeof value.offset === 'number' && value.offset >= 0 && value.offset <= 1
}

function positions(): [string, Position][] {
  const stored = load(POSITIONS_KEY)
  return Array.isArray(stored) ? stored.filter((entry): entry is [string, Position] => Array.isArray(entry) && typeof entry[0] === 'string' && validPosition(entry[1])) : []
}

/** Where the reader left a file, if anywhere. */
export function readingPosition(key: string): Position | null {
  return positions().find(([other]) => other === key)?.[1] ?? null
}

/** Remembers where the reader is in a file; the files left longest ago are forgotten first. */
export function savePosition(key: string, position: Position) {
  if (!validPosition(position)) return
  store(POSITIONS_KEY, [[key, position], ...positions().filter(([other]) => other !== key)].slice(0, MAX_POSITIONS))
}

/** What each computer said about itself when last reached. */
export function knownInfos(): Record<string, Info> {
  const stored = load(INFOS_KEY)
  if (!isObject(stored)) return {}
  return Object.fromEntries(Object.entries(stored).filter((entry): entry is [string, Info] => {
    const info = entry[1]
    return isObject(info) && typeof info.name === 'string' && isObject(info.reading) && Array.isArray(info.roots)
  }))
}

export function rememberInfo(id: string, info: Info) { store(INFOS_KEY, { ...knownInfos(), [id]: info }) }

/** Forgets everything about a computer the phone no longer pairs with. */
export function forgetComputer(id: string): Recent[] {
  const recent = recentFiles().filter((file) => file.id !== id)
  store(RECENT_KEY, recent)
  store(POSITIONS_KEY, positions().filter(([key]) => !key.startsWith(`${id}|`)))
  const { [id]: _gone, ...infos } = knownInfos()
  store(INFOS_KEY, infos)
  return recent
}

/** Which lists of the home screen are unfolded (the documents open in Mino, the files read lately); all folded at first. */
export function isUnfolded(name: string): boolean { const folds = load(FOLDS_KEY); return isObject(folds) && folds[name] === true }
export function setUnfolded(name: string, open: boolean) { const folds = load(FOLDS_KEY); store(FOLDS_KEY, { ...(isObject(folds) ? folds : {}), [name]: open }) }
