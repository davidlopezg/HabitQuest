/**
 * Importa el antiguo listado manual al modelo canónico de hábitos del Coach.
 * No elimina ni modifica el namespace legacy: los backups antiguos siguen siendo restaurables.
 */
import type { Behavior, BehaviorLogEntry, CoachState, DaySlot } from './types.ts';
import { decompose } from './decomposer.ts';

export interface LegacyManualHabit {
  id: string;
  name: string;
  icon?: string;
  completedDates?: string[];
  group?: string;
  category?: string;
}
export interface LegacyManualSnapshot {
  xp?: number;
  gems?: number;
  streakFreeze?: number;
  habits?: LegacyManualHabit[];
}
const LEGACY_ID_PREFIX = 'legacy-manual:';
const VALID_DATE = /^\d{4}-\d{2}-\d{2}$/;
function normalizedName(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLocaleLowerCase('es');
}
function preferredSlot(group?: string): DaySlot {
  return group === 'midday' || group === 'afternoon' || group === 'night' ? group : 'morning';
}

/** Añade hábitos e historial que aún no estén presentes; conserva fases/configuración existentes. */
export function migrateLegacyManualHabits(
  state: CoachState,
  legacy: LegacyManualSnapshot | null | undefined,
  today = new Date().toISOString().slice(0, 10),
): CoachState {
  if (!legacy) return state;
  const legacyHabits = Array.isArray(legacy.habits) ? legacy.habits : [];
  const behaviors = [...state.behaviors];
  const logs = [...state.logs];
  const existingById = new Map(behaviors.map((b) => [b.id, b]));
  const existingByName = new Map<string, Behavior[]>();
  for (const behavior of behaviors) {
    const key = normalizedName(behavior.name);
    existingByName.set(key, [...(existingByName.get(key) ?? []), behavior]);
  }
  let addedBehaviors = 0;
  let addedLogs = 0;
  for (const legacyHabit of legacyHabits) {
    if (!legacyHabit || typeof legacyHabit.id !== 'string' || typeof legacyHabit.name !== 'string' || !legacyHabit.name.trim()) continue;
    const importedId = LEGACY_ID_PREFIX + legacyHabit.id;
    let behavior = existingById.get(importedId);
    if (!behavior) {
      const sameName = existingByName.get(normalizedName(legacyHabit.name)) ?? [];
      behavior = sameName.length === 1 ? sameName[0] : undefined;
    }
    if (!behavior) {
      const validDates = (Array.isArray(legacyHabit.completedDates) ? legacyHabit.completedDates : [])
        .filter((date): date is string => typeof date === 'string' && VALID_DATE.test(date)).sort();
      const introducedAt = validDates[0] ?? today;
      const generated = decompose(legacyHabit.name, introducedAt).behaviors[0];
      if (!generated) continue;
      const categoryMap: Record<string, Behavior['category']> = {
        movement: 'movement', nutrition: 'nutrition', mind: 'mindfulness',
        sleep: 'sleep', learning: 'learning', work: 'productivity', other: 'other',
      };
      behavior = {
        ...generated,
        id: importedId,
        goalId: undefined,
        status: 'active',
        name: legacyHabit.name.trim(),
        icon: legacyHabit.icon || generated.icon,
        category: categoryMap[legacyHabit.category ?? ''] ?? generated.category,
        enabled: true,
        order: behaviors.reduce((max, item) => Math.max(max, item.order), -1) + 1,
        introducedAt,
        preferredSlots: [preferredSlot(legacyHabit.group)],
        pipeline: [],
      };
      behaviors.push(behavior);
      existingById.set(behavior.id, behavior);
      const key = normalizedName(behavior.name);
      existingByName.set(key, [...(existingByName.get(key) ?? []), behavior]);
      addedBehaviors += 1;
    }
    const dates = new Set((Array.isArray(legacyHabit.completedDates) ? legacyHabit.completedDates : [])
      .filter((date): date is string => typeof date === 'string' && VALID_DATE.test(date)));
    for (const date of dates) {
      if (logs.some((log) => log.behaviorId === behavior!.id && log.date === date)) continue;
      logs.push({ date, behaviorId: behavior.id, kind: 'full', minutes: 1, dayMode: 'normal', plannedMinutes: 1 });
      addedLogs += 1;
    }
  }

  const importedGamification = !state.counters.legacyGamificationImported;
  const xp = importedGamification ? Math.max(state.counters.xp ?? 0, Math.max(0, Math.floor(legacy.xp ?? 0))) : (state.counters.xp ?? 0);
  const gems = importedGamification ? Math.max(state.counters.gems ?? 0, Math.max(0, Math.floor(legacy.gems ?? 0))) : (state.counters.gems ?? 0);
  const streakFreeze = importedGamification ? Math.max(state.counters.streakFreeze ?? 0, Math.max(0, Math.floor(legacy.streakFreeze ?? 0))) : (state.counters.streakFreeze ?? 0);
  if (addedBehaviors === 0 && addedLogs === 0 && xp === state.counters.xp &&
      gems === state.counters.gems && streakFreeze === state.counters.streakFreeze &&
      state.counters.legacyGamificationImported) return state;

  return {
    ...state,
    version: state.version,
    behaviors,
    logs,
    counters: { ...state.counters, xp, gems, streakFreeze, legacyGamificationImported: true },
  };
}
