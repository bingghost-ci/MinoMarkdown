import { invoke } from '@tauri-apps/api/core'

/**
 * What the page may ask of the phone's Rust side (T144, `mobile/src-tauri/src/reader.rs`). A Mac is named by its id;
 * keys, certificates and the network stay in Rust. Tests give their own `ReaderApi`.
 */
export type ComputerView = { id: string; name: string; address: string | null }
export type Root = { id: string; name: string }
export type Entry = { name: string; directory: boolean }
export type ListPage = { entries: Entry[]; nextOffset: number | null }
export type Info = { name: string; protocol: number; computerId: string; reading: Record<string, unknown>; roots: Root[] }
export type RemoteDocument = { kind: 'markdown' | 'text' | 'code' | 'pdf'; size: number; revision: string; text?: string; encoding?: string }

export type ReaderApi = {
  computers(): Promise<ComputerView[]>
  pair(text: string): Promise<ComputerView>
  forget(id: string): Promise<void>
  setAddress(id: string, address: string): Promise<ComputerView>
  request<T>(id: string, operation: 'info' | 'list' | 'file' | 'search' | 'watch', body: Record<string, unknown>): Promise<T>
  /** The text of a QR code the camera read, or null when the user backed out. */
  scan(): Promise<string | null>
}

type Permission = 'granted' | 'denied' | 'prompt' | 'prompt-with-rationale'

export const tauriReaderApi: ReaderApi = {
  computers: () => invoke('reader_computers'),
  pair: (text) => invoke('reader_pair', { text }),
  forget: (id) => invoke('reader_forget', { id }),
  setAddress: (id, address) => invoke('reader_set_address', { id, address }),
  request: (id, operation, body) => invoke('reader_request', { id, operation, body }),
  async scan() {
    // The official scanner plugin, called by its commands so the app needs no JavaScript package for it.
    let { camera } = await invoke<{ camera: Permission }>('plugin:barcode-scanner|check_permissions')
    if (camera !== 'granted') ({ camera } = await invoke<{ camera: Permission }>('plugin:barcode-scanner|request_permissions'))
    if (camera !== 'granted') throw 'CAMERA_DENIED'
    try {
      const result = await invoke<{ content: string }>('plugin:barcode-scanner|scan', { windowed: false, formats: ['QR_CODE'] })
      return result.content
    } catch (error) {
      if (String(error).toLowerCase().includes('cancel')) return null
      throw error
    }
  },
}
