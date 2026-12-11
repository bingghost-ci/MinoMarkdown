import { invoke } from '@tauri-apps/api/core'

/**
 * What the page may ask of the phone's Rust side (T144, `mobile/src-tauri/src/reader.rs`). A Mac is named by its id;
 * keys, certificates and the network stay in Rust. Tests give their own `ReaderApi`.
 */
export type ComputerView = { id: string; name: string; address: string | null }
/** A Mac found on the Wi-Fi now (T148): `address` is where to pair with it, `paired` whether this phone already is. */
export type Nearby = { id: string; name: string; address: string; paired: boolean }
/** `open`: shared because it is open in a Mino window now. */
export type Root = { id: string; name: string; open?: boolean }
/** `modified`: a file's modification time on the Mac, in seconds since 1970 (absent for a folder, or from an older Mino). */
export type Entry = { name: string; directory: boolean; modified?: number }
export type ListPage = { entries: Entry[]; nextOffset: number | null }
/** `openFiles`: the documents open in Mino's windows that lie in one of `roots` (T148). */
export type OpenFile = { root: string; path: string }
/** `canDelete`: the Mac lets this phone move a file or folder of `roots` to its Trash (`trash`, T148). */
export type Info = { name: string; protocol: number; computerId: string; reading: Record<string, unknown>; roots: Root[]; openFiles?: OpenFile[]; canDelete?: boolean }
export type RemoteDocument = { kind: 'markdown' | 'text' | 'code' | 'pdf'; size: number; revision: string; text?: string; encoding?: string }
export type SearchHit = { path: string; name: string; line: number; snippet: string; occurrence: number }
export type SearchResults = { hits: SearchHit[]; truncated: boolean; skipped: number }
/** A document as it was last read (T146), with when, in seconds since 1970. */
export type OfflineCopy = { saved: number; document: RemoteDocument }
/** A document kept on the phone (T148), as the list of offline documents shows it; `size` counts its images. */
export type OfflineEntry = { id: string; computer: string; root: string; rootName: string; path: string; saved: number; size: number }
/** Names the page gives a document it reads, for that list. */
export type Label = { computer: string; rootName: string }
export type Place = { id: string; root: string; path: string }

export type ReaderApi = {
  computers(): Promise<ComputerView[]>
  /** The Macs on the Wi-Fi now, found with Bonjour; takes a few seconds. */
  nearby(): Promise<Nearby[]>
  /** Pairs with the Mac at `address` (`ip` or `ip:port`) by the password set in its Mino. */
  pair(address: string, password: string): Promise<ComputerView>
  forget(id: string): Promise<void>
  setAddress(id: string, address: string): Promise<ComputerView>
  request<T>(id: string, operation: 'info' | 'list' | 'file' | 'search' | 'watch' | 'trash', body: Record<string, unknown>, label?: Label): Promise<T>
  /** The bytes of an image `owner` shows: `reference` is the decoded address written in it, read against `document` (T145). */
  image(id: string, root: string, document: string, reference: string, owner: string): Promise<Uint8Array>
  /** A piece of a PDF, at the revision the page read. */
  range(id: string, root: string, path: string, revision: string, offset: number, length: number): Promise<Uint8Array>
  /** A font, paper layer or PDF data file: the app's own, or fetched once from the Mac `id` and cached. */
  asset(id: string | null, path: string): Promise<Uint8Array>
  /** The copy of a document kept when it was last read, for when its computer is away (T146). */
  offline(id: string, root: string, path: string): Promise<OfflineCopy | null>
  offlineList(): Promise<OfflineEntry[]>
  offlineDelete(places: Place[]): Promise<void>
  offlineClear(): Promise<void>
}

export const tauriReaderApi: ReaderApi = {
  computers: () => invoke('reader_computers'),
  nearby: () => invoke('reader_nearby'),
  pair: (address, password) => invoke('reader_pair', { address, password }),
  forget: (id) => invoke('reader_forget', { id }),
  setAddress: (id, address) => invoke('reader_set_address', { id, address }),
  request: (id, operation, body, label) => invoke('reader_request', { id, operation, body, label: label ?? null }),
  image: async (id, root, document, reference, owner) => new Uint8Array(await invoke<ArrayBuffer>('reader_image', { id, root, document, reference, owner })),
  range: async (id, root, path, revision, offset, length) => new Uint8Array(await invoke<ArrayBuffer>('reader_range', { id, root, path, revision, offset, length })),
  offline: (id, root, path) => invoke('reader_offline', { id, root, path }),
  offlineList: () => invoke('reader_offline_list'),
  offlineDelete: (places) => invoke('reader_offline_delete', { places }),
  offlineClear: () => invoke('reader_offline_clear'),
  asset: async (id, path) => new Uint8Array(await invoke<ArrayBuffer>('reader_asset', { id, path })),
}
