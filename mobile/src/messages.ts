import { translate } from '../../src/app/i18n'

/**
 * What the phone says when something does not work (T144, T148, product plan §1.4): each error code the Mac or the
 * phone's Rust side gives, as a sentence that says what to do. Chinese and English; the phone's language decides.
 */
export type Language = 'zh' | 'en'

export const language = (): Language => typeof navigator !== 'undefined' && !navigator.language.toLowerCase().startsWith('zh') ? 'en' : 'zh'

const messages: Record<string, [string, string]> = {
  UNREACHABLE: ['连不上这台电脑。请确认手机和电脑在同一个 Wi‑Fi，电脑没有睡眠，Mino 开着且“手机查看”已打开。', 'Can’t reach this computer. Check that the phone and computer are on the same Wi‑Fi, the computer is awake, and Mino is open with Phone Viewing on.'],
  CERTIFICATE_MISMATCH: ['这个地址上的不是连过的那台电脑（或者电脑上的 Mino 换了证书）。请重新输入密码连接。', 'The computer at this address is not the one you connected to (or Mino changed its certificate). Enter the password again to connect.'],
  UNAUTHORIZED: ['这台电脑已经移除了本机。请重新输入密码连接。', 'This computer has removed this phone. Enter the password again to connect.'],
  WRONG_PASSWORD: ['密码不对。请输入电脑上 Mino“设置 → 手机查看”里设置的密码。', 'Wrong password. Enter the one set in Mino’s Settings › Phone Viewing on the computer.'],
  PASSWORD_NOT_SET: ['这台电脑还没有设置密码。请先在电脑的 Mino“设置 → 手机查看”里设一个密码。', 'This computer has no password yet. Set one in Mino’s Settings › Phone Viewing on the computer first.'],
  UPGRADE_DESKTOP: ['电脑上的 Mino 版本太旧，请先更新电脑上的 Mino。', 'Mino on the computer is too old. Update it first.'],
  UPGRADE_MOBILE: ['“Mino 阅读”版本太旧，请先更新手机上的应用。', 'Mino Reader is too old. Update the app first.'],
  KEYSTORE_FAILED: ['手机没能读取保存的连接信息，请重新输入密码连接。', 'The phone couldn’t read the saved connection. Enter the password again.'],
  TOO_MANY_COMPUTERS: ['最多连接 16 台电脑，请先删除一台。', 'At most 16 computers can be connected. Remove one first.'],
  INVALID_ADDRESS: ['地址的格式不对。请填 IP 地址，例如 192.168.1.8 或 192.168.1.8:47615。', 'That address isn’t valid. Enter an IP address such as 192.168.1.8 or 192.168.1.8:47615.'],
  UNKNOWN_COMPUTER: ['找不到这台电脑的连接信息。', 'This computer’s connection is missing.'],
  OUT_OF_SCOPE: ['这个文件夹已经不再共享给手机（可能在 Mino 里关掉了）。', 'This folder is no longer shared with phones (it may have been closed in Mino).'],
  NOT_FOUND: ['文件已经不在了：可能被移动、改名或删除。', 'The file is gone: it may have been moved, renamed or deleted.'],
  FILE_TOO_LARGE: ['文件太大，不能在手机上打开。', 'The file is too large to open on the phone.'],
  UNSUPPORTED_FORMAT: ['手机上打不开这种文件。', 'This kind of file can’t be opened on the phone.'],
  TOO_MANY_REQUESTS: ['请求太频繁，或密码错得太多。请过几分钟再试。', 'Too many requests, or too many wrong passwords. Try again in a few minutes.'],
  INVALID_QUERY: ['搜索词太长或为空。', 'The search is empty or too long.'],
  DELETE_NOT_ALLOWED: ['这台电脑不允许手机删除文件。可以在电脑的 Mino“设置 → 手机查看”里打开“允许手机删除文件”。', 'This computer doesn’t let phones delete files. Turn on “Let Phones Delete Files” in Mino’s Settings › Phone Viewing on the computer.'],
  TRASH_FAILED: ['电脑没能把它移到废纸篓。', 'The computer couldn’t move it to the Trash.'],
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
  '在同一个 Wi‑Fi 里阅读电脑上的 Mino 共享的文件夹。': 'Read the folders Mino shares from your computer, on the same Wi‑Fi.',
  '在同一个 Wi‑Fi 里阅读电脑上 Mino 打开和共享的文件夹。先在电脑的 Mino“设置 → 手机查看”里打开开关、设一个密码。': 'Read the folders Mino has open or shares on your computer, on the same Wi‑Fi. First turn on Settings › Phone Viewing in Mino on the computer and set a password.',
  '离线文档': 'Offline Documents',
  '正在连接…': 'Connecting…',
  '已连接': 'Connected',
  '电脑移除了这台手机': 'The computer removed this phone',
  '电脑的身份变了，需要重新输入密码': 'The computer’s identity changed; enter the password again',
  '连不上，可以先读离线文档': 'Can’t reach it; offline documents can still be read',
  '重新连接': 'Reconnect',
  '重新输入密码': 'Enter the Password Again',
  '这台电脑还没有共享文件夹：在电脑的 Mino 里打开一个文件夹，或在“手机查看”里添加。': 'This computer shares no folders yet: open a folder in Mino on the computer, or add one in Phone Viewing.',
  '在 Mino 里打开着': 'Open in Mino',
  '在 Mino 里打开着的文档': 'Documents Open in Mino',
  '正在保存到手机': 'Saving to the phone',
  '{n} 篇': '{n} documents',
  '最近阅读': 'Recently Read',
  '附近的电脑': 'Computers Nearby',
  '重新查找': 'Look Again',
  '正在查找同一个 Wi‑Fi 里开着“手机查看”的 Mac…': 'Looking for Macs with Phone Viewing on, on this Wi‑Fi…',
  '没有找到其他 Mac。请确认 Mac 上 Mino 开着“手机查看”，或在下面手动输入地址。': 'No other Mac found. Check that Phone Viewing is on in Mino on the Mac, or enter its address below.',
  '连接': 'Connect',
  '连接 {name}': 'Connect to {name}',
  '输入在这台电脑的 Mino“设置 → 手机查看”里设置的密码。只需输入一次，之后会自动连接。': 'Enter the password set in Mino’s Settings › Phone Viewing on this computer. You enter it once; after that the phone connects by itself.',
  '电脑上设置的密码': 'The password set on the computer',
  '密码': 'Password',
  '显示密码': 'Show Password',
  '隐藏密码': 'Hide Password',
  '手动输入地址': 'Enter an Address',
  '添加其他电脑': 'Add Another Computer',
  '地址在电脑的“手机查看”里能看到。': 'The address is shown in Phone Viewing on the computer.',
  '电脑的 IP 地址': 'The computer’s IP address',
  '更多': 'More',
  '改用这个地址': 'Use This Address',
  '删除这台电脑': 'Remove This Computer',
  '返回': 'Back',
  '空文件夹': 'Empty folder',
  '加载更多': 'Load More',
  '重试': 'Try Again',
  '读取中…': 'Loading…',
  '排版中…': 'Laying out…',
  '目录': 'Contents',
  '阅读设置': 'Reading Settings',
  '阿': 'Aa',
  '字号': 'Text Size',
  '缩小': 'Smaller',
  '放大': 'Larger',
  '行距': 'Line Spacing',
  '日夜': 'Day & Night',
  '跟随系统': 'Follow System',
  '日间': 'Day',
  '夜间': 'Night',
  '风格': 'Style',
  '版式': 'Layout',
  '这些改动只在这台手机上。': 'These changes stay on this phone.',
  '现在用的是电脑上的阅读设置。': 'Using the computer’s reading settings.',
  '恢复电脑上的设置': 'Use the Computer’s Settings',
  '阅读进度': 'Reading progress',
  '关闭': 'Close',
  '双指缩放，拖动查看；双击放大或还原': 'Pinch to zoom, drag to move; double-tap to zoom in or back',
  '搜索': 'Search',
  '在这里搜索：': 'Search in ',
  '搜索中…': 'Searching…',
  '没有找到。': 'Nothing found.',
  '第 {n} 行': 'line {n}',
  '结果太多，只列出了前面的一部分。': 'Too many results; only the first ones are listed.',
  '离线副本，可能不是最新': 'Offline copy, may not be the latest',
  '保存于 ': 'Saved ',
  '文件已更新，点此刷新': 'The file has changed. Tap to refresh.',
  '选择': 'Select',
  '完成': 'Done',
  '{n} 篇，共 {size}': '{n} documents, {size}',
  '全部删除': 'Delete All',
  '全选': 'Select All',
  '全不选': 'Select None',
  '删除': 'Delete',
  '取消': 'Cancel',
  '删除所选（{n}）': 'Delete Selected ({n})',
  '还没有离线文档。读过的文档会自动保存在手机上，电脑不在时也能读。': 'No offline documents yet. Every document you read is kept on the phone, to read while the computer is away.',
  '删除手机上的全部离线文档和最近阅读记录？电脑上的文件不受影响。': 'Delete all offline documents and the recently read list on this phone? The files on the computer stay as they are.',
  '删除“{name}”的离线副本？电脑上的文件不受影响。': 'Delete the offline copy of “{name}”? The file on the computer stays as it is.',
  '删除这 {n} 篇离线文档？电脑上的文件不受影响。': 'Delete these {n} offline documents? The files on the computer stay as they are.',
  '在电脑上删除': 'Delete on the Computer',
  '把“{name}”移到电脑的废纸篓？': 'Move “{name}” to the computer’s Trash?',
  '把文件夹“{name}”和其中的全部文件移到电脑的废纸篓？': 'Move the folder “{name}” and everything in it to the computer’s Trash?',
  '电脑上和手机上的都会删除，可以在电脑的废纸篓里找回。': 'It goes from the computer and the phone; it can be put back from the computer’s Trash.',
  '长按文件或文件夹，可以在电脑上删除。': 'Touch and hold a file or folder to delete it on the computer.',
}

/** The screens’ text, then the desktop's own words for what the two apps share (style and layout names). */
export function t(text: string, lang: Language = language()): string { return lang === 'en' ? words[text] ?? translate(text, 'en-US') : text }
