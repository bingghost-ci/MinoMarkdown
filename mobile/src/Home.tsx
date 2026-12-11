import { useState } from 'react'
import { ChevronDown, ChevronRight, Ellipsis, Eye, EyeOff, FileText, FolderOpen, HardDriveDownload, History, KeyRound, Laptop, LoaderCircle, RefreshCw, Wifi } from 'lucide-react'
import { isUnfolded, placeKey, setUnfolded } from './memory'
import type { Syncing } from './prefetch'
import { messageFor, t } from './messages'
import { nameOf, type Reach, type Reader } from './useReader'

/** The codes after which only the password helps: the Mac forgot this phone, or has another certificate now. */
const needsPassword = (reach: Reach | undefined) => reach?.state === 'away' && (reach.code === 'UNAUTHORIZED' || reach.code === 'CERTIFICATE_MISMATCH')

/**
 * The home screen (T148): the paired computers, connected by themselves, each with the folders it shares; the
 * files read lately; the Macs on the Wi-Fi not paired yet, each a tap and a password away; an address typed by hand
 * for a network where Bonjour does not reach; and the documents kept on the phone. The documents open in Mino and
 * the files read lately are folded under one line each until unfolded, and the phone remembers which are.
 * `syncing` says which computers' folders are being saved to the phone (`prefetch.ts`).
 */
export function Home({ reader, syncing = {} }: { reader: Reader; syncing?: Syncing }) {
  const [asking, setAsking] = useState<{ name: string; address: string } | null>(null)
  const [unfolded, setFolds] = useState(() => ({ open: isUnfolded('open'), recent: isUnfolded('recent') }))
  const fold = (name: keyof typeof unfolded) => { setUnfolded(name, !unfolded[name]); setFolds({ ...unfolded, [name]: !unfolded[name] }) }
  const others = (reader.nearby ?? []).filter((mac) => !mac.paired)
  return <>
    <header className="home-bar">
      <h1>Mino 阅读</h1>
      <button type="button" className="tool" aria-label={t('离线文档')} onClick={reader.openOffline}><HardDriveDownload aria-hidden="true" /></button>
    </header>
    {reader.computers.length === 0 && <p className="hint welcome">{t('在同一个 Wi‑Fi 里阅读电脑上 Mino 打开和共享的文件夹。先在电脑的 Mino“设置 → 手机查看”里打开开关、设一个密码。')}</p>}

    {reader.computers.map((computer) => {
      const reach = reader.reach[computer.id]
      const roots = reader.infos[computer.id]?.roots ?? []
      const opened = reach?.state === 'online' ? reader.openFilesOf(computer.id) : []
      const saving = syncing[computer.id]
      return <section key={computer.id} className="computer">
        <div className="computer-head">
          <Laptop aria-hidden="true" />
          <span><strong>{computer.name}</strong><small className={`reach is-${reach?.state ?? 'away'}`}>{reachText(reach)}{saving !== undefined && ` · ${t('正在保存到手机')}${saving > 0 ? `（${t('{n} 篇').replace('{n}', String(saving))}）` : '…'}`}</small></span>
          {reach?.state === 'connecting' ? <LoaderCircle className="spin" aria-hidden="true" /> : reach?.state === 'away' && <button type="button" className="tool" aria-label={t('重新连接')} onClick={() => void reader.connect(computer.id)}><RefreshCw aria-hidden="true" /></button>}
        </div>
        {needsPassword(reach) && <button type="button" className="primary" onClick={() => setAsking({ name: computer.name, address: computer.address ?? '' })}><KeyRound aria-hidden="true" />{t('重新输入密码')}</button>}
        {roots.length === 0 && reach?.state === 'online' && <p className="hint">{t('这台电脑还没有共享文件夹：在电脑的 Mino 里打开一个文件夹，或在“手机查看”里添加。')}</p>}
        {/* The folders stay listed while the Mac is away: their trees were kept on the phone as they were walked. */}
        <ul className="list">
          {opened.length > 0 && <li>
            <button type="button" aria-expanded={unfolded.open} onClick={() => fold('open')}><FileText aria-hidden="true" /><span><strong>{t('在 Mino 里打开着的文档')}</strong></span><span className="count">{opened.length}</span><ChevronDown className="fold-mark" aria-hidden="true" /></button>
            {unfolded.open && <ul className="list open-files">{opened.map((file) => <li key={`${file.root.id}:${file.path}`}>
              <button type="button" onClick={() => reader.openOpened(computer.id, file)}><span><strong>{nameOf(file.path)}</strong><small>{[file.root.name, ...file.path.split('/').slice(0, -1)].join(' › ')}</small></span><ChevronRight aria-hidden="true" /></button>
            </li>)}</ul>}
          </li>}
          {roots.map((root) => <li key={root.id}>
            <button type="button" onClick={() => reader.openRoot(computer.id, root)}><FolderOpen aria-hidden="true" /><span><strong>{root.name}</strong>{root.open && <small>{t('在 Mino 里打开着')}</small>}</span><ChevronRight aria-hidden="true" /></button>
          </li>)}
        </ul>
        <ComputerMore reader={reader} id={computer.id} />
      </section>
    })}

    {reader.recent.length > 0 && <section>
      <button type="button" className="fold-head" aria-expanded={unfolded.recent} onClick={() => fold('recent')}><h2>{t('最近阅读')}</h2><span className="count">{Math.min(reader.recent.length, 8)}</span><ChevronDown className="fold-mark" aria-hidden="true" /></button>
      {unfolded.recent && <ul className="list">{reader.recent.slice(0, 8).map((file) => <li key={placeKey(file.id, file.root.id, file.path)}>
        <button type="button" onClick={() => reader.openRecent(file)}><History aria-hidden="true" /><span><strong>{nameOf(file.path)}</strong><small>{[file.computer, file.root.name, ...file.path.split('/').slice(0, -1)].filter(Boolean).join(' › ')}</small></span><ChevronRight aria-hidden="true" /></button>
      </li>)}</ul>}
    </section>}

    {reader.computers.length > 0 && others.length === 0 && !reader.looking ? <section><ManualAdd reader={reader} label={t('添加其他电脑')} /></section> : <section>
      <div className="section-head">
        <h2>{t('附近的电脑')}</h2>
        <button type="button" className="tool" aria-label={t('重新查找')} disabled={reader.looking} onClick={() => void reader.lookAround()}>{reader.looking ? <LoaderCircle className="spin" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}</button>
      </div>
      {others.length === 0 && <p className="hint">{reader.looking ? t('正在查找同一个 Wi‑Fi 里开着“手机查看”的 Mac…') : t('没有找到其他 Mac。请确认 Mac 上 Mino 开着“手机查看”，或在下面手动输入地址。')}</p>}
      <ul className="list">{others.map((mac) => <li key={mac.id}>
        <button type="button" onClick={() => setAsking({ name: mac.name, address: mac.address })}><Wifi aria-hidden="true" /><span><strong>{mac.name}</strong><small>{mac.address}</small></span><span className="action">{t('连接')}</span></button>
      </li>)}</ul>
      <ManualAdd reader={reader} label={t('手动输入地址')} />
    </section>}

    {asking && <PasswordSheet reader={reader} name={asking.name} address={asking.address} onClose={() => setAsking(null)} />}
  </>
}

function reachText(reach: Reach | undefined) {
  if (!reach || reach.state === 'connecting') return t('正在连接…')
  if (reach.state === 'online') return t('已连接')
  if (reach.code === 'UNAUTHORIZED') return t('电脑移除了这台手机')
  if (reach.code === 'CERTIFICATE_MISMATCH') return t('电脑的身份变了，需要重新输入密码')
  return t('连不上，可以先读离线文档')
}

/** A password typed once: the phone keeps the key the Mac gives for it, never the password. */
function PasswordField({ value, onChange, autoFocus }: { value: string; onChange: (value: string) => void; autoFocus?: boolean }) {
  const [shown, setShown] = useState(false)
  return <span className="password">
    <input type={shown ? 'text' : 'password'} value={value} autoFocus={autoFocus} autoComplete="off" autoCapitalize="off" spellCheck={false} enterKeyHint="go" placeholder={t('电脑上设置的密码')} aria-label={t('密码')} onChange={(event) => onChange(event.target.value)} />
    <button type="button" className="tool" aria-label={shown ? t('隐藏密码') : t('显示密码')} onClick={() => setShown(!shown)}>{shown ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}</button>
  </span>
}

function PasswordSheet({ reader, name, address, onClose }: { reader: Reader; name: string; address: string; onClose: () => void }) {
  const [password, setPassword] = useState('')
  return <div className="sheet-backdrop" onClick={(event) => { if (event.target === event.currentTarget) onClose() }}>
    <form className="sheet connect" onSubmit={(event) => { event.preventDefault(); void reader.pair(address, password).then((paired) => { if (paired) onClose() }) }}>
      <h3>{t('连接 {name}').replace('{name}', name)}</h3>
      <p className="hint">{t('输入在这台电脑的 Mino“设置 → 手机查看”里设置的密码。只需输入一次，之后会自动连接。')}</p>
      <PasswordField value={password} onChange={setPassword} autoFocus />
      {reader.error && <p className="sheet-error" role="alert">{messageFor(reader.error)}</p>}
      <button type="submit" className="primary" disabled={reader.pairing || [...password].length < 4}>{reader.pairing ? t('正在连接…') : t('连接')}</button>
    </form>
  </div>
}

/** An address and a password typed by hand: for the emulator, or a network where Bonjour does not reach. */
function ManualAdd({ reader, label }: { reader: Reader; label: string }) {
  const [address, setAddress] = useState('')
  const [password, setPassword] = useState('')
  return <details className="manual">
    <summary>{label}</summary>
    <form onSubmit={(event) => { event.preventDefault(); void reader.pair(address, password).then((paired) => { if (paired) { setAddress(''); setPassword('') } }) }}>
      <input type="text" inputMode="url" value={address} autoCapitalize="off" spellCheck={false} placeholder="192.168.1.8" aria-label={t('电脑的 IP 地址')} onChange={(event) => setAddress(event.target.value)} />
      <PasswordField value={password} onChange={setPassword} />
      <button type="submit" className="primary" disabled={reader.pairing || !address.trim() || [...password].length < 4}>{reader.pairing ? t('正在连接…') : t('连接')}</button>
    </form>
    <p className="hint">{t('地址在电脑的“手机查看”里能看到。')}</p>
  </details>
}

/** Rarely needed: an address typed for a paired computer, or forgetting it. */
function ComputerMore({ reader, id }: { reader: Reader; id: string }) {
  const [address, setAddress] = useState('')
  return <details className="more-actions">
    <summary aria-label={t('更多')}><Ellipsis aria-hidden="true" /></summary>
    <form onSubmit={(event) => { event.preventDefault(); void reader.setAddress(id, address) }}>
      <input type="text" inputMode="url" value={address} autoCapitalize="off" spellCheck={false} placeholder="192.168.1.8" aria-label={t('电脑的 IP 地址')} onChange={(event) => setAddress(event.target.value)} />
      <button type="submit" disabled={!address.trim()}>{t('改用这个地址')}</button>
    </form>
    <button type="button" className="danger" onClick={() => void reader.forget(id)}>{t('删除这台电脑')}</button>
  </details>
}
