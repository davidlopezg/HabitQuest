/**
 * Migración idempotente del modelo Goal -> hábitos autónomos.
 *
 * Goal se conserva como compatibilidad histórica, pero la información operativa
 * y de configuración pasa a cada Behavior. Los IDs y registros no cambian.
 */
import type { CoachState } from './types.ts';

export function migrateIndependentHabits(state: CoachState): CoachState {
  const goals = new Map((state.goals ?? []).map((goal) => [goal.id, goal]));
  const firstByGoal = new Set<string>();
  let changed = state.version < 5;

  const behaviors = (state.behaviors ?? []).map((behavior) => {
    const legacyGoal = behavior.goalId ? goals.get(behavior.goalId) : undefined;
    const status = behavior.status ?? (
      legacyGoal?.status === 'paused'
        ? 'paused'
        : legacyGoal?.status === 'achieved'
          ? 'completed'
          : 'active'
    );
    const isFirstForGoal = !!behavior.goalId && !firstByGoal.has(behavior.goalId);
    if (behavior.goalId && isFirstForGoal) firstByGoal.add(behavior.goalId);

    const next = {
      ...behavior,
      status,
      description: behavior.description ?? legacyGoal?.raw ?? behavior.name,
      outcome: behavior.outcome ?? legacyGoal?.title ?? behavior.name,
      area: behavior.area ?? legacyGoal?.area ?? behavior.category,
      detail: behavior.detail ?? legacyGoal?.detail ?? '',
      // La cola era del Goal. Se transfiere una sola vez para no duplicarla
      // cuando un objetivo histórico tenía varios behaviors.
      pipeline: behavior.pipeline ?? (isFirstForGoal ? [...(legacyGoal?.pipeline ?? [])] : []),
    };
    if (
      next.status !== behavior.status ||
      next.description !== behavior.description ||
      next.outcome !== behavior.outcome ||
      next.area !== behavior.area ||
      next.detail !== behavior.detail ||
      JSON.stringify(next.pipeline) !== JSON.stringify(behavior.pipeline)
    ) changed = true;
    return next;
  });

  if (!changed) return state;
  return { ...state, version: 5, behaviors };
}
