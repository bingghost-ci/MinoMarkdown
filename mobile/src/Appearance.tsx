import { Minus, Plus } from 'lucide-react'
import { StyleSwatches } from '../../src/app/components/AppearancePanel'
import { Segmented } from '../../src/app/components/settingsControls'
import { pickedStyle, type ReadingSettings } from '../../src/app/readingSettings'
import { MAX_EDITOR_FONT_SIZE, MIN_EDITOR_FONT_SIZE } from '../../src/app/textZoom'
import { layouts } from '../../src/features/reading/layouts'
import { readingStyle, type ReadingStyle } from '../../src/features/reading/styles'
import type { PhoneLook } from './look'
import { t } from './messages'

type DayNight = 'system' | 'day' | 'night'
const dayNightOptions = [['system', '跟随系统'], ['day', '日间'], ['night', '夜间']] as const
const lineHeightOptions = [['compact', '紧凑'], ['comfortable', '舒适'], ['relaxed', '宽松']] as const
const alignOptions = [['left', '左对齐'], ['justify', '两端对齐']] as const

/** Which of the three the theme is: following the system, or set to a day or a night style. */
export function dayNightOf(theme: ReadingSettings['theme']): DayNight {
  return theme === 'system' ? 'system' : readingStyle(theme).dark ? 'night' : 'day'
}

/** The theme for a choice of the three, keeping the day and the night style already chosen. */
export function themeFor(choice: DayNight, settings: Pick<ReadingSettings, 'dayTheme' | 'nightTheme'>): PhoneLook {
  return { theme: choice === 'system' ? 'system' : choice === 'day' ? settings.dayTheme : settings.nightTheme }
}

type Props = { settings: ReadingSettings; style: ReadingStyle; systemDark: boolean; changed: boolean; onChange: (look: PhoneLook | null) => void; onClose: () => void }

/** The “阿” panel (T145, T148): size, line spacing, alignment, day and night, style and layout. What it changes is the phone's alone. */
export function Appearance({ settings, style, systemDark, changed, onChange, onClose }: Props) {
  const size = settings.editorFontSize
  return <div className="sheet-backdrop" onClick={(event) => { if (event.target === event.currentTarget) onClose() }}>
    <section className="sheet" role="dialog" aria-label={t('阅读设置')}>
      <div className="sheet-row"><span>{t('字号')}</span>
        <div className="stepper">
          <button type="button" aria-label={t('缩小')} disabled={size <= MIN_EDITOR_FONT_SIZE} onClick={() => onChange({ editorFontSize: size - 1 })}><Minus aria-hidden="true" /></button>
          <output>{size}</output>
          <button type="button" aria-label={t('放大')} disabled={size >= MAX_EDITOR_FONT_SIZE} onClick={() => onChange({ editorFontSize: size + 1 })}><Plus aria-hidden="true" /></button>
        </div>
      </div>
      <div className="sheet-row"><span>{t('行距')}</span><Segmented className="segmented" t={t} value={settings.editorLineHeight} options={lineHeightOptions} onChange={(editorLineHeight) => onChange({ editorLineHeight })} /></div>
      <div className="sheet-row"><span>{t('对齐')}</span><Segmented className="segmented" t={t} value={settings.textAlign} options={alignOptions} onChange={(textAlign) => onChange({ textAlign })} /></div>
      <div className="sheet-row"><span>{t('日夜')}</span><Segmented className="segmented" t={t} value={dayNightOf(settings.theme)} options={dayNightOptions} onChange={(choice) => onChange(themeFor(choice, settings))} /></div>
      <h3>{t('风格')}</h3>
      <StyleSwatches workspace={{ style, t, pickStyle: (picked) => onChange(pickedStyle(picked, settings, systemDark)) }} />
      <h3>{t('版式')}</h3>
      <Segmented className="segmented is-wrapping" t={t} value={settings.layout} options={layouts.map((layout) => [layout.id, layout.name] as const)} onChange={(layout) => onChange({ layout })} />
      <p className="hint">{changed ? t('这些改动只在这台手机上。') : t('现在用的是电脑上的阅读设置。')}</p>
      {changed && <button type="button" className="link" onClick={() => onChange(null)}>{t('恢复电脑上的设置')}</button>}
    </section>
  </div>
}
