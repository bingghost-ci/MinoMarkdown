// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { OWN_VOICE, PAUSES, rangeOf, readablePage, sleepLabel, splitSentences, spokenText, voiceLabel } from '../mobile/src/speech'

const pieces = (text: string) => splitSentences(text).map(([start, end]) => text.slice(start, end))

describe('reading aloud (T149)', () => {
  it('cuts text into sentences at Chinese and Western ends, keeping closing quotes', () => {
    expect(pieces('今天天气很好。我们去公园吧！“好啊？”他说。')).toEqual(['今天天气很好。', '我们去公园吧！', '“好啊？”', '他说。'])
    expect(pieces('It works. Version 1.5 is out! Done')).toEqual(['It works.', 'Version 1.5 is out!', 'Done'])
    expect(pieces('  \n  ')).toEqual([])
  })

  it('cuts a very long sentence at a comma', () => {
    const long = `${'这是一个很长的分句'.repeat(5)}，${'后面还有更长的内容'.repeat(10)}。`
    const parts = pieces(long)
    expect(parts.length).toBeGreaterThan(1)
    expect(parts[0].endsWith('，')).toBe(true)
    expect(parts.join('')).toBe(long)
  })

  it('says addresses, emoji, dashes and ranges the way a person would', () => {
    expect(spokenText('详见 https://example.com/a?b=1 这里', 'zh')).toBe('详见 链接 这里')
    expect(spokenText('完成了✅🎉', 'zh')).toBe('完成了')
    expect(spokenText('他说——走吧', 'zh')).toBe('他说，走吧')
    expect(spokenText('3~5 天', 'zh')).toBe('3到5 天')
    expect(spokenText('**重点**', 'zh')).toBe('重点')
    expect(spokenText('🎉 —— ', 'zh')).toBeNull()
    expect(spokenText('发布时间：2024-11-19T09:56:51.000Z', 'zh')).toBe('发布时间：2024年11月19日 9点56分')
    expect(spokenText('收藏于 2026-11-29 12:00:59', 'zh')).toBe('收藏于 2026年11月29日 12点')
    expect(spokenText('回复 7 · 转发 24', 'zh')).toBe('回复 7，转发 24')
  })

  it('reads the prose of a page and leaves out code, tables, formulas and footnote marks', () => {
    document.documentElement.lang = 'zh-CN'
    document.body.innerHTML = `<article class="mino-doc">
      <h1>标题</h1>
      <p>第一句。第二句<sup><a data-footnote-ref href="#fn1">1</a></sup>！</p>
      <pre><code>const x = 1;</code></pre>
      <table><tr><td>表格</td></tr></table>
      <ul><li>条目一<ul><li>子条目</li></ul></li></ul>
      <p>公式 <span class="katex">x^2</span> 在这里。</p>
    </article>`
    const { lang, sentences, marks } = readablePage(document)
    expect(lang).toBe('zh')
    expect(sentences.map((sentence) => sentence.text)).toEqual(['标题', '第一句。', '第二句！', '条目一', '子条目', '公式 在这里。'])
    expect(sentences[0]).toMatchObject({ slow: true, pause: PAUSES.heading })
    expect(sentences[1].pause).toBe(PAUSES.sentence)
    expect(sentences[2].pause).toBe(PAUSES.paragraph)
    expect(sentences[3].pause).toBe(PAUSES.item)
    // Each sentence can be marked in the page where it lies (a footnote mark inside it is covered, not said).
    expect(rangeOf(marks[2])?.toString()).toBe('第二句1！')
    expect(rangeOf(marks[5])?.toString()).toBe('公式 x^2 在这里。')
  })

  it('names Mino’s own voice plainly and numbers the system’s', () => {
    const voices = [{ name: OWN_VOICE, lang: 'zh-CN', quality: 1000 }, { name: 'cmn-cn-x-ccc-local', lang: 'zh-CN', quality: 400 }]
    expect(voiceLabel(voices[0], voices, 'zh')).toBe('Mino 自然声音（中文）')
    expect(voiceLabel(voices[1], voices, 'zh')).toContain('声音 2')
  })

  it('splits names run together into their words', () => {
    expect(spokenText('用 OpenClaw 和 iPhone 读', 'zh')).toBe('用 Open Claw 和 i Phone 读')
    expect(spokenText('发布时间（UTC）：见《指南》', 'zh')).toBe('发布时间 U T C ：见 指南')
    expect(spokenText('接入了 AI 日报 (@carson)', 'zh')).toBe('接入了 A I 日报 carson')
    expect(spokenText('An AI digest', 'en')).toBe('An AI digest')
  })

  it('shows the sleep timer in minutes, and in seconds in the last one', () => {
    expect(sleepLabel(30 * 60)).toBe('30′')
    expect(sleepLabel(61)).toBe('2′')
    expect(sleepLabel(42)).toBe('42″')
  })

  it('reads English pages in English', () => {
    document.documentElement.lang = 'en'
    document.body.innerHTML = '<article class="mino-doc"><p>Hello there.</p></article>'
    expect(readablePage(document).lang).toBe('en')
  })
})
