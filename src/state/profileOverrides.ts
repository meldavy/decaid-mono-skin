import { ApiError } from '../api/client'
import { deleteKey, OVERRIDES, readKey, writeKey } from '../api/store'
import type { Profile, ProfileRecord } from '../domain/profile'
import { shiftProfileTemperature } from '../sheets/values'

// Per-profile dial-in values (dose, stop-at-weight / yield, brew temperature, grind), stored in Decaid's KV
// store under Streamline's shared namespace (`streamlineProfileOverrides`) and keyed by profile id.
//
// Never written on load; only updated when the person explicitly saves a Home tile edit. Merging preserves
// any extra keys Streamline may have stored for the same profile (e.g. targetSteamDuration / targetSteamFlow).

export type ProfileOverrideKey = 'targetDoseWeight' | 'targetYield' | 'grinderSetting' | 'brewTemperature'

export interface ProfileOverride {
  targetDoseWeight?: number
  targetYield?: number
  grinderSetting?: string
  brewTemperature?: number
  [key: string]: unknown
}

export type ProfileOverridePatch = {
  targetDoseWeight?: number | null
  targetYield?: number | null
  grinderSetting?: string | null
  brewTemperature?: number | null
}

const LEGACY_META_KEYS: readonly ProfileOverrideKey[] = ['targetDoseWeight', 'targetYield', 'grinderSetting', 'brewTemperature']

function positiveNumber(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  return Number.isFinite(n) && n > 0 ? n : undefined
}

function nonEmptyString(v: unknown): string | undefined {
  if (typeof v === 'string') return v.trim() ? v.trim() : undefined
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return undefined
}

export function parseOverride(raw: unknown): ProfileOverride | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  return { ...(raw as Record<string, unknown>) }
}

// Folds KV overrides on top of any legacy Streamline metadata overrides on the record.
export function effectiveOverride(record: Pick<ProfileRecord, 'metadata'>, stored: ProfileOverride | null): ProfileOverride | null {
  const out: ProfileOverride = {}
  const meta = record.metadata
  if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
    for (const k of LEGACY_META_KEYS) {
      if (meta[k] !== undefined && meta[k] !== null) (out as Record<string, unknown>)[k] = meta[k]
    }
  }
  if (stored) Object.assign(out, stored)
  return Object.keys(out).length ? out : null
}

// Applies a profile's saved overrides to produce the profile + workflow context patch sent on a profile switch.
// Unset dose / grind fields are omitted so Decaid's deep-merge leaves the live workflow's values intact.
export function applyProfileOverride(
  profile: Profile,
  override: ProfileOverride | null,
  fallbackYield?: number,
): { profile: Profile; context: { targetDoseWeight?: number; targetYield?: number; grinderSetting?: string } } {
  const brewTemp = positiveNumber(override?.brewTemperature)
  const overrideYield = positiveNumber(override?.targetYield)
  const profileYield = positiveNumber(profile.target_weight)
  const targetYield = overrideYield ?? profileYield ?? positiveNumber(fallbackYield)

  let nextProfile = brewTemp !== undefined ? shiftProfileTemperature(profile, brewTemp) : profile
  // Non-autonomous machines can inspect profile.target_weight as well as workflow.context.targetYield,
  // so fold an explicit yield override onto the sent profile copy too.
  if (overrideYield !== undefined) nextProfile = { ...nextProfile, target_weight: overrideYield }

  const context: { targetDoseWeight?: number; targetYield?: number; grinderSetting?: string } = {}
  if (targetYield !== undefined) context.targetYield = targetYield
  const dose = positiveNumber(override?.targetDoseWeight)
  if (dose !== undefined) context.targetDoseWeight = dose
  const grind = nonEmptyString(override?.grinderSetting)
  if (grind !== undefined) context.grinderSetting = grind

  return { profile: nextProfile, context }
}

export async function readProfileOverride(profileId: string): Promise<ProfileOverride | null> {
  try {
    return parseOverride(await readKey<unknown>(OVERRIDES, profileId))
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null
    throw e
  }
}

// Serialize overlapping read-merge-write cycles per profile so rapid edits don't drop each other's fields.
const writeChains = new Map<string, Promise<unknown>>()

function serialize<T>(profileId: string, task: () => Promise<T>): Promise<T> {
  const prev = writeChains.get(profileId) ?? Promise.resolve()
  const run = prev.then(task, task)
  const tail = run.catch(() => undefined)
  writeChains.set(profileId, tail)
  void tail.finally(() => { if (writeChains.get(profileId) === tail) writeChains.delete(profileId) })
  return run
}

function mergePatch(existing: ProfileOverride, patch: Record<string, unknown>): ProfileOverride {
  const next: ProfileOverride = { ...existing }
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined || v === null || v === '') delete next[k]
    else next[k] = v
  }
  return next
}

export function saveProfileOverride(profileId: string, patch: ProfileOverridePatch): Promise<ProfileOverride | null> {
  return serialize(profileId, async () => {
    const existing = await readProfileOverride(profileId)
    const next = mergePatch(existing ?? {}, patch)
    if (Object.keys(next).length === 0) {
      if (existing) await deleteKey(OVERRIDES, profileId)
      return null
    }
    await writeKey(OVERRIDES, profileId, next)
    return next
  })
}

export function clearProfileOverrideFields(profileId: string, keys: readonly ProfileOverrideKey[]): Promise<void> {
  if (!keys.length) return Promise.resolve()
  const patch: ProfileOverridePatch = {}
  for (const k of keys) patch[k] = null
  return saveProfileOverride(profileId, patch).then(() => undefined)
}

export async function moveProfileOverride(fromId: string, toId: string, dropKeys: readonly ProfileOverrideKey[] = []): Promise<void> {
  if (fromId === toId) {
    await clearProfileOverrideFields(toId, dropKeys)
    return
  }
  const existing = await readProfileOverride(fromId)
  if (!existing) return
  const kept: Record<string, unknown> = { ...existing }
  for (const k of dropKeys) delete kept[k]
  if (Object.keys(kept).length > 0) {
    await serialize(toId, async () => {
      const dest = (await readProfileOverride(toId)) ?? {}
      await writeKey(OVERRIDES, toId, { ...dest, ...kept })
    })
  }
  await deleteKey(OVERRIDES, fromId).catch(() => undefined)
}

export async function deleteProfileOverride(profileId: string): Promise<void> {
  const existing = await readProfileOverride(profileId).catch(() => null)
  if (existing) await deleteKey(OVERRIDES, profileId).catch(() => undefined)
}
