import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from './index.ts';
import { migrateIndependentHabits } from './habit-migration.ts';
import { planDay } from './planner.ts';

test('migración independiente: hereda estado de Goal y conserva historial', () => {
  const state = emptyState();
  state.version = 3;
  state.goals = [
    { id: 'g1', raw: 'leer', title: 'Leer', area: 'reading', createdAt: '2025-01-01', status: 'active', pipeline: ['strength'], detail: 'contexto importante' },
    { id: 'g2', raw: 'caminar', title: 'Caminar', area: 'fitness', createdAt: '2025-01-01', status: 'paused', pipeline: [] },
    { id: 'g3', raw: 'dormir', title: 'Dormir', area: 'sleep', createdAt: '2025-01-01', status: 'achieved', pipeline: [] },
  ];
  state.behaviors = [
    { id: 'h1', goalId: 'g1', templateId: 'read', name: 'Leer', icon: '📖', category: 'reading', enabled: true, order: 0, introducedAt: '2025-01-01', currentLevel: 1, preferredSlots: ['night'] },
    { id: 'h2', goalId: 'g2', templateId: 'walk', name: 'Caminar', icon: '🚶', category: 'movement', enabled: true, order: 0, introducedAt: '2025-01-01', currentLevel: 1, preferredSlots: ['morning'] },
    { id: 'h3', goalId: 'g3', templateId: 'sleep_routine', name: 'Dormir', icon: '🌙', category: 'sleep', enabled: true, order: 0, introducedAt: '2025-01-01', currentLevel: 1, preferredSlots: ['night'] },
  ];
  state.logs = [{ date: '2025-01-02', behaviorId: 'h1', kind: 'full', minutes: 5, dayMode: 'normal', plannedMinutes: 5 }];
  const migrated = migrateIndependentHabits(state);
  assert.deepEqual(migrated.behaviors.map((h) => h.status), ['active', 'paused', 'completed']);
  assert.equal(migrated.behaviors[0].goalId, 'g1');
  assert.equal(migrated.logs.length, 1);
  assert.equal(migrated.version, 5);
  assert.equal(migrated.behaviors[0].description, 'leer');
  assert.equal(migrated.behaviors[0].outcome, 'Leer');
  assert.equal(migrated.behaviors[0].area, 'reading');
  assert.equal(migrated.behaviors[0].detail, 'contexto importante');
  assert.deepEqual(migrated.behaviors[0].pipeline, ['strength']);
  assert.deepEqual(migrated.behaviors[1].pipeline, []);
  assert.equal(migrateIndependentHabits(migrated), migrated, 'segunda migración no cambia nada');
});

test('migración independiente: hábito sin Goal se activa y permanece autónomo', () => {
  const state = emptyState();
  state.version = 3;
  state.behaviors = [{ id: 'h1', templateId: 'custom', name: 'Escribir', icon: '✍️', category: 'other', enabled: true, order: 0, introducedAt: '2025-01-01', currentLevel: 1, preferredSlots: ['night'] }];
  const migrated = migrateIndependentHabits(state);
  assert.equal(migrated.behaviors[0].status, 'active');
  assert.equal(migrated.behaviors[0].goalId, undefined);
});

test('plan diario: incluye un hábito activo sin Goal', () => {
  const state = emptyState();
  state.behaviors = [
    { id: 'solo', templateId: 'read', name: 'Leer', icon: '📖', category: 'reading', enabled: true, status: 'active', order: 0, introducedAt: '2025-01-01', currentLevel: 1, preferredSlots: ['night'] },
    { id: 'paused', templateId: 'walk', name: 'Caminar pausado', icon: '🚶', category: 'movement', enabled: true, status: 'paused', order: 1, introducedAt: '2025-01-01', currentLevel: 1, preferredSlots: ['morning'] },
    { id: 'completed', templateId: 'study', name: 'Estudiar completado', icon: '🎓', category: 'learning', enabled: true, status: 'completed', order: 2, introducedAt: '2025-01-01', currentLevel: 1, preferredSlots: ['night'] },
  ];
  const plan = planDay({
    state,
    checkin: { date: '2025-01-02', energy: 8, mood: 8, focus: 8, stress: 2, timeAvailable: 'plenty', intention: 'advance' },
  });
  assert.equal(plan.items.length, 1, 'no planifica hábitos pausados ni completados');
  assert.equal(plan.items[0].behaviorId, 'solo');
  assert.equal(plan.items[0].goalId, undefined);
});
