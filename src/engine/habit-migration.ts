/**
 * Migración idempotente del modelo Goal -> hábitos autónomos.
 * Conserva Goal y goalId como datos históricos/compatibilidad, pero el estado
 * operativo pasa a pertenecer a cada hábito.
 */
import type { CoachState } from './types.ts';

export function migrateIndependentHabits(state: CoachState): CoachState {
  let changed = state.version < 4;
  const goals = new Map((state.goals ?? []).map((goal) => [goal.id, goal]));
  const behaviors = (state.behaviors ?? []).map((behavior) => {
    if (behavior.status) return behavior;
    const legacyGoal = behavior.goalId ? goals.get(behavior.goalId) : undefined;
    const status: 'active' | 'paused' | 'completed' = legacyGoal?.status === 'paused'
      ? 'paused'
      : legacyGoal?.status === 'achieved'
        ? 'completed'
        : 'active';
    changed = true;
    return { ...behavior, status };
  });
  if (!changed) return state;
  return { ...state, version: 4, behaviors };
}
