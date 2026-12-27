import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from './index.ts';
import { migrateLegacyManualHabits } from './legacy-migration.ts';

test('importa hábitos manuales, fases base e historial al modelo Coach', () => {
  const migrated = migrateLegacyManualHabits(emptyState(), {
    xp: 240, gems: 85, streakFreeze: 2,
    habits: [{ id: 'walk-1', name: 'Caminar', icon: '🚶', group: 'afternoon', category: 'movement', completedDates: ['2026-12-24', '2026-12-25', '2026-12-25'] }],
  }, '2026-12-27');
  assert.equal(migrated.behaviors.length, 1);
  assert.equal(migrated.behaviors[0].id, 'legacy-manual:walk-1');
  assert.equal(migrated.behaviors[0].name, 'Caminar');
  assert.equal(migrated.behaviors[0].icon, '🚶');
  assert.deepEqual(migrated.behaviors[0].preferredSlots, ['afternoon']);
  assert.equal(migrated.behaviors[0].status, 'active');
  assert.equal(migrated.logs.length, 2);
  assert.equal(migrated.logs.every((log) => log.kind === 'full'), true);
  assert.equal(migrated.counters.xp, 240);
  assert.equal(migrated.counters.gems, 85);
  assert.equal(migrated.counters.streakFreeze, 2);
});

test('la importación es idempotente y no sobrescribe la configuración del hábito', () => {
  const first = migrateLegacyManualHabits(emptyState(), { xp: 100, gems: 100, habits: [{ id: 'read-1', name: 'Leer', completedDates: ['2026-12-20'] }] }, '2026-12-27');
  const configured = {
    ...first,
    behaviors: first.behaviors.map((b) => ({ ...b, currentLevel: 3, status: 'paused' as const })),
    counters: { ...first.counters, xp: 150, gems: 50 },
  };
  const second = migrateLegacyManualHabits(configured, {
    xp: 100, gems: 100,
    habits: [{ id: 'read-1', name: 'Leer', completedDates: ['2026-12-20', '2026-12-21'] }],
  }, '2026-12-27');
  assert.equal(second.behaviors.length, 1);
  assert.equal(second.behaviors[0].currentLevel, 3);
  assert.equal(second.behaviors[0].status, 'paused');
  assert.equal(second.logs.length, 2);
  assert.equal(second.counters.xp, 150);
  assert.equal(second.counters.gems, 50);
  assert.equal(migrateLegacyManualHabits(second, {
    xp: 100, gems: 100,
    habits: [{ id: 'read-1', name: 'Leer', completedDates: ['2026-12-20', '2026-12-21'] }],
  }, '2026-12-27'), second);
});

test('no importa hábitos inválidos ni fechas mal formadas', () => {
  const migrated = migrateLegacyManualHabits(emptyState(), {
    habits: [{ id: 'bad-date', name: 'Respirar', completedDates: ['ayer', '2026-12-01'] }, { id: '', name: ' ' }],
  }, '2026-12-27');
  assert.equal(migrated.behaviors.length, 1);
  assert.equal(migrated.logs.length, 1);
  assert.equal(migrated.logs[0].date, '2026-12-01');
});
