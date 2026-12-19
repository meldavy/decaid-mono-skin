import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client'
import type { Profile, ProfileRecord } from '../domain/profile'
import {
  applyProfileOverride,
  effectiveOverride,
  moveProfileOverride,
  parseOverride,
  saveProfileOverride,
} from './profileOverrides'
import { saveOwn } from './saveProfile'

const makeProfile = (overrides: Partial<Profile> = {}): Profile => ({
  title: "Damian's LRv3",
  target_weight: 36,
  steps: [
    { name: 'Preinfusion', pump: 'flow', pressure: null, flow: 4, seconds: 10, transition: 'fast', temperature: 92 },
    { name: 'Decline', pump: 'pressure', pressure: 8, flow: null, seconds: 30, transition: 'smooth', temperature: 90 },
  ],
  ...overrides,
})

describe('profileOverrides', () => {
  it('parses valid override objects and ignores non-objects', () => {
    expect(parseOverride(null)).toBeNull()
    expect(parseOverride('bad')).toBeNull()
    expect(parseOverride([1, 2])).toBeNull()
    expect(parseOverride({ targetDoseWeight: 19, targetSteamFlow: 2.5 })).toEqual({ targetDoseWeight: 19, targetSteamFlow: 2.5 })
  })

  it('folds KV overrides on top of legacy metadata overrides', () => {
    const rec: Pick<ProfileRecord, 'metadata'> = {
      metadata: { source: 'bundled', targetDoseWeight: 18, targetYield: 36, grinderSetting: '4.0' },
    }
    expect(effectiveOverride(rec, { targetYield: 42 })).toEqual({
      targetDoseWeight: 18,
      targetYield: 42,
      grinderSetting: '4.0',
    })
    expect(effectiveOverride({ metadata: { source: 'bundled' } }, null)).toBeNull()
  })

  it('applies per-profile dose, yield, brew temperature, and grind without mutating the source profile', () => {
    const base = makeProfile()
    const applied = applyProfileOverride(base, {
      targetDoseWeight: 19.5,
      targetYield: 44,
      brewTemperature: 94,
      grinderSetting: '12.5',
    })
    expect(applied.context).toEqual({
      targetDoseWeight: 19.5,
      targetYield: 44,
      grinderSetting: '12.5',
    })
    expect(applied.profile.target_weight).toBe(44)
    expect(applied.profile.steps.map((s) => s.temperature)).toEqual([94, 92])
    // Source profile stays unchanged.
    expect(base.target_weight).toBe(36)
    expect(base.steps.map((s) => s.temperature)).toEqual([92, 90])
  })

  it('omits dose and grind when a profile has no override, while still applying profile target_weight', () => {
    const base = makeProfile({ target_weight: 40 })
    const applied = applyProfileOverride(base, null, 36)
    expect(applied.context).toEqual({ targetYield: 40 })
    expect(applied.profile).toBe(base)
  })

  it('accepts legacy string numbers and falls back to fallbackYield when profile has no target_weight', () => {
    const base = makeProfile({ target_weight: 0 })
    const applied = applyProfileOverride(base, { targetDoseWeight: '20' as unknown as number }, 38)
    expect(applied.context).toEqual({ targetDoseWeight: 20, targetYield: 38 })
  })
})

describe('profileOverrides KV operations and carryOver', () => {
  let kv: Map<string, unknown>
  let getSpy: ReturnType<typeof vi.spyOn>
  let postSpy: ReturnType<typeof vi.spyOn>
  let putSpy: ReturnType<typeof vi.spyOn>
  let delSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    kv = new Map()
    getSpy = vi.spyOn(api, 'get').mockImplementation(async (path: string) => {
      if (path.startsWith('/api/v1/store/')) return (kv.has(path) ? JSON.parse(JSON.stringify(kv.get(path))) : null) as never
      if (path.startsWith('/api/v1/profiles')) return [] as never
      return null as never
    })
    postSpy = vi.spyOn(api, 'post').mockImplementation(async (path: string, body?: unknown) => {
      if (path.startsWith('/api/v1/store/')) {
        kv.set(path, JSON.parse(JSON.stringify(body)))
        return undefined as never
      }
      return undefined as never
    })
    putSpy = vi.spyOn(api, 'put').mockImplementation(async () => ({}) as never)
    delSpy = vi.spyOn(api, 'del').mockImplementation(async (path: string) => {
      kv.delete(path)
      return undefined as never
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('preserves extra Streamline fields and serializes concurrent writes on the same profile', async () => {
    const key = '/api/v1/store/streamlineProfileOverrides/profile%3Aa'
    kv.set(key, { targetSteamFlow: 2.2 })

    await Promise.all([
      saveProfileOverride('profile:a', { targetDoseWeight: 19 }),
      saveProfileOverride('profile:a', { targetYield: 42 }),
    ])

    expect(kv.get(key)).toEqual({
      targetSteamFlow: 2.2,
      targetDoseWeight: 19,
      targetYield: 42,
    })

    // Clearing the only Mono fields leaves Streamline's field intact.
    await saveProfileOverride('profile:a', { targetDoseWeight: null, targetYield: null })
    expect(kv.get(key)).toEqual({ targetSteamFlow: 2.2 })
    expect(delSpy).not.toHaveBeenCalled()
  })

  it('deletes the KV entry when its last field is cleared', async () => {
    const key = '/api/v1/store/streamlineProfileOverrides/profile%3Ab'
    await saveProfileOverride('profile:b', { grinderSetting: '5.5' })
    expect(kv.get(key)).toEqual({ grinderSetting: '5.5' })

    await saveProfileOverride('profile:b', { grinderSetting: null })
    expect(kv.has(key)).toBe(false)
    expect(delSpy).toHaveBeenCalledWith(key)
  })

  it('moves overrides on id change and drops explicitly edited keys', async () => {
    const fromKey = '/api/v1/store/streamlineProfileOverrides/profile%3Aold'
    const toKey = '/api/v1/store/streamlineProfileOverrides/profile%3Anew'
    kv.set(fromKey, { targetDoseWeight: 18.5, targetYield: 38, brewTemperature: 93, targetSteamDuration: 45 })

    await moveProfileOverride('profile:old', 'profile:new', ['targetYield'])

    expect(kv.has(fromKey)).toBe(false)
    expect(kv.get(toKey)).toEqual({ targetDoseWeight: 18.5, brewTemperature: 93, targetSteamDuration: 45 })
  })

  it('saveOwn reads favorite-profiles fresh even on a cold cache, moves overrides, and syncs targetYield on the active profile', async () => {
    const favPath = '/api/v1/store/streamline-app/favorite-profiles'
    const oldOverridePath = '/api/v1/store/streamlineProfileOverrides/profile%3Aold'
    const newOverridePath = '/api/v1/store/streamlineProfileOverrides/profile%3Anew'
    kv.set(favPath, { '0': 'profile:old', '1': null, '2': null, '3': null, '4': null })
    kv.set(oldOverridePath, { targetDoseWeight: 19.5, targetYield: 38 })

    const before = makeProfile({ target_weight: 36 })
    const after = makeProfile({ target_weight: 45 })
    const workflowPuts: unknown[] = []

    putSpy.mockImplementation(async (path: string, body?: unknown) => {
      if (path.startsWith('/api/v1/profiles/')) {
        return { id: 'profile:new', profile: after, isDefault: false, visibility: 'visible' } as never
      }
      if (path === '/api/v1/workflow') {
        workflowPuts.push(body)
        return { id: 'wf', name: 'wf', profile: after, context: { targetYield: 45 }, steamSettings: {}, hotWaterData: {}, rinseData: {} } as never
      }
      return {} as never
    })

    await saveOwn('profile:old', after, true, before)

    expect(getSpy).toHaveBeenCalledWith(favPath)
    expect(postSpy).toHaveBeenCalledWith(favPath, { '0': 'profile:new', '1': null, '2': null, '3': null, '4': null })
    expect(kv.has(oldOverridePath)).toBe(false)
    expect(kv.get(newOverridePath)).toEqual({ targetDoseWeight: 19.5 })
    expect(workflowPuts).toEqual([{ profile: after, context: { targetYield: 45 } }])
  })
})
