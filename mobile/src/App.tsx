/** Mino Reader's first screen (T143): what it is for, and the way to connect a Mac (T144). */
export function App() {
  return (
    <main className="welcome">
      <h1>Mino 阅读</h1>
      <p>在同一个 Wi‑Fi 里阅读电脑上的 Mino 共享的文件夹。</p>
      <button type="button" className="primary" disabled>扫码连接电脑</button>
      <p className="hint">在电脑上打开 Mino 的“设置 → 手机查看”，打开开关后扫描页面上的二维码。</p>
    </main>
  )
}
