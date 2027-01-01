import { MONO, readKey, writeKey } from '../api/store'
import { createResource } from './resource'

// Mono's own preferences. Defaults live here and are never written; only changed keys are stored.

export const ACCENTS = {
  crema: '#C98B2B',
  rust: '#B4532A',
  slate: '#4C6E91',
  teal: '#3D7F7A',
} as const

export const THEMES = ['light', 'dark', 'auto'] as const

// The lines the person can switch off. Pressure and flow are always drawn, as in stock Mono: they are the
// machine's two core traces. Temperature and weight are the ones this skin adds, so those two get a switch.
export const CHART_LINES = ['temperature', 'weight'] as const
export type ChartLine = (typeof CHART_LINES)[number]
export type ChartLines = Record<ChartLine, boolean>

// The colours a chart line can take, in the tones they read as on the display. Flow keeps using the accent
// (Settings → Mono → Flow colour), so it has no entry here.
// The colours a chart line can take are the skin's own tokens (tokens.css and the accent palette), so a line
// always matches something already on the display.
export const LINE_COLOURS = {
  cream: '#EDE3D2', // --display-cream
  soft: '#E2D6C3', // --display-soft
  sand: '#C9B08C', // --display-label
  crema: '#C98B2B', // --accent, Crema
  rust: '#B4532A', // Rust
  rustLight: '#E0784A', // --rust-on-display
  slate: '#4C6E91', // Slate blue
  teal: '#3D7F7A', // Teal
  ink: '#171412', // --ink, the display's near-black
  moss: '#8CA05B', // added: a moss green, warmed to sit with the display's brown
  sky: '#9DBDD8', // added: a pale blue, the one cool tone that reads on the brown
} as const
export type LineColour = keyof typeof LINE_COLOURS
export const COLOURED_LINES = ['pressure', 'temperature', 'weight'] as const
export type ColouredLine = (typeof COLOURED_LINES)[number]
export type LineColours = Record<ColouredLine, LineColour> // auto follows the tablet's own dark setting

export interface Prefs {
  theme: (typeof THEMES)[number]
  accent: keyof typeof ACCENTS
  units: 'c' | 'f'
  clock: '24' | '12'
  language: string
  completionSound: boolean
  sleepBrightness: number // backlight % on the sleep screen (Streamline's screen saver dims to 10)
  screenOffAfter: number // seconds on the sleep screen before going dark; 0 = never
  wakeProfile: string // profile id loaded when the machine wakes; '' = leave it
  chartLines: ChartLines // the lines the shot chart draws
  lineColours: LineColours // their colours; flow follows the accent instead
}

export const DEFAULT_PREFS: Prefs = {
  theme: 'light',
  accent: 'crema',
  units: 'c',
  clock: '24',
  language: 'en',
  completionSound: false,
  sleepBrightness: 10,
  screenOffAfter: 60,
  wakeProfile: '',
  chartLines: { temperature: false, weight: false },
  lineColours: { pressure: 'moss', temperature: 'rustLight', weight: 'cream' },
}

export const DEFAULT_TARGET_TIME = 25

export function withDefaults(stored: Partial<Prefs> | null): Prefs {
  const merged = { ...DEFAULT_PREFS }
  if (stored && typeof stored === 'object') {
    for (const key of Object.keys(DEFAULT_PREFS) as (keyof Prefs)[]) {
      if (key in stored && typeof stored[key] === typeof DEFAULT_PREFS[key]) (merged as Record<string, unknown>)[key] = stored[key]
    }
  }
  // An object pref merges key by key, so a stored value missing a line keeps the default for it.
  const storedLines = (stored as Partial<Prefs> | null)?.chartLines
  merged.chartLines = { ...DEFAULT_PREFS.chartLines }
  if (storedLines && typeof storedLines === 'object') {
    for (const line of CHART_LINES) if (typeof storedLines[line] === 'boolean') merged.chartLines[line] = storedLines[line]
  }
  const storedColours = (stored as Partial<Prefs> | null)?.lineColours
  merged.lineColours = { ...DEFAULT_PREFS.lineColours }
  if (storedColours && typeof storedColours === 'object') {
    for (const line of COLOURED_LINES) {
      const value = storedColours[line]
      if (value && value in LINE_COLOURS) merged.lineColours[line] = value
    }
  }
  if (!(merged.accent in ACCENTS)) merged.accent = DEFAULT_PREFS.accent
  if (!THEMES.includes(merged.theme)) merged.theme = DEFAULT_PREFS.theme
  return merged
}

const storedPrefs = createResource(() => readKey<Partial<Prefs>>(MONO, 'prefs'), 30_000)
export const prefsResource = storedPrefs

export async function savePref<K extends keyof Prefs>(key: K, value: Prefs[K]) {
  const current = (await readKey<Partial<Prefs>>(MONO, 'prefs')) ?? {}
  const next = { ...current, [key]: value }
  await writeKey(MONO, 'prefs', next)
  storedPrefs.set(next)
}

// Shot target time per profile id. Missing → DEFAULT_TARGET_TIME, not stored.
export const targetTimes = createResource(async () => (await readKey<Record<string, number>>(MONO, 'target-times')) ?? {}, 30_000)

export async function saveTargetTime(profileId: string, seconds: number) {
  const current = (await readKey<Record<string, number>>(MONO, 'target-times')) ?? {}
  const next = { ...current, [profileId]: seconds }
  await writeKey(MONO, 'target-times', next)
  targetTimes.set(next)
}
