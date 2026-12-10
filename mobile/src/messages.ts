import { translate } from '../../src/app/i18n'

/**
 * What the phone says when something does not work (T144, product plan §1.4): each error code the Mac or the
 * phone's Rust side gives, as a sentence that says what to do. Chinese and English; the phone's language decides.
 */
export type Language = 'zh' | 'en'

export const language = (): Language => typeof navigator !== 'undefined' && !navigator.language.toLowerCase().startsWith('zh') ? 'en' : 'zh'

const messages: Record<string, [string, string]> = {
  UNREACHABLE: ['连不上这台电脑。请确认手机和电脑在同一个 Wi‑Fi，电脑没有睡眠，Mino 开着且“手机查看”已打开。', 'Can’t reach this computer. Check that the phone and computer are on the same Wi‑Fi, the computer is awake, and Mino is open with Phone Viewing on.'],
  CERTIFICATE_MISMATCH: ['这个地址上的不是配对过的那台电脑（或者电脑上的 Mino 重新生成了证书）。请重新扫码配对。', 'The computer at this address is not the one you paired (or Mino made a new certificate). Scan the code again to pair.'],
  UNAUTHORIZED: ['这台电脑已经移除了本机。请在电脑的“手机查看”里重新显示二维码并扫码。', 'This computer has removed this phone. Show the pairing code in Phone Viewing on the computer and scan it again.'],
  PAIRING_DENIED: ['配对没有成功：配对码不对，或电脑上点了“拒绝”，或 2 分钟内没有确认。请重新显示二维码再扫。', 'Pairing failed: the code was wrong, the computer said no, or no one answered within 2 minutes. Show a new code and scan again.'],
  PAIRING_CLOSED: ['配对码已经失效。请在电脑上重新显示二维码。', 'The pairing code has expired. Show a new one on the computer.'],
  INVALID_PAIRING: ['这不是 Mino 的配对二维码。请扫描电脑上“设置 → 手机查看”里的二维码。', 'This isn’t a Mino pairing code. Scan the code in Settings › Phone Viewing on the computer.'],
  UPGRADE_DESKTOP: ['电脑上的 Mino 版本太旧，请先更新电脑上的 Mino。', 'Mino on the computer is too old. Update it first.'],
  UPGRADE_MOBILE: ['“Mino 阅读”版本太旧，请先更新手机上的应用。', 'Mino Reader is too old. Update the app first.'],
  CAMERA_DENIED: ['没有相机权限，无法扫码。请在系统设置里允许“Mino 阅读”使用相机。', 'Without camera access the code can’t be scanned. Allow Mino Reader to use the camera in Settings.'],
  KEYSTORE_FAILED: ['手机没能读取保存的配对信息，请重新扫码配对。', 'The phone couldn’t read the saved pairing. Scan the code again.'],
  TOO_MANY_COMPUTERS: ['最多配对 16 台电脑，请先删除一台。', 'At most 16 computers can be paired. Remove one first.'],
  INVALID_ADDRESS: ['地址的格式不对。请填 IP 地址，例如 192.168.1.8 或 192.168.1.8:53847。', 'That address isn’t valid. Enter an IP address such as 192.168.1.8 or 192.168.1.8:53847.'],
  UNKNOWN_COMPUTER: ['找不到这台电脑的配对信息。', 'This computer’s pairing is missing.'],
  OUT_OF_SCOPE: ['这个文件夹已经不再共享给手机。', 'This folder is no longer shared with phones.'],
  NOT_FOUND: ['文件已经不在了：可能被移动、改名或删除。', 'The file is gone: it may have been moved, renamed or deleted.'],
  FILE_TOO_LARGE: ['文件太大，不能在手机上打开。', 'The file is too large to open on the phone.'],
  UNSUPPORTED_FORMAT: ['手机上打不开这种文件。', 'This kind of file can’t be opened on the phone.'],
  TOO_MANY_REQUESTS: ['请求太频繁，请稍等一下再试。', 'Too many requests. Wait a moment and try again.'],
  INVALID_QUERY: ['搜索词太长或为空。', 'The search is empty or too long.'],
}

/** The sentence for an error, or a general one with the code for anything unforeseen. */
export function messageFor(error: unknown, lang: Language = language()): string {
  const code = String(error)
  const known = messages[code]
  if (known) return known[lang === 'en' ? 1 : 0]
  return lang === 'en' ? `Something went wrong (${code}). Try again.` : `出了点问题（${code}），请重试。`
}

/** The screens' own text. */
const words: Record<string, string> = {
  '扫码连接电脑': 'Scan to Connect a Computer',
  '在同一个 Wi‑Fi 里阅读电脑上的 Mino 共享的文件夹。': 'Read the folders Mino shares from your computer, on the same Wi‑Fi.',
  '在电脑上打开 Mino 的“设置 → 手机查看”，打开开关后扫描页面上的二维码。': 'On the computer, open Settings › Phone Viewing in Mino, turn it on, and scan the code shown there.',
  '我的电脑': 'My Computers',
  '正在等待电脑确认…请在电脑上点“允许”。': 'Waiting for the computer… Click “Allow” on it.',
  '手动输入配对内容': 'Enter Pairing Text',
  '配对': 'Pair',
  '返回': 'Back',
  '共享的文件夹': 'Shared Folders',
  '这台电脑还没有共享文件夹。请在电脑的“手机查看”里添加。': 'This computer shares no folders yet. Add some in Phone Viewing on the computer.',
  '空文件夹': 'Empty folder',
  '加载更多': 'Load More',
  '正在连接…': 'Connecting…',
  '重试': 'Try Again',
  '手动填写地址': 'Enter Address',
  '保存': 'Save',
  '删除这台电脑': 'Remove This Computer',
  '电脑的 IP 地址': 'The computer’s IP address',
  '上次连接：': 'Last reached at ',
  '读取中…': 'Loading…',
  '排版中…': 'Laying out…',
  '目录': 'Contents',
  '阅读设置': 'Reading Settings',
  '阿': 'Aa',
  '字号': 'Text Size',
  '缩小': 'Smaller',
  '放大': 'Larger',
  '日夜': 'Day & Night',
  '跟随系统': 'Follow System',
  '日间': 'Day',
  '夜间': 'Night',
  '风格': 'Style',
  '版式': 'Layout',
  '这些改动只在这台手机上。': 'These changes stay on this phone.',
  '现在用的是电脑上的阅读设置。': 'Using the computer’s reading settings.',
  '恢复电脑上的设置': 'Use the Computer’s Settings',
  '最近阅读': 'Recently Read',
  '搜索': 'Search',
  '在这里搜索：': 'Search in ',
  '搜索中…': 'Searching…',
  '没有找到。': 'Nothing found.',
  '第 {n} 行': 'line {n}',
  '结果太多，只列出了前面的一部分。': 'Too many results; only the first ones are listed.',
  '离线副本，可能不是最新': 'Offline copy, may not be the latest',
  '保存于 ': 'Saved ',
  '重新连接': 'Reconnect',
  '文件已更新，点此刷新': 'The file has changed. Tap to refresh.',
}

/** The screens' text, then the desktop's own words for what the two apps share (style and layout names). */
export function t(text: string, lang: Language = language()): string { return lang === 'en' ? words[text] ?? translate(text, 'en-US') : text }
