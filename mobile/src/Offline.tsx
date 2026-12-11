import { useState } from 'react'
import { ChevronLeft, FileText, Square, SquareCheckBig, Trash } from 'lucide-react'
import type { OfflineEntry } from './api'
import { placeKey } from './memory'
import { language, t } from './messages'
import { nameOf, type Reader } from './useReader'

const keyOf = (entry: OfflineEntry) => placeKey(entry.id, entry.root, entry.path)

/** Bytes as the list shows them. */
export function sizeText(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export const savedAt = (seconds: number) => new Date(seconds * 1000).toLocaleString(language() === 'en' ? 'en' : 'zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })

/**
 * The documents kept on the phone (T148): every document read is kept with its images, so it can be read while
 * its computer is away. Here they are listed, opened, and deleted one at a time, several at once, or all.
 */
export function OfflineView({ reader }: { reader: Reader }) {
  const [choosing, setChoosing] = useState(false)
  const [chosen, setChosen] = useState<string[]>([])
  const [confirm, setConfirm] = useState<{ entries: OfflineEntry[] } | { all: true } | null>(null)
  const entries = reader.offline
  const total = entries?.reduce((sum, entry) => sum + entry.size, 0) ?? 0
  const picked = entries?.filter((entry) => chosen.includes(keyOf(entry))) ?? []
  const pick = (entry: OfflineEntry) => setChosen((current) => current.includes(keyOf(entry)) ? current.filter((key) => key !== keyOf(entry)) : [...current, keyOf(entry)])
  const stopChoosing = () => { setChoosing(false); setChosen([]) }
  async function confirmed() {
    if (!confirm) return
    if ('all' in confirm) await reader.clearCopies()
    else await reader.deleteCopies(confirm.entries)
    setConfirm(null)
    stopChoosing()
  }
  return <>
    <header className="bar">
      <button type="button" className="back" aria-label={t('返回')} onClick={reader.back}><ChevronLeft aria-hidden="true" /></button>
      <h1>{t('离线文档')}</h1>
      {entries && entries.length > 0 && <button type="button" className="text-button" onClick={() => choosing ? stopChoosing() : setChoosing(true)}>{choosing ? t('完成') : t('选择')}</button>}
    </header>
    {!entries && <p className="hint" role="status">{t('读取中…')}</p>}
    {entries && entries.length === 0 && <p className="hint">{t('还没有离线文档。读过的文档会自动保存在手机上，电脑不在时也能读。')}</p>}
    {entries && entries.length > 0 && <>
      <div className="offline-summary">
        <span>{t('{n} 篇，共 {size}').replace('{n}', String(entries.length)).replace('{size}', sizeText(total))}</span>
        {!choosing && <button type="button" className="danger-text" onClick={() => setConfirm({ all: true })}>{t('全部删除')}</button>}
        {choosing && <button type="button" className="text-button" onClick={() => setChosen(picked.length === entries.length ? [] : entries.map(keyOf))}>{picked.length === entries.length ? t('全不选') : t('全选')}</button>}
      </div>
      <ul className="list offline-list">{entries.map((entry) => {
        const on = chosen.includes(keyOf(entry))
        return <li key={keyOf(entry)} className={on ? 'is-chosen' : undefined}>
          <button type="button" aria-pressed={choosing ? on : undefined} onClick={() => choosing ? pick(entry) : reader.openCopy(entry)}>
            {choosing ? (on ? <SquareCheckBig className="check" aria-hidden="true" /> : <Square aria-hidden="true" />) : <FileText aria-hidden="true" />}
            <span><strong>{nameOf(entry.path)}</strong><small>{[entry.computer, entry.rootName, ...entry.path.split('/').slice(0, -1)].filter(Boolean).join(' › ')}</small><small>{savedAt(entry.saved)} · {sizeText(entry.size)}</small></span>
          </button>
          {!choosing && <button type="button" className="tool" aria-label={t('删除')} onClick={() => setConfirm({ entries: [entry] })}><Trash aria-hidden="true" /></button>}
        </li>
      })}</ul>
      {choosing && <div className="action-bar"><button type="button" className="danger-fill" disabled={picked.length === 0} onClick={() => setConfirm({ entries: picked })}>{t('删除所选（{n}）').replace('{n}', String(picked.length))}</button></div>}
    </>}
    {confirm && <div className="sheet-backdrop" onClick={(event) => { if (event.target === event.currentTarget) setConfirm(null) }}>
      <section className="sheet confirm" role="alertdialog" aria-label={t('删除')}>
        <p>{'all' in confirm ? t('删除手机上的全部离线文档和最近阅读记录？电脑上的文件不受影响。')
          : confirm.entries.length === 1 ? t('删除“{name}”的离线副本？电脑上的文件不受影响。').replace('{name}', nameOf(confirm.entries[0].path))
          : t('删除这 {n} 篇离线文档？电脑上的文件不受影响。').replace('{n}', String(confirm.entries.length))}</p>
        <div className="row"><button type="button" onClick={() => setConfirm(null)}>{t('取消')}</button><button type="button" className="danger-fill" onClick={() => void confirmed()}>{t('删除')}</button></div>
      </section>
    </div>}
  </>
}
