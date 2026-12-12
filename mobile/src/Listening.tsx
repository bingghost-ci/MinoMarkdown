import { useEffect, useRef, useState } from 'react'
import { Minus, Moon, Pause, Play, Plus, SkipBack, SkipForward, SlidersHorizontal, TextCursorInput, Volume2, X } from 'lucide-react'
import { messageFor, t } from './messages'
import type { ShownPage } from './Reading'
import {
  firstVisible, loadSpeechSettings, markSentence, PITCHES, RATES, rangeOf, readablePage, saveSpeechSettings, SLEEP_MINUTES, sleepLabel, voiceLabel,
  type Mark, type SpeechApi, type SpeechLanguage, type SpeechSettings, type SpeechStatus, type Voice,
} from './speech'

/** How often the page asks where the reading is: often enough that the mark keeps up with the voice. */
const POLL_MS = 350
/** After the reader touches the page, it is not scrolled to follow the voice for this long. */
const HANDS_OFF_MS = 5000
/** Where the sentence being read is kept on screen, as a fraction of its height from the top. */
const FOLLOW_AT = 0.3

export type Listening = {
  active: boolean; status: SpeechStatus; error: string | null
  begin: () => void; toggle: () => void; step: (by: number) => void; fromHere: () => void; end: () => void
  settings: SpeechSettings; lang: SpeechLanguage; change: (next: Partial<SpeechSettings>) => void
  voices: () => Promise<Voice[]>; preview: (voice: string | null) => void
  /** Seconds the sleep timer has left (0: none), and setting it (0 clears it). */
  sleepLeft: number; sleep: (minutes: number) => void
}

/**
 * Reading the page in the frame aloud (T149). `shown` is the page last put in the frame (a new object for each), `top` how far
 * down the top bar reaches, `place` names the file: opening another stops the reading, as does leaving it.
 */
export function useListening(api: SpeechApi | null, shown: ShownPage | null, title: string, place: string, top: number): Listening {
  const page = shown?.document ?? null
  const [active, setActive] = useState(false)
  const [status, setStatus] = useState<SpeechStatus>('idle')
  const [error, setError] = useState<string | null>(null)
  const [settings, setSettings] = useState(loadSpeechSettings)
  const [lang, setLang] = useState<SpeechLanguage>('zh')
  const [sleepLeft, setSleepLeft] = useState(0)
  const marks = useRef<Mark[]>([])
  const seq = useRef(-1)
  const index = useRef(-1)
  const touched = useRef(0)
  const activeRef = useRef(false)
  activeRef.current = active

  const call = async (args: { action: string } & Record<string, unknown>) => {
    if (!api) return null
    try { const state = await api.call(args); setError(null); return state } catch (reason) { setError(String(reason)); return null }
  }

  /** Marks sentence `at` and brings it into view, unless the reader has just moved the page. */
  const show = (at: number, follow: boolean) => {
    index.current = at
    if (!page) return
    const mark = marks.current[at] ?? null
    markSentence(page, mark)
    if (!mark || !follow || Date.now() - touched.current < HANDS_OFF_MS) return
    const view = page.defaultView
    const scroller = page.scrollingElement
    const box = rangeOf(mark)?.getBoundingClientRect() ?? mark.element.getBoundingClientRect()
    if (!view || !scroller) return
    if (box.top < top || box.bottom > view.innerHeight * 0.72) scroller.scrollTo({ top: scroller.scrollTop + box.top - view.innerHeight * FOLLOW_AT, behavior: 'smooth' })
  }

  const end = () => {
    if (activeRef.current) void call({ action: 'stop' })
    setActive(false)
    setStatus('idle')
    setSleepLeft(0)
    seq.current = -1
    index.current = -1
    if (page) markSentence(page, null)
  }

  /** Reads the page from sentence `from`, or from the first one on screen. */
  const startAt = async (from?: number) => {
    if (!page) return
    const read = readablePage(page)
    marks.current = read.marks
    setLang(read.lang)
    if (read.sentences.length === 0) { setError('NOTHING_TO_READ'); return }
    const at = from ?? firstVisible(read.marks, top)
    const state = await call({ action: 'start', sentences: read.sentences, index: at, title, lang: read.lang, voice: settings.voice, rate: settings.rate, pitch: settings.pitch })
    if (!state) return
    seq.current = state.seq
    setActive(true)
    setStatus(state.status)
    touched.current = 0
    show(at, true)
  }

  // Where the reading is, asked while it goes on; the voice runs in the phone's engine even when this page sleeps.
  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => {
      void call({ action: 'state' }).then((state) => {
        if (!state || !activeRef.current) return
        if (state.seq !== seq.current || state.status === 'idle') { setActive(false); setStatus('idle'); setSleepLeft(0); if (page) markSentence(page, null); return }
        setStatus(state.status)
        setSleepLeft(state.sleepLeft ?? 0)
        if (state.index !== index.current) show(state.index, state.status === 'speaking')
      })
    }, POLL_MS)
    return () => window.clearInterval(timer)
  }, [active, page])

  // A new page in the frame (another size or style of the same file): its sentences are found again and marked.
  useEffect(() => {
    if (!page) return
    const onTouch = () => { touched.current = Date.now() }
    page.addEventListener('touchstart', onTouch, { passive: true })
    if (activeRef.current) { marks.current = readablePage(page).marks; show(index.current, false) }
    return () => page.removeEventListener('touchstart', onTouch)
  }, [shown])

  // Another file, or leaving this one, ends the reading.
  useEffect(() => () => {
    if (!activeRef.current) return
    void api?.call({ action: 'stop' }).catch(() => undefined)
    activeRef.current = false
    seq.current = -1
    index.current = -1
    setActive(false)
    setStatus('idle')
  }, [place])

  const change = (next: Partial<SpeechSettings>) => {
    const merged = { ...settings, ...next }
    setSettings(merged)
    saveSpeechSettings(merged)
    if (activeRef.current) void call({ action: 'configure', voice: merged.voice, rate: merged.rate, pitch: merged.pitch })
  }

  return {
    active, status, error, settings, lang, change, end, sleepLeft,
    sleep: (minutes) => void call({ action: 'sleep', minutes }).then((state) => { if (state) setSleepLeft(state.sleepLeft ?? 0) }),
    begin: () => void startAt(),
    fromHere: () => void (async () => {
      if (!page) return
      marks.current = readablePage(page).marks
      const at = firstVisible(marks.current, top)
      touched.current = 0
      const state = await call({ action: 'seek', index: at })
      if (state?.status === 'paused') await call({ action: 'resume' })
      setStatus('speaking')
      show(at, true)
    })(),
    toggle: () => void call({ action: status === 'speaking' ? 'pause' : 'resume' }).then((state) => {
      if (!state) return
      setStatus(state.status)
      touched.current = 0
      show(state.index, state.status === 'speaking')
    }),
    step: (by) => {
      const at = Math.min(marks.current.length - 1, Math.max(0, index.current + by))
      touched.current = 0
      show(at, true)
      void call({ action: 'seek', index: at })
    },
    voices: async () => (await call({ action: 'voices' }))?.voices ?? [],
    preview: (voice) => void call({ action: 'preview', voice, lang, rate: settings.rate, pitch: settings.pitch, text: lang === 'en' ? 'This is how this voice reads your documents.' : '这是这个声音朗读文档的效果，听听是否自然。' }),
  }
}

/** The button in the top bar that starts reading aloud. */
export function ListenButton({ listening, disabled }: { listening: Listening; disabled: boolean }) {
  return <button type="button" className="tool" aria-label={t('朗读')} aria-pressed={listening.active} disabled={disabled} onClick={() => listening.active ? listening.end() : listening.begin()}><Volume2 aria-hidden="true" /></button>
}

/** The player over the page while it is read: back and on a sentence, pause, read from here, the voice, stop. */
export function ListeningBar({ listening, onSettings, onSleep }: { listening: Listening; onSettings: () => void; onSleep: () => void }) {
  if (!listening.active) return listening.error ? <p className="listening-error" role="alert">{listening.error === 'NOTHING_TO_READ' ? t('这篇没有可以朗读的文字。') : messageFor(listening.error)}</p> : null
  const { status } = listening
  return <div className="listening-bar" role="toolbar" aria-label={t('朗读')}>
    <button type="button" aria-label={t('上一句')} onClick={() => listening.step(-1)}><SkipBack aria-hidden="true" /></button>
    <button type="button" className="main" aria-label={status === 'speaking' ? t('暂停') : t('继续')} onClick={listening.toggle}>{status === 'speaking' ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}</button>
    <button type="button" aria-label={t('下一句')} onClick={() => listening.step(1)}><SkipForward aria-hidden="true" /></button>
    <button type="button" aria-label={t('从屏幕上这里开始读')} onClick={listening.fromHere}><TextCursorInput aria-hidden="true" /></button>
    <button type="button" className="speed" aria-label={t('声音与语速')} onClick={onSettings}><SlidersHorizontal aria-hidden="true" /><span>{listening.settings.rate.toFixed(1)}×</span></button>
    <button type="button" className={`sleep${listening.sleepLeft > 0 ? ' is-set' : ''}`} aria-label={t('定时关闭')} onClick={onSleep}><Moon aria-hidden="true" />{listening.sleepLeft > 0 && <span>{sleepLabel(listening.sleepLeft)}</span>}</button>
    <button type="button" aria-label={t('停止朗读')} onClick={listening.end}><X aria-hidden="true" /></button>
    {status === 'done' && <span className="listening-note">{t('读完了')}</span>}
  </div>
}

/** Speed, pitch and voice. Only the voices that work offline are listed; each can be heard before it is chosen. */
export function ListeningSheet({ listening, onClose }: { listening: Listening; onClose: () => void }) {
  const [voices, setVoices] = useState<Voice[] | null>(null)
  useEffect(() => { void listening.voices().then(setVoices) }, [])
  const { settings, lang } = listening
  const fits = (voice: Voice) => voice.lang.toLowerCase().startsWith(lang === 'en' ? 'en' : 'zh') || voice.lang.toLowerCase().startsWith('cmn') || voice.lang.toLowerCase().startsWith('yue')
  const listed = (voices ?? []).filter(fits)
  const step = (value: number, by: number, limits: { min: number; max: number }) => Math.min(limits.max, Math.max(limits.min, Math.round((value + by) * 100) / 100))
  return <div className="sheet-backdrop" onClick={(event) => { if (event.target === event.currentTarget) onClose() }}>
    <section className="sheet listening-sheet" role="dialog" aria-label={t('声音与语速')}>
      <div className="sheet-row"><span>{t('语速')}</span>
        <div className="stepper">
          <button type="button" aria-label={t('慢一点')} disabled={settings.rate <= RATES.min} onClick={() => listening.change({ rate: step(settings.rate, -RATES.step, RATES) })}><Minus aria-hidden="true" /></button>
          <output>{settings.rate.toFixed(1)}×</output>
          <button type="button" aria-label={t('快一点')} disabled={settings.rate >= RATES.max} onClick={() => listening.change({ rate: step(settings.rate, RATES.step, RATES) })}><Plus aria-hidden="true" /></button>
        </div>
      </div>
      <div className="sheet-row"><span>{t('音调')}</span>
        <div className="stepper">
          <button type="button" aria-label={t('低一点')} disabled={settings.pitch <= PITCHES.min} onClick={() => listening.change({ pitch: step(settings.pitch, -PITCHES.step, PITCHES) })}><Minus aria-hidden="true" /></button>
          <output>{settings.pitch.toFixed(2)}</output>
          <button type="button" aria-label={t('高一点')} disabled={settings.pitch >= PITCHES.max} onClick={() => listening.change({ pitch: step(settings.pitch, PITCHES.step, PITCHES) })}><Plus aria-hidden="true" /></button>
        </div>
      </div>
      <h3>{t('声音')}</h3>
      {voices === null ? <p className="hint">{t('读取中…')}</p> : <ul className="voice-list">
        <li><button type="button" aria-pressed={settings.voice === null} onClick={() => listening.change({ voice: null })}>{t('自动选择（推荐）')}</button></li>
        {listed.map((voice) => <li key={voice.name}>
          <button type="button" aria-pressed={settings.voice === voice.name} onClick={() => listening.change({ voice: voice.name })}>{voiceLabel(voice, listed, lang)}</button>
          <button type="button" className="hear" aria-label={t('试听')} onClick={() => listening.preview(voice.name)}><Play aria-hidden="true" /></button>
        </li>)}
      </ul>}
      <p className="hint">{t('“自动选择”读中文时用 Mino 自带的自然声音，读英文时用手机的语音引擎；都在手机上合成，不联网。')}</p>
    </section>
  </div>
}

/** The sleep timer: after the time chosen the reading pauses, keeping its place, even with the screen locked. */
export function SleepSheet({ listening, onClose }: { listening: Listening; onClose: () => void }) {
  const { sleepLeft } = listening
  const choose = (minutes: number) => { listening.sleep(minutes); onClose() }
  return <div className="sheet-backdrop" onClick={(event) => { if (event.target === event.currentTarget) onClose() }}>
    <section className="sheet listening-sheet" role="dialog" aria-label={t('定时关闭')}>
      <h3>{t('定时关闭')}</h3>
      <ul className="voice-list">
        <li><button type="button" aria-pressed={sleepLeft === 0} onClick={() => choose(0)}>{t('不定时')}</button></li>
        {SLEEP_MINUTES.map((minutes) => <li key={minutes}><button type="button" onClick={() => choose(minutes)}>{t('{n} 分钟后').replace('{n}', String(minutes))}</button></li>)}
      </ul>
      <p className="hint">{sleepLeft > 0 ? t('还有 {n} 分钟停止朗读。').replace('{n}', String(Math.ceil(sleepLeft / 60))) : t('到时间后暂停朗读，并记住读到的地方；锁屏时也有效。')}</p>
    </section>
  </div>
}
