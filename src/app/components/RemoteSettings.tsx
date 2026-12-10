import { useEffect, useState } from 'react'
import { Row, ToggleRow } from './settingsControls'
import { useRemoteViewing, type RemoteViewing } from '../remoteViewing'
import type { Language } from '../i18n'
import './RemoteSettings.css'

/**
 * The Phone Viewing page (T142). It loads only when opened, so its English text lives here and not in the app
 * shell's dictionary (`i18n.ts`), whose entry chunk is at its budget.
 */
const english: Record<string, string> = {
  '开启手机查看': 'Turn On Phone Viewing',
  '同一个 Wi‑Fi 里配对过的手机可以阅读下面共享的文件夹，只能看，不能改。关闭时 Mino 不监听任何网络端口。': 'Phones you paired on the same Wi‑Fi can read the folders shared below; they can read, never change. While this is off, Mino listens on no network port.',
  '正在等待局域网连接…': 'Waiting for a local network…',
  '手机连接的地址：': 'Phones connect to: ',
  '共享的文件夹': 'Shared Folders',
  '手机只能看到这里列出的文件夹，看不到其中的隐藏文件和 Mino 文件栏不显示的文件夹': 'Phones see only the folders listed here, and none of their hidden files or the folders the Mino sidebar leaves out',
  '还没有共享文件夹': 'No folders are shared yet',
  '移除': 'Remove',
  '添加文件夹…': 'Add Folder…',
  '加入打开的文件夹：': 'Add an open folder: ',
  '连接手机': 'Connect a Phone',
  '在手机上打开“Mino 阅读”，点“扫码连接电脑”扫描二维码；手机提交后，Mac 会弹出对话框请你确认': 'Open Mino Reader on the phone, tap “Scan to Connect” and scan the code; when the phone sends it, the Mac asks you to confirm',
  '显示配对二维码': 'Show Pairing Code',
  '先开启手机查看': 'Turn on Phone Viewing first',
  '配对二维码': 'Pairing code',
  '配对码：': 'Code: ',
  '只能配对一台手机，{seconds} 秒后失效': 'Pairs one phone; expires in {seconds} s',
  '收起': 'Hide',
  '已配对的手机': 'Paired Phones',
  '移除后，这台手机立即不能再读取，要用新的二维码重新配对': 'A removed phone can no longer read anything, and must pair again with a new code',
  '还没有配对的手机': 'No phones are paired yet',
  '最近连接：': 'Last connected: ',
  '配对于：': 'Paired: ',
  '开着手机查看时不让 Mac 空闲睡眠': 'Keep the Mac Awake While Phone Viewing Is On',
  '只阻止闲置时自动睡眠；合上屏幕、手动睡眠或电量不足时照常睡眠。默认关闭': 'Stops idle sleep only; closing the lid, choosing Sleep or a low battery still put the Mac to sleep. Off by default',
  '正在阻止空闲睡眠': 'Idle sleep is being prevented',
  '手机查看只在桌面应用中可用。': 'Phone Viewing is available only in the desktop app.',
  '操作没有完成：': 'That did not work: ',
}

/** The messages for the codes the commands return; anything else is shown as it came. */
const errors: Record<string, [string, string]> = {
  REMOTE_OFF: ['先开启手机查看', 'Turn on Phone Viewing first'],
  REMOTE_KEYCHAIN: ['不能读写钥匙串里的证书私钥，请在“钥匙串访问”允许 Mino 后再试', 'The certificate key in the Keychain could not be used. Allow Mino in Keychain Access and try again'],
  TOO_MANY_SHARES: ['最多共享 32 个文件夹', 'At most 32 folders can be shared'],
  NOT_FOUND: ['文件夹已经不在原来的位置', 'The folder is no longer where it was'],
  INVALID_PATH: ['只能共享文件夹', 'Only folders can be shared'],
  OUT_OF_SCOPE: ['这个文件夹已经不在 Mino 里打开', 'That folder is no longer open in Mino'],
  POWER_FAILED: ['macOS 没有接受防止睡眠的请求', 'macOS did not accept the request to stay awake'],
}

function localize(language: Language) {
  return (text: string, values: Record<string, string | number> = {}) => (language === 'en-US' ? english[text] ?? text : text).replace(/\{(\w+)\}/g, (whole, key: string) => String(values[key] ?? whole))
}

function when(seconds: number, language: Language) {
  return seconds > 0 ? new Date(seconds * 1000).toLocaleString(language, { dateStyle: 'medium', timeStyle: 'short' }) : '—'
}

/** The countdown under the code, in whole seconds. */
function useSecondsLeft(until: number | null) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (until === null) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [until])
  return until === null ? 0 : Math.max(0, Math.ceil((until - now) / 1000))
}

export function RemoteSettings({ language }: { language: Language }) {
  return <RemoteSettingsView language={language} remote={useRemoteViewing()} />
}

export function RemoteSettingsView({ language, remote }: { language: Language; remote: RemoteViewing }) {
  const t = localize(language)
  const { view, pairing, busy } = remote
  const secondsLeft = useSecondsLeft(pairing?.until ?? null)
  if (!remote.available) return <p className="settings-note">{t('手机查看只在桌面应用中可用。')}</p>
  if (!view) return null
  const running = view.status.running
  const error = remote.error && (errors[remote.error]?.[language === 'en-US' ? 1 : 0] ?? remote.error)
  return <div className="remote-settings">
    <ToggleRow title={t('开启手机查看')} note={t('同一个 Wi‑Fi 里配对过的手机可以阅读下面共享的文件夹，只能看，不能改。关闭时 Mino 不监听任何网络端口。')} checked={view.enabled} onChange={(checked) => void remote.setEnabled(checked)} />
    {view.enabled && <p className="settings-note remote-address" role="status">{running ? `${t('手机连接的地址：')}${view.status.addresses.map((address) => address.includes(':') ? `[${address}]:${view.status.port}` : `${address}:${view.status.port}`).join('  ')}` : t('正在等待局域网连接…')}</p>}
    {error && <p className="settings-note remote-error" role="alert">{t('操作没有完成：')}{error}</p>}

    <div className="settings-section-heading"><strong>{t('共享的文件夹')}</strong><small>{t('手机只能看到这里列出的文件夹，看不到其中的隐藏文件和 Mino 文件栏不显示的文件夹')}</small></div>
    {view.folders.length === 0 && <p className="settings-note">{t('还没有共享文件夹')}</p>}
    <ul className="remote-list" aria-label={t('共享的文件夹')}>
      {view.folders.map((folder) => <li key={folder.id}><span><strong>{folder.name}</strong><small title={folder.path}>{folder.path}</small></span><button type="button" disabled={busy} onClick={() => void remote.unshareFolder(folder.id)}>{t('移除')}</button></li>)}
    </ul>
    <div className="settings-model-tools remote-add">
      {view.openFolders.length > 0 && <span>{t('加入打开的文件夹：')}{view.openFolders.map((folder) => <button key={folder.id} type="button" disabled={busy} title={folder.path} onClick={() => void remote.shareOpenFolder(folder.id)}>{folder.name}</button>)}</span>}
      <button type="button" disabled={busy} onClick={() => void remote.pickFolder()}>{t('添加文件夹…')}</button>
    </div>

    <div className="settings-section-heading"><strong>{t('连接手机')}</strong><small>{t('在手机上打开“Mino 阅读”，点“扫码连接电脑”扫描二维码；手机提交后，Mac 会弹出对话框请你确认')}</small></div>
    {pairing
      ? <div className="remote-pairing">
        <img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(pairing.svg)}`} alt={t('配对二维码')} width={200} height={200} />
        <div><p>{t('配对码：')}<code>{pairing.code}</code></p><p className="settings-note">{t('只能配对一台手机，{seconds} 秒后失效', { seconds: secondsLeft })}</p><button type="button" onClick={remote.hidePairing}>{t('收起')}</button></div>
      </div>
      : <Row title={t('显示配对二维码')} note={running ? undefined : t('先开启手机查看')}><span className="settings-key"><button type="button" disabled={!running || busy} onClick={() => void remote.showPairing()}>{t('显示配对二维码')}</button></span></Row>}

    <div className="settings-section-heading"><strong>{t('已配对的手机')}</strong><small>{t('移除后，这台手机立即不能再读取，要用新的二维码重新配对')}</small></div>
    {view.devices.length === 0 && <p className="settings-note">{t('还没有配对的手机')}</p>}
    <ul className="remote-list" aria-label={t('已配对的手机')}>
      {view.devices.map((device) => <li key={device.id}><span><strong>{device.name}</strong><small>{t('最近连接：')}{when(device.lastSeen, language)} · {t('配对于：')}{when(device.pairedAt, language)}</small></span><button type="button" disabled={busy} onClick={() => void remote.removeDevice(device.id)}>{t('移除')}</button></li>)}
    </ul>

    <div className="settings-section-heading" />
    <ToggleRow title={t('开着手机查看时不让 Mac 空闲睡眠')} note={view.awakeHeld ? t('正在阻止空闲睡眠') : t('只阻止闲置时自动睡眠；合上屏幕、手动睡眠或电量不足时照常睡眠。默认关闭')} checked={view.keepAwake} onChange={(checked) => void remote.setKeepAwake(checked)} />
  </div>
}
