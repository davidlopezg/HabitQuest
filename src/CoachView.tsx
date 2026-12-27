/**
 * CoachView — flujo del coach adaptativo (Fase 2).
 *
 * Onboarding "¿Qué quieres conseguir?" → Check-in matutino → Plan diario
 * (AHORA / PRÓXIMO / HOY) → completar / "NO PUEDO" / posponer.
 *
 * Estado persistido en localStorage bajo `habitquest_coach` (motor puro).
 * Estilo visual consistente con la app RPG existente.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { CheckCircle2, Circle, Clock, Flame, MessageCircle, Send, X, Zap } from 'lucide-react';
import type {
  Behavior,
  BehaviorLogEntry,
  BehaviorSchedule,
  CoachCounters,
  CoachState,
  DayCheckIn,
  DayIntention,
  DayMode,
  DaySlot,
  Goal,
  HabitStrategies,
  PlanItem,
  TimeAvailable,
} from './engine/index.ts';
import {
  addDays,
  addToInbox,
  adherence,
  analyzePatterns,
  applyDecomposed,
  CATALOG,
  classifyReason,
  clearPriority,
  closeDay,
  collectAllFacts,
  completePriority,
  consolidationEvent,
  decompose,
  doneThisWeek,
  dropInboxItem,
  weeklyQuota,
  emptyState,
  evaluateCompletion,
  FACT_CATEGORY_META,
  getOrBuildPlan,
  handleCannot,
  levelDef,
  moodTrend,
  morningBrief,
  pendingInbox,
  priorityOn,
  promoteInboxItem,
  REASON_LABEL,
  reasonDistribution,
  recommendLevel,
  rebuildGoalBehaviors,
  rebuildPlan,
  recordCompletion,
  removeGoal,
  postponeItem,
  resolveLevels,
  setPriority,
  SLOT_DEFAULT_MIN,
  SLOT_LABEL,
  STRATEGY_TIPS,
  streakDays,
  suggestPriority,
  todayKey,
  weeklyStreakWeeks,
  toHHMM,
  upsertNote,
  WEEKDAY_ES,
  weekdayOf,
  weeklyReview,
} from './engine/index.ts';
import type { ExtractedFact } from './engine/index.ts';
import CoachChat from './CoachChat.tsx';
import HistoryOverlay from './components/HistoryOverlay.tsx';
import MorningBriefCard from './components/MorningBrief.tsx';
import { InboxCard } from './components/InboxCard.tsx';
import { PriorityCard } from './components/PriorityCard.tsx';
import { WeeklyReviewOverlay } from './components/WeeklyReviewOverlay.tsx';
import { computeLegacySeed, migrationMessage } from './migration.ts';
import { pushAvailable, setupPush, syncPlanPush } from './push.ts';
import { fetchRemoteState, pushRemoteState } from './services/appwrite.ts';
import { NS, savePrimary, idbGet } from './services/persistence.ts';
import { proposeGoalPhases, type GoalProposal } from './services/ai/coach.ts';
import { aiBrief } from './services/ai/brief.ts';
import { getAIConfig } from './services/ai/config.ts';
import type { BehaviorLevelDef } from './engine/index.ts';
import { migrateIndependentHabits } from './engine/habit-migration.ts';
import { migrateLegacyManualHabits, type LegacyManualSnapshot } from './engine/legacy-migration.ts';

const STORAGE_KEY = 'habitquest_coach';
const EXAMPLES = [
  'Quiero ponerme en forma',
  'Quiero leer más',
  'Quiero aprender inglés',
  'Quiero dormir mejor',
  'Quiero ser más ordenado',
];

function loadState(): CoachState {
  return loadStateFromSource(localStorage.getItem(STORAGE_KEY));
}

/**
 * Variante reutilizable: valida + migra un JSON ya parseado o su string crudo.
 * Usado por la recuperación desde IndexedDB cuando localStorage quedó vacío.
 */
function loadStateFromSource(raw: string | null | undefined): CoachState {
  try {
    if (!raw) return emptyState();
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') throw new Error('bad shape');
    const base = emptyState();
    // Validación mínima: arrays y objetos críticos.
    const goals = Array.isArray((parsed as CoachState).goals) ? (parsed as CoachState).goals : [];
    const behaviorsRaw = Array.isArray((parsed as CoachState).behaviors) ? (parsed as CoachState).behaviors : [];
    const logs = Array.isArray((parsed as CoachState).logs) ? (parsed as CoachState).logs : [];
    const checkins = Array.isArray((parsed as CoachState).checkins) ? (parsed as CoachState).checkins : [];
    const notes = Array.isArray((parsed as CoachState).notes)
      ? (parsed as CoachState).notes.filter(
          (n) => n && typeof n.date === 'string' && typeof n.text === 'string',
        )
      : [];
    const plans = (parsed as CoachState).plans && typeof (parsed as CoachState).plans === 'object' ? (parsed as CoachState).plans : {};
    // v3: la prioridad del día (una por fecha). Los estados v2 no la tienen.
    const prioritiesRaw = (parsed as CoachState).priorities;
    const priorities =
      prioritiesRaw && typeof prioritiesRaw === 'object' && !Array.isArray(prioritiesRaw)
        ? (prioritiesRaw as Record<string, CoachState['priorities'][string]>)
        : {};
    const normalized: CoachState = {
      ...base,
      ...(parsed as Partial<CoachState>),
      version: 3,
      goals,
      logs,
      checkins,
      plans,
      notes,
      priorities,
      // Rellenar la estrategia recomendada en hábitos antiguos (si no hay notas propias).
      // También re-detectar el templateId correcto si el hábito tiene uno obsoleto.
      behaviors: behaviorsRaw.map((b) => {
        const tip = STRATEGY_TIPS[b.templateId];
        const own = b.strategies && Object.values(b.strategies).some(Boolean);
        let fixed = b;
        if (!tip || own) {
          // ok
        } else {
          fixed = { ...fixed, strategies: { [tip.key]: tip.text } as HabitStrategies };
        }
        // Migración: si el hábito fue creado con un templateId incorrecto
        // (bug histórico: 'walk' para cualquier objetivo no reconocido),
        // re-detectar el preset correcto a partir del goal asociado.
        const goal = (parsed as CoachState).goals?.find?.((g) => g.id === fixed.goalId);
        if (goal && goal.raw) {
          try {
            const fresh = decompose(goal.raw, '2025-06-15');
            const expectedTpl = fresh.behaviors[0]?.templateId;
            const expectedRitual = fresh.behaviors[0]?.startRitual;
            if (expectedTpl && fixed.templateId !== expectedTpl) {
              // Si los templateIds no coinciden, es probable que el hábito esté
              // usando un preset antiguo. Actualizamos templateId y regeneramos
              // el startRitual con los micro-pasos correctos.
              fixed = { ...fixed, templateId: expectedTpl };
            }
            // Regenerar startRitual si está vacío o si difiere del esperado
            // (para custom/reduce, los micro-pasos cambian según el texto).
            if (
              expectedRitual &&
              expectedRitual.length > 0 &&
              (!fixed.startRitual || fixed.startRitual.length === 0 ||
                JSON.stringify(fixed.startRitual) !== JSON.stringify(expectedRitual))
            ) {
              fixed = { ...fixed, startRitual: expectedRitual };
            }
          } catch {
            /* ignore — fallback al templateId existente */
          }
        }
        return fixed;
      }),
      // v3: cajón de hábitos candidatos (los estados previos no lo tienen).
      inbox: Array.isArray((parsed as CoachState).inbox)
        ? (parsed as CoachState).inbox.filter(
            (i) => i && typeof i.id === 'string' && typeof i.text === 'string',
          )
        : [],
      counters: { ...base.counters, ...((parsed as CoachState).counters ?? {}) },
      memory: { ...base.memory, ...((parsed as CoachState).memory ?? {}) },
      chat: Array.isArray((parsed as CoachState).chat) ? (parsed as CoachState).chat : [],
      conversations: Array.isArray((parsed as CoachState).conversations) ? (parsed as CoachState).conversations : [],
    } as CoachState;
    return migrateIndependentHabits(normalized);
  } catch {
    // JSON corrupto → no perdemos la app; empezamos limpio.
    return emptyState();
  }
}

function nowMin(): number {
  const d = new Date();
  return d.getHours() * 60 + d.getMinutes();
}

/** Etiqueta de tiempo relativa y calmada para el plan. */
function relTimeLabel(start: number, now: number): string {
  const diff = start - now;
  if (diff >= 0) {
    if (diff === 0) return 'ahora';
    if (diff < 60) return `en ${diff} min`;
    const h = Math.floor(diff / 60);
    const m = diff % 60;
    if (h < 3) return m > 0 ? `en ${h} h ${m}` : `en ${h} h`;
    return ''; // muy lejano: sin ruido
  }
  const past = -diff;
  if (past < 75) return 'ahora';
  return `hace ${Math.floor(past / 60)} h`;
}

/** Cierra días anteriores: los pendientes sin resolver se registran como 'miss'. */
function closePreviousDays(state: CoachState, today: string): CoachState {
  let changed = false;
  const plans = { ...state.plans };
  const logs = [...state.logs];
  for (const [date, plan] of Object.entries(plans)) {
    if (date >= today) continue;
    const pending = plan.items.filter((i) => i.status === 'pending');
    if (pending.length === 0) continue;
    for (const it of pending) {
      logs.push({
        date,
        behaviorId: it.behaviorId,
        kind: 'miss',
        minutes: 0,
        dayMode: plan.mode,
        plannedMinutes: it.minutes,
      });
    }
    plans[date] = {
      ...plan,
      items: plan.items.map((i) => (i.status === 'pending' ? { ...i, status: 'skipped' as const } : i)),
    };
    changed = true;
  }
  return changed ? { ...state, plans, logs } : state;
}

// ---------- Componente ----------

export interface CoachViewActions {
  buyStreakFreeze: () => void;
  resetProgress: () => void;
  resetAllData: () => void;
}

interface CoachViewProps {
  /** Abre la guía completa de la app (desde onboarding). */
  onOpenGuide?: () => void;
  /** Datos antiguos del modo manual, disponibles tras completar la hidratación. */
  legacySnapshot?: LegacyManualSnapshot;
  /** Expone la instantánea del único modelo de hábitos y sus acciones compatibles. */
  onStateChange?: (state: CoachState, actions: CoachViewActions) => void;
}

export default function CoachView({ onOpenGuide, legacySnapshot, onStateChange }: CoachViewProps) {
  const [cs, setCs] = useState<CoachState>(loadState);
  const [activePage, setActivePage] = useState<'today' | 'habits'>('today');
  const [objective, setObjective] = useState('');
  const [notice, setNotice] = useState<{ icon: string; text: string } | null>(null);
  const [openItem, setOpenItem] = useState<string | null>(null); // EMPEZAR expandido
  const [habitFocusOnly, setHabitFocusOnly] = useState(false);
  const [quickCompleteMode, setQuickCompleteMode] = useState(false);
  const [habitCategoryFilter, setHabitCategoryFilter] = useState('all');
  const [habitSortMode, setHabitSortMode] = useState<'schedule' | 'manual' | 'name' | 'level'>('schedule');
  const [comboCount, setComboCount] = useState(0);
  const [lastComboAt, setLastComboAt] = useState(0);
  const [showCombo, setShowCombo] = useState(false);
  const [cannotItem, setCannotItem] = useState<string | null>(null); // modal NO PUEDO
  const [cannotText, setCannotText] = useState('');
  const [showIntro, setShowIntro] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [addGoalOpen, setAddGoalOpen] = useState(false);
  const [newGoalText, setNewGoalText] = useState('');
  const [detailGoalId, setDetailGoalId] = useState<string | null>(null); // ID del hábito abierto
  const [insightsOpen, setInsightsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [insightDismissed, setInsightDismissed] = useState(false);
  // --- Notificaciones (recordatorios contextuales) ---
  const [remindEnabled, setRemindEnabled] = useState(() => {
    try {
      return localStorage.getItem('habitquest_reminders') !== '0';
    } catch {
      return true;
    }
  });
  const [notifState, setNotifState] = useState<'undecided' | 'granted' | 'denied' | 'unsupported'>('undecided');

  const today = todayKey();

  // Cerrar días anteriores una sola vez (al montar o cambiar de fecha).
  useEffect(() => {
    setCs((prev) => {
      const next = closePreviousDays(prev, today);
      return next === prev ? prev : next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [today]);

  // Migración: si hay checkin hoy y un plan guardado, regenerarlo para que
  // refleje correcciones del motor (ej. resolveLevels deja de sobrescribir
  // labels de customLevels con el ritual step). rebuildPlan conserva los
  // estados 'done_full'/'done_minimal'/'excused' del plan anterior.
  useEffect(() => {
    setCs((prev) => {
      if (!prev.checkins.some((c) => c.date === today)) return prev;
      if (!prev.plans[today]) return prev;
      const ck = prev.checkins.find((c) => c.date === today)!;
      return rebuildPlan(prev, ck);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [today]);

  // Hidratación: tanto Goals heredados como hábitos autónomos cuentan como datos.
  // Solo vamos a IDB si LS no contiene ni Goals ni hábitos. Esto evita el flash de emptyState
  // y cualquier clic perdido durante la ventana async.
  /* Fin de la ventana en la que aún podrían aparecer objetivos de sesiones
     anteriores: el pull desde Appwrite ya respondió (o falló/fue timeout).
     Mientras sea false, no decidimos la fase, para no enseñar el onboarding
     a un usuario que sí tiene objetivos. */
  const [remoteResolved, setRemoteResolved] = useState(false);
  const [hydrated, setHydrated] = useState<boolean>(() => {
    try {
      const lsRaw = localStorage.getItem(STORAGE_KEY);
      const lsState = lsRaw ? (() => { try { return JSON.parse(lsRaw) as { goals?: unknown[]; behaviors?: unknown[] }; } catch { return null; } })() : null;
      if ((Array.isArray(lsState?.goals) && lsState.goals.length > 0) || (Array.isArray(lsState?.behaviors) && lsState.behaviors.length > 0)) return true;
    } catch {
      /* fallthrough */
    }
    return false;
  });
  useEffect(() => {
    if (hydrated) return;
    let cancelled = false;
    void (async () => {
      try {
        const idbValue = await idbGet<unknown>(NS.COACH);
        if (cancelled) return;
        if (idbValue && typeof idbValue === 'object' && ((Array.isArray((idbValue as { goals?: unknown[] }).goals) && (idbValue as { goals: unknown[] }).goals.length > 0) || (Array.isArray((idbValue as { behaviors?: unknown[] }).behaviors) && (idbValue as { behaviors: unknown[] }).behaviors.length > 0))) {
          setCs(loadStateFromSource(JSON.stringify(idbValue)));
          try { localStorage.setItem(STORAGE_KEY, JSON.stringify(idbValue)); } catch { /* ignore */ }
        }
      } catch {
        /* ignore */
      } finally {
        if (!cancelled) setHydrated(true);
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Importación idempotente del antiguo listado manual al modelo de hábitos del Coach.
  // Esperamos a la hidratación local/IndexedDB para no migrar sobre un estado vacío.
  useEffect(() => {
    // Espera también a resolver Appwrite: si migramos antes, los hábitos legacy
    // podrían hacer que el pull remoto creyera que ya existe un Coach local.
    if (!hydrated || !remoteResolved || !legacySnapshot) return;
    setCs((prev) => migrateLegacyManualHabits(prev, legacySnapshot));
  }, [hydrated, remoteResolved, legacySnapshot]);

  useEffect(() => {
    // Solo guardamos después de hidratar, para no machacar IDB con emptyState.
    if (!hydrated) return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cs));
    // Espejo a IndexedDB (debounced internamente) — sobrevive a evictions del navegador.
    savePrimary(NS.COACH, cs);
    // Empujamos a Appwrite con debounce (cambios rápidos no se duplican).
    const t = setTimeout(() => { void pushRemoteState(cs); }, 500);
    return () => clearTimeout(t);
  }, [cs, hydrated]);

  useEffect(() => {
    if (!hydrated) return;
    onStateChange?.(cs, {
      buyStreakFreeze: () => setCs((prev) => {
        if ((prev.counters.gems ?? 0) < 50) return prev;
        return { ...prev, counters: {
          ...prev.counters,
          gems: (prev.counters.gems ?? 0) - 50,
          streakFreeze: (prev.counters.streakFreeze ?? 0) + 1,
        } };
      }),
      resetProgress: () => setCs((prev) => ({
        ...prev,
        behaviors: prev.behaviors.map((b) => ({ ...b, currentLevel: 1 })),
        logs: [],
        checkins: [],
        plans: {},
        notes: [],
        priorities: {},
        counters: {
          resilienceWins: 0, totalDone: 0, totalMinimal: 0, replans: 0,
          consolidated: [], xp: 0, gems: 0, streakFreeze: 0,
          legacyGamificationImported: true,
        },
      })),
      resetAllData: () => setCs({
        ...emptyState(),
        counters: { ...emptyState().counters, legacyGamificationImported: true },
      }),
    });
  }, [cs, hydrated, onStateChange]);

  // Pull inicial desde Appwrite: si el remoto tiene objetivos heredados o hábitos
  // autónomos y el local está vacío (porque se borró localStorage, se reinstaló la PWA o es otro dispositivo),
  // adoptamos el remoto. Si el local tiene objetivos y el remoto no, empujamos el local.
  useEffect(() => {
    // Espera a la hidratación local antes de comparar con el remoto;
    // si no, podríamos machacar LS con un remoto más viejo.
    if (!hydrated) return;
    let cancelled = false;
    void (async () => {
      const remote = await fetchRemoteState();
      if (cancelled) return;
      if (remote?.state) {
        try {
          const rs = remote.state as Partial<CoachState>;
          if (((Array.isArray(rs.goals) && rs.goals.length > 0) || (Array.isArray(rs.behaviors) && rs.behaviors.length > 0)) && cs.behaviors.length === 0 && cs.goals.length === 0) {
            // Adoptamos remoto.
            setCs((prev) => {
              const merged = migrateIndependentHabits({ ...prev, ...(rs as CoachState) });
              try { localStorage.setItem(STORAGE_KEY, JSON.stringify(merged)); } catch { /* ignore */ }
              savePrimary(NS.COACH, merged);
              return merged;
            });
          }
        } catch {
          /* ignore malformed */
        }
      }
      // Damos por resuelta la fuente remota pase lo que pase: si tardamos o
      // fallamos, no tiene sentido seguir bloqueando la UI. Marca el final de
      // la ventana en la que aún podrían aparecer objetivos.
      if (!cancelled) setRemoteResolved(true);
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrated]);

  // Red de seguridad: si el fetch remoto se queda colgado, soltamos la UI
  // igualmente. Antes preferimos esperar un instante a mostrar el onboarding
  // a alguien que tiene objetivos.
  useEffect(() => {
    if (!hydrated || remoteResolved) return;
    const t = setTimeout(() => setRemoteResolved(true), 4000);
    return () => clearTimeout(t);
  }, [hydrated, remoteResolved]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(t);
  }, [notice]);

  const activeGoals = cs.goals.filter((g) => g.status === 'active');
  const checkinToday = cs.checkins.find((c) => c.date === today);
  const plan = cs.plans[today];

  const allBehaviors = useMemo(
    () => cs.behaviors.filter((b) =>
      b.enabled &&
      (b.status ? b.status === 'active' : !b.goalId || activeGoals.some((g) => g.id === b.goalId)),
    ),
    [cs.behaviors, activeGoals],
  );
  const visibleBehaviors = useMemo(
    () => cs.behaviors.filter((b) => b.enabled && b.status !== 'completed'),
    [cs.behaviors],
  );
  const anyConsolidated = allBehaviors.some((b) => cs.counters.consolidated.includes(b.id));
  const selectedBehavior = cs.behaviors.find((b) => b.id === detailGoalId) ?? null;
  const detailGoal: Goal | null = selectedBehavior ? {
    id: selectedBehavior.id,
    raw: selectedBehavior.description ?? selectedBehavior.name,
    title: selectedBehavior.name,
    outcome: selectedBehavior.outcome,
    area: selectedBehavior.area ?? selectedBehavior.category,
    createdAt: selectedBehavior.introducedAt,
    status: selectedBehavior.status === 'paused' ? 'paused' : selectedBehavior.status === 'completed' ? 'achieved' : 'active',
    pipeline: selectedBehavior.pipeline ?? [],
    detail: selectedBehavior.detail ?? '',
  } : null;

  // Insights deterministas del coach (se actualizan con cada día de uso).
  const insightsNow = useMemo(() => analyzePatterns(cs, { sinceDays: 28 }), [cs]);
  const insightCard = insightsNow[0] ?? null;

  // Prioridad del día (UNA), estado de ánimo y revisión semanal.
  const priority = priorityOn(cs, today);
  const prioritySuggestion = useMemo(() => suggestPriority(cs, today), [cs, today]);
  const mood = useMemo(() => moodTrend(cs.checkins, 14, today), [cs.checkins, today]);
  const review = useMemo(() => weeklyReview(cs, today), [cs, today]);
  const tomorrowPriority = priorityOn(cs, addDays(today, 1));

  // Progreso semanal de los hábitos "x veces por semana" (para el chip "2/3").
  const weeklyProgress = useMemo(() => {
    const out: Record<string, { done: number; quota: number }> = {};
    for (const b of cs.behaviors) {
      if (b.schedule?.type !== 'weekly') continue;
      out[b.id] = {
        done: doneThisWeek(cs.logs, b.id, today),
        quota: weeklyQuota(cs.logs, b, today),
      };
    }
    return out;
  }, [cs.behaviors, cs.logs, today]);
  const insightSeenDate = (() => {
    try {
      return localStorage.getItem('habitquest_insight_seen') ?? '';
    } catch {
      return '';
    }
  })();
  const showInsightCard =
    !insightDismissed && !!insightCard && insightSeenDate !== today && cs.logs.length >= 5;

  // Fase visible. Importante: hasta que hidratamos, `cs` puede estar vacío
  // aunque el usuario tenga objetivos (localStorage evictado, arranque en frío,
  // o estado que aún viene de IndexedDB/Appwrite). Si midiéramos sobre ese
  // estado vacío, mostraríamos el onboarding "¿Qué quieres conseguir?" un
  // instante y luego saltaríamos al plan: el panel aparecía "cada mañana" sin
  // que el usuario hubiera perdido nada. No mostramos ninguna fase hasta
  // tener la respuesta real.
  const phase: 'loading' | 'onboarding' | 'checkin' | 'plan' = !hydrated || !remoteResolved
    ? 'loading'
    : visibleBehaviors.length === 0 && activeGoals.length === 0
      ? 'onboarding'
      : allBehaviors.length === 0
        ? 'plan' // si todos están pausados/completados, deja visible la lista para reactivarlos
        : !checkinToday
          ? 'checkin'
          : 'plan';

  // ---------- Briefing matutino ----------
  // Se muestra una vez al día, al abrir la app (fase de check-in): el motor
  // calcula los hechos y redacta el texto; la IA solo puede reformularlo.
  const brief = useMemo(() => morningBrief(cs, today), [cs, today]);
  const briefCached = cs.brief?.date === today ? cs.brief.text : null;
  const [briefAI, setBriefAI] = useState<string | null>(null);
  const [briefAILoading, setBriefAILoading] = useState(false);
  const briefAskedRef = useRef<string | null>(null);

  useEffect(() => {
    if (phase !== 'checkin' || !brief) return;
    if (cs.brief?.date === today) return; // ya hay briefing de hoy
    if (briefAskedRef.current === today) return;
    briefAskedRef.current = today;
    // 1) Texto del motor: disponible al instante y cacheado para el día.
    setCs((prev) =>
      prev.brief?.date === today ? prev : { ...prev, brief: { date: today, text: brief.message } },
    );
    // 2) Versión con IA (solo si hay IA configurada). Si falla, se queda el
    //    texto del motor: el briefing nunca es un error.
    if (!getAIConfig().enabled) return;
    setBriefAILoading(true);
    void (async () => {
      const text = await aiBrief(cs, brief);
      setBriefAILoading(false);
      if (text === brief.message) return;
      setBriefAI(text);
      setCs((prev) =>
        prev.brief?.date === today ? { ...prev, brief: { date: today, text } } : prev,
      );
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, brief, cs.brief?.date, today]);

  const xp = cs.counters.xp ?? 0;
  const coachLevel = Math.floor(xp / 100) + 1;

  // ---------- notificaciones ----------

  useEffect(() => {
    if (typeof Notification === 'undefined') {
      setNotifState('unsupported');
      return;
    }
    setNotifState(Notification.permission as 'granted' | 'denied' | 'default');
  }, []);

  async function enableReminders() {
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
      try {
        const r = await Notification.requestPermission();
        setNotifState(r === 'granted' ? 'granted' : r === 'denied' ? 'denied' : 'undecided');
      } catch {
        /* ignore */
      }
    }
    const next = !remindEnabled;
    setRemindEnabled(next);
    try {
      localStorage.setItem('habitquest_reminders', next ? '1' : '0');
    } catch {
      /* ignore */
    }
    // Push reales (app cerrada): registrar token FCM si está configurado.
    if (next && notifState === 'granted' && pushAvailable()) {
      const r = await setupPush();
      if (r === 'ok') {
        setNotice({
          icon: '🔔',
          text: 'Avisos push activados: llegarán incluso con la app cerrada.',
        });
      } else if (r === 'denied') {
        setNotifState('denied');
      }
    }
  }

  // Sincroniza el plan con el Worker de push (fire-and-forget; sin config = no-op).
  useEffect(() => {
    void syncPlanPush(plan ?? null);
  }, [plan]);

  /** Recordatorio único por elemento del plan cuando llega (o ha pasado poco de) su hora. */
  function maybeRemind() {
    if (!remindEnabled || phase !== 'plan' || !plan) return;
    const now = nowMin();
    const pending = plan.items.filter((i) => i.status === 'pending');
    if (pending.length === 0) return;
    const storeKey = `habitquest_reminded_${today}`;
    let done: Set<string>;
    try {
      done = new Set(JSON.parse(localStorage.getItem(storeKey) ?? '[]'));
    } catch {
      done = new Set();
    }
    for (const it of pending) {
      if (done.has(it.id)) continue;
      // Ventana: 5 min antes de la hora hasta 90 min después. Una sola vez.
      if (it.startMinute - now <= 5 && it.startMinute - now >= -90) {
        done.add(it.id);
        try {
          localStorage.setItem(storeKey, JSON.stringify([...done]));
        } catch {
          /* ignore */
        }
        const b = allBehaviors.find((x) => x.id === it.behaviorId);
        const def = b ? levelDef(b) : undefined;
        const shortLabel = it.label.replace(/\s*\(mínimo\)/, '');
        const body =
          plan.mode === 'recovery' || plan.mode === 'minimal' || it.version === 'minimal'
            ? `${shortLabel}. Es la versión mínima: con mantener el hábito basta hoy.`
            : `${shortLabel}. Si hoy no tienes energía, podemos hacer la versión mínima de ${def?.minimal ?? 1} min.`;
        if (notifState === 'granted') {
          try {
            new Notification(`${b?.icon ?? '⏰'} ${it.label}`, {
              body,
              tag: it.id,
              data: { url: window.location.href },
            });
          } catch {
            /* ignore */
          }
        }
        setNotice({ icon: b?.icon ?? '⏰', text: body });
        break; // un aviso por ronda
      }
    }
  }
  const remindRef = useRef(maybeRemind);
  remindRef.current = maybeRemind;
  useEffect(() => {
    const run = () => remindRef.current();
    run();
    const id = setInterval(run, 45000);
    return () => clearInterval(id);
  }, []);

  // ---------- acciones ----------

  function createObjective(raw: string) {
    const text = raw.trim();
    if (!text) return;
    const outcome = decompose(text, today);
    const enrichedOutcome = {
      ...outcome,
      behaviors: outcome.behaviors.map((b, index) => ({
        ...b,
        status: 'active' as const,
        description: outcome.goal.raw,
        area: outcome.goal.area,
        detail: outcome.goal.detail ?? '',
        pipeline: index === 0 ? [...outcome.goal.pipeline] : [],
      })),
    };
    let next = applyDecomposed(cs, enrichedOutcome);
    next = { ...next, plans: {} };

    // Migración única: sumar el progreso del modo manual (v1) al coach.
    let msg = outcome.message;
    let icon = '🧠';
    try {
      const migrated = localStorage.getItem('habitquest_migrated');
      if (!migrated && cs.counters.xp === 0) {
        const legacyRaw = localStorage.getItem('habitquest_data');
        if (legacyRaw) {
          const seed = computeLegacySeed(JSON.parse(legacyRaw));
          if (seed.hasLegacy) {
            next = {
              ...next,
              counters: { ...next.counters, xp: seed.seedXp },
            };
            localStorage.setItem('habitquest_migrated', '1');
            msg = migrationMessage(seed) + '\n\n' + outcome.message;
            icon = '🎁';
          }
        }
      }
    } catch {
      /* si no hay datos v1 o son inválidos, se ignora */
    }

    setCs(next);
    setShowIntro(true);
    setNotice({ icon, text: msg });
  }

  /** Añade un objetivo adicional y replanifica el día de hoy conservando lo hecho. */
  function addGoal(raw: string) {
    const text = raw.trim();
    if (!text) return;
    const outcome = decompose(text, today);
    const enrichedOutcome = {
      ...outcome,
      behaviors: outcome.behaviors.map((b, index) => ({
        ...b,
        status: 'active' as const,
        description: outcome.goal.raw,
        area: outcome.goal.area,
        detail: outcome.goal.detail ?? '',
        pipeline: index === 0 ? [...outcome.goal.pipeline] : [],
      })),
    };
    let next = applyDecomposed(cs, enrichedOutcome);
    if (checkinToday) {
      next = rebuildPlan(next, checkinToday);
    }
    setCs(next);
    setAddGoalOpen(false);
    setNewGoalText('');
    const advice = !anyConsolidated
      ? '\n\nConsejo: si es pronto, consolida el primer objetivo antes de dividir tu atención.'
      : '';
    setNotice({ icon: '🎯', text: outcome.message + advice });
  }

  function submitCheckin(c: DayCheckIn) {
    const checkins = cs.checkins.filter((x) => x.date !== today).concat(c);
    const withCheckin = { ...cs, checkins };
    const { state, plan: p } = getOrBuildPlan(withCheckin, c);
    setCs(state);
    setOpenItem(null);
    setShowIntro(false);
    setNotice({ icon: p.items.length ? '🗓️' : '💡', text: p.headline });
  }

  function finishItem(item: PlanItem, minutes: number) {
    const b = cs.behaviors.find((x) => x.id === item.behaviorId);
    if (!b) return;
    const dayMode = plan?.mode ?? 'normal';
    // 1) registrar
    let s = recordCompletion(cs, {
      date: today,
      behaviorId: b.id,
      minutes,
      plannedMinutes: item.minutes,
      dayMode,
    });
    // 2) gamificación
    const bAfter = s.behaviors.find((x) => x.id === b.id)!;
    const { counters, events } = evaluateCompletion(
      { counters: s.counters, logs: s.logs },
      bAfter,
      today,
      minutes,
      item.minutes,
      dayMode,
    );
    const consolidated = consolidationEvent(counters, bAfter);
    const allEvents = consolidated ? [...events, consolidated] : events;
    const now = Date.now();
    const nextCombo = now - lastComboAt <= 30_000 ? comboCount + 1 : 1;
    setComboCount(nextCombo);
    setLastComboAt(now);
    const baseXp = allEvents.reduce((acc, e) => acc + e.xp, 0);
    const comboBonus = nextCombo >= 3 ? Math.floor(baseXp * 0.5) : 0;
    if (comboBonus > 0) {
      setShowCombo(true);
      setTimeout(() => setShowCombo(false), 2000);
    }
    counters.xp = (s.counters.xp ?? 0) + baseXp + comboBonus;
    counters.gems = (s.counters.gems ?? 0) + allEvents.reduce((acc, e) => acc + e.gems, 0);
    s = { ...s, counters };

    // 3) progresión (avanzar / mantener / reducir)
    const rec = recommendLevel(bAfter, s.logs, today);
    if ((rec.action === 'advance' || rec.action === 'reduce') && rec.toLevel !== bAfter.currentLevel) {
      s = {
        ...s,
        behaviors: s.behaviors.map((x) =>
          x.id === b.id ? { ...x, currentLevel: rec.toLevel } : x,
        ),
      };
      const ev = {
        icon: rec.action === 'advance' ? '⬆️' : '⬇️',
        text: rec.message,
      };
      setNotice(allEvents[0] ? { icon: allEvents[0].icon, text: `${allEvents[0].message} ${ev.text}` } : ev);
    } else {
      const ev = allEvents[allEvents.length - 1];
      setNotice(ev ? { icon: ev.icon, text: ev.message } : { icon: '✅', text: 'Hecho.' });
    }
    setOpenItem(null);
    setCs(s);
  }

  function sendCannot(item: PlanItem) {
    const text = cannotText.trim() || 'No puedo hacerlo ahora';
    const code = classifyReason(text);
    const reply = handleCannot({
      state: cs,
      date: today,
      behaviorId: item.behaviorId,
      reasonText: text,
      nowMinutes: nowMin(),
    });
    let s: CoachState = { ...cs, plans: { ...cs.plans, [today]: reply.plan } };
    // Si la acción lo deja excusado, registramos el log (aprende el patrón).
    if (reply.action === 'mode_change') {
      s = recordCompletion(s, {
        date: today,
        behaviorId: item.behaviorId,
        minutes: 0,
        reasonCode: code,
        dayMode: reply.plan.mode,
        plannedMinutes: item.minutes,
      });
    }
    setCs(s);
    setCannotItem(null);
    setCannotText('');
    setNotice({ icon: '🤝', text: reply.message });
  }

  /** "Lo dejo para mañana": excusa solo este hábito hoy (la racha sigue). */
  function postponeToday(item: PlanItem) {    const s = postponeItem(cs, today, item.behaviorId);
    setCs(s);
    setCannotItem(null);
    setCannotText('');
    setNotice({
      icon: '⏭️',
      text: 'Dejado para mañana. Hoy queda excusado (la racha continúa) y mañana vuelve a estar en tu plan automáticamente.',
    });
  }

  /** Fija (o reescribe) la prioridad del día. */
  function setTodayPriority(text: string, behaviorId?: string) {
    setCs((prev) => setPriority(prev, today, { text, behaviorId }));
  }

  /** Marca / desmarca la prioridad del día. */
  function toggleTodayPriority() {
    setCs((prev) => completePriority(prev, today, !priorityOn(prev, today)?.done));
  }

  /** Quita la prioridad del día (vuelve a "sin decidir"). */
  function clearTodayPriority() {
    setCs((prev) => clearPriority(prev, today));
  }

  /** Elige una propuesta como prioridad de MAÑANA (ritual "plan de mañana"). */
  function setTomorrowPriority(text: string, behaviorId?: string) {
    setCs((prev) => setPriority(prev, addDays(today, 1), { text, behaviorId }));
    setReviewOpen(false);
    setNotice({ icon: '⭐', text: 'Prioridad de mañana puesta. Mañana solo tienes que ejecutarla.' });
  }

  /** Introduce el siguiente hábito de la cola del hábito seleccionado. */
  function introduceNextBehavior(behaviorId: string) {
    const source = cs.behaviors.find((b) => b.id === behaviorId);
    if (!source || !(source.pipeline?.length)) return;
    const tplId = source.pipeline[0];
    const t = CATALOG.find((x) => x.id === tplId);
    if (!t) return;
    const newB: Behavior = {
      id: `${source.id}__${tplId}`,
      templateId: t.id,
      name: t.name,
      description: t.name,
      outcome: source.outcome ?? source.name,
      area: source.area ?? source.category,
      detail: source.detail ?? '',
      pipeline: source.pipeline.slice(1),
      status: 'active',
      goalId: undefined,
      icon: t.icon,
      category: t.category,
      enabled: true,
      order: cs.behaviors.length,
      introducedAt: today,
      currentLevel: 1,
      preferredSlots: t.slots,
      kind: t.kind,
      startRitual: t.startRitual,
      strategies: STRATEGY_TIPS[t.id] ? { [STRATEGY_TIPS[t.id]!.key]: STRATEGY_TIPS[t.id]!.text } : undefined,
    };
    let next: CoachState = {
      ...cs,
      behaviors: [
        ...cs.behaviors.map((b) => b.id === source.id ? { ...b, pipeline: [] } : b),
        newB,
      ],
    };
    // Replanificar hoy conservando lo ya hecho si hay check-in.
    if (checkinToday) {
      next = rebuildPlan(next, checkinToday);
    }
    setCs(next);
    setNotice({ icon: '🌱', text: `Nuevo hábito: ${t.name}. Nivel 1 — objetivo mínimo. Sin prisa.` });
  }

  /** Cambia franja/hora/agenda de un comportamiento y replanifica HOY conservando lo hecho. */
  function updateBehaviorTime(
    id: string,
    patch: { slot?: DaySlot; startMinute?: number; schedule?: BehaviorSchedule | undefined },
  ) {
    setCs((prev) => {
      let s: CoachState = {
        ...prev,
        behaviors: prev.behaviors.map((b) =>
          b.id === id
            ? {
                ...b,
                preferredSlots: patch.slot
                  ? [patch.slot, ...b.preferredSlots.filter((x) => x !== patch.slot)]
                  : b.preferredSlots,
                startMinute:
                  patch.slot !== undefined
                    ? undefined
                    : patch.startMinute !== undefined
                      ? Math.round(patch.startMinute)
                      : b.startMinute,
                schedule: 'schedule' in patch ? patch.schedule : b.schedule,
              }
            : b,
        ),
      };
      const ck = s.checkins.find((c) => c.date === today);
      if (ck) s = rebuildPlan(s, ck);
      return s;
    });
  }

  /** Guarda las estrategias del hábito (bucle Atomic Habits). No toca el plan. */
  function updateBehaviorStrategies(id: string, strategies: HabitStrategies) {
    setCs((prev) => ({
      ...prev,
      behaviors: prev.behaviors.map((b) => (b.id === id ? { ...b, strategies } : b)),
    }));
  }

  /** Sustituye la curva de niveles del hábito por una personalizada (fases editables).
   *  Si hay check-in hoy, replanifica el día para que el panel "Hoy" refleje al
   *  instante los nuevos minutos/label de la fase (mismo patrón que updateBehaviorTime). */
  function updateBehaviorLevels(id: string, customLevels: BehaviorLevelDef[]) {
    setCs((prev) => {
      let s: CoachState = {
        ...prev,
        behaviors: prev.behaviors.map((b) => (b.id === id ? { ...b, customLevels } : b)),
      };
      const ck = s.checkins.find((c) => c.date === today);
      if (ck) s = rebuildPlan(s, ck);
      return s;
    });
  }

  /** Completa un hábito sin borrar sus registros ni métricas históricas. */
  function deleteGoal(behaviorId: string) {
    let s: CoachState = {
      ...cs,
      behaviors: cs.behaviors.map((b) => b.id === behaviorId ? { ...b, status: 'completed' } : b),
    };
    const ck = s.checkins.find((c) => c.date === today);
    if (ck) s = rebuildPlan(s, ck);
    setCs(s);
    setDetailGoalId(null);
    setNotice({ icon: '🏁', text: 'Hábito completado. Su historial se conserva.' });
  }

  function quickFinishBehavior(behavior: Behavior) {
    const item = plan?.items.find((candidate) => candidate.behaviorId === behavior.id && candidate.status === 'pending');
    if (item) {
      finishItem(item, item.minutes);
      return;
    }
    const def = levelDef(behavior);
    const slot = behavior.preferredSlots[0] ?? 'morning';
    const quickItem: PlanItem = {
      id: `quick-${behavior.id}-${today}`,
      behaviorId: behavior.id,
      goalId: behavior.goalId,
      slot,
      startMinute: behavior.startMinute ?? SLOT_DEFAULT_MIN[slot],
      label: behavior.name,
      version: 'full',
      minutes: def.minutes,
      priority: 'optional',
      status: 'pending',
    };
    finishItem(quickItem, def.minutes);
  }

  function moveBehavior(behaviorId: string, direction: 'up' | 'down') {
    setCs((prev) => {
      const ordered = prev.behaviors
        .filter((behavior) => behavior.enabled && behavior.status !== 'completed')
        .sort((a, b) => a.order - b.order);
      const index = ordered.findIndex((behavior) => behavior.id === behaviorId);
      const nextIndex = direction === 'up' ? index - 1 : index + 1;
      if (index < 0 || nextIndex < 0 || nextIndex >= ordered.length) return prev;
      [ordered[index], ordered[nextIndex]] = [ordered[nextIndex], ordered[index]];
      const orderById = new Map(ordered.map((behavior, order) => [behavior.id, order]));
      return {
        ...prev,
        behaviors: prev.behaviors.map((behavior) =>
          orderById.has(behavior.id) ? { ...behavior, order: orderById.get(behavior.id)! } : behavior,
        ),
      };
    });
  }

  /** Primera hora de ejecución del día para ordenar la lista de hábitos. */
  function goalHourOf(goalId: string): number {
    const mins = cs.behaviors
      .filter((b) => b.enabled && b.id === goalId)
      .map((b) => {
        // Prioridad al startMinute explícito del Behavior.
        if (b.startMinute !== undefined) return b.startMinute;
        // Si no tiene, usa el item del plan si existe (para horas auto-asignadas).
        const it = plan?.items.find((i) => i.behaviorId === b.id);
        if (it && it.status !== 'excused') return it.startMinute;
        // Fallback: slot default.
        return SLOT_DEFAULT_MIN[b.preferredSlots[0] ?? 'morning'];
      });
    return mins.length > 0 ? Math.min(...mins) : Infinity;
  }
  const completedBehaviorIds = new Set(cs.logs
    .filter((log) => log.date === today && (log.kind === 'full' || log.kind === 'minimal'))
    .map((log) => log.behaviorId));
  const orderedGoals = [...visibleBehaviors]
    .filter((behavior) => habitCategoryFilter === 'all' || behavior.category === habitCategoryFilter)
    .filter((behavior) => !habitFocusOnly || !completedBehaviorIds.has(behavior.id))
    .sort((a, b) => {
      if (habitSortMode === 'name') return a.name.localeCompare(b.name);
      if (habitSortMode === 'level') return b.currentLevel - a.currentLevel;
      if (habitSortMode === 'manual') return a.order - b.order;
      return goalHourOf(a.id) - goalHourOf(b.id) || a.order - b.order;
    });

  // ---------- render por fase ----------

  // Hidratando: no pintamos nada para no decidir la fase sobre un estado vacío.
  if (phase === 'loading') {
    return (
      <div className="flex-1 flex items-center justify-center py-20">
        <div className="w-6 h-6 rounded-full border-2 border-white/20 border-t-cyan-400 animate-spin" />
      </div>
    );
  }

  if (phase === 'onboarding') {
    return (
      <Onboarding
        objective={objective}
        setObjective={setObjective}
        onCreate={createObjective}
        examples={EXAMPLES}
        onOpenGuide={onOpenGuide}
      />
    );
  }

  if (phase === 'checkin') {
    return (
      <div className="space-y-5">
        {brief && (
          <MorningBriefCard
            brief={brief}
            text={briefAI ?? briefCached ?? brief.message}
            pending={briefAILoading}
          />
        )}
        <CheckinScreen
          goals={allBehaviors.map((b) => ({
            id: b.id,
            raw: b.description ?? b.name,
            title: b.name,
            area: b.area ?? b.category,
            createdAt: b.introducedAt,
            status: 'active' as const,
            pipeline: b.pipeline ?? [],
            detail: b.detail,
          }))}
          behaviors={allBehaviors}
          showIntro={showIntro}
          onSubmitted={submitCheckin}
        />
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <NoticeBanner notice={notice} />

      {/* Cabecera del día */}
      <header className="rpg-card p-5">
        <div className="flex items-center justify-between">
          <div>
            <p className="text-[11px] uppercase tracking-wider text-rpg-text-secondary">
              {WEEKDAY_ES[weekdayOf(today)]} · {today.split('-').reverse().join('/')}
            </p>
            {allBehaviors.length === 1 ? (
              <h1 className="font-heading font-bold text-xl">{allBehaviors[0].name}</h1>
            ) : (
              <h1 className="font-heading font-bold text-xl">Tus hábitos</h1>
            )}
          </div>
          <div className="flex gap-2">
            <span className="bg-black/30 px-2.5 py-1 rounded-full text-[11px] font-bold">
              <Zap size={11} className="inline -mt-0.5 mr-0.5 text-amber-400" /> Lvl {coachLevel}
            </span>
            <span className="bg-black/30 px-2.5 py-1 rounded-full text-[11px] font-bold text-amber-400">
              ⭐ {cs.counters.resilienceWins}
            </span>
          </div>
        </div>

        {plan && (
          <p className="mt-3 text-sm font-semibold rpg-gradient-text">{plan.headline}</p>
        )}
        {plan?.coachNote && <p className="mt-2 text-xs text-rpg-text-secondary leading-relaxed">{plan.coachNote}</p>}

        <div className="mt-3 flex items-center justify-between gap-2 flex-wrap">
          <button
            onClick={() => void enableReminders()}
            className={`text-[11px] px-3 py-1.5 rounded-full font-semibold ${remindEnabled ? 'bg-cyan-500/20 text-cyan-300' : 'bg-white/5 text-rpg-text-secondary'}`}
          >
            {remindEnabled ? '🔔 Avisos activados' : '🔕 Avisos desactivados'}
          </button>
          <button
            onClick={() => setHistoryOpen(true)}
            className="text-[11px] px-3 py-1.5 rounded-full font-semibold bg-white/5 text-rpg-text-secondary"
            aria-label="Abrir la bitácora: ver lo que hiciste cada día"
          >
            📅 Historial
          </button>
          <button
            onClick={() => setReviewOpen(true)}
            className="text-[11px] px-3 py-1.5 rounded-full font-semibold bg-white/5 text-rpg-text-secondary"
            aria-label="Abrir la revisión semanal"
          >
            🗓️ Revisión
          </button>
          <button
            onClick={() => setInsightsOpen(true)}
            className="text-[11px] px-3 py-1.5 rounded-full font-semibold bg-white/5 text-rpg-text-secondary"
          >
            🧠 Insights
          </button>
        </div>
        {(notifState === 'denied' || notifState === 'unsupported') && (
          <p className="mt-1.5 text-[10px] text-rpg-text-secondary">
            {notifState === 'denied'
              ? 'permiso de avisos denegado en el navegador'
              : 'este navegador no permite avisos nativos (verás el aviso dentro de la app)'}
          </p>
        )}
      </header>

      <div className="grid grid-cols-2 gap-2 p-1 rounded-xl bg-black/20" role="tablist" aria-label="Secciones principales">
        <button type="button" role="tab" aria-selected={activePage === 'today'} onClick={() => setActivePage('today')} className={`py-2.5 rounded-lg text-sm font-bold transition ${activePage === 'today' ? 'bg-cyan-500/20 text-cyan-300 ring-1 ring-cyan-400/40' : 'text-rpg-text-secondary'}`}>
          ⚡ Hoy
        </button>
        <button type="button" role="tab" aria-selected={activePage === 'habits'} onClick={() => setActivePage('habits')} className={`py-2.5 rounded-lg text-sm font-bold transition ${activePage === 'habits' ? 'bg-cyan-500/20 text-cyan-300 ring-1 ring-cyan-400/40' : 'text-rpg-text-secondary'}`}>
          🌱 Hábitos <span className="text-[10px] opacity-70">({allBehaviors.length})</span>
        </button>
      </div>

      {activePage === 'today' && <>
      {/* Prioridad del día (una sola cosa) */}
      <PriorityCard
        priority={priority}
        suggestion={prioritySuggestion}
        mood={mood}
        onSet={setTodayPriority}
        onToggle={toggleTodayPriority}
        onClear={clearTodayPriority}
      />

      {/* Insight del día (auto) */}
      {showInsightCard && insightCard && (
        <section className="rpg-card p-4 border-l-4 border-l-amber-400 relative">
          <button
            onClick={() => {
              setInsightDismissed(true);
              try {
                localStorage.setItem('habitquest_insight_seen', today);
              } catch {
                /* ignore */
              }
            }}
            className="absolute top-2 right-2 text-rpg-text-secondary text-xs px-1"
            aria-label="Ocultar insight"
          >
            ✕
          </button>
          <p className="text-[10px] uppercase tracking-widest text-amber-400 font-bold mb-1">
            🧠 Lo que observo
          </p>
          <p className="text-xs text-rpg-text-secondary leading-relaxed pr-4">{insightCard.message}</p>
          <button
            onClick={() => setInsightsOpen(true)}
            className="mt-2 text-[11px] font-semibold text-cyan-300"
          >
            Ver todo lo aprendido →
          </button>
        </section>
      )}

      </>}

      {activePage === 'habits' && <>
      {/* Hábitos: unidad principal de gestión, configuración y seguimiento */}
      <section className="rpg-card p-4">
        <div className="flex items-center justify-between mb-2">
          <h3 className="font-heading font-bold text-sm">🌱 Mis hábitos</h3>
          <span className="text-[10px] text-rpg-text-secondary">{allBehaviors.length} activos</span>
        </div>
        <div className="grid grid-cols-2 gap-2 mb-3">
          <select
            value={habitCategoryFilter}
            onChange={(event) => setHabitCategoryFilter(event.target.value)}
            className="min-w-0 bg-black/30 border border-white/10 rounded-lg px-2 py-2 text-[10px]"
            aria-label="Filtrar hábitos por categoría"
          >
            <option value="all">Todas las categorías</option>
            <option value="movement">Movimiento</option>
            <option value="strength">Fuerza</option>
            <option value="mobility">Movilidad</option>
            <option value="reading">Lectura</option>
            <option value="learning">Aprendizaje</option>
            <option value="mindfulness">Mente</option>
            <option value="sleep">Sueño</option>
            <option value="nutrition">Nutrición</option>
            <option value="order">Orden</option>
            <option value="productivity">Productividad</option>
            <option value="other">Otros</option>
          </select>
          <select
            value={habitSortMode}
            onChange={(event) => setHabitSortMode(event.target.value as typeof habitSortMode)}
            className="min-w-0 bg-black/30 border border-white/10 rounded-lg px-2 py-2 text-[10px]"
            aria-label="Ordenar hábitos"
          >
            <option value="schedule">Por horario</option>
            <option value="manual">Orden manual</option>
            <option value="name">Por nombre</option>
            <option value="level">Por nivel</option>
          </select>
          <button
            onClick={() => setHabitFocusOnly((value) => !value)}
            className={`py-2 rounded-lg text-[10px] font-semibold ${habitFocusOnly ? 'bg-cyan-500/20 text-cyan-300' : 'bg-white/5 text-rpg-text-secondary'}`}
          >
            {habitFocusOnly ? 'Mostrar todos' : 'Solo pendientes'}
          </button>
          <button
            onClick={() => setQuickCompleteMode((value) => !value)}
            className={`py-2 rounded-lg text-[10px] font-semibold ${quickCompleteMode ? 'bg-green-500/20 text-green-300' : 'bg-white/5 text-rpg-text-secondary'}`}
          >
            {quickCompleteMode ? 'Cerrar modo rápido' : 'Completar rápido'}
          </button>
        </div>
        <div className="space-y-2">
          {orderedGoals.map((b) => {
            const consolidated = cs.counters.consolidated.includes(b.id);
            const item = plan?.items.find((i) => i.behaviorId === b.id);
            const done = completedBehaviorIds.has(b.id);
            const hour = goalHourOf(b.id);
            return (
              <div key={b.id} className="flex items-center gap-2 bg-black/20 rounded-xl px-2 py-2">
                <button
                  onClick={() => setDetailGoalId(b.id)}
                  className="flex-1 min-w-0 flex items-center gap-3 py-1 text-left hover:bg-black/20 transition"
                >
                  <span className="text-2xl">{b.icon}</span>
                  <span className="flex-1 min-w-0">
                    <span className="block text-sm font-bold">
                      {b.name}
                      {consolidated && <span className="ml-1.5 text-[10px] text-green-400">🌱 consolidado</span>}
                      {b.status === 'paused' && <span className="ml-1.5 text-[10px] text-amber-300">⏸ pausado</span>}
                    </span>
                    <span className="block text-[10px] text-rpg-text-secondary truncate mt-0.5">
                      Nivel {b.currentLevel} · {b.schedule?.type === 'weekly' ? `${b.schedule.timesPerWeek ?? 3}×/semana` : b.schedule?.type === 'days' ? 'Días seleccionados' : 'Diario'}
                      {b.durationDays ? ` · ${b.durationDays} días` : ''}
                      {done ? ' · ✅ hoy' : item ? ' · pendiente hoy' : ''}
                    </span>
                  </span>
                  <span className="flex items-center gap-2 shrink-0">
                    {Number.isFinite(hour) && <span className="text-[10px] px-2 py-1 rounded-full bg-white/5 text-rpg-text-secondary font-semibold">🕐 {toHHMM(hour)}</span>}
                    <span className="text-cyan-400 text-xl font-bold">›</span>
                  </span>
                </button>
                <div className="flex flex-col gap-1 shrink-0">
                  {quickCompleteMode && !done && b.status !== 'paused' && (
                    <button onClick={() => quickFinishBehavior(b)} className="text-[10px] px-2 py-1 rounded bg-green-500/15 text-green-300" aria-label={`Completar ${b.name}`}>✓</button>
                  )}
                  <button onClick={() => moveBehavior(b.id, 'up')} className="text-[10px] px-2 py-0.5 rounded bg-white/5 text-rpg-text-secondary" aria-label={`Subir ${b.name}`}>↑</button>
                  <button onClick={() => moveBehavior(b.id, 'down')} className="text-[10px] px-2 py-0.5 rounded bg-white/5 text-rpg-text-secondary" aria-label={`Bajar ${b.name}`}>↓</button>
                </div>
              </div>
            );
          })}
          {orderedGoals.length === 0 && <p className="text-xs text-rpg-text-secondary py-3">No hay hábitos para este filtro. Añade uno o cambia la categoría.</p>}
        </div>
        <button
          onClick={() => setAddGoalOpen(true)}
          className="mt-2 w-full py-2 rounded-xl text-sm font-semibold text-cyan-300 bg-white/5 border border-dashed border-cyan-400/40"
        >
          ＋ Añadir hábito
        </button>
        <p className="mt-2 text-[10px] text-rpg-text-secondary">
          Cada tarjeta abre la configuración completa: fases, duración, frecuencia, horario, progresión y estrategias.
        </p>
      </section>

      {/* Cajón: hábitos candidatos (capturar sin decidir) */}
      <InboxCard
        items={pendingInbox(cs)}
        onAdd={(text) => setCs((prev) => addToInbox(prev, text))}
        onPromote={(itemId) => {
          setCs((prev) => {
            const next = promoteInboxItem(prev, itemId, undefined, today);
            const ck = next.checkins.find((c) => c.date === today);
            return ck ? rebuildPlan(next, ck) : next;
          });
          setNotice({ icon: '🌱', text: 'Hábito independiente añadido a tu plan. Empieza en su versión mínima.' });
        }}
        onDrop={(itemId) => setCs((prev) => dropInboxItem(prev, itemId))}
      />

      </>}

      {activePage === 'today' && <>
      <PlanBody
        plan={plan}
        behaviors={allBehaviors}
        goalTitleOf={
          activeGoals.length > 1
            ? (id: string) => activeGoals.find((g) => g.id === id)?.title
            : undefined
        }
        now={nowMin()}
        doneToday={countDone(plan)}
        openItem={openItem}
        setOpenItem={setOpenItem}
        onFinish={finishItem}
        onCannot={setCannotItem}
        streakMax={Math.max(0, ...allBehaviors.map((b) => streakDays(cs.logs, b, today)))}
        weeklyProgress={weeklyProgress}
        xp={xp}
      />

      {/* Cierre del día: lo que no hiciste no rompe la racha */}
      {plan && plan.items.some((i) => i.status === 'pending') && (
        <section className="rpg-card p-4 flex items-center gap-3">
          <div className="flex-1">
            <p className="text-sm font-bold">🌙 Cerrar el día</p>
            <p className="text-[11px] text-rpg-text-secondary mt-0.5 leading-relaxed">
              Lo que queda pendiente se marca como excusado: no rompe tu racha. Escribe en la bitácora
              qué pasó y mañana el plan se regenera.
            </p>
          </div>
          <button
            onClick={() => {
              setCs((prev) => closeDay(prev, today));
              setNotice({ icon: '🌙', text: 'Día cerrado. Mañana se regenera tu plan. Nadie te guarda rencor.' });
            }}
            className="px-3 py-2 rounded-xl text-xs font-bold bg-white/10 text-white shrink-0"
          >
            Cerrar
          </button>
        </section>
      )}

      </>}

      {/* Modal NO PUEDO */}
      <AnimatePresence>
        {cannotItem && (
          <CannotModal
            item={plan?.items.find((i) => i.id === cannotItem)}
            text={cannotText}
            setText={setCannotText}
            onClose={() => { setCannotItem(null); setCannotText(''); }}
            onSend={() => {
              const it = plan?.items.find((i) => i.id === cannotItem);
              if (it) sendCannot(it);
            }}
            onPostpone={() => {
              const it = plan?.items.find((i) => i.id === cannotItem);
              if (it) postponeToday(it);
            }}
          />
        )}
      </AnimatePresence>

      {/* Modal añadir objetivo */}
      <AnimatePresence>
        {addGoalOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setAddGoalOpen(false)}
            className="fixed inset-0 z-[105] bg-black/80 flex items-center justify-center p-5"
          >
            <motion.div
              initial={{ scale: 0.94, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              onClick={(e) => e.stopPropagation()}
              className="rpg-card p-5 w-full max-w-sm"
            >
              <h3 className="font-heading font-bold text-lg mb-1">🎯 Añadir hábito</h3>
              <p className="text-xs text-rpg-text-secondary mb-3">
                ¿Qué más quieres conseguir?
              </p>
              <textarea
                autoFocus
                value={newGoalText}
                onChange={(e) => setNewGoalText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    addGoal(newGoalText);
                  }
                }}
                placeholder="Ej: Quiero dormir mejor…"
                rows={2}
                className="w-full bg-black/40 border border-white/10 rounded-xl px-4 py-3 placeholder:text-rpg-text-secondary resize-none outline-none focus:border-cyan-400/50 text-sm"
              />
              {!anyConsolidated && (
                <p className="mt-2 text-[10px] text-amber-400/90 leading-relaxed">
                  💡 Aún no has consolidado ningún hábito. Puedes añadirlo, pero concentrarte en uno
                  primero suele dar mejores resultados.
                </p>
              )}
              <div className="flex gap-2 mt-3">
                <button
                  onClick={() => setAddGoalOpen(false)}
                  className="flex-1 py-2.5 bg-white/5 rounded-xl text-sm font-semibold text-rpg-text-secondary"
                >
                  Cancelar
                </button>
                <button
                  disabled={!newGoalText.trim()}
                  onClick={() => addGoal(newGoalText)}
                  className="flex-1 py-2.5 rpg-gradient rounded-xl text-sm font-bold text-white disabled:opacity-40"
                >
                  Añadir
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Configuración completa del hábito seleccionado */}
      <AnimatePresence>
        {detailGoal && (
          <GoalDetailOverlay
            goal={detailGoal}
            behaviors={cs.behaviors.filter((b) => b.enabled && b.id === detailGoal.id)}
            logs={cs.logs}
            counters={cs.counters}
            today={today}
            state={cs}
            onNotice={setNotice}
            onClose={() => setDetailGoalId(null)}
            onCommit={(behaviors) => setCs((prev) => commitGoalDetail(prev, behaviors, today))}
            onUpdateDetail={(behaviorId, detail) => setCs((prev) => ({ ...prev, behaviors: prev.behaviors.map((b) => b.id === behaviorId ? { ...b, detail } : b) }))}
            onUpdateGoal={(behaviorId, patch) => setCs((prev) => ({ ...prev, behaviors: prev.behaviors.map((b) => b.id === behaviorId ? { ...b, ...(patch.title ? { name: patch.title } : {}), ...(patch.raw ? { description: patch.raw } : {}), ...(patch.outcome !== undefined ? { outcome: patch.outcome } : {}) } : b) }))}
            onRebuildGoal={() => setNotice({ icon: 'ℹ️', text: 'Este hábito ya es independiente; edita sus fases desde aquí.' })}
            onDelete={deleteGoal}
            onIntroduce={(goalId) => {
              introduceNextBehavior(goalId);
              setDetailGoalId(null);
            }}
            canIntroduce={
              detailGoal.pipeline.length > 0 &&
              !!selectedBehavior &&
              cs.counters.consolidated.includes(selectedBehavior.id)
            }
          />
        )}
      </AnimatePresence>

      {/* Insights: lo que el coach ha aprendido */}
      <AnimatePresence>
        {insightsOpen && (
          <InsightsOverlay
            state={cs}
            behaviors={allBehaviors}
            today={today}
            onClose={() => setInsightsOpen(false)}
            onAskChat={() => {
              setInsightsOpen(false);
              setChatOpen(true);
            }}
          />
        )}
      </AnimatePresence>

      {/* Bitácora: registro por días + comentario del día */}
      <AnimatePresence>
        {historyOpen && (
          <HistoryOverlay
            logs={cs.logs}
            behaviors={cs.behaviors}
            goals={cs.goals}
            notes={cs.notes ?? []}
            today={today}
            onClose={() => setHistoryOpen(false)}
            onSaveNote={(date, text) =>
              setCs((prev) => ({ ...prev, notes: upsertNote(prev.notes ?? [], date, text) }))
            }
          />
        )}
      </AnimatePresence>

      {/* Revisión semanal (5 min) + plan de mañana (3 min) */}
      <AnimatePresence>
        {reviewOpen && (
          <WeeklyReviewOverlay
            review={review}
            tomorrowPriority={tomorrowPriority?.text}
            onClose={() => setReviewOpen(false)}
            onPickTomorrow={setTomorrowPriority}
          />
        )}
      </AnimatePresence>

      <p className="text-center text-[10px] text-rpg-text-secondary pb-2">
        El objetivo no cambia · se adapta el camino.
      </p>

      {showCombo && (
        <div className="fixed bottom-44 left-1/2 -translate-x-1/2 z-[90] bg-gradient-to-r from-orange-500 to-red-500 px-5 py-2.5 rounded-full shadow-lg">
          <span className="font-bold text-white text-sm">🔥 COMBO x{comboCount}! +50% XP</span>
        </div>
      )}

      {/* Botón de chat con el coach */}
      <button
        onClick={() => setChatOpen(true)}
        className="fixed bottom-28 right-5 w-14 h-14 rpg-gradient rounded-full shadow-lg flex items-center justify-center z-40"
        aria-label="Hablar con tu coach"
      >
        <MessageCircle size={28} />
      </button>
      <CoachChat
        open={chatOpen}
        onClose={() => setChatOpen(false)}
        state={cs}
        setState={setCs}
        today={today}
      />
    </div>
  );
}

// ---------- sub-pantallas ----------

function countDone(plan?: DayPlanLike) {
  if (!plan) return { done: 0, total: 0 };
  const done = plan.items.filter((i) => i.status === 'done_full' || i.status === 'done_minimal').length;
  return { done, total: plan.items.length };
}
type DayPlanLike = CoachState['plans'][string];

interface PlanBodyProps {
  plan?: DayPlanLike;
  behaviors: Behavior[];
  now: number;
  doneToday: { done: number; total: number };
  openItem: string | null;
  setOpenItem: (id: string | null) => void;
  onFinish: (item: PlanItem, minutes: number) => void;
  onCannot: (id: string | null) => void;
  streakMax: number;
  xp: number;
  /** Progreso semanal de los hábitos "x veces/semana": {behaviorId: {done, quota}}. */
  weeklyProgress?: Record<string, { done: number; quota: number }>;
  /** Solo con varios objetivos: devuelve el título del objetivo de un item. */
  goalTitleOf?: (goalId: string) => string | undefined;
}

function PlanBody(props: PlanBodyProps) {
  const { plan, behaviors, now, openItem, setOpenItem, onFinish, onCannot, goalTitleOf, weeklyProgress } = props;
  const goalTag = (goalId?: string) => {
    if (!goalTitleOf || !goalId) return null;
    const t = goalTitleOf(goalId);
    return t ? (
      <span className="text-[9px] px-1.5 py-0.5 rounded-full bg-cyan-500/15 text-cyan-300 font-semibold">{t}</span>
    ) : null;
  };
  if (!plan || plan.items.length === 0) {
    return (
      <section className="rpg-card p-6 text-center">
        <div className="text-5xl mb-3">🌱</div>
        <h3 className="font-heading font-bold text-lg mb-2">Aún no hay plan</h3>
        <p className="text-sm text-rpg-text-secondary">
          Completa el check-in matutino y generaré tu día en 20 segundos.
        </p>
        <button
          onClick={() => window.location.reload()}
          className="mt-4 w-full py-3 rpg-gradient rounded-xl font-bold text-white"
        >
          Hacer check-in
        </button>
      </section>
    );
  }

  const pending = plan.items
    .filter((i) => i.status === 'pending')
    .sort((a, b) => a.startMinute - b.startMinute);
  const nowItem = pending.find((i) => i.startMinute <= now) ?? pending[0];
  const rest = pending.filter((i) => i.id !== nowItem?.id);
  const doneCount = props.doneToday.done;
  const total = props.doneToday.total;
  const nowRel = nowItem ? relTimeLabel(nowItem.startMinute, now) : '';
  const allClear = doneCount > 0 && pending.length === 0;

  const iconOf = (behaviorId: string) =>
    behaviors.find((b) => b.id === behaviorId)?.icon ?? '✨';
  const prioColor: Record<PlanItem['priority'], string> = {
    essential: 'bg-red-500',
    important: 'bg-amber-400',
    optional: 'bg-green-400',
  };

  return (
    <>
      {/* AHORA */}
      {nowItem && (
        <section className="rpg-card p-5 border-l-4 border-l-cyan-400">
          <p className="text-[10px] uppercase tracking-widest text-cyan-400 font-bold mb-1">⚡ Ahora</p>
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-3">
              <span className="text-4xl">{iconOf(nowItem.behaviorId)}</span>
              <div>
                <h3 className="font-heading font-bold text-lg leading-tight flex items-center gap-2">
                  {nowItem.label}
                  {goalTag(nowItem.goalId)}
                </h3>
                <p className="text-xs text-rpg-text-secondary mt-0.5 flex items-center gap-1.5">
                  <Clock size={11} className="inline" />
                  {toHHMM(nowItem.startMinute)}
                  {nowRel && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-cyan-500/15 text-cyan-300 font-semibold">
                      {nowRel}
                    </span>
                  )}
                  {weeklyProgress?.[nowItem.behaviorId] && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 font-semibold">
                      {weeklyProgress[nowItem.behaviorId].done}/{weeklyProgress[nowItem.behaviorId].quota} esta semana
                    </span>
                  )}
                </p>
              </div>
            </div>
          </div>
          <ItemActions
            item={nowItem}
            behavior={behaviors.find((b) => b.id === nowItem.behaviorId)}
            open={openItem === nowItem.id}
            onToggle={() => setOpenItem(openItem === nowItem.id ? null : nowItem.id)}
            onFinish={onFinish}
            onCannot={() => onCannot(nowItem.id)}
          />
        </section>
      )}

      {/* Después */}
      {rest.length > 0 && (
        <section className="space-y-2">
          <h4 className="font-heading font-bold text-sm uppercase tracking-wider text-rpg-text-secondary px-1">
            Después
          </h4>
          {rest.map((it) => (
            <div key={it.id} className="rpg-card px-4 py-3 flex items-center gap-3">
              <span className={`w-2 h-2 rounded-full ${prioColor[it.priority]}`} />
              <span className="text-2xl">{iconOf(it.behaviorId)}</span>
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium truncate flex items-center gap-1.5">
                  {it.label}
                  {goalTag(it.goalId)}
                </p>
                <p className="text-[10px] text-rpg-text-secondary flex items-center gap-1.5">
                  {toHHMM(it.startMinute)}
                  {weeklyProgress?.[it.behaviorId] && (
                    <span className="px-1.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 font-semibold">
                      {weeklyProgress[it.behaviorId].done}/{weeklyProgress[it.behaviorId].quota} esta semana
                    </span>
                  )}
                </p>
              </div>
              <ItemActions
                item={it}
                behavior={behaviors.find((b) => b.id === it.behaviorId)}
                open={openItem === it.id}
                onToggle={() => setOpenItem(openItem === it.id ? null : it.id)}
                onFinish={onFinish}
                onCannot={() => onCannot(it.id)}
                compact
              />
            </div>
          ))}
        </section>
      )}

      {/* HOY */}
      <section className="rpg-card p-4 grid grid-cols-4 gap-2 text-center">
        <div>
          <p className="text-lg font-bold text-green-400">{doneCount}/{total}</p>
          <p className="text-[9px] text-rpg-text-secondary uppercase">Hoy</p>
        </div>
        <div>
          <p className="text-lg font-bold text-orange-400 flex items-center justify-center gap-1">
            <Flame size={14} /> {props.streakMax}
          </p>
          <p className="text-[9px] text-rpg-text-secondary uppercase">Racha</p>
        </div>
        <div>
          <p className="text-lg font-bold text-amber-400">⭐{props.xp}</p>
          <p className="text-[9px] text-rpg-text-secondary uppercase">XP</p>
        </div>
        <div>
          <p className="text-lg font-bold text-cyan-400">Lvl {Math.floor(props.xp / 100) + 1}</p>
          <p className="text-[9px] text-rpg-text-secondary uppercase">Coach</p>
        </div>
      </section>

      {/* Completados hoy */}
      {doneCount > 0 && (
        <section className="space-y-1.5">
          {plan.items
            .filter((i) => i.status === 'done_full' || i.status === 'done_minimal')
            .map((it) => (
              <div key={it.id} className="flex items-center gap-2 px-3 py-2 bg-white/5 rounded-xl opacity-80">
                <CheckCircle2 size={16} className="text-green-400" />
                <span className="text-xs line-through decoration-green-400/60">{it.label}</span>
              </div>
            ))}
        </section>
      )}

      {/* Día completo: cierre calmado */}
      {allClear && (
        <motion.section
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          className="rpg-card p-5 text-center border-l-4 border-l-green-400"
        >
          <div className="text-3xl mb-1">🌿</div>
          <p className="font-heading font-bold">
            {doneCount === total ? 'Día completo' : 'Día resuelto'}
          </p>
          <p className="text-xs text-rpg-text-secondary mt-1 leading-relaxed">
            {doneCount === total
              ? 'Todo lo previsto está hecho. Mañana el plan se adaptará a cómo estés.'
              : `${doneCount} de ${total} hechos y el resto gestionado sin drama. La constancia gana.`}
          </p>
        </motion.section>
      )}
    </>
  );
}

interface ItemActionsProps {
  item: PlanItem;
  behavior?: Behavior;
  open: boolean;
  onToggle: () => void;
  onFinish: (item: PlanItem, minutes: number) => void;
  onCannot: () => void;
  compact?: boolean;
}

function ItemActions({ item, behavior, open, onToggle, onFinish, onCannot, compact }: ItemActionsProps) {
  if (compact && !open) {
    return (
      <motion.button
        whileTap={{ scale: 0.94 }}
        onClick={onToggle}
        className="text-[11px] bg-white/5 px-3 py-1.5 rounded-lg font-semibold whitespace-nowrap"
      >
        EMPEZAR
      </motion.button>
    );
  }
  const def = behavior ? levelDef(behavior) : undefined;
  const minimal = def?.minimal ?? Math.max(1, Math.round(item.minutes * 0.2));
  const isBinary = behavior?.kind === 'binary';
  const ritual = behavior?.startRitual ?? [];
  const st = behavior?.strategies;
  const canMinimal = item.version === 'full' && minimal < item.minutes && !isBinary;

  return (
    <div className={open ? 'mt-3' : ''}>
      {!open && (
        <div className="flex gap-2">
          <motion.button
            whileTap={{ scale: 0.96 }}
            onClick={onToggle}
            className="flex-1 py-2.5 rpg-gradient rounded-xl font-bold text-white text-sm"
          >
            EMPEZAR
          </motion.button>
          <motion.button
            whileTap={{ scale: 0.94 }}
            onClick={onCannot}
            className="py-2.5 px-3 bg-white/5 rounded-xl text-sm font-semibold text-rpg-text-secondary"
          >
            NO PUEDO
          </motion.button>
        </div>
      )}
      {open && (
        <div className="grid gap-2">
          {!isBinary &&
            st &&
            [st.cue && `Señal: ${st.cue}`, st.craving && `Anhelo: ${st.craving}`]
              .filter(Boolean)
              .slice(0, 2)
              .length > 0 && (
              <div className="text-[10px] text-rpg-text-secondary leading-relaxed px-1">
                🪝 {[st.cue && `Señal: ${st.cue}`, st.craving && `Anhelo: ${st.craving}`].filter(Boolean).slice(0, 2).join(' · ')}
              </div>
            )}
          {!isBinary && ritual.length > 0 && (
            <div className="text-[10px] text-rpg-text-secondary leading-relaxed px-1">
              🧊 Si cuesta arrancar: 1) {ritual[0]} 2) {ritual[1] ?? 'seguir'} 3) {ritual[2] ?? 'listo'}.
            </div>
          )}
          <motion.button
            whileTap={{ scale: 0.97 }}
            onClick={() => onFinish(item, item.minutes)}
            className="py-2.5 bg-green-500/20 text-green-300 rounded-xl font-semibold text-sm"
          >
            {isBinary ? '✅ Hecho (sí/no)' : `✅ Lo he hecho · ${item.minutes} min`}
          </motion.button>
          {canMinimal && (
            <motion.button
              whileTap={{ scale: 0.97 }}
              onClick={() => onFinish(item, minimal)}
              className="py-2.5 bg-amber-500/15 text-amber-300 rounded-xl font-semibold text-sm"
            >
              {ritual.length > 0
                ? `⏱️ Solo arrancar: ${ritual[0].toLowerCase()} · ${minimal} min`
                : `⏱️ Solo el mínimo · ${minimal} min`}
            </motion.button>
          )}
          <motion.button
            whileTap={{ scale: 0.97 }}
            onClick={onCannot}
            className="py-2.5 bg-white/5 text-rpg-text-secondary rounded-xl font-semibold text-sm"
          >
            🙅 No puedo (explico por qué)
          </motion.button>
          <button onClick={onToggle} className="py-1.5 text-[11px] text-rpg-text-secondary">
            cerrar
          </button>
        </div>
      )}
    </div>
  );
}

function NoticeBanner({ notice }: { notice: { icon: string; text: string } | null }) {
  return (
    <AnimatePresence>
      {notice && (
        <motion.div
          initial={{ opacity: 0, y: -8 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0 }}
          className="rpg-card p-4 flex items-start gap-3 border-l-4 border-l-cyan-400"
        >
          <span className="text-2xl">{notice.icon}</span>
          <p className="text-sm leading-relaxed flex-1">{notice.text}</p>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

// ---------- Onboarding ----------

function Onboarding({
  objective,
  setObjective,
  onCreate,
  examples,
  onOpenGuide,
}: {
  objective: string;
  setObjective: (v: string) => void;
  onCreate: (raw: string) => void;
  examples: string[];
  onOpenGuide?: () => void;
}) {
  return (
    <div className="space-y-5">
      <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} className="rpg-card p-6">
        <div className="text-5xl mb-4">🧑‍🏫</div>
        <h2 className="font-heading font-bold text-2xl leading-tight">¿Qué quieres conseguir?</h2>
        <p className="text-sm text-rpg-text-secondary mt-2 leading-relaxed">
          Escríbelo con tus palabras. Yo lo descompongo en pasos pequeños y adapto el
          plan a cómo estés cada día.
        </p>
        <textarea
          autoFocus
          value={objective}
          onChange={(e) => setObjective(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              onCreate(objective);
            }
          }}
          placeholder="Ej: Quiero leer más…"
          rows={3}
          className="w-full mt-4 bg-black/40 border border-white/10 rounded-xl px-4 py-3 placeholder:text-rpg-text-secondary resize-none outline-none focus:border-cyan-400/50"
        />
        <button
          disabled={!objective.trim()}
          onClick={() => onCreate(objective)}
          className="w-full mt-3 py-3 rpg-gradient rounded-xl font-bold text-white disabled:opacity-40"
        >
          Crear mi hábito
        </button>
        <div className="mt-4 flex flex-wrap gap-2">
          {examples.map((ex) => (
            <button
              key={ex}
              onClick={() => setObjective(ex)}
              className="text-[11px] bg-white/5 px-3 py-1.5 rounded-full text-rpg-text-secondary"
            >
              {ex}
            </button>
          ))}
        </div>
      </motion.div>
      <p className="text-center text-[10px] text-rpg-text-secondary px-6 leading-relaxed">
        🔒 Tus datos se guardan en tu dispositivo. «El objetivo no cambia · se adapta el camino».
      </p>
      {onOpenGuide && (
        <button
          onClick={onOpenGuide}
          className="block mx-auto mt-2 text-xs text-cyan-300 underline"
        >
          📖 ¿Cómo funciona? Ver la guía
        </button>
      )}
    </div>
  );
}

// ---------- Check-in ----------

const FEELINGS: { key: 'energy' | 'mood' | 'focus' | 'stress'; icon: string; label: string }[] = [
  { key: 'energy', icon: '⚡', label: 'Energía' },
  { key: 'mood', icon: '😊', label: 'Ánimo' },
  { key: 'focus', icon: '🎯', label: 'Concentración' },
  { key: 'stress', icon: '🌊', label: 'Estrés' },
];

function CheckinScreen({
  goals,
  behaviors,
  showIntro,
  onSubmitted,
}: {
  goals: Goal[];
  behaviors: Behavior[];
  showIntro: boolean;
  onSubmitted: (c: DayCheckIn) => void;
}) {
  const [energy, setEnergy] = useState(6);
  const [mood, setMood] = useState(6);
  const [focus, setFocus] = useState(6);
  const [stress, setStress] = useState(4);
  const [time, setTime] = useState<TimeAvailable>('normal');
  const [intention, setIntention] = useState<DayIntention>('maintain');

  const vals = { energy, mood, focus, stress } as const;

  const submit = () =>
    onSubmitted({
      date: todayKey(),
      energy,
      mood,
      focus,
      stress,
      timeAvailable: time,
      intention,
      submittedAt: new Date().toISOString(),
    });

  return (
    <div className="space-y-5">
      {showIntro && (
        <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="rpg-card p-5 border-l-4 border-l-cyan-400">
          <p className="font-heading font-bold text-lg">
            {goals.length === 1 ? `Hábito: ${goals[0].title}` : `Tus hábitos (${goals.length})`}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            {behaviors.map((b) => (
              <span key={b.id} className="text-xs bg-white/5 px-3 py-1.5 rounded-full">
                {b.icon} {b.name} · nivel {b.currentLevel}
              </span>
            ))}
          </div>
          <p className="mt-3 text-xs text-rpg-text-secondary leading-relaxed">
            {goals.length > 1
              ? 'Cada objetivo avanza a su ritmo: el plan de hoy reparte tiempo entre todos según tu energía.'
              : 'Solo empezamos con lo esencial. Cuando se consolide, añadiremos el siguiente paso.'}
          </p>
        </motion.div>
      )}

      <div className="rpg-card p-5">
        <h3 className="font-heading font-bold text-lg">¿Cómo estás hoy?</h3>
        <p className="text-xs text-rpg-text-secondary">20 segundos y tendrás tu plan del día.</p>
        <div className="mt-4 space-y-4">
          {FEELINGS.map((f) => (
            <div key={f.key}>
              <div className="flex justify-between text-xs mb-1">
                <span>{f.icon} {f.label}</span>
                <span className="font-bold text-cyan-400">{vals[f.key]}/10</span>
              </div>
              <input
                type="range"
                min={1}
                max={10}
                value={vals[f.key]}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (f.key === 'energy') setEnergy(v);
                  if (f.key === 'mood') setMood(v);
                  if (f.key === 'focus') setFocus(v);
                  if (f.key === 'stress') setStress(v);
                }}
                className="w-full accent-cyan-400"
              />
            </div>
          ))}
        </div>

        <p className="text-xs text-rpg-text-secondary mt-5 mb-2">Tiempo disponible hoy</p>
        <div className="grid grid-cols-3 gap-2">
          {(['little', 'normal', 'plenty'] as TimeAvailable[]).map((t) => (
            <button
              key={t}
              onClick={() => setTime(t)}
              className={`py-2 rounded-xl text-xs font-semibold ${time === t ? 'bg-cyan-500/30 ring-2 ring-cyan-500' : 'bg-white/5'}`}
            >
              {t === 'little' ? '⏳ Poco' : t === 'normal' ? '⚖️ Normal' : '🌤️ Mucho'}
            </button>
          ))}
        </div>

        <p className="text-xs text-rpg-text-secondary mt-4 mb-2">Intención del día</p>
        <div className="grid grid-cols-3 gap-2">
          {([
            ['advance', '🚀 Quiero avanzar'],
            ['maintain', '⚖️ Mantener'],
            ['recover', '🌱 Recuperarme'],
          ] as [DayIntention, string][]).map(([k, label]) => (
            <button
              key={k}
              onClick={() => setIntention(k)}
              className={`py-2 rounded-xl text-xs font-semibold ${intention === k ? 'bg-cyan-500/30 ring-2 ring-cyan-500' : 'bg-white/5'}`}
            >
              {label}
            </button>
          ))}
        </div>

        <button onClick={submit} className="w-full mt-5 py-3.5 rpg-gradient rounded-xl font-bold text-white">
          Generar mi día
        </button>
      </div>
    </div>
  );
}

// ---------- Modal NO PUEDO ----------

const QUICK_REASONS = [
  'Me ha surgido una reunión',
  'No tengo tiempo',
  'Estoy agotado',
  'Estoy fuera de casa',
  'Tengo que llevar a mi hija al médico',
  'No me apetece',
];

function CannotModal({
  item,
  text,
  setText,
  onClose,
  onSend,
  onPostpone,
}: {
  item?: PlanItem;
  text: string;
  setText: (v: string) => void;
  onClose: () => void;
  onSend: () => void;
  onPostpone: () => void;
}) {
  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      onClick={onClose}
      className="fixed inset-0 z-[100] bg-black/80 flex items-end sm:items-center justify-center p-4"
    >
      <motion.div
        initial={{ y: 40, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        onClick={(e) => e.stopPropagation()}
        className="rpg-card p-5 w-full max-w-md"
      >
        <div className="flex items-start justify-between mb-3">
          <div>
            <h4 className="font-heading font-bold text-lg">¿Qué ha ocurrido?</h4>
            {item && <p className="text-xs text-rpg-text-secondary mt-0.5">{item.label}</p>}
          </div>
          <button onClick={onClose} className="p-1 text-rpg-text-secondary">
            <X size={18} />
          </button>
        </div>
        <textarea
          autoFocus
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Explícamelo con tus palabras. Adaptaré el plan, no te juzgaré."
          rows={3}
          className="w-full bg-black/40 border border-white/10 rounded-xl px-4 py-3 text-sm placeholder:text-rpg-text-secondary resize-none outline-none focus:border-cyan-400/50"
        />
        <div className="mt-3 flex flex-wrap gap-1.5">
          {QUICK_REASONS.map((r) => (
            <button
              key={r}
              onClick={() => setText(r)}
              className="text-[11px] bg-white/5 px-2.5 py-1.5 rounded-full text-rpg-text-secondary"
            >
              {r}
            </button>
          ))}
        </div>
        <button
          onClick={onPostpone}
          className="w-full mt-3 py-2.5 bg-white/5 rounded-xl text-sm font-semibold text-rpg-text-secondary"
        >
          ⏭️ Prefiero dejarlo para mañana (no rompe la racha)
        </button>
        <button
          onClick={onSend}
          className="w-full mt-2 py-3 bg-cyan-500 rounded-xl font-bold flex items-center justify-center gap-2"
        >
          <Send size={15} /> Replanificar mi día
        </button>
      </motion.div>
    </motion.div>
  );
}

// ---------- Detalle de objetivo: fases, niveles y adherencia ----------

const STRATEGY_META: {
  key: 'cue' | 'craving' | 'response' | 'reward';
  emoji: string;
  label: string;
  ph: string;
}[] = [
  { key: 'cue', emoji: '👁️', label: 'Señal — hazlo obvio o invisible', ph: 'Ej: lo hago justo tras el café · o: el móvil se queda en otra habitación' },
  { key: 'craving', emoji: '🔥', label: 'Anhelo — hazlo atractivo (o ve los costes)', ph: 'Ej: solo veo mi serie favorita mientras camino' },
  { key: 'response', emoji: '⚡', label: 'Respuesta — baja la fricción (o súbela al mal hábito)', ph: 'Ej: preparo ropa y material la noche anterior' },
  { key: 'reward', emoji: '🎁', label: 'Recompensa — satisfactoria o con rendición de cuentas', ph: 'Ej: 5 hechos = 1 capítulo extra · o: aviso a un amigo si fallo' },
];

// Opciones razonables de minutos para una fase (1..45 min).
const PHASE_MINUTE_OPTIONS = [1, 2, 3, 5, 8, 10, 12, 15, 20, 25, 30, 40];

/** Editor inline de la curva de niveles de un hábito (fases editables).
 *  Sincroniza cada cambio con el draft de la ficha via onPatch (sin botones
 *  internos). La ficha gestiona el "dirty" y los botones Guardar/Archivar. */
function PhasesEditor({
  behavior,
  currentLevel,
  ladder,
  onPatch,
}: {
  behavior: Behavior;
  currentLevel: number;
  ladder: BehaviorLevelDef[];
  onPatch: (customLevels: BehaviorLevelDef[]) => void;
}) {
  // Draft interno: mantiene el typing en inputs sin saltos de cursor al
  // re-renderizar la ficha. Se sincroniza con `behavior.customLevels` solo
  // al montar (useState lazy init).
  const [draft, setDraft] = useState<BehaviorLevelDef[]>(() =>
    behavior.customLevels && behavior.customLevels.length > 0 ? behavior.customLevels : ladder,
  );

  const isCustomized =
    behavior.customLevels !== undefined && behavior.customLevels.length > 0;

  function commit(next: BehaviorLevelDef[]) {
    if (next.length === 0) return; // mínimo 1 fase
    setDraft(next);
    onPatch(next);
  }

  function updateField(idx: number, patch: Partial<BehaviorLevelDef>) {
    commit(draft.map((lv, i) => (i === idx ? { ...lv, ...patch } : lv)));
  }
  function remove(idx: number) {
    if (draft.length <= 1) return;
    commit(draft.filter((_, i) => i !== idx).map((lv, i) => ({ ...lv, level: i + 1 })));
  }
  function add() {
    const last = draft[draft.length - 1];
    const nextMinutes = Math.min(45, (last?.minutes ?? 5) + 5);
    const nextLevel = (last?.level ?? draft.length) + 1;
    commit([
      ...draft,
      { level: nextLevel, minutes: nextMinutes, label: `Nv ${nextLevel}: …` },
    ]);
  }
  function resetToCatalog() {
    commit(ladder);
  }

  return (
    <div className="mt-2 space-y-1.5">
      {!isCustomized && (
        <p className="text-[10px] text-cyan-300/80 leading-relaxed mb-1">
          ✏️ Edita para personalizar. Por defecto usas la curva del coach.
        </p>
      )}
      {draft.map((lv, idx) => {
        const passed = lv.level < currentLevel;
        const current = lv.level === currentLevel;
        return (
          <div
            key={idx}
            className={`flex items-start gap-2 px-3 py-2 rounded-xl ${
              current
                ? 'bg-cyan-500/15 ring-1 ring-cyan-400/60'
                : passed
                  ? 'bg-green-500/5 opacity-90'
                  : 'bg-white/5'
            }`}
          >
            <span className="text-[11px] mt-2 font-bold w-4 text-center shrink-0">
              {passed ? '✓' : current ? '●' : '·'}
            </span>
            <span className="text-[10px] mt-2 font-bold w-9 text-rpg-text-secondary shrink-0">Nv {lv.level}</span>
            <select
              value={lv.minutes}
              onChange={(e) => updateField(idx, { minutes: Number(e.target.value) })}
              className="bg-black/40 border border-white/10 rounded-lg px-2 py-1 text-[11px] font-bold text-cyan-200 outline-none shrink-0"
              aria-label={`Minutos fase ${lv.level}`}
            >
              {PHASE_MINUTE_OPTIONS.map((m) => (
                <option key={m} value={m}>
                  {m} min
                </option>
              ))}
              {!PHASE_MINUTE_OPTIONS.includes(lv.minutes) && (
                <option value={lv.minutes}>{lv.minutes} min</option>
              )}
            </select>
            <input
              type="text"
              value={lv.label ?? ''}
              onChange={(e) => updateField(idx, { label: e.target.value })}
              placeholder={`Qué hacer en Nv ${lv.level}…`}
              className="flex-1 min-w-0 bg-black/40 border border-white/10 rounded-lg px-2 py-1 text-xs outline-none focus:border-cyan-400/50"
            />
            <button
              onClick={() => remove(idx)}
              disabled={draft.length <= 1}
              aria-label={`Eliminar fase ${lv.level}`}
              className="p-1.5 text-red-400/80 hover:text-red-300 disabled:opacity-30 disabled:cursor-not-allowed shrink-0"
            >
              🗑️
            </button>
          </div>
        );
      })}
      <div className="flex gap-2 mt-2">
        <button
          onClick={add}
          className="flex-1 py-2 rounded-xl text-[11px] font-semibold bg-cyan-500/15 text-cyan-300"
        >
          ＋ Añadir fase
        </button>
        {isCustomized && (
          <button
            onClick={resetToCatalog}
            className="py-2 px-3 rounded-xl text-[11px] font-semibold bg-white/5 text-rpg-text-secondary"
            title="Volver a la curva del coach (se aplicará al Guardar)"
          >
            ↺ curva del coach
          </button>
        )}
      </div>
    </div>
  );
}

interface GoalDetailProps {
  goal: Goal;
  behaviors: Behavior[];
  logs: BehaviorLogEntry[];
  counters: CoachCounters;
  today: string;
  /** Estado completo del coach (necesario para que la IA tenga contexto). */
  state: CoachState;
  /** Para notificar al usuario tras aplicar la propuesta. */
  onNotice?: (text: string) => void;
  onClose: () => void;
  /** Aplica todos los cambios del draft al estado global de una vez y rebuilda
   *  el plan. La ficha ya cerró el overlay al llamar a este callback. */
  onCommit: (behaviors: Behavior[]) => void;
  /** Actualiza solo el campo `detail` del goal (no toca behaviors ni rebuilda). */
  onUpdateDetail: (goalId: string, detail: string) => void;
  /** Actualiza título y descripción del goal (lo que ve el LLM al reformular). */
  onUpdateGoal: (goalId: string, patch: { title?: string; raw?: string; outcome?: string }) => void;
  /** Regenera los behaviors de un objetivo huérfano usando su goal.raw. */
  onRebuildGoal: (goalId: string) => void;
  onIntroduce: (goalId: string) => void;
  onDelete: (goalId: string) => void;
  canIntroduce: boolean;
}

/** Progreso dentro del nivel actual: éxitos (full o minimal) en la ventana. */
function levelProgress(b: Behavior, logs: BehaviorLogEntry[], today: string) {
  const def = levelDef(b)!;
  const win = def.window ?? 7;
  const from = addDays(today, -(win - 1));
  const exitos = logs.filter(
    (l) =>
      l.behaviorId === b.id &&
      l.date >= from &&
      l.date <= today &&
      (l.kind === 'full' || l.kind === 'minimal'),
  );
  return { done: exitos.length, need: def.need ?? 5, window: win };
}

// Helpers para que la ficha pueda operar sobre un draft local sin propagar
// cada edición al estado global. cloneBehavior hace una copia defensiva
// (clona customLevels y arrays relevantes). behaviorsEqual compara profundo.
function cloneBehavior(b: Behavior): Behavior {
  return {
    ...b,
    customLevels: b.customLevels ? b.customLevels.map((lv) => ({ ...lv })) : undefined,
    preferredSlots: [...b.preferredSlots],
  };
}
function behaviorsEqual(a: Behavior[], b: Behavior[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x.id !== y.id) return false;
    if (x.name !== y.name || x.description !== y.description || x.outcome !== y.outcome || x.area !== y.area || x.detail !== y.detail) return false;
    if (x.status !== y.status || x.durationDays !== y.durationDays) return false;
    if (JSON.stringify(x.pipeline ?? []) !== JSON.stringify(y.pipeline ?? [])) return false;
    if (x.startMinute !== y.startMinute) return false;
    if (JSON.stringify(x.preferredSlots) !== JSON.stringify(y.preferredSlots)) return false;
    if (JSON.stringify(x.schedule ?? null) !== JSON.stringify(y.schedule ?? null)) return false;
    if (JSON.stringify(x.strategies ?? null) !== JSON.stringify(y.strategies ?? null)) return false;
    if (JSON.stringify(x.customLevels ?? null) !== JSON.stringify(y.customLevels ?? null)) return false;
  }
  return true;
}

/** Aplica el draft completo del GoalDetailOverlay al estado global y rebuilda
 *  el plan de hoy. Una sola llamada = una sola replanificación.
 *  IMPORTANTE: el draft solo trae los behaviors DEL goal abierto. El resto de
 *  goals y sus behaviors se MERGEAN (no se reemplazan), si no se perderían. */
function commitGoalDetail(state: CoachState, draftBehaviors: Behavior[], today: string): CoachState {
  const draftById = new Map(draftBehaviors.map((b) => [b.id, cloneBehavior(b)]));
  const merged = state.behaviors.map((b) => draftById.get(b.id) ?? b);
  let s: CoachState = { ...state, behaviors: merged };
  const ck = s.checkins.find((c) => c.date === today);
  if (ck) s = rebuildPlan(s, ck);
  return s;
}

function GoalDetailOverlay({
  goal,
  behaviors,
  logs,
  counters,
  today,
  onClose,
  onCommit,
  onUpdateDetail,
  onUpdateGoal,
  onRebuildGoal,
  onIntroduce,
  onDelete,
  canIntroduce,
  state: currentState,
  onNotice,
}: GoalDetailProps) {
  // ----- Draft: copia local de los behaviors al abrir la ficha -----
  // Todo lo que el usuario edite (fases, hora, agenda, estrategias) modifica
  // este draft. Solo al pulsar Guardar se aplica al estado global.
  const [draft, setDraft] = useState<Behavior[]>(() => behaviors.map(cloneBehavior));
  // Detalle para el agente IA (copia local; se guarda al pulsar "Guardar contexto"
  // o al aplicar la propuesta de la IA).
  const [draftDetail, setDraftDetail] = useState<string>(goal.detail ?? '');
  // Edición inline del título y la descripción del objetivo. Mientras
  // `editingGoal` es false, se muestra la cabecera normal; cuando es true,
  // se muestra un mini-form con dos inputs.
  const [editingGoal, setEditingGoal] = useState(false);
  const [draftGoalTitle, setDraftGoalTitle] = useState(goal.title);
  const [draftGoalRaw, setDraftGoalRaw] = useState(goal.raw);
  const [draftOutcome, setDraftOutcome] = useState(behaviors[0]?.outcome ?? '');
  // Propuesta de fases devuelta por la IA. Mientras es null, no se muestra el preview.
  const [aiProposal, setAiProposal] = useState<GoalProposal | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [strategyOpenId, setStrategyOpenId] = useState<string | null>(null);

  const pipelineTemplates = goal.pipeline
    .map((id) => CATALOG.find((t) => t.id === id))
    .filter((t): t is NonNullable<typeof t> => Boolean(t));

  // ¿Hay cambios sin guardar?
  const isDirty = useMemo(() => !behaviorsEqual(draft, behaviors), [draft, behaviors]);

  function patchBehavior(id: string, patch: Partial<Behavior>) {
    setDraft((d) => d.map((b) => (b.id === id ? { ...b, ...patch } : b)));
  }
  function patchStrategies(id: string, strategies: HabitStrategies) {
    setDraft((d) => d.map((b) => (b.id === id ? { ...b, strategies } : b)));
  }
  function patchLevels(id: string, customLevels: BehaviorLevelDef[]) {
    setDraft((d) => d.map((b) => (b.id === id ? { ...b, customLevels } : b)));
  }
  function patchTime(
    id: string,
    patch: { slot?: DaySlot; startMinute?: number; schedule?: BehaviorSchedule | undefined },
  ) {
    setDraft((d) =>
      d.map((b) =>
        b.id === id
          ? {
              ...b,
              preferredSlots: patch.slot
                ? [patch.slot, ...b.preferredSlots.filter((x) => x !== patch.slot)]
                : b.preferredSlots,
              startMinute:
                patch.slot !== undefined
                  ? undefined
                  : patch.startMinute !== undefined
                    ? Math.round(patch.startMinute)
                    : b.startMinute,
              schedule: 'schedule' in patch ? patch.schedule : b.schedule,
            }
          : b,
      ),
    );
  }

  function save() {
    // Aplicamos todo el draft de una vez al estado global y rebuildamos plan.
    onCommit(draft.map(cloneBehavior));
    onClose();
  }
  function archive() {
    // Cerramos descartando el draft.
    onClose();
  }
  function handleClose() {
    if (isDirty && !confirm('Tienes cambios sin guardar en este hábito. ¿Salir sin guardar?')) return;
    onClose();
  }

  function saveDetail() {
    if (draftDetail === (goal.detail ?? '')) return;
    onUpdateDetail(goal.id, draftDetail);
    setDraft((items) => items.map((b) => b.id === goal.id ? { ...b, detail: draftDetail } : b));
  }

  function saveGoalText() {
    const title = draftGoalTitle.trim();
    const raw = draftGoalRaw.trim();
    if (!title || !raw) return;
    const outcome = draftOutcome.trim();
    if (title === goal.title && raw === goal.raw && outcome === (behaviors[0]?.outcome ?? '')) {
      setEditingGoal(false);
      return;
    }
    onUpdateGoal(goal.id, { title, raw, outcome });
    setDraft((items) => items.map((b) => b.id === goal.id ? { ...b, name: title, description: raw, outcome } : b));
    setEditingGoal(false);
  }

  async function askAi() {
    if (aiLoading) return;
    setAiLoading(true);
    setAiProposal(null);
    try {
      const proposal = await proposeGoalPhases(goal, draftDetail, currentState, getAIConfig());
      setAiProposal(proposal);
    } finally {
      setAiLoading(false);
    }
  }

  /** Aplica la propuesta al draft de behaviors: reescribe las fases
   *  (`customLevels`) de los behaviors ya activos del objetivo según lo
   *  que devolvió la IA. Si una fase lista `behaviors: ['X','Y']`, esos son
   *  los únicos behaviors a los que aplica; si lista vacío, aplica a todos. */
  function applyProposal(p: Extract<GoalProposal, { ok: true }>) {
    if (draft.length === 0) {
      onNotice?.('No hay hábitos activos en este objetivo para aplicar fases.');
      setAiProposal(null);
      return;
    }
    // Construye el array de fases en formato customLevels para cada behavior.
    // Reglas:
    //  - fase.behaviors vacío → aplica a TODOS los behaviors activos.
    //  - fase.behaviors tiene nombres → match por nombre (case-insensitive,
    //    trim). Si el LLM nombra un behavior que no existe, lo ignoramos
    //    silenciosamente (no creamos nuevos).
    const targetsByPhase: string[][] = p.phases.map((phase) => {
      if (phase.behaviors.length === 0) return draft.map((b) => b.id);
      const wanted = phase.behaviors.map((s) => s.toLowerCase());
      return draft
        .filter((b) => wanted.includes(b.name.toLowerCase()))
        .map((b) => b.id);
    });
    const targetIds = new Set(targetsByPhase.flat());
    const newDraft = draft.map((b) => {
      if (!targetIds.has(b.id)) return b;
      const lvls = p.phases.map((phase, idx) => {
        const applies = targetsByPhase[idx].includes(b.id);
        if (!applies) return null;
        return {
          level: idx + 1,
          minutes: phase.minutes,
          minimal: phase.minimal ?? Math.max(1, Math.ceil(phase.minutes / 2)),
          // need = cuántos éxitos dentro de esta fase antes de subir de nivel.
          // Como cada fase dura durationDays días, el "need" es
          // cuántos de esos días hay que cumplir para consolidar.
          // Usamos durationDays directamente (asume 1 sesión/día) y la window
          // como la misma duración para que el motor mida dentro de la fase.
          need: phase.durationDays,
          window: phase.durationDays,
          label: phase.label,
        };
      }).filter((l): l is NonNullable<typeof l> => l !== null);
      if (lvls.length === 0) return b;
      return { ...b, customLevels: lvls };
    });
    setDraft(newDraft);
    const touched = targetIds.size;
    setAiProposal(null);
    onNotice?.(`Propuesta aplicada a ${touched} hábito(s) del objetivo: ${p.phases.length} fase(s). Pulsa "Guardar cambios" abajo.`);
  }

  function discardProposal() {
    setAiProposal(null);
  }

  return (
    <>
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      onClick={onClose}
      className="fixed inset-0 z-[112] bg-black/85 flex items-end sm:items-center justify-center"
    >
      <motion.div
        initial={{ y: 40, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        onClick={(e) => e.stopPropagation()}
        className="rpg-card w-full max-w-lg max-h-[90vh] flex flex-col"
      >
        {/* Cabecera del objetivo */}
        <div className="p-5 pb-3 border-b border-white/10">
          <div className="flex items-start justify-between gap-3">
            {editingGoal ? (
              <div className="flex-1 space-y-2">
                <p className="text-[10px] uppercase tracking-widest text-cyan-400 font-bold">Editar hábito</p>
                <input
                  type="text"
                  value={draftGoalTitle}
                  onChange={(e) => setDraftGoalTitle(e.target.value)}
                  placeholder="Nombre del hábito"
                  className="w-full bg-black/40 border border-white/10 rounded-xl px-3 py-2 text-sm font-medium"
                />
                <input
                  type="text"
                  value={draftOutcome}
                  onChange={(e) => setDraftOutcome(e.target.value)}
                  placeholder="Resultado que persigues (opcional)"
                  className="w-full bg-black/40 border border-white/10 rounded-xl px-3 py-2 text-sm"
                />
                <textarea
                  value={draftGoalRaw}
                  onChange={(e) => setDraftGoalRaw(e.target.value)}
                  placeholder="Describe qué significa este hábito y qué quieres conseguir."
                  rows={3}
                  className="w-full bg-black/40 border border-white/10 rounded-xl px-3 py-2 text-xs placeholder:text-rpg-text-secondary resize-none"
                />
                <div className="flex gap-2">
                  <button
                    onClick={() => {
                      setDraftGoalTitle(goal.title);
                      setDraftGoalRaw(goal.raw);
                      setDraftOutcome(behaviors[0]?.outcome ?? '');
                      setEditingGoal(false);
                    }}
                    className="flex-1 py-2 rounded-lg bg-white/10 text-xs font-bold"
                  >
                    Cancelar
                  </button>
                  <button
                    onClick={saveGoalText}
                    disabled={!draftGoalTitle.trim() || !draftGoalRaw.trim()}
                    className="flex-1 py-2 rounded-lg bg-cyan-500/20 text-cyan-300 text-xs font-bold disabled:opacity-40"
                  >
                    Guardar hábito
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2">
                  <p className="text-[10px] uppercase tracking-widest text-cyan-400 font-bold">Hábito</p>
                  <button
                    onClick={() => setEditingGoal(true)}
                    className="text-[10px] text-rpg-text-secondary hover:text-cyan-300"
                    title="Editar título y descripción del objetivo"
                  >
                    ✏️ Editar
                  </button>
                </div>
                <h2 className="font-heading font-bold text-2xl leading-tight mt-0.5">{goal.title}</h2>
                {behaviors[0]?.outcome && <p className="text-xs text-cyan-200/80 mt-1">Resultado: {behaviors[0].outcome}</p>}
                <p className="text-xs text-rpg-text-secondary mt-1 italic">“{goal.raw}”</p>
              </div>
            )}
            <button onClick={handleClose} className="p-2 text-rpg-text-secondary shrink-0">
              <X size={20} />
            </button>
          </div>
        </div>

        {/* Cuerpo scrollable */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {/* Detalle para el agente IA + botón de reformular */}
          <div className="rpg-card p-4 space-y-2">
            <div className="flex items-center gap-2">
              <span className="text-base">🤖</span>
              <h4 className="font-heading font-bold text-sm">Contexto para el coach IA</h4>
            </div>
            <p className="text-[11px] text-rpg-text-secondary">
              Restricciones, horarios, lesiones, preferencias… el agente los usa al reformular las fases.
            </p>
            <textarea
              value={draftDetail}
              onChange={(e) => setDraftDetail(e.target.value)}
              placeholder="Ej. tengo la rodilla mala, no puedo correr. Trabajo L-V de 9 a 18."
              rows={3}
              className="w-full bg-black/40 border border-white/10 rounded-xl px-3 py-2 text-sm placeholder:text-rpg-text-secondary resize-none"
            />
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <button
                onClick={saveDetail}
                disabled={draftDetail === (goal.detail ?? '')}
                className="px-3 py-1.5 rounded-lg bg-white/10 text-xs font-bold disabled:opacity-40 disabled:cursor-not-allowed"
              >
                Guardar contexto
              </button>
              <button
                onClick={askAi}
                disabled={aiLoading}
                className="px-3 py-1.5 rounded-lg bg-cyan-500/20 text-cyan-300 text-xs font-bold disabled:opacity-40"
              >
                {aiLoading ? '⏳ Pensando…' : '✨ Reformular fases con IA'}
              </button>
            </div>
          </div>

          {behaviors.length === 0 && (
            <div className="text-center py-6 space-y-3">
              <p className="text-sm text-rpg-text-secondary">
                Este objetivo aún no tiene hábitos activos.
              </p>
              {/* Recuperación: el objetivo quedó huérfano (sin behaviors) tras
                  un bug antiguo. Ofrecemos regenerarlos a partir del texto
                  original del objetivo (goal.raw) usando el mismo goalId. */}
              {goal.raw && (
                <button
                  onClick={() => onRebuildGoal(goal.id)}
                  className="px-4 py-2.5 bg-cyan-500/20 text-cyan-300 rounded-xl text-sm font-bold"
                  title="Vuelve a generar los hábitos de este objetivo a partir del texto original"
                >
                  🔧 Regenerar hábitos de este objetivo
                </button>
              )}
            </div>
          )}

          {behaviors.map((origB) => {
            const b = draft.find((x) => x.id === origB.id) ?? origB;
            const def = levelDef(b)!;
            const nextDef = resolveLevels(b)[b.currentLevel]; // índice 0-based → nivel+1
            const ladder = resolveLevels(b);
            const a7 = Math.round(adherence(logs, b, today, 7).rate * 100);
            const a30 = Math.round(adherence(logs, b, today, 30).rate * 100);
            const streak = streakDays(logs, b, today);
            const { done, need, window: win } = levelProgress(b, logs, today);
            const isBinary = (b.kind ?? 'volume') === 'binary';
            const ritual = b.startRitual ?? [];
            const stratVals = b.strategies ?? {};
            const stratTip = STRATEGY_TIPS[b.templateId];
            const untouchedTip =
              !!stratTip &&
              Object.values(stratVals).filter(Boolean).length === 1 &&
              stratVals[stratTip.key] === stratTip.text;
            const consolidated = counters.consolidated.includes(b.id);
            const pct = Math.min(100, Math.round((done / need) * 100));

            return (
              <div key={b.id} className="rpg-card p-4">
                <div className="flex items-center gap-3">
                  <span className="text-3xl">{b.icon}</span>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <h4 className="font-heading font-bold text-lg">{b.name}</h4>
                      {isBinary ? (
                        <span className="text-[9px] bg-cyan-500/20 text-cyan-300 px-2 py-0.5 rounded-full font-bold uppercase">✓ Sí/No</span>
                      ) : (
                        <span className="text-[9px] bg-white/5 text-rpg-text-secondary px-2 py-0.5 rounded-full font-bold uppercase">📈 Volumen</span>
                      )}
                      {consolidated && (
                        <span className="text-[9px] bg-green-500/20 text-green-300 px-2 py-0.5 rounded-full font-bold uppercase">
                          🌱 consolidado
                        </span>
                      )}
                    </div>
                    {isBinary ? (
                      <p className="text-xs text-rpg-text-secondary">
                        Se completa o no · sin medir volumen.
                      </p>
                    ) : (
                      <p className="text-xs text-rpg-text-secondary">
                        Nivel {b.currentLevel} · objetivo {def.label ?? `${def.minutes} min`} · mín. {def.minimal} min
                      </p>
                    )}
                  </div>
                </div>

                {/* Ciclo de vida y duración: ajustes propios del hábito */}
                <div className="mt-3 pt-3 border-t border-white/5 space-y-2">
                  <p className="text-[10px] uppercase tracking-wider text-rpg-text-secondary">Estado y duración</p>
                  <div className="flex flex-wrap gap-1.5">
                    {([
                      ['active', '▶ Activo'],
                      ['paused', '⏸ Pausado'],
                      ['completed', '✓ Completado'],
                    ] as const).map(([status, label]) => (
                      <button
                        key={status}
                        onClick={() => patchBehavior(b.id, { status })}
                        className={`text-[10px] px-2.5 py-1.5 rounded-lg ${(b.status ?? 'active') === status ? 'bg-cyan-500/25 text-cyan-200 font-bold ring-1 ring-cyan-400/60' : 'bg-white/5 text-rpg-text-secondary'}`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <label className="flex items-center justify-between gap-3 text-xs text-rpg-text-secondary">
                    Duración prevista
                    <span className="flex items-center gap-2">
                      <input
                        type="number"
                        min="1"
                        max="3650"
                        value={b.durationDays ?? ''}
                        onChange={(e) => {
                          const value = e.target.value === '' ? undefined : Math.max(1, Math.min(3650, Math.round(Number(e.target.value))));
                          patchBehavior(b.id, { durationDays: value });
                        }}
                        placeholder="Sin límite"
                        className="w-24 bg-black/40 border border-white/10 rounded-lg px-2 py-1 text-right text-cyan-200"
                      />
                      <span>días</span>
                    </span>
                  </label>
                  <p className="text-[9px] text-rpg-text-secondary">Déjalo vacío si es un hábito continuo. La duración es una referencia del ciclo, no una fecha de caducidad automática.</p>
                </div>

                {/* Progreso hacia el siguiente nivel */}
                {!consolidated ? (
                  <div className="mt-3">
                    <div className="flex justify-between text-[10px] text-rpg-text-secondary mb-1">
                      <span>
                        {isBinary
                          ? `Estabilidad: ${done}/${need} hechos en los últimos ${win} días`
                          : `Para subir a nivel ${b.currentLevel + 1}${nextDef ? ` (${nextDef.minutes} min)` : ''}: ${done}/${need} días completos`}
                      </span>
                      <span>{pct}%</span>
                    </div>
                    <div className="w-full h-2 bg-black/40 rounded-full overflow-hidden">
                      <div className="h-full rpg-gradient" style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                ) : (
                  <p className="mt-2 text-[11px] text-green-300/80">
                    Base consolidada: puedes subir de dificultad o introducir el siguiente hábito.
                  </p>
                )}

                {/* Métricas */}
                <div className="mt-3 flex gap-4 text-center">
                  <div>
                    <p className="text-sm font-bold text-orange-400">
                      {b.schedule?.type === 'weekly' ? `🔥${weeklyStreakWeeks(logs, b, today)}` : `🔥${streak}`}
                    </p>
                    <p className="text-[9px] text-rpg-text-secondary uppercase">
                      {b.schedule?.type === 'weekly' ? 'semanas' : 'racha'}
                    </p>
                  </div>
                  <div>
                    <p className="text-sm font-bold text-cyan-400">{a7}%</p>
                    <p className="text-[9px] text-rpg-text-secondary uppercase">adherencia 7d</p>
                  </div>
                  <div>
                    <p className="text-sm font-bold text-cyan-400">{a30}%</p>
                    <p className="text-[9px] text-rpg-text-secondary uppercase">30d</p>
                  </div>
                  <div>
                    <p className="text-sm font-bold text-amber-400">⭐{counters.resilienceWins}</p>
                    <p className="text-[9px] text-rpg-text-secondary uppercase">resiliencia</p>
                  </div>
                </div>

                {/* Fases: solo para hábitos de volumen. Lista vertical con minutos + qué hacer. */}
                {isBinary ? (
                  <p className="mt-4 mb-1.5 text-[10px] uppercase tracking-wider text-rpg-text-secondary">
                    Sin fases: cada día cuenta igual (hecho o no hecho).
                  </p>
                ) : (
                  <>
                    <p className="mt-4 mb-1.5 text-[10px] uppercase tracking-wider text-rpg-text-secondary">
                      Fases ({ladder.length}) — qué hacer en cada nivel
                    </p>
                    <PhasesEditor
                      behavior={b}
                      currentLevel={b.currentLevel}
                      ladder={ladder}
                      onPatch={(next) => patchLevels(b.id, next)}
                    />
                  </>
                )}

                {/* Micro-paso activo (sincronizado con AHORA/Después) */}
                {!isBinary && ritual.length > 0 && (() => {
                  const activeIdx = ((b.currentLevel - 1) % ritual.length + ritual.length) % ritual.length;
                  const activeStep = ritual[activeIdx];
                  return (
                    <div className="mt-3">
                      <p className="text-[10px] uppercase tracking-wider text-rpg-text-secondary mb-1.5">🧊 Micro-paso de arranque (nivel {b.currentLevel} → paso {activeIdx + 1}/{ritual.length})</p>
                      <div className="flex flex-wrap gap-1.5">
                        {ritual.map((s, i) => {
                          const active = i === activeIdx;
                          return (
                            <span
                              key={i}
                              className={`text-[10px] px-2 py-1 rounded-lg ${
                                active
                                  ? 'bg-cyan-500/30 ring-1 ring-cyan-400 text-cyan-100 font-bold'
                                  : 'bg-white/5 text-rpg-text-secondary opacity-60'
                              }`}
                            >
                              {i + 1}) {s}
                            </span>
                          );
                        })}
                      </div>
                      <p className="mt-1 text-[9px] text-rpg-text-secondary">
                        El plan de hoy muestra exactamente este paso. Al subir de nivel, el micro-paso cambia.
                      </p>
                    </div>
                  );
                })()}

                {/* Agenda: en qué días aplica */}
                <div className="mt-3 pt-3 border-t border-white/5">
                  <p className="text-[10px] uppercase tracking-wider text-rpg-text-secondary mb-1.5">📅 Agenda</p>
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      onClick={() => patchTime(b.id, { schedule: undefined })}
                      className={`text-[10px] px-2 py-1 rounded-lg ${!b.schedule ? 'bg-cyan-500/25 text-cyan-200 font-bold ring-1 ring-cyan-400/60' : 'bg-white/5 text-rpg-text-secondary'}`}
                    >
                      Todos los días
                    </button>
                    <button
                      onClick={() => patchTime(b.id, { schedule: { type: 'days', days: b.schedule?.type === 'days' ? (b.schedule.days ?? []) : [1, 3, 5] } })}
                      className={`text-[10px] px-2 py-1 rounded-lg ${b.schedule?.type === 'days' ? 'bg-cyan-500/25 text-cyan-200 font-bold ring-1 ring-cyan-400/60' : 'bg-white/5 text-rpg-text-secondary'}`}
                    >
                      Días concretos
                    </button>
                    <button
                      onClick={() => patchTime(b.id, { schedule: { type: 'weekly', timesPerWeek: b.schedule?.type === 'weekly' ? (b.schedule.timesPerWeek ?? 3) : 3 } })}
                      className={`text-[10px] px-2 py-1 rounded-lg ${b.schedule?.type === 'weekly' ? 'bg-cyan-500/25 text-cyan-200 font-bold ring-1 ring-cyan-400/60' : 'bg-white/5 text-rpg-text-secondary'}`}
                    >
                      N veces / semana
                    </button>
                  </div>
                  {b.schedule?.type === 'days' && (
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {['D', 'L', 'M', 'X', 'J', 'V', 'S'].map((code, wd) => {
                        const on = (b.schedule?.days ?? []).includes(wd);
                        return (
                          <button
                            key={wd}
                            onClick={() => {
                              const cur = b.schedule?.days ?? [];
                              const next = on ? cur.filter((x) => x !== wd) : [...cur, wd];
                              patchTime(b.id, { schedule: { type: 'days', days: next } });
                            }}
                            className={`w-9 h-9 rounded-lg text-xs font-bold ${on ? 'bg-cyan-500/30 ring-1 ring-cyan-400 text-cyan-200' : 'bg-white/5 text-rpg-text-secondary'}`}
                          >
                            {code}
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {b.schedule?.type === 'weekly' && (
                    <div className="mt-1.5 flex gap-1 flex-wrap">
                      {[1, 2, 3, 4, 5, 6].map((n) => (
                        <button
                          key={n}
                          onClick={() => patchTime(b.id, { schedule: { type: 'weekly', timesPerWeek: n } })}
                          className={`w-9 h-9 rounded-lg text-xs font-bold ${(b.schedule?.timesPerWeek ?? 3) === n ? 'bg-cyan-500/30 ring-1 ring-cyan-400 text-cyan-200' : 'bg-white/5 text-rpg-text-secondary'}`}
                        >
                          {n}×
                        </button>
                      ))}
                    </div>
                  )}
                  <p className="mt-1 text-[9px] text-rpg-text-secondary">
                    Las métricas solo cuentan los días programados (un sábado de un hábito L–V no penaliza).
                  </p>
                </div>

                {/* Horario: franja + hora exacta */}
                <div className="mt-3 pt-3 border-t border-white/5">
                  <div className="flex items-center justify-between flex-wrap gap-2">
                    <span className="text-[10px] uppercase tracking-wider text-rpg-text-secondary">🕐 Horario</span>
                    <label className="flex items-center gap-1.5 text-[11px] text-rpg-text-secondary">
                      a las
                      <input
                        type="time"
                        value={toHHMM(b.startMinute ?? SLOT_DEFAULT_MIN[b.preferredSlots[0] ?? 'morning'])}
                        onChange={(e) => {
                          const v = e.target.value;
                          if (!v) return;
                          const [hh, mm] = v.split(':').map(Number);
                          if (Number.isFinite(hh) && Number.isFinite(mm)) {
                            patchTime(b.id, { startMinute: hh * 60 + mm });
                          }
                        }}
                        className="bg-black/40 border border-white/10 rounded-lg px-2 py-1 text-cyan-200 outline-none text-sm"
                      />
                    </label>
                  </div>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {(['morning', 'midday', 'afternoon', 'night'] as DaySlot[]).map((sl) => {
                      const active = b.preferredSlots[0] === sl && b.startMinute === undefined;
                      return (
                        <button
                          key={sl}
                          onClick={() => patchTime(b.id, { slot: sl })}
                          className={`text-[10px] px-2 py-1 rounded-lg ${
                            active
                              ? 'bg-cyan-500/25 text-cyan-200 font-bold ring-1 ring-cyan-400/60'
                              : 'bg-white/5 text-rpg-text-secondary'
                          }`}
                        >
                          {SLOT_LABEL[sl]} {toHHMM(SLOT_DEFAULT_MIN[sl])}
                        </button>
                      );
                    })}
                    {b.startMinute !== undefined && (
                      <span className="text-[10px] px-2 py-1 rounded-lg bg-white/5 text-rpg-text-secondary">
                        hora personalizada
                      </span>
                    )}
                  </div>
                  <p className="mt-1 text-[9px] text-rpg-text-secondary">
                    Cambios de horario se aplican hoy mismo (y de ahora en adelante).
                  </p>
                </div>

                {/* Estrategias del hábito (Atomic Habits, opcional y colapsado) */}
                <div className="mt-3 pt-3 border-t border-white/5">
                  <button
                    onClick={() => setStrategyOpenId(strategyOpenId === b.id ? null : b.id)}
                    className="w-full flex items-center justify-between text-left"
                  >
                    <span className="text-[10px] uppercase tracking-wider text-rpg-text-secondary">
                      🌀 Estrategias del hábito
                      {untouchedTip ? (
                        <span className="ml-1.5 text-cyan-300">· recomendada por el coach</span>
                      ) : Object.values(stratVals).some(Boolean) ? (
                        <span className="ml-1.5 text-green-400">· configurada</span>
                      ) : null}
                    </span>
                    <span className="text-cyan-300 text-sm">{strategyOpenId === b.id ? '−' : '+'}</span>
                  </button>
                  {strategyOpenId === b.id && (
                    <div className="mt-2 space-y-2">
                      {untouchedTip && (
                        <p className="text-[9px] text-cyan-200/70 leading-relaxed">
                          💡 El coach la sugirió automáticamente. Edítala si quieres o déjala así.
                        </p>
                      )}
                      {STRATEGY_META.map((f) => (
                        <div key={f.key}>
                          <label className="block text-[9px] uppercase tracking-wider text-rpg-text-secondary mb-0.5">
                            {f.emoji} {f.label}
                          </label>
                          <input
                            type="text"
                            value={(b.strategies ?? {})[f.key] ?? ''}
                            onChange={(e) =>
                              patchStrategies(b.id, {
                                ...(b.strategies ?? {}),
                                [f.key]: e.target.value,
                              })
                            }
                            placeholder={f.ph}
                            className="w-full bg-black/40 border border-white/10 rounded-lg px-2.5 py-1.5 text-xs placeholder:text-rpg-text-secondary outline-none focus:border-cyan-400/50"
                          />
                        </div>
                      ))}
                      <p className="text-[9px] text-rpg-text-secondary leading-relaxed">
                        El coach solo sugiere la SEÑAL (hazlo obvio); el resto del bucle
                        ya lo cubrimos nosotros (anhelo con micro-pasos y mensajes; respuesta con tu plan y horarios; recompensa con XP, racha, ⭐ y 🌱).
                      </p>
                    </div>
                  )}
                </div>
              </div>
            );
          })}

          {/* Cola de próximos hábitos */}
          {pipelineTemplates.length > 0 && (
            <div className="rpg-card p-4 bg-black/20">
              <p className="text-[10px] uppercase tracking-wider text-rpg-text-secondary mb-2">
                Próximos hábitos sugeridos (en cola)
              </p>
              <div className="space-y-1.5">
                {pipelineTemplates.map((t) => (
                  <div key={t.id} className="flex items-center gap-2 text-xs opacity-80">
                    <span>{t.icon}</span>
                    <span>{t.name}</span>
                    <span className="ml-auto text-rpg-text-secondary text-[10px]">espera su turno</span>
                  </div>
                ))}
              </div>
              {canIntroduce && (
                <button
                  onClick={() => onIntroduce(goal.id)}
                  className="mt-3 w-full py-2.5 bg-cyan-500/20 text-cyan-300 rounded-xl text-sm font-bold"
                >
                  🌱 Base consolidada → añadir siguiente hábito
                </button>
              )}
              {!canIntroduce && pipelineTemplates.length > 0 && (
                <p className="mt-2 text-[10px] text-rpg-text-secondary leading-relaxed">
                  El siguiente se desbloquea cuando este hábito se consolide: no saturar es parte del método.
                </p>
              )}
            </div>
          )}

          {/* Ciclo de vida del hábito */}
          <div className="pt-1">
            {!confirmDelete ? (
              <button
                onClick={() => setConfirmDelete(true)}
                className="w-full py-2.5 rounded-xl text-sm font-semibold text-red-300/90 bg-red-500/10"
              >
                🏁 Completar hábito
              </button>
            ) : (
              <div className="bg-red-500/10 rounded-xl p-3">
                <p className="text-xs text-red-200/90 leading-relaxed mb-2">
                  ¿Marcar este hábito como completado? Dejará de aparecer en el plan activo, pero
                  conservaremos sus registros, rachas y métricas históricas.
                </p>
                <div className="flex gap-2">
                  <button
                    onClick={() => setConfirmDelete(false)}
                    className="flex-1 py-2 bg-white/5 rounded-xl text-sm text-rpg-text-secondary"
                  >
                    Cancelar
                  </button>
                  <button
                    onClick={() => onDelete(goal.id)}
                    className="flex-1 py-2 bg-red-500/20 text-red-300 rounded-xl text-sm font-bold"
                  >
                    Sí, completar
                  </button>
                </div>
              </div>
            )}
          </div>

          <p className="text-center text-[10px] text-rpg-text-secondary pb-2">
            La dificultad sube y baja sola según tu adherencia real.
          </p>
        </div>

        {/* Footer fijo: Guardar / Archivar — aplica a TODOS los cambios del
            objetivo (fases, hora, agenda, estrategias). */}
        <div className="border-t border-white/10 p-4 bg-rpg-card/95 backdrop-blur">
          {isDirty && (
            <p className="text-[10px] text-amber-300/90 mb-2 text-center">
              Tienes cambios sin guardar en este hábito. No afectarán al plan hasta que pulses Guardar.
            </p>
          )}
          <div className="flex gap-2">
            {isDirty ? (
              <>
                <button
                  onClick={archive}
                  className="flex-1 py-3 rounded-xl text-sm font-semibold bg-white/5 text-rpg-text-secondary"
                  title="Cerrar sin aplicar cambios"
                >
                  ↩ Archivar
                </button>
                <button
                  onClick={save}
                  className="flex-1 py-3 rounded-xl text-sm font-bold rpg-gradient text-white"
                  title="Aplicar todos los cambios al hábito"
                >
                  💾 Guardar cambios
                </button>
              </>
            ) : (
              <button
                onClick={onClose}
                className="w-full py-3 rounded-xl text-sm font-semibold bg-white/5 text-rpg-text-secondary"
              >
                Cerrar
              </button>
            )}
          </div>
        </div>
      </motion.div>
      </motion.div>

      {/* Preview de la propuesta de la IA */}
      <AnimatePresence>
        {aiProposal && (
          <motion.div
            key="ai-preview"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={discardProposal}
            className="fixed inset-0 z-[120] bg-black/90 flex items-center justify-center p-4"
          >
            <motion.div
              initial={{ scale: 0.95, y: 20 }}
              animate={{ scale: 1, y: 0 }}
              onClick={(e) => e.stopPropagation()}
              className="rpg-card w-full max-w-lg max-h-[85vh] flex flex-col"
            >
              <div className="p-4 border-b border-white/10 flex items-center justify-between">
                <div>
                  <p className="text-[10px] uppercase tracking-widest text-cyan-400 font-bold">Propuesta de la IA</p>
                  <h3 className="font-heading font-bold text-lg">Reformulación de fases</h3>
                </div>
                <button onClick={discardProposal} className="p-2 text-rpg-text-secondary"><X size={20} /></button>
              </div>
              <div className="flex-1 overflow-y-auto p-4 space-y-3">
                {aiProposal.ok ? (
                  <>
                    {aiProposal.rationale && (
                      <p className="text-xs text-rpg-text-secondary italic">{aiProposal.rationale}</p>
                    )}
                    {aiProposal.phases.map((phase, idx) => (
                      <div key={idx} className="rpg-card p-3 space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <h4 className="font-heading font-bold text-sm">{phase.label}</h4>
                          <span className="text-[10px] text-rpg-text-secondary shrink-0">
                            {phase.durationDays} día{phase.durationDays === 1 ? '' : 's'}
                          </span>
                        </div>
                        <div className="text-xs">
                          <span className="text-cyan-300 font-bold">{phase.minutes} min</span>
                          <span className="text-rpg-text-secondary"> · mín. {phase.minimal ?? Math.max(1, Math.ceil(phase.minutes / 2))} min</span>
                        </div>
                        <div className="text-[10px] text-rpg-text-secondary">
                          Aplica a: {phase.behaviors.length === 0
                            ? <span className="italic">todos los hábitos del objetivo</span>
                            : phase.behaviors.map((n) => `"${n}"`).join(', ')}
                        </div>
                      </div>
                    ))}
                    <p className="text-[10px] text-rpg-text-secondary">
                      Al aplicar se <strong>sobrescriben las fases</strong> (curva de niveles) de los hábitos listados. Tendrás que pulsar "Guardar cambios" para confirmar.
                    </p>
                  </>
                ) : (
                  <div className="space-y-2">
                    <p className="text-[11px] uppercase tracking-widest text-red-300 font-bold">La IA no pudo generar una propuesta</p>
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-[10px] text-rpg-text-secondary">Respuesta cruda del modelo:</p>
                      <button
                        onClick={() => {
                          try { void navigator.clipboard.writeText(aiProposal.text); } catch { /* ignore */ }
                        }}
                        className="px-2 py-1 rounded bg-white/10 text-[10px] font-bold"
                        title="Copia la respuesta cruda al portapapeles para que puedas pegarla aquí en el chat"
                      >
                        📋 Copiar
                      </button>
                    </div>
                    <pre
                      className="text-[10px] text-rpg-text-secondary whitespace-pre-wrap font-mono bg-black/40 p-2 rounded-lg max-h-48 overflow-y-auto select-text"
                      style={{ WebkitUserSelect: 'text', userSelect: 'text' }}
                    >{aiProposal.text}</pre>
                    <p className="text-[10px] text-rpg-text-secondary">
                      Pulsa "Copiar" y pégalo en el chat para que veamos qué devolvió la IA y arreglemos el parser.
                    </p>
                  </div>
                )}
              </div>
              <div className="p-4 border-t border-white/10 flex gap-2">
                {aiProposal.ok ? (
                  <>
                    <button onClick={discardProposal} className="flex-1 py-2.5 rounded-lg bg-white/10 text-sm font-bold">Cancelar</button>
                    <button onClick={() => applyProposal(aiProposal)} className="flex-1 py-2.5 rounded-lg bg-cyan-500/20 text-cyan-300 text-sm font-bold">Aplicar propuesta</button>
                  </>
                ) : (
                  <button onClick={discardProposal} className="flex-1 py-2.5 rounded-lg bg-white/10 text-sm font-bold">Cerrar</button>
                )}
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}

// ---------- Insights: lo que el coach ha aprendido de ti ----------

const INSIGHT_ICON: Record<string, string> = {
  schedule_change: '🕐',
  reason_pattern: '🔁',
  sleep_relation: '😴',
};

interface InsightsProps {
  state: CoachState;
  behaviors: Behavior[];
  today: string;
  onClose: () => void;
  onAskChat: () => void;
}

function InsightsOverlay({ state, behaviors, today, onClose, onAskChat }: InsightsProps) {
  const insights = analyzePatterns(state, { sinceDays: 28 });
  const days = new Set(state.logs.map((l) => l.date)).size;
  const reasons = reasonDistribution(state.logs, today, 30);
  const topReasons = Object.entries(reasons)
    .sort((a, b) => b[1] - a[1])
    .filter(([, n]) => n >= 2)
    .slice(0, 3);
  const consolidatedNames = state.counters.consolidated
    .map((id) => state.behaviors.find((b) => b.id === id)?.name)
    .filter(Boolean);
  // Hechos extraídos del texto del usuario en conversaciones pasadas
  // (contexto laboral, familia, horarios que rinde, obstáculos…). Ya vienen
  // deduplicados y ordenados de más reciente a más antiguo.
  const factsForInsights: ExtractedFact[] = collectAllFacts(state.conversations);
  // Cuántas conversaciones distintas han aportado al menos un hecho.
  const uniqueConversationDates = new Set(
    factsForInsights.map((f) => f.sourceDate).filter(Boolean),
  ).size;

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      onClick={onClose}
      className="fixed inset-0 z-[112] bg-black/85 flex items-end sm:items-center justify-center"
    >
      <motion.div
        initial={{ y: 40, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        onClick={(e) => e.stopPropagation()}
        className="rpg-card w-full max-w-lg max-h-[90vh] flex flex-col"
      >
        <div className="p-5 pb-3 border-b border-white/10">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-[10px] uppercase tracking-widest text-cyan-400 font-bold">🧠 Coach</p>
              <h2 className="font-heading font-bold text-2xl mt-0.5">Lo que he aprendido de ti</h2>
              <p className="text-xs text-rpg-text-secondary mt-1">
                {days > 0 ? `${days} días de historia · se actualiza con cada día de uso` : 'Aún estoy conociéndote'}
              </p>
            </div>
            <button onClick={onClose} className="p-2 text-rpg-text-secondary shrink-0">
              <X size={20} />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {days < 3 && (
            <div className="rpg-card p-4 bg-black/20 text-center">
              <div className="text-3xl mb-2">🔭</div>
              <p className="text-sm text-rpg-text-secondary leading-relaxed">
                Todavía tengo pocos datos. Los patrones aparecen a partir de ~7 días reales
                (check-in + completar hábitos). Lo que ya puedo medir está abajo.
              </p>
            </div>
          )}

          {/* Métricas generales */}
          <div className="grid grid-cols-4 gap-2 text-center">
            <div className="bg-white/5 rounded-xl py-2">
              <p className="text-base font-bold">{state.counters.totalDone}</p>
              <p className="text-[9px] text-rpg-text-secondary uppercase">hechos</p>
            </div>
            <div className="bg-white/5 rounded-xl py-2">
              <p className="text-base font-bold text-amber-400">⭐{state.counters.resilienceWins}</p>
              <p className="text-[9px] text-rpg-text-secondary uppercase">resiliencia</p>
            </div>
            <div className="bg-white/5 rounded-xl py-2">
              <p className="text-base font-bold text-green-400">{consolidatedNames.length}</p>
              <p className="text-[9px] text-rpg-text-secondary uppercase">consolidados</p>
            </div>
            <div className="bg-white/5 rounded-xl py-2">
              <p className="text-base font-bold">{state.counters.replans}</p>
              <p className="text-[9px] text-rpg-text-secondary uppercase">replanes</p>
            </div>
          </div>

          {/* Adherencia por hábito */}
          {behaviors.length > 0 && (
            <div>
              <p className="text-[10px] uppercase tracking-wider text-rpg-text-secondary mb-2">Adherencia real</p>
              <div className="space-y-2">
                {behaviors.map((b) => {
                  const a7 = Math.round(adherence(state.logs, b, today, 7).rate * 100);
                  const a30 = Math.round(adherence(state.logs, b, today, 30).rate * 100);
                  const st = streakDays(state.logs, b, today);
                  const consolidated = state.counters.consolidated.includes(b.id);
                  return (
                    <div key={b.id} className="flex items-center gap-3 bg-white/5 rounded-xl px-3 py-2">
                      <span className="text-xl">{b.icon}</span>
                      <div className="flex-1 min-w-0">
                        <p className="text-xs font-semibold truncate">
                          {b.name}
                          {consolidated && <span className="ml-1 text-[9px] text-green-300">🌱</span>}
                        </p>
                        <div className="w-full h-1.5 bg-black/30 rounded-full mt-1 overflow-hidden">
                          <div
                            className="h-full rounded-full"
                            style={{
                              width: `${Math.max(2, Math.min(100, a30))}%`,
                              background: a30 >= 60 ? 'linear-gradient(90deg,#22d3ee,#34d399)' : a30 >= 35 ? '#fbbf24' : '#f87171',
                            }}
                          />
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <p className="text-[10px] text-orange-400 font-semibold">🔥{st}</p>
                        <p className="text-[10px] text-cyan-400 font-semibold">7d {a7}%</p>
                        <p className="text-[9px] text-rpg-text-secondary">30d {a30}%</p>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Patrones detectados */}
          {insights.length > 0 && (
            <div>
              <p className="text-[10px] uppercase tracking-wider text-rpg-text-secondary mb-2">
                Patrones detectados
              </p>
              <div className="space-y-2">
                {insights.map((ins, i) => (
                  <div key={i} className="flex items-start gap-3 bg-white/5 rounded-xl px-3 py-2.5">
                    <span className="text-lg">{INSIGHT_ICON[ins.type] ?? '🔎'}</span>
                    <p className="text-xs text-rpg-text-secondary leading-relaxed">{ins.message}</p>
                  </div>
                ))}
              </div>
            </div>
          )}

          {insights.length === 0 && days >= 3 && (
            <p className="text-xs text-rpg-text-secondary leading-relaxed">
              De momento no detecto patrones claros ni obstáculos repetidos: buena señal.
              Seguiré observando horarios, motivos de "no puedo" y días de la semana.
            </p>
          )}

          {/* Obstáculos repetidos */}
          {topReasons.length > 0 && (
            <div className="rpg-card p-4 bg-black/20">
              <p className="text-[10px] uppercase tracking-wider text-rpg-text-secondary mb-2">
                Obstáculos que más se repiten
              </p>
              <div className="space-y-1.5">
                {topReasons.map(([code, n]) => (
                  <div key={code} className="flex items-center gap-2 text-xs">
                    <span>🔁</span>
                    <span className="flex-1">{REASON_LABEL[code as keyof typeof REASON_LABEL] ?? code}</span>
                    <span className="text-rpg-text-secondary">{n} veces</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {consolidatedNames.length > 0 && (
            <div className="rpg-card p-4 bg-black/20">
              <p className="text-[10px] uppercase tracking-wider text-rpg-text-secondary mb-1.5">
                Hábitos consolidados
              </p>
              <p className="text-xs leading-relaxed">
                {consolidatedNames.join(' · ')} ya aguantan solos: la dificultad puede subir o toca
                introducir el siguiente paso.
              </p>
            </div>
          )}

          {/* Lo que el coach retiene del usuario (hechos extraídos de
              conversaciones pasadas). Antes del CTA para que la persona
              vea qué contexto va a tener el coach al preguntarle. */}
          {factsForInsights.length > 0 && (
            <div className="rpg-card p-4 bg-black/20">
              <div className="flex items-baseline justify-between mb-2 gap-2">
                <p className="text-[10px] uppercase tracking-wider text-rpg-text-secondary">
                  Lo que retengo de ti
                </p>
                <p className="text-[9px] text-rpg-text-secondary">
                  de {uniqueConversationDates} conversa{uniqueConversationDates === 1 ? 'ción' : 'ciones'}
                </p>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {factsForInsights.map((f, i) => {
                  const meta = FACT_CATEGORY_META[f.category];
                  return (
                    <span
                      key={`${f.category}-${f.text}-${i}`}
                      title={`${meta.label} · visto por última vez el ${f.sourceDate || '?'}`}
                      className={`inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded-full font-semibold ${meta.color}`}
                    >
                      <span aria-hidden="true">{meta.emoji}</span>
                      <span>{f.text}</span>
                    </span>
                  );
                })}
              </div>
              <p className="mt-2 text-[10px] text-rpg-text-secondary leading-relaxed">
                Esto es lo que tengo en cuenta cuando te respondo: contexto, horarios y
                obstáculos que me has contado. Si algo ha cambiado, dímelo en el chat.
              </p>
            </div>
          )}

          <p className="text-center text-[10px] text-rpg-text-secondary pb-1">
            Observaciones con lenguaje cauto: correlación ≠ causa. Para profundizar, pregunta en el chat.
          </p>
          <button
            onClick={onAskChat}
            className="w-full py-2.5 bg-cyan-500/20 text-cyan-300 rounded-xl text-sm font-bold"
          >
            💬 Preguntarle al coach por esto
          </button>
        </div>
      </motion.div>
    </motion.div>
  );
}
