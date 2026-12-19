import { api } from '../api/client'
import { MONO, readKey, STREAMLINE, writeKey } from '../api/store'
import type { Profile, ProfileRecord } from '../domain/profile'
import { favourites, parseSlots, saveFavourites } from './favourites'
import { keyboardResource } from './keyboard'
import { prefsResource, targetTimes, type Prefs } from './prefs'
import { clearProfileOverrideFields, moveProfileOverride, type ProfileOverrideKey } from './profileOverrides'
import { profiles } from './profiles'
import { recipeSlots, type RecipeSlots } from './recipeSlots'
import { saveWorkflow, workflow } from './workflow'

// Saving from the editor. Decaid identifies a profile by its recipe, so:
//  - renaming your own profile keeps its id;
//  - changing its recipe gives it a new id — Mono carries everything that pointed at the old id over;
//  - a draft whose recipe matches an existing profile isn't a new profile at all.

export type SaveOutcome =
  | { kind: 'saved'; record: ProfileRecord } // updated or created
  | { kind: 'same'; record: ProfileRecord } // the recipe already exists under this record

function editedOverrideKeys(previous: Profile | undefined, next: Profile): ProfileOverrideKey[] {
  if (!previous) return []
  const drop: ProfileOverrideKey[] = []
  if ((previous.target_weight ?? 0) !== (next.target_weight ?? 0)) drop.push('targetYield')
  const temps = (p: Profile) => p.steps.map((s) => s.temperature ?? null).join(',')
  if (temps(previous) !== temps(next)) drop.push('brewTemperature')
  return drop
}

export async function saveOwn(id: string, profile: Profile, onMachine: boolean, previous?: Profile): Promise<SaveOutcome> {
  const record = await api.put<ProfileRecord>(`/api/v1/profiles/${encodeURIComponent(id)}`, { profile })
  const drop = editedOverrideKeys(previous, profile)
  if (record.id !== id) await carryOver(id, record.id, false, drop)
  else if (drop.length) await clearProfileOverrideFields(record.id, drop)
  if (onMachine) {
    const yieldChanged = !previous || (previous.target_weight ?? 0) !== (record.profile.target_weight ?? 0)
    const targetYield = yieldChanged && record.profile.target_weight && record.profile.target_weight > 0 ? record.profile.target_weight : undefined
    await saveWorkflow({ profile: record.profile, ...(targetYield ? { context: { targetYield } } : {}) })
  }
  await profiles.refresh()
  return { kind: 'saved', record }
}

export async function saveDraft(profile: Profile, source: ProfileRecord | null, onMachine: boolean): Promise<SaveOutcome> {
  const known = new Set((profiles.get().value ?? []).map((r) => r.id))
  const record = await api.post<ProfileRecord>('/api/v1/profiles', { profile, parentId: source?.id ?? null })
  if (known.has(record.id)) return { kind: 'same', record }
  // Editing a built-in forks it: its favourite slot follows the new profile.
  if (source?.isDefault) await carryOver(source.id, record.id, true)
  if (onMachine) {
    const yieldChanged = (source?.profile.target_weight ?? 0) !== (record.profile.target_weight ?? 0)
    const targetYield = yieldChanged && record.profile.target_weight && record.profile.target_weight > 0 ? record.profile.target_weight : undefined
    await saveWorkflow({ profile: record.profile, ...(targetYield ? { context: { targetYield } } : {}) })
  }
  await profiles.refresh()
  return { kind: 'saved', record }
}

// Points Mono's references at the new id: favourite slot, keyboard profile key, shot-target time,
// wake profile, recipe slots, and per-profile overrides. Reads fresh from Decaid rather than cached state.
async function carryOver(from: string, to: string, slotsOnly: boolean, dropOverrides: readonly ProfileOverrideKey[] = []) {
  const rawSlots = await readKey<unknown>(STREAMLINE, 'favorite-profiles').catch(() => null)
  const slots = rawSlots ? parseSlots(rawSlots) : favourites.get().value
  if (slots?.includes(from)) await saveFavourites(slots.map((s) => (s === from ? to : s)))
  if (slotsOnly) return
  const keys = await readKey<{ profiles?: Record<string, string> }>(MONO, 'keyboard')
  if (keys?.profiles && Object.values(keys.profiles).includes(from)) {
    await writeKey(MONO, 'keyboard', { ...keys, profiles: Object.fromEntries(Object.entries(keys.profiles).map(([k, v]) => [k, v === from ? to : v])) })
    await keyboardResource.refresh()
  }
  const times = await readKey<Record<string, number>>(MONO, 'target-times')
  if (times && from in times) {
    const { [from]: t, ...rest } = times
    await writeKey(MONO, 'target-times', { ...rest, [to]: t })
    await targetTimes.refresh()
  }
  const storedPrefs = await readKey<Partial<Prefs>>(MONO, 'prefs')
  if (storedPrefs?.wakeProfile === from) {
    await writeKey(MONO, 'prefs', { ...storedPrefs, wakeProfile: to })
    await prefsResource.refresh()
  }
  const notes = await readKey<RecipeSlots>(MONO, 'recipe-slots')
  if (notes && Object.values(notes).some((n) => n?.profileId === from)) {
    const nextNotes = Object.fromEntries(Object.entries(notes).map(([k, n]) => [k, n?.profileId === from ? { ...n, profileId: to } : n]))
    await writeKey(MONO, 'recipe-slots', nextNotes)
    await recipeSlots.refresh()
  }
  await moveProfileOverride(from, to, dropOverrides).catch(() => undefined)
  void workflow.refresh()
}
