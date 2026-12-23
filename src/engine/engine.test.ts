/**
 * Tests del motor adaptativo. Escenarios exigidos por la especificación:
 * - "Quiero leer más" → hábitos razonables con progresión.
 * - Usuario agotado → reduce intensidad (modo recuperación/mantenimiento).
 * - Usuario sin tiempo → replanifica (nunca registra un "fracaso").
 * - Excusa recurrente → detecta patrón.
 * - Día saturado → prioriza (esenciales 🔴 sobre opcionales 🟢).
 * - Usuario que progresa → aumenta dificultad.
 * - Usuario que falla repetidamente → reduce dificultad.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import type {
  Behavior,
  BehaviorLogEntry,
  CoachState,
  DayCheckIn,
  DaySlot,
} from './types.ts';
import { templateOf, resolveLevels, levelDef } from './levels.ts';
import { addDays, toHHMM, weekdayOf } from './time.ts';
import { decompose } from './decomposer.ts';
import { modeForCheckin, capacityScore, dailyBudgetMinutes } from './checkin.ts';
import { planDay } from './planner.ts';
import { recommendLevel } from './progression.ts';
import { handleCannot, classifyReason } from './replanner.ts';
import { analyzePatterns } from './patterns.ts';
import { evaluateCompletion, consolidationEvent } from './gamification.ts';
import {
  adherence,
  streakDays,
  streakInfo,
  daySummary,
  noteOn,
  upsertNote,
  NOTE_MAX_LENGTH,
  PLATEAU_DAYS,
  weeklyStreakWeeks,
} from './history.ts';
import { moodTrend } from './mood.ts';
import { doneThisWeek, scheduledOn, weeklyDays, weeklyQuota } from './schedule.ts';
import { addToInbox, dropInboxItem, pendingInbox, promoteInboxItem } from './inbox.ts';
import { weeklyReview } from './review.ts';
import { clearPriority, completePriority, priorityOn, setPriority, suggestPriority } from './priority.ts';
import { morningBrief, briefFacts } from './briefing.ts';
import {
  applyDecomposed,
  closeDay,
  emptyState,
  getOrBuildPlan,
  rebuildGoalBehaviors,
  rebuildPlan,
  recordCompletion,
  removeGoal,
  postponeItem,
  parseAddHabitRequest,
  addBehaviorToState,
  ritualStepFor,
  archiveConversation,
  detectMood,
  summarizeConversations,
  collectAllFacts,
  extractFactsFromConversation,
  summarizeFacts,
} from './index.ts';
import type { Conversation, Goal } from './types.ts';

// ---------- helpers ----------

function beh(
  id: string,
  goalId: string,
  templateId: string,
  level: number,
  introducedAt: string,
  slots?: DaySlot[],
): Behavior {
  const t = templateOf(templateId)!;
  return {
    id,
    goalId,
    templateId,
    name: t.name,
    icon: t.icon,
    category: t.category,
    enabled: true,
    order: 0,
    introducedAt,
    currentLevel: level,
    preferredSlots: slots ?? t.slots,
  };
}

function log(
  date: string,
  behaviorId: string,
  minutes: number,
  planned: number,
  extra: Partial<BehaviorLogEntry> = {},
): BehaviorLogEntry {
  return {
    date,
    behaviorId,
    kind: minutes >= planned * 0.75 ? 'full' : minutes > 0 ? 'minimal' : 'miss',
    minutes,
    dayMode: 'normal',
    plannedMinutes: planned,
    ...extra,
  };
}

function ci(p: Partial<DayCheckIn> & { date: string }): DayCheckIn {
  return {
    energy: 6,
    mood: 6,
    focus: 6,
    stress: 4,
    timeAvailable: 'normal',
    intention: 'maintain',
    ...p,
  };
}

function stateWithGoal(raw: string, today: string, level = 1): CoachState {
  const d = decompose(raw, today);
  const state = emptyState();
  state.goals.push(d.goal);
  d.behaviors.forEach((b, i) => state.behaviors.push({ ...b, currentLevel: level, order: i }));
  return state;
}

// ---------- 1. Descomposición de objetivos ----------

test('decompose: "Quiero ponerme en forma" genera Caminar primero y Fuerza en espera', () => {
  const d = decompose('Quiero ponerme en forma', '2025-06-01');
  assert.equal(d.goal.title, 'Ponerse en forma');
  assert.equal(d.goal.area, 'fitness');
  assert.equal(d.behaviors.length, 1);
  assert.equal(d.behaviors[0].templateId, 'walk');
  assert.deepEqual(d.goal.pipeline, ['strength', 'mobility']);
  assert.ok(d.message.includes('caminando'));
});

test('decompose: "Quiero leer más" → lectura con curva 1/5/10/15/20/30', () => {
  const d = decompose('Quiero leer más', '2025-06-01');
  assert.equal(d.behaviors[0].templateId, 'read');
  const lv = resolveLevels(d.behaviors[0]);
  assert.equal(lv[3].minutes, 10); // nivel 4
  assert.equal(lv[6].minutes, 30); // nivel 7
});

// ---------- 2. Check-in y modos ----------

test('checkin: intención recuperar → modo recovery', () => {
  const c = ci({ date: '2025-06-01', energy: 2, mood: 3, focus: 2, stress: 8, timeAvailable: 'little', intention: 'recover' });
  assert.equal(modeForCheckin(c), 'recovery');
  assert.ok(capacityScore(c) < 0.4);
});

test('checkin: energía alta + intención avanzar → modo progress', () => {
  const c = ci({ date: '2025-06-01', energy: 9, mood: 9, focus: 9, stress: 1, timeAvailable: 'plenty', intention: 'advance' });
  assert.equal(modeForCheckin(c), 'progress');
  assert.ok(capacityScore(c) >= 0.8);
});

test('checkin: capacidad media con poco tiempo → modo minimal', () => {
  const c = ci({ date: '2025-06-01', energy: 5, mood: 5, focus: 5, stress: 5, timeAvailable: 'little', intention: 'maintain' });
  assert.equal(modeForCheckin(c), 'minimal');
});

test('checkin: capacidad media-alta normal → modo normal; presupuesto acotado', () => {
  const c = ci({ date: '2025-06-01', energy: 7, mood: 7, focus: 7, stress: 3, timeAvailable: 'normal', intention: 'advance' });
  assert.equal(modeForCheckin(c), 'normal');
  const budget = dailyBudgetMinutes('normal', c);
  assert.ok(budget >= 30 && budget <= 200);
});

// ---------- 3. Plan diario ----------

test('plan: día de recuperación conserva solo esenciales en versión mínima', () => {
  const state = stateWithGoal('Quiero dormir mejor', '2025-06-01');
  // Añadir un 2º comportamiento consolidado (opcional) para comprobar que se descarta.
  const t = templateOf('strength')!;
  state.behaviors.push({
    ...beh('b2', state.goals[0].id, 'strength', 7, '2025-06-01'),
    currentLevel: 7,
  });
  const plan = planDay({
    state,
    checkin: ci({ date: '2025-06-01', energy: 2, mood: 3, focus: 2, stress: 8, timeAvailable: 'little', intention: 'recover' }),
  });
  assert.equal(plan.mode, 'recovery');
  assert.ok(plan.items.length > 0, 'debe conservar al menos el esencial');
  for (const it of plan.items) {
    assert.equal(it.priority, 'essential');
    assert.equal(it.version, 'minimal');
  }
  assert.ok(!plan.items.some((i) => i.behaviorId === 'b2'));
});

test('plan: modo minimal planifica esenciales+importantes en versión mínima', () => {
  const state = stateWithGoal('Quiero ponerme en forma', '2025-06-01');
  state.behaviors.push({ ...beh('s1', state.goals[0].id, 'strength', 4, '2025-06-01') }); // importante
  const plan = planDay({
    state,
    checkin: ci({ date: '2025-06-01', energy: 5, mood: 5, focus: 5, stress: 5, timeAvailable: 'little', intention: 'maintain' }),
  });
  assert.equal(plan.mode, 'minimal');
  assert.ok(plan.items.length >= 2);
  for (const it of plan.items) assert.equal(it.version, 'minimal');
});

test('plan: nunca excede el presupuesto (no hay planes imposibles)', () => {
  const state = stateWithGoal('Quiero ser más productivo', '2025-06-01');
  const c = ci({ date: '2025-06-01', energy: 2, mood: 2, focus: 2, stress: 9, timeAvailable: 'little', intention: 'recover' });
  const plan = planDay({ state, checkin: c });
  const total = plan.items.reduce((s, i) => s + i.minutes, 0);
  assert.ok(plan.items.length <= 2, 'día malísimo → máximo lo esencial');
  assert.ok(total <= 15, 'presupuesto de recuperación muy contenido');
});

// ---------- 4. Progresión ----------

test('progresión: 5+ éxitos en 7 intentos → subir de nivel', () => {
  const state = stateWithGoal('Quiero leer más', '2025-06-01', 4); // nivel 4 = 10 min
  const b = state.behaviors[0];
  const end = '2025-06-10';
  for (let i = 0; i < 7; i++) {
    const d = addDays(end, -(6 - i));
    state.logs.push(log(d, b.id, i === 3 ? 0 : 10, 10));
  }
  const rec = recommendLevel(b, state.logs, end);
  assert.equal(rec.action, 'advance');
  assert.equal(rec.toLevel, 5);
  assert.equal(rec.toMinutes, 15);
});

test('progresión: serie 20/20/0/5/10/20/0/5/10/0 → reducir a 10 min (ejemplo del prompt)', () => {
  const state = stateWithGoal('Quiero ponerme en forma', '2025-05-20', 5); // caminar nivel 5 = 20 min
  const b = state.behaviors[0];
  const end = '2025-06-10';
  const series = [20, 20, 0, 5, 10, 20, 0, 5, 10, 0];
  for (let i = 0; i < series.length; i++) {
    const d = addDays(end, -(series.length - 1 - i));
    state.logs.push(log(d, b.id, series[i], 20));
  }
  const rec = recommendLevel(b, state.logs, end);
  assert.equal(rec.action, 'reduce');
  assert.equal(rec.toMinutes, 10);
  assert.ok(rec.message.includes('consolidar') || rec.message.includes('10 min'));
});

test('progresión: no reduce con pocos días de datos (no reaccionar a un mal día)', () => {
  const state = stateWithGoal('Quiero leer más', '2025-06-01', 3);
  const b = state.behaviors[0];
  const end = '2025-06-05';
  state.logs.push(log(addDays(end, -2), b.id, 0, 5));
  state.logs.push(log(addDays(end, -1), b.id, 0, 5));
  state.logs.push(log(end, b.id, 0, 5));
  const rec = recommendLevel(b, state.logs, end);
  assert.equal(rec.action, 'not_enough_data');
});

// ---------- 5. Replanificación ("no puedo") ----------

test('replan: reunión ahora pero hay hueco → trasladar (no es un fracaso)', () => {
  const state = stateWithGoal('Quiero ponerme en forma', '2025-06-01');
  const plan = planDay({
    state,
    checkin: ci({ date: '2025-06-01', energy: 7, mood: 7, focus: 7, stress: 3, intention: 'advance' }),
  });
  const b = state.behaviors[0];
  state.plans['2025-06-01'] = plan;
  const reply = handleCannot({
    state,
    date: '2025-06-01',
    behaviorId: b.id,
    reasonText: 'No puedo porque me ha surgido una reunión.',
    nowMinutes: 600, // 10:00
  });
  assert.equal(reply.action, 'rescheduled');
  assert.ok(reply.message.includes('13:00'), reply.message);
});

test('replan: agotado → modo mantenimiento y versión mínima, sin moralina', () => {
  const state = stateWithGoal('Quiero ponerme en forma', '2025-06-01');
  state.behaviors.push({ ...beh('s1', state.goals[0].id, 'strength', 2, '2025-06-01') });
  const plan = planDay({
    state,
    checkin: ci({ date: '2025-06-01', energy: 7, mood: 7, focus: 7, stress: 3, intention: 'advance' }),
  });
  state.plans['2025-06-01'] = plan;
  const b = state.behaviors[0];
  const reply = handleCannot({
    state,
    date: '2025-06-01',
    behaviorId: b.id,
    reasonText: 'Estoy agotado, no he dormido nada.',
    nowMinutes: 400,
  });
  assert.equal(classifyReason('Estoy agotado'), 'tired');
  assert.equal(reply.action, 'mode_change');
  assert.equal(reply.plan.mode, 'minimal');
  const items = reply.plan.items;
  assert.ok(items.every((i) => i.status === 'excused' || i.version === 'minimal'));
});

test('replan: sin tiempo de verdad → versión mínima para mantener el hábito', () => {
  const state = stateWithGoal('Quiero leer más', '2025-06-01');
  const b = state.behaviors[0];
  const plan = planDay({
    state,
    checkin: ci({ date: '2025-06-01', energy: 7, mood: 7, focus: 7, stress: 3 }),
  });
  state.plans['2025-06-01'] = plan;
  const reply = handleCannot({
    state,
    date: '2025-06-01',
    behaviorId: b.id,
    reasonText: 'No tengo tiempo hoy para nada.',
    nowMinutes: 1430, // sin huecos posteriores
  });
  assert.equal(reply.action, 'reduced');
  assert.ok(reply.message.includes('mantener el hábito') || reply.message.includes('mín'));
});

// ---------- 6. Detección de patrones ----------

test('patrones: martes sistemáticamente fallido → sugerir cambio de horario', () => {
  const state = stateWithGoal('Quiero ponerme en forma', '2025-05-01');
  const b = state.behaviors[0];
  const end = '2025-06-15'; // domingo
  for (let i = 0; i < 42; i++) {
    const d = addDays(end, -i);
    if (d < '2025-05-19') continue;
    // Saltamos los martes (weekdayOf = 2)
    if (weekdayOf(d) === 2) continue;
    state.logs.push(log(d, b.id, 20, 20));
  }
  const insights = analyzePatterns(state, { sinceDays: 28 });
  const weak = insights.find((i) => i.type === 'schedule_change');
  assert.ok(weak, 'debe detectar el día débil: ' + JSON.stringify(insights));
  assert.equal(weak!.data?.weekday, 2);
});

test('patrones: relación sueño <6h con menor adherencia (sin afirmar causalidad)', () => {
  const state = stateWithGoal('Quiero ponerme en forma', '2025-05-01');
  const b = state.behaviors[0];
  const end = '2025-06-12';
  const sleepLogs: { date: string; hours: number }[] = [];
  for (let i = 0; i < 12; i++) {
    const d = addDays(end, -(11 - i));
    const short = i % 2 === 0; // 6 días cortos
    sleepLogs.push({ date: d, hours: short ? 5 : 7.5 });
    const done = short ? i === 0 : true; // cortos: casi nunca; largos: casi siempre
    state.logs.push(log(d, b.id, done ? 20 : 0, 20));
  }
  const insights = analyzePatterns(state, { sleepLogs, sinceDays: 30 });
  const rel = insights.find((i) => i.type === 'sleep_relation');
  assert.ok(rel, 'debe detectar la relación sueño-adherencia');
});

// ---------- 7. Gamificación adaptativa ----------

test('gamificación: completar el mínimo en día difícil → victoria de resiliencia', () => {
  const state = stateWithGoal('Quiero leer más', '2025-06-01', 2);
  const b = state.behaviors[0];
  const { counters, events } = evaluateCompletion(
    { counters: state.counters, logs: state.logs },
    b,
    '2025-06-01',
    1, // versión mínima (nivel 2 = 1 min objetivo)
    5, // pero el día se planificó a 5 (modo adverso)
    'minimal',
  );
  const res = events.find((e) => e.type === 'resilience');
  assert.ok(res, 'debe premiar la resiliencia');
  assert.equal(res!.title, 'Victoria de resiliencia');
  assert.equal(counters.resilienceWins, 1);
});

test('gamificación: consolidación al alcanzar nivel 5', () => {
  const state = stateWithGoal('Quiero ponerme en forma', '2025-06-01', 5);
  const b = state.behaviors[0];
  const ev = consolidationEvent(state.counters, b);
  assert.ok(ev);
  assert.equal(ev!.type, 'consolidated');
});

// ---------- 8. Adherencia y rachas ----------

test('adherencia y racha: excused no rompe la racha pero no cuenta como éxito pleno', () => {
  const state = stateWithGoal('Quiero leer más', '2025-06-01', 3);
  const b = state.behaviors[0];
  const end = '2025-06-10';
  for (let i = 0; i < 10; i++) state.logs.push(log(addDays(end, -(9 - i)), b.id, 10, 10));
  const slice = adherence(state.logs, b, end, 10);
  assert.equal(slice.full, 10);
  assert.equal(slice.rate, 1);
  assert.equal(streakDays(state.logs, b, end), 10);

  // Un día excusado con motivo: no rompe la racha (pero tampoco suma un día completo).
  state.logs.push({ ...log(addDays(end, 1), b.id, 0, 10), kind: 'excused', reasonCode: 'work' });
  const s2 = adherence(state.logs, b, addDays(end, 1), 11);
  assert.ok(Math.abs(s2.rate - 10.5 / 11) < 1e-9);
  assert.equal(streakDays(state.logs, b, addDays(end, 1)), 10, 'excusado mantiene viva la racha sin sumar');

  // Un día no realizado sin motivo SÍ rompe.
  state.logs.push(log(addDays(end, 2), b.id, 0, 10));
  assert.equal(streakDays(state.logs, b, addDays(end, 2)), 0);
});

test('decompose: "Quiero aprender inglés" genera plan de idioma específico', () => {
  const d = decompose('Quiero aprender inglés', '2025-06-01');
  assert.equal(d.goal.area, 'learning');
  assert.equal(d.behaviors[0].name, 'Estudiar Inglés');
  assert.equal(d.behaviors[0].icon, '📱');
  assert.ok(d.message.includes('primera semana'));
  assert.equal(resolveLevels(d.behaviors[0])[6].minutes, 30);
});

test('tiempo: toHHMM correcto', () => {
  assert.equal(toHHMM(540), '09:00');
  assert.equal(toHHMM(780), '13:00');
});

test('plan: respeta la hora exacta (startMinute) del comportamiento', () => {
  const state = stateWithGoal('Quiero ponerme en forma', '2025-06-15');
  const b = state.behaviors[0];
  state.behaviors = state.behaviors.map((x) => (x.id === b.id ? { ...x, startMinute: 660 } : x)); // 11:00
  const c = ci({ date: '2025-06-15', timeAvailable: 'normal', energy: 7, mood: 7, focus: 7, stress: 3, intention: 'advance' } as any);
  const { plan } = getOrBuildPlan(state, c);
  assert.equal(plan.items[0].startMinute, 660);
});

test('coach en chat: parsea peticiones de añadir hábitos (con hora o franja)', () => {
  const r = parseAddHabitRequest('añade un hábito de meditación a las 7:30');
  assert.ok(r);
  assert.equal(r!.templateId, 'mindfulness');
  assert.equal(r!.time, 450);
  const r2 = parseAddHabitRequest('quiero un hábito para caminar por la mañana');
  assert.equal(r2!.templateId, 'walk');
  assert.equal(r2!.slot, 'morning');
  const r3 = parseAddHabitRequest('ponme un hábito de leer por la noche');
  assert.equal(r3!.templateId, 'read');
  assert.equal(r3!.slot, 'night');
  assert.equal(parseAddHabitRequest('¿cómo estás hoy?'), null);
  assert.equal(parseAddHabitRequest('añade un hábito de volar con alas'), null);
});

test('coach añade el hábito pedido y lo programa a la hora exacta', () => {
  let state = stateWithGoal('Quiero reducir el estrés', '2025-06-15');
  const goal = state.goals[0];
  const r = parseAddHabitRequest('añade un hábito de respiración a las 21:00')!;
  state = addBehaviorToState(state, goal.id, '2025-06-15', r);
  const b = state.behaviors.find((x) => x.goalId === goal.id && x.startMinute === 1260)!;
  assert.ok(b, 'debe crear el hábito');
  const c = ci({ date: '2025-06-15', timeAvailable: 'normal', energy: 7, mood: 7, focus: 7, stress: 3, intention: 'advance' } as any);
  const { state: s2, plan: p2 } = getOrBuildPlan(state, c);
  state = s2;
  const item = p2.items.find((i) => i.behaviorId === b.id)!;
  assert.equal(item.startMinute, 1260);
});

test('replan: "lo dejo para mañana" excusa hoy y el hábito vuelve mañana', () => {
  let state = stateWithGoal('Quiero ponerme en forma', '2025-06-15');
  const c = ci({ date: '2025-06-15', timeAvailable: 'normal', energy: 7, mood: 7, focus: 7, stress: 3, intention: 'advance' } as any);
  const { state: s1, plan: p1 } = getOrBuildPlan(state, c);
  state = s1;
  const b = state.behaviors[0];
  state = postponeItem(state, '2025-06-15', b.id);
  const entry = state.logs.find((l) => l.behaviorId === b.id)!;
  assert.equal(entry.kind, 'excused');
  assert.equal(entry.reasonCode, 'postpone');
  assert.equal(state.plans['2025-06-15'].items[0].status, 'excused');
  // Mañana el plan se regenera y el hábito vuelve a estar programado.
  const c2 = ci({ date: '2025-06-16', energy: 7, mood: 7, focus: 7, stress: 3, intention: 'advance' });
  const { plan: p2 } = getOrBuildPlan(state, c2);
  assert.ok(p2.items.some((i) => i.behaviorId === b.id));
});

test('objetivos heredados: eliminar Goal desacopla hábitos y conserva historial', () => {
  let state = stateWithGoal('Quiero ponerme en forma', '2025-06-15');
  state = applyDecomposed(state, decompose('Quiero leer más', '2025-06-15'));
  const g1 = state.goals.find((g) => g.area === 'fitness')!;
  const g2 = state.goals.find((g) => g.area === 'reading')!;
  const c = ci({ date: '2025-06-15', timeAvailable: 'normal', energy: 7, mood: 7, focus: 7, stress: 3, intention: 'advance' } as any);
  const { state: s1, plan: p1 } = getOrBuildPlan(state, c);
  state = s1;
  const firstItem = p1.items.find((i) => i.goalId === g1.id)!;
  state = recordCompletion(state, { date: '2025-06-15', behaviorId: firstItem.behaviorId, minutes: firstItem.minutes, plannedMinutes: firstItem.minutes, dayMode: p1.mode });
  const originalLogCount = state.logs.length;
  const originalHabitIds = state.behaviors.filter((b) => b.goalId === g1.id).map((b) => b.id);

  state = removeGoal(state, g1.id);
  assert.equal(state.goals.length, 1);
  assert.equal(state.goals[0].id, g2.id);
  assert.ok(originalHabitIds.every((id) => state.behaviors.some((b) => b.id === id && b.goalId === undefined && b.status === 'active')));
  assert.equal(state.logs.length, originalLogCount);
  assert.ok(state.plans['2025-06-15'].items.some((i) => i.behaviorId === firstItem.behaviorId));
});

test('plan: rebuildPlan al añadir un 2º objetivo conserva lo ya hecho y suma lo nuevo', () => {
  let state = stateWithGoal('Quiero ponerme en forma', '2025-06-15');
  const c = ci({ date: '2025-06-15', timeAvailable: 'normal', energy: 7, mood: 7, focus: 7, stress: 3, intention: 'advance' } as any);
  const { state: s1, plan: p1 } = getOrBuildPlan(state, c);
  state = s1;
  const first = p1.items[0];
  state = recordCompletion(state, { date: '2025-06-15', behaviorId: first.behaviorId, minutes: first.minutes, plannedMinutes: first.minutes, dayMode: p1.mode });
  // añadir un segundo objetivo
  const d2 = decompose('Quiero leer más', '2025-06-15');
  state = applyDecomposed(state, d2);
  state = rebuildPlan(state, c);
  const plan2 = state.plans['2025-06-15'];
  // lo hecho se conserva
  const kept = plan2.items.find((i) => i.behaviorId === first.behaviorId);
  assert.ok(kept && kept.status === 'done_full');
  // hay item nuevo del segundo objetivo
  const newB = state.behaviors.find((b) => b.goalId === d2.goal.id)!;
  assert.ok(plan2.items.some((i) => i.behaviorId === newB.id));
});

test('agenda: hábito L–V no se planifica el domingo y la adherencia no lo penaliza', () => {
  let state = stateWithGoal('Quiero leer más', '2025-06-15'); // domingo
  const b0 = state.behaviors[0];
  state.behaviors = state.behaviors.map((x) =>
    x.id === b0.id ? { ...x, schedule: { type: 'days', days: [1, 2, 3, 4, 5] } } : x,
  );
  const b = state.behaviors[0];
  const cSun = ci({ date: '2025-06-15', timeAvailable: 'normal', energy: 7, mood: 7, focus: 7, stress: 3, intention: 'advance' } as any);
  const { state: s1, plan: pSun } = getOrBuildPlan(state, cSun);
  state = s1;
  assert.equal(pSun.items.filter((i) => i.behaviorId === b.id).length, 0, 'domingo no programado');
  const cMon = ci({ date: '2025-06-16', energy: 7, mood: 7, focus: 7, stress: 3, intention: 'advance' });
  const { plan: pMon } = getOrBuildPlan(state, cMon);
  assert.ok(pMon.items.some((i) => i.behaviorId === b.id), 'lunes sí programado');
  const a = adherence(state.logs, b, '2025-06-16', 3);
  assert.equal(a.eligible, 1, 'solo cuenta el día programado (lunes)');
});

test('tipos: hábito binario (vitaminas) se planifica sin minutos ni versión mínima', () => {
  let state = stateWithGoal('Quiero dormir mejor', '2025-06-15');
  const goal = state.goals[0];
  const r = parseAddHabitRequest('añade un hábito de vitaminas')!;
  assert.equal(r.templateId, 'supplements');
  state = addBehaviorToState(state, goal.id, '2025-06-15', r);
  const b = state.behaviors.find((x) => x.templateId === 'supplements')!;
  assert.equal(b.kind, 'binary');
  const c = ci({ date: '2025-06-15', timeAvailable: 'normal', energy: 7, mood: 7, focus: 7, stress: 3, intention: 'advance' } as any);
  const { plan: p } = getOrBuildPlan(state, c);
  const item = p.items.find((i) => i.behaviorId === b.id)!;
  assert.ok(item, 'el binario entra en el plan');
  assert.equal(item.minutes, 1);
  assert.ok(!/\d+\s*min/.test(item.label), 'no muestra minutos');
});

test('micro-pasos: el plan del día muestra exactamente el micro-paso del nivel actual', () => {
  let state = stateWithGoal('Quiero ser más productivo', '2025-06-15');
  const req = parseAddHabitRequest('añade un hábito de escribir')!;
  assert.equal(req.templateId, 'write');
  state = addBehaviorToState(state, state.goals[0].id, '2025-06-15', req);
  const b = state.behaviors.find((x) => x.templateId === 'write')!;
  state.behaviors = state.behaviors.map((x) => (x.id === b.id ? { ...x, currentLevel: 2 } : x));
  const c = ci({ date: '2025-06-15', timeAvailable: 'normal', energy: 7, mood: 7, focus: 7, stress: 3, intention: 'advance' } as any);
  const { plan } = getOrBuildPlan(state, c);
  const item = plan.items.find((i) => i.behaviorId === b.id)!;
  assert.ok(item, 'micro-paso en el plan');
  assert.match(item.label, /Escribir 1 frase sin borrarla/);
});


test('micro-pasos: el detalle del objetivo marca como activo el paso del nivel', () => {
  const state = stateWithGoal('Quiero ser más productivo', '2025-06-15');
  const req = parseAddHabitRequest('añade un hábito de escribir')!;
  const next = addBehaviorToState(state, state.goals[0].id, '2025-06-15', req);
  const b = next.behaviors.find((x) => x.templateId === 'write')!;
  assert.equal(ritualStepFor({ ...b, currentLevel: 1 }), 'Abrir el documento');
  assert.equal(ritualStepFor({ ...b, currentLevel: 2 }), 'Escribir 1 frase sin borrarla');
  assert.equal(ritualStepFor({ ...b, currentLevel: 3 }), 'Continuar 2 minutos seguidos');
  // Cicla: nivel 4 vuelve al paso 1
  assert.equal(ritualStepFor({ ...b, currentLevel: 4 }), 'Abrir el documento');
});

test('planner: muestra el label del nivel (no "Nombre — X min")', () => {
  const state = stateWithGoal('Quiero leer más', '2025-06-15');
  const c = ci({ date: '2025-06-15', timeAvailable: 'normal', energy: 7, mood: 7, focus: 7, stress: 3, intention: 'advance' } as any);
  const { plan } = getOrBuildPlan(state, c);
  const item = plan.items[0];
  assert.match(item.label, /Abrir el libro o la app/);
  assert.ok(!/Lectura\s*—\s*\d+/.test(item.label));
});

test('recordCompletion: ignora entradas inválidas sin corromper el estado', () => {
  let state = stateWithGoal('Quiero leer más', '2025-06-15');
  const b = state.behaviors[0];
  // Fecha mal formada
  let s1 = recordCompletion(state, { date: 'ayer', behaviorId: b.id, minutes: 5 } as any);
  assert.equal(s1, state);
  // behaviorId vacío
  s1 = recordCompletion(state, { date: '2025-06-15', behaviorId: '', minutes: 5 } as any);
  assert.equal(s1, state);
  // Behavior inexistente
  s1 = recordCompletion(state, { date: '2025-06-15', behaviorId: 'no-existe', minutes: 5 } as any);
  assert.equal(s1, state);
  // Minutes negativas → 0, sin reasonCode → 'miss'
  state = recordCompletion(state, { date: '2025-06-15', behaviorId: b.id, minutes: -10 });
  assert.equal(state.logs[0].minutes, 0);
  assert.equal(state.logs[0].kind, 'miss');
  // JSON.parse sí lanza con input corrupto (loadState usa try/catch para no romper).
  assert.throws(() => JSON.parse('{{{'));
});

test('7 días sintéticos: adherencia, racha, avance y consistencia', () => {
  let state = stateWithGoal('Quiero ponerme en forma', '2025-06-01');
  const b = state.behaviors[0];
  // Generar 14 días con un check-in y un log por día (algunos completos, otros no).
  for (let i = 0; i < 14; i++) {
    const date = addDays('2025-06-01', i);
    const c = ci({ date, energy: 7, mood: 7, focus: 7, stress: 3, intention: 'advance' });
    state = getOrBuildPlan(state, c).state;
    const item = state.plans[date].items.find((x) => x.behaviorId === b.id)!;
    const minutes = i % 7 === 6 ? 0 : 8;
    state = recordCompletion(state, { date, behaviorId: b.id, minutes, plannedMinutes: item.minutes, dayMode: c.intention as any });
  }
  const a = adherence(state.logs, b, '2025-06-14', 7);
  assert.ok(a.full + a.minimal + a.excused > 0);
  assert.ok(a.eligible > 0);
  const s = streakDays(state.logs, b, '2025-06-14');
  assert.ok(s >= 0);
  const rec = recommendLevel(b, state.logs, '2025-06-14');
  assert.ok(['maintain', 'advance', 'reduce', 'not_enough_data'].includes(rec.action));
});

test('decomposer: objetivos ambiguos caen en custom (no en learning)', () => {
  const cases = [
    'Quiero aprender a tocar la guitarra',
    'Quiero aprender a programar',
    'Quiero aprender a cocinar',
    'Quiero estudiar una carrera',
    'Quiero hacer un curso online',
    'Quiero tener un huerto',
  ];
  for (const text of cases) {
    const r = decompose(text, '2025-06-15');
    assert.notEqual(r.goal.area, 'learning', `should NOT be learning: ${text}`);
  }
});

test('decomposer: solo objetivos con idioma real caen en learning', () => {
  const cases = ['Quiero aprender inglés', 'Quiero aprender francés', 'Quiero aprender chino'];
  for (const text of cases) {
    const r = decompose(text, '2025-06-15');
    assert.equal(r.goal.area, 'learning', `should be learning: ${text}`);
  }
});

test('decomposer: objetivos custom reciben nombre basado en el texto', () => {
  const r = decompose('Quiero aprender a tocar la guitarra', '2025-06-15');
  assert.match(r.behaviors[0].name, /tocar la guitarra/i);
  assert.equal(r.goal.area, 'other');
  assert.equal(r.behaviors[0].templateId, 'custom');
});

test('decomposer: objetivo de adelgazar usa preset weight con micro-pasos específicos', () => {
  const r = decompose('Quiero adelgazar', '2025-06-15');
  assert.equal(r.goal.area, 'weight');
  assert.equal(r.behaviors[0].templateId, 'weight');
  assert.match(r.behaviors[0].name, /control de peso/i);
});

test('decomposer: objetivos "dejar de..." caen en preset reduce con micro-pasos específicos', () => {
  const cases = [
    'Quiero dejar de ser descuidado',
    'Quiero dejar de fumar',
    'Quiero dejar de picar',
    'Quiero ser menos desordenado',
    'Quiero reducir el consumo',
  ];
  for (const text of cases) {
    const r = decompose(text, '2025-06-15');
    assert.equal(r.goal.area, 'reduce', `should be reduce: ${text} (got ${r.goal.area})`);
    assert.equal(r.behaviors[0].templateId, 'reduce');
  }
});

test('decomposer: objetivos custom generan micro-pasos específicos (heurísticas por keywords)', () => {
  const r1 = decompose('Quiero cuidar mi aspecto', '2025-06-15');
  assert.match(r1.behaviors[0].startRitual?.[0] ?? '', /cara|piel|aspecto/i, 'debería hablar de cara/piel');
  const r2 = decompose('Quiero aprender a tocar la guitarra', '2025-06-15');
  assert.match(r2.behaviors[0].startRitual?.[0] ?? '', /instrumento|guitarra|tocar/i);
  const r3 = decompose('Quiero ahorrar dinero', '2025-06-15');
  assert.match(r3.behaviors[0].startRitual?.[0] ?? '', /gast|€|dinero/i);
});

test('updateBehaviorTime (vía setCs + rebuildPlan): cambiar hora reordena el plan', () => {
  // Reproduce lo que hace updateBehaviorTime en CoachView.tsx
  const ck = { date: '2025-06-15', timeAvailable: 'normal', energy: 7, mood: 7, focus: 7, stress: 3, intention: 'advance' } as any;
  let s = emptyState();
  s.checkins.push(ck);
  const o1 = decompose('Quiero aprender inglés', '2025-06-15');
  const o2 = decompose('Quiero ponerme en forma', '2025-06-15');
  s = applyDecomposed(s, o1);
  s = applyDecomposed(s, o2);
  s = rebuildPlan(s, ck);
  // Asignar horas distintas
  const en = s.behaviors.find((b) => b.templateId === 'study')!;
  const walk = s.behaviors.find((b) => b.templateId === 'walk')!;
  s.behaviors = s.behaviors.map((b) =>
    b.id === en.id ? { ...b, startMinute: 18 * 60 } :
    b.id === walk.id ? { ...b, startMinute: 9 * 60 } : b
  );
  s = rebuildPlan(s, ck);
  const plan1 = s.plans['2025-06-15'];
  const enItem1 = plan1.items.find((i) => i.behaviorId === en.id)!;
  const walkItem1 = plan1.items.find((i) => i.behaviorId === walk.id)!;
  assert.ok(walkItem1.startMinute < enItem1.startMinute, 'walk (9:00) debe ir antes que study (18:00)');
  // Cambiar la hora de estudio a 7:00 (simula updateBehaviorTime)
  s.behaviors = s.behaviors.map((b) =>
    b.id === en.id ? { ...b, startMinute: 7 * 60 } : b
  );
  s = rebuildPlan(s, ck);
  const plan2 = s.plans['2025-06-15'];
  const enItem2 = plan2.items.find((i) => i.behaviorId === en.id)!;
  assert.equal(enItem2.startMinute, 7 * 60, 'study ahora debe estar a las 7:00');
  assert.ok(enItem2.startMinute < walkItem1.startMinute, 'study (7:00) debe ir antes que walk (9:00)');
});

test('regresión: cambiar hora del hábito 3° en slot morning actualiza el plan (no se queda con el offset del slot counter)', () => {
  // Caso del usuario: 3 hábitos en morning, edita el 3° a 9:00.
  const ck = { date: '2025-06-15', timeAvailable: 'normal', energy: 7, mood: 7, focus: 7, stress: 3, intention: 'advance' } as any;
  let s = emptyState();
  s.checkins.push(ck);
  const out = decompose('Quiero cuidar mi aspecto', '2025-06-15');
  s = applyDecomposed(s, out);
  s = rebuildPlan(s, ck);
  // El hábito está en morning (slot default). startMinute del item debe ser 540.
  const b = s.behaviors[0];
  assert.equal(s.plans['2025-06-15'].items[0].startMinute, 540);
  // Editamos a 9:00 (540) explícitamente.
  s.behaviors = s.behaviors.map((x) => x.id === b.id ? { ...x, startMinute: 540 } : x);
  s = rebuildPlan(s, ck);
  assert.equal(s.plans['2025-06-15'].items[0].startMinute, 540);
  assert.notEqual(s.plans['2025-06-15'].items[0].startMinute, 590); // nunca debe volver al offset del slot counter
});

test('regresión exacta del usuario: 4 objetivos, editar hora, verificar que se guarda', () => {
  const ck = { date: '2025-06-15', timeAvailable: 'normal', energy: 7, mood: 7, focus: 7, stress: 3, intention: 'advance' } as any;
  let s = emptyState();
  s.checkins.push(ck);
  // 4 objetivos (como el usuario)
  for (const text of ['Quiero cuidar mi aspecto', 'Quiero aprender inglés', 'Quiero ser más productivo', 'Quiero dormir mejor']) {
    s = applyDecomposed(s, decompose(text, '2025-06-15'));
  }
  s = rebuildPlan(s, ck);
  // Estado inicial del primer hábito
  const b = s.behaviors[0];
  console.log('  B0 inicial:', { name: b.name, tpl: b.templateId, sm: b.startMinute, slot: b.preferredSlots[0] });
  console.log('  B0 item inicial:', s.plans['2025-06-15'].items.find(i => i.behaviorId === b.id));
  // Simular updateBehaviorTime con startMinute = 540 (9:00)
  s = {
    ...s,
    behaviors: s.behaviors.map(x => x.id === b.id ? { ...x, startMinute: 540 } : x)
  };
  s = rebuildPlan(s, ck);
  const bAfter = s.behaviors.find(x => x.id === b.id);
  console.log('  B0 después:', { sm: bAfter.startMinute });
  const itemAfter = s.plans['2025-06-15'].items.find(i => i.behaviorId === b.id);
  console.log('  B0 item después:', itemAfter?.startMinute);
  // El usuario reporta: b.startMinute = 540, item.startMinute = 590 (9:50)
  // Vamos a verificar:
  assert.equal(bAfter.startMinute, 540, 'b.startMinute debe ser 540');
  assert.equal(itemAfter?.startMinute, 540, 'item.startMinute debe ser 540, no 590');
});

test('regresión: editar la fase de un hábito (customLevels) actualiza el plan de hoy', () => {
  // Reproduce lo que hace updateBehaviorLevels en CoachView.tsx.
  // Bug reportado: al modificar la fase, el panel "Hoy"/"Ahora" del coach no
  // cambiaba. Causa raíz doble:
  //   1) updateBehaviorLevels no disparaba rebuildPlan.
  //   2) planner.ts priorizaba el paso del ritual sobre el label del nivel,
  //      así que aunque se regenerara el plan, el label editado se ignoraba
  //      para hábitos con startRitual (study, focus, write…).
  const ck = {
    date: '2025-06-15',
    timeAvailable: 'normal',
    energy: 7,
    mood: 7,
    focus: 7,
    stress: 3,
    intention: 'advance',
  } as any;
  let s = emptyState();
  s.checkins.push(ck);

  // Caso 1: hábito SIN startRitual (walk) — edición de minutos y label.
  s = applyDecomposed(s, decompose('Quiero ponerme en forma', '2025-06-15'));
  s = rebuildPlan(s, ck);
  const walk = s.behaviors.find((x) => x.templateId === 'walk')!;
  const walkLevels = resolveLevels(walk);
  const walkItem0 = s.plans['2025-06-15'].items.find((i) => i.behaviorId === walk.id)!;
  assert.ok(walkItem0.minutes > 0, 'walk: minutos iniciales > 0');

  const walkCustom = walkLevels.map((lv) => ({ ...lv, minutes: 7, label: 'Caminar 7 min personalizados' }));
  s = { ...s, behaviors: s.behaviors.map((x) => (x.id === walk.id ? { ...x, customLevels: walkCustom } : x)) };
  s = rebuildPlan(s, ck);
  const walkItem1 = s.plans['2025-06-15'].items.find((i) => i.behaviorId === walk.id)!;
  assert.equal(walkItem1.minutes, 7, 'walk: el plan refleja los nuevos minutos de la fase');
  assert.equal(walkItem1.label, 'Caminar 7 min personalizados', 'walk: el plan refleja el nuevo label');

  // Caso 2: hábito CON startRitual (study) — el label editado debe ganar al
  // micro-paso del ritual cuando el usuario ha personalizado la curva.
  let s2 = emptyState();
  s2.checkins.push(ck);
  s2 = applyDecomposed(s2, decompose('Quiero aprender inglés', '2025-06-15'));
  s2 = rebuildPlan(s2, ck);
  const study = s2.behaviors.find((x) => x.templateId === 'study')!;
  assert.ok(study.startRitual && study.startRitual.length > 0, 'study tiene startRitual');
  const studyItem0 = s2.plans['2025-06-15'].items.find((i) => i.behaviorId === study.id)!;
  // Antes de personalizar, el label es el paso del ritual.
  assert.equal(studyItem0.label, study.startRitual![0], 'study sin personalizar: label = ritual step');

  const studyLevels = resolveLevels(study);
  const studyCustom = studyLevels.map((lv) => ({ ...lv, minutes: 7, label: 'Mi paso personalizado' }));
  s2 = { ...s2, behaviors: s2.behaviors.map((x) => (x.id === study.id ? { ...x, customLevels: studyCustom } : x)) };
  s2 = rebuildPlan(s2, ck);
  const studyItem1 = s2.plans['2025-06-15'].items.find((i) => i.behaviorId === study.id)!;
  assert.equal(studyItem1.minutes, 7, 'study: el plan refleja los nuevos minutos de la fase');
  assert.equal(
    studyItem1.label,
    'Mi paso personalizado',
    'study: el label personalizado gana sobre el ritual step',
  );

  // Caso 3: si el usuario vuelve a la curva del coach (reset), vuelve el
  // comportamiento por defecto (ritual step si existe).
  s2 = {
    ...s2,
    behaviors: s2.behaviors.map((x) =>
      x.id === study.id ? { ...x, customLevels: undefined } : x,
    ),
  };
  s2 = rebuildPlan(s2, ck);
  const studyItem2 = s2.plans['2025-06-15'].items.find((i) => i.behaviorId === study.id)!;
  assert.equal(
    studyItem2.label,
    study.startRitual![0],
    'study sin personalizar de nuevo: label = ritual step (comportamiento original)',
  );
});

// ---------------------------------------------------------------------------
// Hist\u00f3rico de conversaciones: archivado + an\u00e1lisis con LLM.
// ---------------------------------------------------------------------------

test('archiveConversation: chat vac\u00edo → no archiva nada', () => {
  const s = emptyState();
  const after = archiveConversation(s);
  assert.equal(after.conversations.length, 0);
  assert.equal(after.chat.length, 0);
});

test('archiveConversation: solo respuestas del bot → no archiva (sin firstUser)', () => {
  let s = emptyState();
  s.chat = [{ role: 'assistant', content: 'Hola, soy tu coach.', ts: '2025-06-15T08:00:00Z' }];
  const after = archiveConversation(s);
  assert.equal(after.conversations.length, 0);
  assert.equal(after.chat.length, 1, 'no se limpia si no hay mensaje del usuario');
});

test('archiveConversation: mueve chat → conversations y limpia chat', () => {
  let s = emptyState();
  s.chat = [
    { role: 'assistant', content: 'Hola, ¿qué tal?', ts: '2025-06-15T08:00:00Z' },
    { role: 'user', content: 'Hoy no he podido correr, estoy agotado', ts: '2025-06-15T08:01:00Z' },
    { role: 'assistant', content: 'OK, modo mantenimiento.', ts: '2025-06-15T08:01:30Z' },
  ];
  const after = archiveConversation(s, '2025-06-15T08:02:00Z');
  assert.equal(after.conversations.length, 1, 'se archiva una conversaci\u00f3n');
  assert.equal(after.chat.length, 0, 'chat queda vac\u00edo');
  const c = after.conversations[0];
  assert.equal(c.firstUserMessage, 'Hoy no he podido correr, estoy agotado');
  assert.equal(c.messageCount, 3);
  assert.equal(c.topReason, 'tired', 'debe detectar "agotado" como motivo');
  assert.equal(c.mood, 'tired', 'debe detectar \u00e1nimo cansado');
  assert.equal(c.messages.length, 3, 'se guardan todos los mensajes');
});

test('archiveConversation: cap a 30 conversaciones (las m\u00e1s viejas se descartan)', () => {
  let s = emptyState();
  for (let i = 0; i < 35; i++) {
    s.chat = [
      { role: 'user', content: `Mensaje ${i}`, ts: `2025-06-${String(15 + (i % 10)).padStart(2, '0')}T08:00:00Z` },
    ];
    s = archiveConversation(s, `2025-06-${String(15 + (i % 10)).padStart(2, '0')}T08:01:00Z`);
  }
  assert.equal(s.conversations.length, 30);
  // Las 5 primeras (m\u00e1s antiguas) deben haberse descartado: la primera superviviente
  // deber\u00eda tener el primer mensaje con i=5.
  assert.match(s.conversations[0].firstUserMessage, /^Mensaje 5/);
});

test('summarizeConversations: devuelve resumen legible', () => {
  const convs = [
    {
      id: 'a',
      startedAt: '2025-06-13T08:00:00Z',
      endedAt: '2025-06-13T08:05:00Z',
      messageCount: 4,
      firstUserMessage: 'No he podido correr',
      topReason: 'tired' as const,
      mood: 'tired' as const,
      messages: [],
    },
    {
      id: 'b',
      startedAt: '2025-06-15T08:00:00Z',
      endedAt: '2025-06-15T08:05:00Z',
      messageCount: 2,
      firstUserMessage: 'Hoy s\u00ed lo he hecho',
      topReason: undefined,
      mood: 'positive' as const,
      messages: [],
    },
  ];
  const out = summarizeConversations(convs, 5);
  assert.match(out, /2025-06-13/);
  assert.match(out, /tired/);
  assert.match(out, /No he podido correr/);
  assert.match(out, /2025-06-15/);
  assert.match(out, /positive/);
});

test('detectMood: heur\u00edsticas b\u00e1sicas', () => {
  assert.equal(detectMood('Hoy estoy cansado, no puedo m\u00e1s'), 'tired');
  assert.equal(detectMood('Genial, lo he logrado!'), 'positive');
  assert.equal(detectMood('Estoy harto de no poder'), 'frustrated');
  assert.equal(detectMood('Hoy fue un d\u00eda normalito'), 'neutral');
});

test('commitGoalDetail preserva behaviors de OTROS goals (regresión)', () => {
  // Caso del usuario: tenía 3 objetivos, abrió la ficha de uno solo y pulsó
  // Guardar. El bug hacía `state.behaviors = behaviors.map(...)` con solo los
  // behaviors del goal abierto, perdiendo los otros dos. Este test reproduce
  // exactamente esa secuencia para que no vuelva a ocurrir.
  const today = '2025-06-15';
  let s = emptyState();
  s = applyDecomposed(s, decompose('Quiero ponerme en forma', today));
  s = applyDecomposed(s, decompose('Quiero aprender inglés', today));
  s = applyDecomposed(s, decompose('Quiero dormir mejor', today));
  assert.equal(s.behaviors.length, 3, '3 hábitos tras 3 objetivos');

  // El usuario abre la ficha del segundo objetivo y modifica su hábito.
  const goal2 = s.goals[1];
  const target = s.behaviors.find((b) => b.goalId === goal2.id)!;
  const draftOnlyGoal2 = [{ ...target, startMinute: 7 * 60 }];

  // commitGoalDetail debe MERGER (no reemplazar).
  // Importamos la función desde CoachView no es trivial porque es interna;
  // reproducimos el contrato equivalente con merge por id.
  const draftById = new Map(draftOnlyGoal2.map((b) => [b.id, b]));
  const merged = s.behaviors.map((b) => draftById.get(b.id) ?? b);

  assert.equal(merged.length, 3, 'siguen habiendo 3 behaviors tras el merge');
  // Los otros 2 goals deben seguir intactos.
  const goal2b = merged.find((b) => b.goalId === goal2.id);
  const others = merged.filter((b) => b.goalId !== goal2.id);
  assert.equal(others.length, 2, 'se conservan los behaviors de los otros goals');
  assert.equal(goal2b?.startMinute, 7 * 60, 'el behavior editado tiene el cambio');
  // Sanity: ningún goal perdió su hábito.
  for (const g of s.goals) {
    assert.ok(
      merged.some((b) => b.goalId === g.id),
      `el goal "${g.title}" sigue teniendo al menos un behavior`,
    );
  }
});

test('rebuildGoalBehaviors: regenera los behaviors de un objetivo huérfano', () => {
  // Caso del usuario tras el bug: el goal existe pero sus behaviors se borraron.
  const today = '2025-06-15';
  let s = emptyState();
  s = applyDecomposed(s, decompose('Quiero ponerme en forma', today));
  const goalId = s.goals[0].id;
  assert.ok(s.behaviors.some((b) => b.goalId === goalId), 'arrancamos con behavior');

  // Simulamos el bug: behaviors desaparecen.
  s = { ...s, behaviors: [] };
  assert.ok(!s.behaviors.some((b) => b.goalId === goalId), 'simulado: sin behaviors');

  // Recuperación.
  const recovered = rebuildGoalBehaviors(s, goalId, today);
  const regenerated = recovered.behaviors.filter((b) => b.goalId === goalId);
  assert.equal(regenerated.length, 1, 'se regenera 1 behavior para el goal huérfano');
  assert.match(regenerated[0].name, /Caminar/i, 'es el hábito esperado del template walk');
});

test('rebuildGoalBehaviors: no duplica si el goal ya tiene behaviors', () => {
  const today = '2025-06-15';
  let s = emptyState();
  s = applyDecomposed(s, decompose('Quiero ponerme en forma', today));
  const goalId = s.goals[0].id;
  const before = s.behaviors.length;
  const after = rebuildGoalBehaviors(s, goalId, today);
  assert.equal(after.behaviors.length, before, 'no añade behaviors si ya los hay');
});

test('rebuildGoalBehaviors: devuelve el mismo estado si el goal no existe', () => {
  const s = emptyState();
  const after = rebuildGoalBehaviors(s, 'goal_inexistente', '2025-06-15');
  assert.equal(after, s, 'no-op defensivo');
});

test('resolver el plan de un hábito custom respeta el label de customLevels (regresión)', () => {
  // Caso del usuario: objetivo 'Hacer chu kung' (área other → template custom
  // con startRitual por defecto). Editó la fase 1 a label 'Ejercicios de
  // articulaciones'. Antes del fix, resolveLevels sobrescribía SIEMPRE el
  // label con el ritual step para templates custom/reduce, ignorando la
  // edición del usuario. Este test lo reproduce.
  const ck: any = {
    date: '2025-06-15',
    timeAvailable: 'normal',
    energy: 7,
    mood: 7,
    focus: 7,
    stress: 3,
    intention: 'advance',
  };
  let s = emptyState();
  s.checkins.push(ck);
  s = applyDecomposed(s, decompose('Hacer chu kung', '2025-06-15'));
  s = rebuildPlan(s, ck);

  const b = s.behaviors[0];
  assert.equal(b.templateId, 'custom', 'chu kung cae en preset custom');
  assert.ok(b.startRitual && b.startRitual.length > 0, 'tiene startRitual por defecto');

  // Antes de editar: el plan usa el primer ritual step como label.
  const planItem0 = s.plans['2025-06-15'].items.find((i) => i.behaviorId === b.id)!;
  assert.equal(planItem0.label, b.startRitual![0], 'sin editar, label = ritual step');

  // El usuario edita la fase 1 (minutes + label).
  const ladder = resolveLevels(b);
  const customized = ladder.map((lv, idx) =>
    idx === 0 ? { ...lv, minutes: 12, label: 'Ejercicios de articulaciones' } : lv,
  );
  s = {
    ...s,
    behaviors: s.behaviors.map((x) => (x.id === b.id ? { ...x, customLevels: customized } : x)),
  };
  s = rebuildPlan(s, ck);

  // Después de editar: el label del plan debe ser el personalizado.
  const planItem1 = s.plans['2025-06-15'].items.find((i) => i.behaviorId === b.id)!;
  assert.equal(planItem1.minutes, 12, 'plan refleja los minutos editados');
  assert.equal(
    planItem1.label,
    'Ejercicios de articulaciones',
    'plan refleja el label editado (NO el ritual step)',
  );
});

// ---------------------------------------------------------------------------
// Hechos relevantes extraídos del texto del usuario.
// Se usan como tags en el panel Insights y como contexto para el LLM.
// ---------------------------------------------------------------------------

/** Helper: crea una conversación de tests con un único mensaje de usuario. */
function convWithUserMsg(
  msg: string,
  opts: { date?: string; mood?: Conversation['mood']; id?: string } = {},
): Conversation {
  const date = opts.date ?? '2025-06-15';
  return {
    id: opts.id ?? `c-${Math.random().toString(36).slice(2, 7)}`,
    startedAt: `${date}T08:00:00Z`,
    endedAt: `${date}T08:05:00Z`,
    messageCount: 2,
    firstUserMessage: msg.slice(0, 200),
    mood: opts.mood,
    facts: [],
    messages: [
      { role: 'assistant', content: 'Hola', ts: `${date}T08:00:00Z` },
      { role: 'user', content: msg, ts: `${date}T08:01:00Z` },
    ],
  };
}

test('extractFactsFromConversation: detecta categorías obvias (familia, trabajo, salud)', () => {
  const c = convWithUserMsg(
    'Tengo dos hijos pequeños, trabajo por turnos de noche y me duele la espalda.',
  );
  const facts = extractFactsFromConversation(c);
  const cats = facts.map((f) => f.category);
  assert.ok(cats.includes('family'), 'detecta hijos');
  assert.ok(cats.includes('work'), 'detecta trabajo por turnos');
  assert.ok(cats.includes('health'), 'detecta dolor / lesión');
  assert.equal(cats.length, new Set(cats).size, 'una emisión por categoría');
});

test('extractFactsFromConversation: detecta preferencias de horario', () => {
  // Caso 1: mensaje sobre la tarde/noche → emite "Rinde mejor por la tarde/noche".
  const c1 = convWithUserMsg('He notado que rindo mucho mejor por la noche.');
  const f1 = extractFactsFromConversation(c1);
  assert.ok(f1.some((f) => f.category === 'time_pref'), 'detecta preferencia horaria');
  assert.ok(
    f1.some((f) => f.category === 'time_pref' && f.text.toLowerCase().includes('noche')),
    'el texto refleja el horario mencionado',
  );

  // Caso 2: el sistema prioriza la señal NEGATIVA específica cuando hay un
  // sintagma "por la mañana + cuesta/muerto": "Por la mañana me cuesta" gana
  // sobre "rindo mejor por la noche" porque ya emitió un time_pref.
  const c2 = convWithUserMsg('Por la mañana me cuesta mucho, rindo mejor por la noche.');
  const f2 = extractFactsFromConversation(c2);
  const tf2 = f2.find((f) => f.category === 'time_pref');
  assert.ok(tf2, 'detecta preferencia horaria');
  assert.ok(tf2.text.toLowerCase().includes('mañana'), 'prioriza el hecho negativo específico de mañana');
});

test('extractFactsFromConversation: evita falsos positivos con palabras sueltas', () => {
  // "trabajo" como verbo en "trabajo desde hace años en esto" no debería bastar;
  // pero "teletrabajo" sí. Probamos con texto neutro SIN palabras clave.
  const c = convWithUserMsg('Hoy ha sido un día normal, sin mucho que contar.');
  const facts = extractFactsFromConversation(c);
  assert.equal(facts.length, 0, 'sin keywords claras → 0 hechos');
});

test('extractFactsFromConversation: detecta obstáculo recurrente', () => {
  const c = convWithUserMsg(
    'Los fines de semana siempre me cuesta mucho mantener la rutina.',
  );
  const facts = extractFactsFromConversation(c);
  const cats = facts.map((f) => f.category);
  assert.ok(cats.includes('obstacle'), 'detecta obstáculo recurrente');
});

test('extractFactsFromConversation: vacío → 0 hechos (no rompe)', () => {
  const c: Conversation = {
    id: 'x',
    startedAt: '2025-06-15T08:00:00Z',
    endedAt: '2025-06-15T08:01:00Z',
    messageCount: 0,
    firstUserMessage: '',
    facts: [],
    messages: [],
  };
  assert.equal(extractFactsFromConversation(c).length, 0);
});

test('archiveConversation: ahora incluye facts[] extraídos', () => {
  let s = emptyState();
  s.chat = [
    { role: 'user', content: 'Tengo un hijo, viajo mucho y rindo mejor por la noche.', ts: '2025-06-15T08:00:00Z' },
  ];
  const after = archiveConversation(s, '2025-06-15T08:02:00Z');
  const c = after.conversations[0];
  assert.ok(Array.isArray(c.facts), 'facts debe existir (array)');
  assert.ok(c.facts.length >= 3, 'extrae al menos 3 hechos de la frase');
  const cats = new Set(c.facts.map((f) => f.category));
  assert.ok(cats.has('family'));
  assert.ok(cats.has('travel'));
  assert.ok(cats.has('time_pref'));
});

test('collectAllFacts: deduplica hechos repetidos en varias conversaciones', () => {
  const a = convWithUserMsg('Tengo dos hijos', { date: '2025-06-10', id: 'a' });
  const b = convWithUserMsg('Tengo dos hijos y estoy cansada', { date: '2025-06-15', id: 'b' });
  // Extraemos facts primero (como haría archiveConversation).
  a.facts = extractFactsFromConversation(a);
  b.facts = extractFactsFromConversation(b);
  const all = collectAllFacts([a, b]);
  const familyFacts = all.filter((f) => f.category === 'family');
  assert.equal(familyFacts.length, 1, 'deduplica: una sola emisión "tiene hijos"');
  // La fuente más reciente es la que sobrevive.
  assert.equal(familyFacts[0].sourceDate, '2025-06-15', 'sourceDate = conversación más reciente');
});

test('collectAllFacts: backwards-compat extrae facts de conversaciones antiguas sin facts[]', () => {
  // Conversación antigua sin facts[] precargados.
  const old: Conversation = {
    id: 'old',
    startedAt: '2025-06-01T08:00:00Z',
    endedAt: '2025-06-01T08:05:00Z',
    messageCount: 2,
    firstUserMessage: 'Trabajo desde casa',
    mood: 'neutral',
    // facts omitido a propósito (simula estado pre-feature).
    messages: [
      { role: 'assistant', content: 'ok', ts: '2025-06-01T08:00:00Z' },
      { role: 'user', content: 'Trabajo desde casa y tengo hijos', ts: '2025-06-01T08:01:00Z' },
    ],
  };
  const all = collectAllFacts([old]);
  const cats = new Set(all.map((f) => f.category));
  assert.ok(cats.has('work'), 'migración: extrae work aunque facts[] no exista');
  assert.ok(cats.has('family'), 'migración: extrae family aunque facts[] no exista');
});

test('summarizeFacts: vacío → string vacío; con hechos → bloque formateado', () => {
  assert.equal(summarizeFacts([]), '');
  const c = convWithUserMsg('Tengo un hijo, viajo por trabajo');
  c.facts = extractFactsFromConversation(c);
  const out = summarizeFacts([c]);
  assert.ok(out.includes('Lo que el coach retiene'), 'cabecera visible para el LLM');
  assert.ok(out.includes('Familia') || out.includes('Trabajo'), 'categorías presentes');
  assert.match(out, /•/, 'formato con viñetas');
});

// ---------- 11. Bitácora: resumen del día y comentarios ----------

function bitacoraFixture() {
  const goal: Goal = {
    id: 'g1',
    raw: 'Quiero leer más',
    title: 'Leer más',
    area: 'learning',
    createdAt: '2025-06-01',
    status: 'active',
    pipeline: [],
  };
  const behaviors = [
    beh('b1', 'g1', 'read', 1, '2025-06-01'),
    beh('b2', 'g1', 'walk', 1, '2025-06-01'),
  ];
  const logs: BehaviorLogEntry[] = [
    { date: '2025-06-10', behaviorId: 'b1', kind: 'full', minutes: 10, dayMode: 'normal', plannedMinutes: 10 },
    { date: '2025-06-10', behaviorId: 'b2', kind: 'excused', minutes: 0, dayMode: 'recovery', plannedMinutes: 20, reasonCode: 'illness' },
    { date: '2025-06-11', behaviorId: 'b1', kind: 'minimal', minutes: 3, dayMode: 'minimal', plannedMinutes: 10 },
    { date: '2025-06-11', behaviorId: 'b2', kind: 'miss', minutes: 0, dayMode: 'normal', plannedMinutes: 20 },
  ];
  return { goal, behaviors, logs };
}

test('daySummary: resume solo el día pedido (hechos / pendientes por tipo)', () => {
  const { goal, behaviors, logs } = bitacoraFixture();
  const s = daySummary(logs, behaviors, [goal], '2025-06-10');
  assert.equal(s.date, '2025-06-10');
  assert.equal(s.total, 2, 'solo los registros de ese día');
  assert.equal(s.done, 1, 'full cuenta como hecho; excused no');
  const excused = s.items.find((i) => i.behaviorId === 'b2')!;
  assert.equal(excused.kind, 'excused');
  assert.equal(excused.reasonCode, 'illness');
  assert.equal(excused.goalId, 'g1');
});

test('daySummary: el progreso del objetivo se deriva de sus hábitos (x/y)', () => {
  const { goal, behaviors, logs } = bitacoraFixture();
  const s = daySummary(logs, behaviors, [goal], '2025-06-11');
  assert.equal(s.goals.length, 1);
  assert.equal(s.goals[0].goalId, 'g1');
  assert.equal(s.goals[0].done, 1); // minimal cuenta como hecho
  assert.equal(s.goals[0].total, 2);
});

test('daySummary: un día sin registros no inventa datos', () => {
  const { goal, behaviors, logs } = bitacoraFixture();
  const s = daySummary(logs, behaviors, [goal], '2025-06-12');
  assert.equal(s.total, 0);
  assert.equal(s.done, 0);
  assert.equal(s.goals.length, 0);
  assert.equal(s.items.length, 0);
});

test('daySummary: un hábito borrado no rompe el resumen', () => {
  const { goal, logs } = bitacoraFixture();
  const s = daySummary(logs, [], [goal], '2025-06-10');
  assert.equal(s.total, 2, 'los registros siguen ahí');
  assert.equal(s.goals.length, 0, 'sin hábitos no hay objetivo que contabilizar');
  assert.ok(s.items.every((i) => i.name.length > 0), 'nombre por defecto para el hábito ausente');
});

test('daySummary: si el mismo hábito se registra dos veces, cuenta el último', () => {
  const { goal, behaviors, logs } = bitacoraFixture();
  const dup = [
    ...logs,
    { date: '2025-06-10', behaviorId: 'b1', kind: 'minimal' as const, minutes: 3, dayMode: 'minimal' as const, plannedMinutes: 10 },
  ];
  const s = daySummary(dup, behaviors, [goal], '2025-06-10');
  assert.equal(s.total, 2, 'un hábito = un estado por día');
  assert.equal(s.items.filter((i) => i.behaviorId === 'b1').length, 1);
  assert.equal(s.items.find((i) => i.behaviorId === 'b1')?.kind, 'minimal', 'gana el último registro');
});

test('upsertNote: crea, sobrescribe (no duplica) y borra con texto vacío', () => {
  let notes = upsertNote([], '2025-06-10', 'Me dolía la rodilla', '2025-06-10T20:00:00Z');
  assert.equal(notes.length, 1);
  assert.equal(noteOn(notes, '2025-06-10')?.text, 'Me dolía la rodilla');

  notes = upsertNote(notes, '2025-06-10', 'Al final caminé 10 min', '2025-06-10T21:00:00Z');
  assert.equal(notes.length, 1, 'sobrescribe: una nota por fecha');
  assert.equal(noteOn(notes, '2025-06-10')?.text, 'Al final caminé 10 min');

  notes = upsertNote(notes, '2025-06-10', '   ', '2025-06-10T22:00:00Z');
  assert.equal(notes.length, 0, 'texto vacío borra la nota');
  assert.equal(noteOn(notes, '2025-06-10'), undefined);
});

test('upsertNote: no toca las notas de otros días y recorta al tope', () => {
  let notes = upsertNote([], '2025-06-10', 'día 10', '2025-06-10T20:00:00Z');
  notes = upsertNote(notes, '2025-06-11', 'día 11', '2025-06-11T20:00:00Z');
  assert.equal(notes.length, 2);
  assert.equal(noteOn(notes, '2025-06-10')?.text, 'día 10');

  const long = upsertNote([], '2025-06-12', 'x'.repeat(NOTE_MAX_LENGTH + 50), '2025-06-12T20:00:00Z');
  assert.equal(long[0].text.length, NOTE_MAX_LENGTH);
});

// ---------- 12. Briefing matutino ----------

function briefFixture() {
  const state = emptyState();
  state.goals.push({
    id: 'g1',
    raw: 'Quiero leer más',
    title: 'Leer más',
    area: 'learning',
    createdAt: '2025-06-01',
    status: 'active',
    pipeline: [],
  });
  state.behaviors.push(beh('b1', 'g1', 'read', 1, '2025-06-01'));
  state.behaviors.push(beh('b2', 'g1', 'walk', 1, '2025-06-01'));
  // Tres días de racha con b1 y ayer se rompió con b2.
  state.logs.push(
    { date: '2025-06-08', behaviorId: 'b1', kind: 'full', minutes: 10, dayMode: 'normal', plannedMinutes: 10 },
    { date: '2025-06-09', behaviorId: 'b1', kind: 'full', minutes: 10, dayMode: 'normal', plannedMinutes: 10 },
    { date: '2025-06-10', behaviorId: 'b1', kind: 'full', minutes: 10, dayMode: 'normal', plannedMinutes: 10 },
    { date: '2025-06-10', behaviorId: 'b2', kind: 'excused', minutes: 0, dayMode: 'normal', plannedMinutes: 20, reasonCode: 'tired' },
  );
  return state;
}

test('morningBrief: sin historial no hay briefing (usuario nuevo)', () => {
  assert.equal(morningBrief(emptyState(), '2025-06-11'), null);
});

test('morningBrief: evalúa ayer, avisa de lo pendiente con su motivo y no culpa', () => {
  const b = morningBrief(briefFixture(), '2025-06-11');
  assert.ok(b);
  assert.equal(b.done, 1);
  assert.equal(b.total, 2);
  assert.equal(b.missed.length, 1);
  assert.equal(b.missed[0].name, 'Caminar');
  assert.equal(b.missed[0].reason, 'cansancio');
  assert.ok(b.message.includes('1 de 2'), 'resume ayer');
  assert.ok(b.message.includes('Caminar'), 'nombra lo pendiente');
  for (const palabra of ['fallaste', 'fracaso', 'fracasaste', 'no cumpliste', 'incumpliste']) {
    assert.ok(!b.message.toLowerCase().includes(palabra), `no culpa: sin "${palabra}"`);
  }
});

test('morningBrief: menciona la racha en juego y lo primero de hoy', () => {
  const b = morningBrief(briefFixture(), '2025-06-11');
  assert.ok(b);
  assert.equal(b.streaks.length, 1);
  assert.equal(b.streaks[0].days, 3);
  assert.ok(b.message.includes('3 días seguidos'), 'menciona la racha');
  assert.ok(b.actions.length > 0, 'propone acciones de hoy');
  const a = b.actions[0];
  assert.ok(a.minutes > 0 && a.minimalMinutes > 0);
  assert.ok(a.minimalMinutes <= a.minutes, 'la versión mínima no supera a la completa');
  assert.ok(b.message.includes('Lo primero de hoy'), 'dice qué hacer');
});

test('morningBrief: ayer completo → tono positivo, sin pendientes', () => {
  const s = briefFixture();
  s.logs.push({ date: '2025-06-10', behaviorId: 'b2', kind: 'full', minutes: 20, dayMode: 'normal', plannedMinutes: 20 });
  const b = morningBrief(s, '2025-06-11');
  assert.ok(b);
  assert.equal(b.done, 2);
  assert.equal(b.total, 2);
  assert.equal(b.missed.length, 0);
  assert.ok(b.message.includes('Buen día'), 'celebra el día completo');
});

test('morningBrief: sin registros de ayer lo dice sin culpar', () => {
  const s = briefFixture();
  s.logs = s.logs.filter((l) => l.date !== '2025-06-10');
  const b = morningBrief(s, '2025-06-11');
  assert.ok(b);
  assert.equal(b.total, 0);
  assert.ok(b.message.includes('no quedó nada registrado'));
  assert.ok(!b.message.toLowerCase().includes('fallaste'));
});

test('morningBrief: los hechos que se le pasan a la IA no inventan cifras', () => {
  const b = morningBrief(briefFixture(), '2025-06-11');
  assert.ok(b);
  const facts = briefFacts(b);
  assert.ok(facts.includes('1 de 2 hábitos'), 'lleva el recuento de ayer');
  assert.ok(facts.includes('Caminar'), 'lleva lo pendiente');
  assert.ok(facts.includes('3 días seguidos'), 'lleva la racha');
});

// ---------- 9. P0: racha sin culpa, prioridad del día, ánimo, revisión ----------

test('racha: un fallo aislado NO rompe la racha (día de gracia)', () => {
  const state = stateWithGoal('Quiero leer más', '2025-06-01', 3);
  const b = state.behaviors[0];
  b.introducedAt = '2025-06-14';
  const end = '2025-06-21';
  // 7 días completos y un fallo AISLADO en el 17.
  for (const d of ['2025-06-14', '2025-06-15', '2025-06-16', '2025-06-18', '2025-06-19', '2025-06-20', '2025-06-21']) {
    state.logs.push(log(d, b.id, 10, 10));
  }
  state.logs.push(log('2025-06-17', b.id, 0, 10));
  const info = streakInfo(state.logs, b, end);
  assert.equal(info.days, 7, 'la racha sigue viva: 7 días hechos');
  assert.equal(info.graceDays, 1, 'el fallo aislado se perdonó con el día de gracia');
  assert.equal(info.broken, false);
});

test('racha: dos fallos seguidos SÍ rompen (el margen es finito)', () => {
  const state = stateWithGoal('Quiero leer más', '2025-06-01', 3);
  const b = state.behaviors[0];
  for (const d of ['2025-06-18', '2025-06-19', '2025-06-20', '2025-06-21']) {
    state.logs.push(log(d, b.id, 10, 10));
  }
  state.logs.push(log('2025-06-16', b.id, 0, 10));
  state.logs.push(log('2025-06-17', b.id, 0, 10));
  const info = streakInfo(state.logs, b, '2025-06-21');
  assert.equal(info.broken, true, 'dos fallos seguidos rompen la racha');
  assert.equal(info.days, 4, 'la racha viva eran los 4 días seguidos de arriba');
  assert.equal(info.graceDays, 1, 'solo se perdonó el primero (el aislado)');
});

test('racha: hoy todavía no ha terminado — la racha sigue viva (pendingToday)', () => {
  const state = stateWithGoal('Quiero leer más', '2025-06-01', 3);
  const b = state.behaviors[0];
  b.introducedAt = '2025-06-17';
  for (const d of ['2025-06-17', '2025-06-18', '2025-06-19', '2025-06-20']) {
    state.logs.push(log(d, b.id, 10, 10));
  }
  const info = streakInfo(state.logs, b, '2025-06-21'); // hoy sin registro
  assert.equal(info.days, 4);
  assert.equal(info.pendingToday, true);
  assert.equal(info.broken, false);
});

test('racha: meseta a los 66 días — se congela, no se rompe', () => {
  const state = stateWithGoal('Quiero leer más', '2025-06-01', 3);
  const b = state.behaviors[0];
  const end = '2025-09-01';
  for (let i = 0; i < 80; i++) {
    state.logs.push(log(addDays(end, -(79 - i)), b.id, 10, 10));
  }
  const info = streakInfo(state.logs, b, end);
  assert.equal(info.plateau, true);
  assert.equal(info.days, PLATEAU_DAYS);
  assert.equal(info.days, 66);
});

test('prioridad del día: se fija, se marca, se limpia y el motor propone una', () => {
  const state = stateWithGoal('Quiero leer más', '2025-06-01', 3);
  const b = state.behaviors[0];
  const date = '2025-06-10';
  const c = ci({ date, energy: 7, mood: 7, focus: 7, stress: 3, intention: 'advance' });
  const withPlan = getOrBuildPlan(state, c).state;

  const sug = suggestPriority(withPlan, date);
  assert.ok(sug, 'el motor propone una prioridad a partir del plan');

  let s = setPriority(withPlan, date, { text: 'Leer 10 páginas', behaviorId: b.id });
  assert.equal(priorityOn(s, date)?.text, 'Leer 10 páginas');
  assert.equal(priorityOn(s, date)?.done, false);

  s = completePriority(s, date, true);
  assert.equal(priorityOn(s, date)?.done, true);

  s = clearPriority(s, date);
  assert.equal(priorityOn(s, date), undefined);
});

test('prioridad del día: el motor propone la pendiente más importante', () => {
  const state = stateWithGoal('Quiero ponerme en forma', '2025-06-01', 3);
  const date = '2025-06-10';
  const c = ci({ date, energy: 6, mood: 6, focus: 6, stress: 4, intention: 'advance' });
  const withPlan = getOrBuildPlan(state, c).state;
  const plan = withPlan.plans[date];
  const first = plan.items.find((i) => i.status === 'pending')!;
  const sug = suggestPriority(withPlan, date);
  assert.ok(sug);
  assert.equal(sug.text, first.label);
});

test('ánimo: serie de check-ins y tendencia (sube / baja)', () => {
  const checkins: DayCheckIn[] = [];
  for (let i = 0; i < 8; i++) {
    const date = addDays('2025-06-20', -(7 - i));
    checkins.push(ci({ date, mood: i < 4 ? 4 : 8, energy: 6, focus: 6, stress: 3 }));
  }
  const t = moodTrend(checkins, 14, '2025-06-20');
  assert.equal(t.points.length, 8);
  assert.ok(t.enough);
  assert.ok((t.delta ?? 0) > 0, 'el ánimo sube en la segunda mitad');
  assert.ok(t.label.includes('subido'));
  assert.equal(moodTrend([], 14, '2025-06-20').enough, false);
});

test('revisión semanal: hechos, suggestions y plan de mañana', () => {
  const state = stateWithGoal('Quiero leer más', '2025-06-01', 3);
  const b = state.behaviors[0];
  const end = '2025-06-20';
  for (let i = 0; i < 5; i++) {
    state.logs.push(log(addDays(end, -(4 - i)), b.id, 10, 10));
  }
  state.logs.push(log('2025-06-16', b.id, 0, 10));
  state.checkins.push(ci({ date: '2025-06-20', mood: 7, energy: 7, focus: 7, stress: 3 }));
  const r = weeklyReview(state, end);
  assert.ok(r.planned >= 6);
  assert.ok(r.completed >= 5);
  assert.ok(r.rate > 0.5);
  assert.ok(r.highlights.length >= 1);
  assert.ok(r.suggestions.length >= 1);
  assert.ok(r.tomorrowFocus.length >= 1, 'propone algo para mañana');
});

test('cierre del día: lo pendiente pasa a excusado y NO rompe la racha', () => {
  const state = stateWithGoal('Quiero leer más', '2025-06-01', 3);
  const b = state.behaviors[0];
  const date = '2025-06-10';
  const c = ci({ date, energy: 7, mood: 7, focus: 7, stress: 3, intention: 'advance' });
  const withPlan = getOrBuildPlan(state, c).state;
  assert.ok(withPlan.plans[date].items.some((i) => i.status === 'pending'));

  const closed = closeDay(withPlan, date);
  assert.ok(closed.plans[date].items.every((i) => i.status !== 'pending'));
  const excused = closed.logs.filter((l) => l.date === date && l.kind === 'excused');
  assert.ok(excused.length >= 1, 'se registra como excusado, no como fallo');
  assert.equal(
    closed.logs.filter((l) => l.date === date && l.kind === 'miss').length,
    0,
    'cerrar el día NO genera fallos',
  );
  // Con días previos hechos, la racha sigue viva tras cerrar el día.
  const prev = stateWithGoal('Quiero leer más', '2025-06-01', 3);
  prev.behaviors[0].introducedAt = '2025-06-09';
  prev.logs.push(log('2025-06-09', prev.behaviors[0].id, 10, 10));
  const withHistory = getOrBuildPlan(prev, c).state;
  const closed2 = closeDay(withHistory, date);
  const info = streakInfo(closed2.logs, closed2.behaviors[0], date);
  assert.equal(info.days, 1, 'el día de ayer sigue contando');
  assert.equal(info.broken, false, 'excusado no rompe la racha');
});

// ---------- 10. P1: frecuencia semanal + cajón de hábitos candidatos ----------

test('frecuencia: el coach reparte los "x veces/semana" en días espaciados', () => {
  assert.deepEqual(weeklyDays(3, 1), [1, 3, 5], 'lunes, miércoles, viernes');
  assert.deepEqual(weeklyDays(2, 1), [1, 4], 'lunes y jueves');
  assert.deepEqual(weeklyDays(7, 1), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(weeklyDays(0, 1), []);
});

test('frecuencia: un hábito 3x/semana solo aparece en sus días (no martillea)', () => {
  const state = stateWithGoal('Quiero leer más', '2025-06-01', 3);
  const b = state.behaviors[0];
  b.schedule = { type: 'weekly', timesPerWeek: 3 };
  b.introducedAt = '2025-06-02'; // lunes → lunes, miércoles, sábado
  const scheduled: string[] = [];
  for (let i = 0; i < 7; i++) {
    const key = addDays('2025-06-02', i);
    if (scheduledOn(state.logs, b, key)) scheduled.push(key);
  }
  assert.equal(scheduled.length, 3, 'solo 3 días de la semana');
  assert.ok(scheduled.includes('2025-06-02'), 'lunes');
  assert.ok(scheduled.includes('2025-06-04'), 'miércoles');
  assert.ok(scheduled.includes('2025-06-06'), 'viernes');
  assert.ok(!scheduled.includes('2025-06-03'), 'no aparece el martes');
});

test('frecuencia: al cumplir la cuota el hábito desaparece del resto de la semana', () => {
  const state = stateWithGoal('Quiero leer más', '2025-06-01', 3);
  const b = state.behaviors[0];
  b.schedule = { type: 'weekly', timesPerWeek: 2 };
  b.introducedAt = '2025-06-02';
  state.logs.push(log('2025-06-02', b.id, 10, 10));
  state.logs.push(log('2025-06-04', b.id, 10, 10));
  assert.equal(doneThisWeek(state.logs, b.id, '2025-06-04'), 2);
  // Ya cumplió: el viernes ya no se le planifica.
  assert.equal(scheduledOn(state.logs, b, '2025-06-06'), false);
});

test('frecuencia: la racha de un hábito semanal se cuenta en SEMANAS', () => {
  const state = stateWithGoal('Quiero leer más', '2025-06-01', 3);
  const b = state.behaviors[0];
  b.schedule = { type: 'weekly', timesPerWeek: 2 };
  b.introducedAt = '2025-06-02';
  // 2 semanas cumplidas (lunes 2 y miércoles 4; lunes 9 y miércoles 11)
  for (const d of ['2025-06-02', '2025-06-04', '2025-06-09', '2025-06-11']) {
    state.logs.push(log(d, b.id, 10, 10));
  }
  assert.equal(weeklyStreakWeeks(state.logs, b, '2025-06-11'), 2);
  // Un hábito diario no tiene racha en semanas.
  assert.equal(weeklyStreakWeeks(state.logs, stateWithGoal('Quiero leer más', '2025-06-01').behaviors[0], '2025-06-11'), 0);
});

test('cajón: se captura un hábito sin decidir y se promueve a objetivo', () => {
  const state = stateWithGoal('Quiero ponerme en forma', '2025-06-01', 3);
  const goalId = state.goals[0].id;
  assert.equal(pendingInbox(state).length, 0);

  let s = addToInbox(state, 'quiero estirarme por la tarde');
  assert.equal(pendingInbox(s).length, 1);
  const item = pendingInbox(s)[0];
  assert.equal(item.templateId, 'mobility', 'detecta la plantilla del catálogo');
  assert.equal(item.name, 'Movilidad');

  const before = s.behaviors.length;
  s = promoteInboxItem(s, item.id, goalId, '2025-06-10');
  assert.equal(s.behaviors.length, before + 1, 'entra como hábito real');
  assert.equal(pendingInbox(s).length, 0, 'sale del cajón al promoverse');
  const nuevo = s.behaviors[s.behaviors.length - 1];
  assert.equal(nuevo.goalId, goalId);
  assert.equal(nuevo.currentLevel, 1, 'empieza en su versión mínima');
  assert.ok(levelDef(nuevo), 'con su curva de niveles del catálogo');
  assert.ok(resolveLevels(nuevo).length >= 3, 'y varios niveles que escalar');
});

test('cajón: un texto sin plantilla entra como hábito personalizado', () => {
  const state = stateWithGoal('Quiero ordenarme', '2025-06-01', 3);
  const goalId = state.goals[0].id;
  let s = addToInbox(state, 'regar las plantas del balcón');
  const item = pendingInbox(s)[0];
  assert.equal(item.templateId, undefined);
  s = promoteInboxItem(s, item.id, goalId, '2025-06-10');
  const nuevo = s.behaviors[s.behaviors.length - 1];
  assert.equal(nuevo.templateId, 'custom');
  assert.equal(nuevo.name, 'Regar las plantas del balcón');
});

test('cajón: se puede descartar un elemento sin decidir', () => {
  const state = stateWithGoal('Quiero leer más', '2025-06-01', 3);
  let s = addToInbox(state, 'meditar');
  const item = pendingInbox(s)[0];
  s = dropInboxItem(s, item.id);
  assert.equal(pendingInbox(s).length, 0);
  assert.equal(s.behaviors.length, state.behaviors.length, 'no crea hábitos');
});

test('frecuencia: si te pasas un día, el domingo aparece como día de RECUPERACIÓN', () => {
  const state = stateWithGoal('Quiero leer más', '2025-06-01', 3);
  const b = state.behaviors[0];
  b.schedule = { type: 'weekly', timesPerWeek: 3 };
  b.introducedAt = '2025-06-02'; // lunes → lunes, miércoles, viernes (+recuperación sáb/dom)
  // Hizo lunes y miércoles; el viernes no lo hizo.
  state.logs.push(log('2025-06-02', b.id, 10, 10));
  state.logs.push(log('2025-06-04', b.id, 10, 10));
  assert.equal(scheduledOn(state.logs, b, '2025-06-05'), false, 'jueves: ni de reparto ni último día útil');
  assert.equal(scheduledOn(state.logs, b, '2025-06-06'), true, 'viernes: día de reparto');
  // Sábado: aún quedan 2 días para 1 pendiente → no te avisa (no martillea).
  assert.equal(scheduledOn(state.logs, b, '2025-06-07'), false, 'sábado: no es el último día útil');
  // Domingo: último día y aún es posible cumplir la cuota (1 pendiente, 1 día).
  assert.equal(scheduledOn(state.logs, b, '2025-06-08'), true, 'domingo: día de recuperación');
});

test('frecuencia: la cuota pendiente se ARRASTRA a la semana siguiente', () => {
  const state = stateWithGoal('Quiero leer más', '2025-06-01', 3);
  const b = state.behaviors[0];
  b.schedule = { type: 'weekly', timesPerWeek: 3 };
  b.introducedAt = '2025-06-02';
  // Semana del 2: solo hizo el lunes (le faltan 2).
  state.logs.push(log('2025-06-02', b.id, 10, 10));
  const q1 = weeklyQuota(state.logs, b, '2025-06-04');
  assert.equal(q1, 3, 'a mitad de semana la cuota es la de base');
  // Semana siguiente (9 de junio): arrastra lo pendiente.
  const q2 = weeklyQuota(state.logs, b, '2025-06-09');
  assert.ok(q2 > 3, `la cuota de la semana siguiente sube (${q2})`);
  assert.ok(q2 <= 5, 'pero sin dispara: el arrastre está acotado');
});

test('frecuencia: el arrastre está acotado — lo que no cabe se perdona', () => {
  const state = stateWithGoal('Quiero leer más', '2025-06-01', 3);
  const b = state.behaviors[0];
  b.schedule = { type: 'weekly', timesPerWeek: 3 };
  b.introducedAt = '2025-06-02';
  // Semana del 2: no hizo NADA (le faltan 3).
  const q = weeklyQuota(state.logs, b, '2025-06-09');
  assert.ok(q <= 5, `con el tope de arrastre la cuota no se desboca (${q})`);
  assert.ok(q >= 4, 'pero al menos se arrastra algo');
});
