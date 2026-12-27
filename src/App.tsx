/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useMemo } from 'react';
import {
  Home,
  BarChart2,
  Award,
  User,
  Sparkles,
  Plus,
  CheckCircle2,
  Circle,
  Flame,
  Gem,
  Trophy,
  Download,
  Upload,
  RefreshCw,
  ChevronRight,
  TrendingUp,
  Clock,
  ChevronUp,
  ChevronDown,
  ShieldCheck,
  Heart,
  ChevronDown as ChevronDownIcon,
} from 'lucide-react';

const WHY_KEY = 'habitquest_why_collapsed';

const WhyPanel: React.FC = () => {
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(WHY_KEY) === '1';
    } catch {
      return false;
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem(WHY_KEY, collapsed ? '1' : '0');
    } catch {
      /* ignore */
    }
  }, [collapsed]);

  return (
    <div className="sticky top-2 z-50 mb-4 select-text">
      <motion.div
        layout
        initial={false}
        animate={{ opacity: 1 }}
        className="rpg-card overflow-hidden border border-amber-500/30 bg-gradient-to-br from-amber-500/10 to-yellow-500/5 backdrop-blur"
      >
        <button
          type="button"
          onClick={() => setCollapsed((v) => !v)}
          className="w-full flex items-center justify-between gap-3 p-3 text-left"
          aria-expanded={!collapsed}
          aria-label="Mi Porqué: cuando tengas una mala tentación, acuérdate de esto"
        >
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-amber-400 flex-shrink-0">
              <Heart size={18} fill="currentColor" />
            </span>
            <span className="font-heading tracking-wide text-amber-300 text-sm uppercase">
              Mi Porqué
            </span>
            {collapsed && (
              <span className="text-xs text-rpg-text-secondary truncate italic">
                · ella es mi porqué, mis hábitos son el camino
              </span>
            )}
          </div>
          <motion.span
            animate={{ rotate: collapsed ? 0 : 180 }}
            transition={{ duration: 0.2 }}
            className="text-amber-300/80 flex-shrink-0"
          >
            <ChevronDownIcon size={18} />
          </motion.span>
        </button>

        <AnimatePresence initial={false}>
          {!collapsed && (
            <motion.div
              key="why-body"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: 0.22, ease: 'easeOut' }}
              className="overflow-hidden"
            >
              <div className="px-4 pb-4 pt-1 space-y-2 text-sm leading-snug text-rpg-text-primary">
                <p className="italic text-amber-200/90">
                  &ldquo;Cuando venga una mala tentación, para y lee esto.&rdquo;
                </p>
                <ol className="space-y-1.5">
                  <li>
                    <span className="text-amber-400 font-bold mr-1">1.</span>
                    Hacer mis hábitos cada día para construir la mejor vida posible.
                  </li>
                  <li>
                    <span className="text-amber-400 font-bold mr-1">2.</span>
                    Disfrutar de mi hija el máximo de tiempo posible: verla crecer, reír con ella, estar presente.
                  </li>
                  <li>
                    <span className="text-amber-400 font-bold mr-1">3.</span>
                    Darle seguridad y ayuda hoy y siempre, siendo la mejor versión de mí mismo para ella.
                  </li>
                  <li>
                    <span className="text-amber-400 font-bold mr-1">4.</span>
                    Ante cualquier mala tentación, me acuerdo de esto:{' '}
                    <span className="text-amber-300 italic">
                      ella es mi porqué, mis hábitos son el camino.
                    </span>
                  </li>
                </ol>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </motion.div>
    </div>
  );
};
import { motion, AnimatePresence } from 'motion/react';
import CoachView from './CoachView.tsx';
import GuideView from './GuideView.tsx';
import { useDailyMotivation } from './services/motivations.ts';
import { MotivationModal, MotivationSettings } from './components/Motivation.tsx';
import {
  NS,
  loadPrimary,
  savePrimary,
  clearPrimary,
  downloadBackup,
  parseBackup,
  markManualDownloaded,
  dismissOnboarding,
  dismissReminder,
  daysSinceLastDownload,
  downloadFullBackup,
  readSnapshotFresh,
  flushPendingWrites,
  shouldShowReminder,
  idbGet,
  idbSet,
  getOnboardingDismissed,
} from './services/persistence.ts';

// --- Types ---
interface Habit {
  id: string;
  name: string;
  icon: string;
  xp: number;
  streak: number;
  completedDates: string[]; // YYYY-MM-DD
  group?: string;
  /** Área de vida (opcional). Permite agrupar hábitos por dominio funcional
   *  (deporte, alimentación...) aparte del momento del día en `group`. */
  category?: HabitCategory;
}

interface Achievement {
  id: string;
  name: string;
  description: string;
  icon: string;
  condition: (data: UserData) => boolean;
}

interface UserData {
  name: string;
  avatar: string;
  xp: number;
  gems: number;
  globalStreak: number;
  lastActiveDate: string;
  habits: Habit[];
  unlockedAchievements: string[];
  streakFreeze: number;
  groupStreaks: Record<string, number>;
  lastGroupActivity: Record<string, string>;
  dailyChallenges: DailyChallenge[];
}

interface DailyChallenge {
  id: string;
  groupId: string;
  type: string;
  completed: boolean;
  reward: number;
}

// --- Constants ---
const LEVEL_XP = 100;
const APP_VERSION = 'v1.0.140  ·  0f66e92  ·  2026-10-19 19:45 UTC';

const HABIT_GROUPS = [
  { id: 'morning', name: 'MAÑANA', icon: '🌅', color: 'text-yellow-400' },
  { id: 'midday', name: 'MEDIODÍA', icon: '☀️', color: 'text-orange-400' },
  { id: 'afternoon', name: 'TARDE', icon: '🌇', color: 'text-blue-400' },
  { id: 'night', name: 'NOCHE', icon: '🌙', color: 'text-purple-400' },
];

// Categoría funcional del hábito. Distinta del `group` (momento del día):
// un mismo hábito puede ser 'morning' y 'movement'. Permite agrupar/filtrar
// por dominio ("cómo voy en deporte esta semana").
export type HabitCategory =
  | 'movement'   // deporte / caminar / ejercicio
  | 'nutrition'  // alimentación, hidratación
  | 'mind'       // meditación, journaling, respiración
  | 'sleep'      // hábitos nocturnos / dormir
  | 'learning'   // leer, estudiar
  | 'work'       // bloques de trabajo / productividad
  | 'other';     // sin clasificar

const HABIT_CATEGORIES: { id: HabitCategory; name: string; icon: string; color: string }[] = [
  { id: 'movement',  name: 'Deporte',    icon: '🏃', color: 'text-green-400' },
  { id: 'nutrition', name: 'Alimentación', icon: '🥗', color: 'text-emerald-400' },
  { id: 'mind',      name: 'Mente',      icon: '🧘', color: 'text-violet-400' },
  { id: 'sleep',     name: 'Descanso',   icon: '😴', color: 'text-indigo-400' },
  { id: 'learning',  name: 'Aprendizaje', icon: '📚', color: 'text-amber-400' },
  { id: 'work',      name: 'Trabajo',    icon: '💼', color: 'text-cyan-400' },
  { id: 'other',     name: 'Otro',       icon: '✨', color: 'text-rpg-text-secondary' },
];

const CATEGORY_DEFAULT: HabitCategory = 'other';
const CATEGORY_META: Record<HabitCategory, { name: string; icon: string; color: string }> =
  HABIT_CATEGORIES.reduce(
    (acc, c) => { acc[c.id] = c; return acc; },
    {} as Record<HabitCategory, { name: string; icon: string; color: string }>,
  );

const INITIAL_HABITS: Habit[] = [
  { id: '1', name: 'Respiración + afirmaciones', icon: '🌬️', xp: 10, streak: 0, completedDates: [], group: 'morning' },
  { id: '2', name: 'Caminar / ejercicio', icon: '🏃', xp: 25, streak: 0, completedDates: [], group: 'morning' },
  { id: '3', name: 'Ducha + suplementos', icon: '🚿', xp: 10, streak: 0, completedDates: [], group: 'morning' },
  { id: '4', name: 'Meditación', icon: '🧘', xp: 15, streak: 0, completedDates: [], group: 'morning' },
  { id: '5', name: 'Lectura rápida', icon: '📖', xp: 15, streak: 0, completedDates: [], group: 'morning' },
  { id: '6', name: 'Repaso tareas días', icon: '📋', xp: 10, streak: 0, completedDates: [], group: 'morning' },
  { id: '7', name: 'INBOX → Notion', icon: '📥', xp: 15, streak: 0, completedDates: [], group: 'morning' },
  { id: '8', name: 'Elegir 3 tareas activas', icon: '🎯', xp: 10, streak: 0, completedDates: [], group: 'morning' },
  { id: '9', name: 'Reflexión + planificar día', icon: '🤔', xp: 15, streak: 0, completedDates: [], group: 'morning' },
  { id: '10', name: 'Revisión móvil + email', icon: '📱', xp: 10, streak: 0, completedDates: [], group: 'midday' },
  { id: '11', name: 'Buffer / preparación', icon: '⚙️', xp: 10, streak: 0, completedDates: [], group: 'midday' },
  { id: '12', name: '🔥 Bloque trabajo 1', icon: '🔥', xp: 30, streak: 0, completedDates: [], group: 'midday' },
  { id: '13', name: '🔥 Bloque trabajo 2', icon: '🔥', xp: 30, streak: 0, completedDates: [], group: 'midday' },
  { id: '14', name: 'Comida ligera', icon: '🥗', xp: 10, streak: 0, completedDates: [], group: 'midday' },
  { id: '15', name: 'Siesta (si necesaria)', icon: '😴', xp: 10, streak: 0, completedDates: [], group: 'midday' },
  { id: '16', name: '🌀 Bloque trabajo 3', icon: '🌀', xp: 30, streak: 0, completedDates: [], group: 'afternoon' },
  { id: '17', name: '🌀 Bloque trabajo 4', icon: '🌀', xp: 30, streak: 0, completedDates: [], group: 'afternoon' },
  { id: '18', name: 'Revisión móvil + email', icon: '📱', xp: 10, streak: 0, completedDates: [], group: 'afternoon' },
  { id: '19', name: '📝 Estatus diario', icon: '📊', xp: 15, streak: 0, completedDates: [], group: 'afternoon' },
  { id: '20', name: '🧠 Vaciar Cabeza → Notion', icon: '🧠', xp: 20, streak: 0, completedDates: [], group: 'afternoon' },
  { id: '21', name: '🚫 Móvil OFF', icon: '📵', xp: 10, streak: 0, completedDates: [], group: 'night' },
  { id: '22', name: '✨ 5 cosas buenas del día', icon: '✨', xp: 15, streak: 0, completedDates: [], group: 'night' },
  { id: '23', name: '📖 Leer compendio', icon: '📚', xp: 15, streak: 0, completedDates: [], group: 'night' },
  { id: '24', name: '🛌 Preparar dormir', icon: '🛌', xp: 10, streak: 0, completedDates: [], group: 'night' },
];

const ACHIEVEMENTS: Achievement[] = [
  { id: 'first_mission', name: 'Primera Misión', description: 'Completa tu primer hábito', icon: '🗡️', condition: (d) => d.xp > 0 },
  { id: 'fire_week', name: 'Semana de Fuego', description: 'Racha global de 7 días', icon: '🔥', condition: (d) => d.globalStreak >= 7 },
  { id: 'century', name: 'Centuria', description: 'Completa 100 hábitos en total', icon: '💯', condition: (d) => d.habits.reduce((acc, h) => acc + h.completedDates.length, 0) >= 100 },
  { id: 'dedication', name: 'Dedicación', description: 'Usa la app 7 días seguidos', icon: '📅', condition: (d) => d.globalStreak >= 7 },
  { id: 'perfectionist', name: 'Perfeccionista', description: '10 días perfectos', icon: '💎', condition: (d) => {
    const perfectDays = d.habits[0]?.completedDates.filter((_, i) => {
      return d.habits.every(h => h.completedDates.includes(h.completedDates[i]));
    }).length || 0;
    return perfectDays >= 10;
  }},
  { id: 'gem_collector', name: 'Coleccionista de Gemas', description: 'Acumula 50 gemas', icon: '💎', condition: (d) => d.gems >= 50 },
  { id: 'legend', name: 'Leyenda', description: 'Racha global de 30 días', icon: '📖', condition: (d) => d.globalStreak >= 30 },
  { id: 'gem_100', name: 'Cien Gemas', description: 'Acumula 100 gemas', icon: '🏆', condition: (d) => d.gems >= 100 },
  { id: 'lvl_10', name: 'Nivel 10', description: 'Alcanza el nivel 10', icon: '🏰', condition: (d) => Math.floor(d.xp / LEVEL_XP) + 1 >= 10 },
  { id: 'lvl_25', name: 'Nivel 25', description: 'Alcanza el nivel 25', icon: '🏰', condition: (d) => Math.floor(d.xp / LEVEL_XP) + 1 >= 25 },
  { id: 'streak_freeze_master', name: 'Maestro del Hielo', description: 'Compra 5 streak freezes', icon: '❄️', condition: (d) => d.streakFreeze >= 5 },
  { id: 'madrugador', name: 'Madrugador', description: 'Completa 5 hábitos de mañana', icon: '🌅', condition: (d) => d.groupStreaks?.morning >= 5 },
  { id: 'noctambulo', name: 'Noctámbulo', description: 'Completa 5 hábitos de noche', icon: '🌙', condition: (d) => d.groupStreaks?.night >= 5 },
  { id: 'velocista', name: 'Velocista', description: 'Completa 10 hábitos en 1 hora', icon: '⚡', condition: (d) => d.xp >= 250 },
  { id: 'combo_master', name: 'Maestro del Combo', description: 'Completa 5 hábitos en 30 segundos', icon: '🔥', condition: (d) => d.habits.filter(h => h.completedDates.includes(new Date().toISOString().split('T')[0])).length >= 5 },
];

const COMBO_WINDOW = 30000; // 30 seconds
const COMBO_MIN = 3;
const COMBO_BONUS = 0.5;

/** UserData por defecto (fresh). Pura, sin I/O. */
function freshUserData(): UserData {
  return {
    name: 'Aventurero',
    avatar: '🦸',
    xp: 0,
    gems: 0,
    globalStreak: 0,
    lastActiveDate: new Date().toISOString().split('T')[0],
    habits: INITIAL_HABITS,
    unlockedAchievements: [],
    streakFreeze: 0,
    groupStreaks: { morning: 0, midday: 0, afternoon: 0, night: 0 },
    lastGroupActivity: {},
    dailyChallenges: [],
  };
}

/** Estado inicial del modo manual: LS > INITIAL_HABITS.
 *  Importante: NO escribir a LS/IDB hasta haber intentado IDB (si no,
 *  el primer save borraría los datos que solo viven en IDB). */
function loadInitialUserData(): UserData {
  try {
    const saved = localStorage.getItem(NS.MANUAL);
    if (saved) {
      const parsed = JSON.parse(saved) as UserData;
      if (Array.isArray(parsed?.habits)) return parsed;
    }
  } catch {
    /* fallthrough */
  }
  return freshUserData();
}

export default function App() {
  // --- State ---
  // Hidratación síncrona desde LS. Si LS tiene datos válidos, los usamos ya
  // y marcamos hydrated=true inmediatamente (sin splash). Solo vamos a IDB
  // cuando LS parece el INITIAL_HABITS por defecto (probable residuo o LS evict).
  const [hydrated, setHydrated] = useState<boolean>(() => {
    try {
      const lsRaw = localStorage.getItem(NS.MANUAL);
      const lsData = lsRaw ? (JSON.parse(lsRaw) as UserData) : null;
      const lsCount = Array.isArray(lsData?.habits) ? lsData!.habits.length : 0;
      const lsHasProgress = lsData?.habits?.some((h) => h.completedDates?.length > 0) ?? false;
      // Si LS ya tiene datos propios, hidratamos al toque (sin ir a IDB).
      if (lsCount > INITIAL_HABITS.length || lsHasProgress) return true;
    } catch {
      /* fallthrough */
    }
    return false; // necesitamos consultar IDB antes de declarar hydration
  });
  const [userData, setUserData] = useState<UserData>(loadInitialUserData);

  const [activeTab, setActiveTab] = useState<'coach' | 'home' | 'stats' | 'quests' | 'hero'>('coach');
  const [showCelebration, setShowCelebration] = useState<{ xp: number, gems: number } | null>(null);
  const [isLevelUp, setIsLevelUp] = useState(false);
  const [installPrompt, setInstallPrompt] = useState<any>(null);
  const [showAddHabit, setShowAddHabit] = useState(false);
  const [newHabit, setNewHabit] = useState({ name: '', icon: '✨', xp: 25, group: 'morning', category: CATEGORY_DEFAULT as HabitCategory });
  const [editingHabit, setEditingHabit] = useState<Habit | null>(null);
  const [showHabitManager, setShowHabitManager] = useState(false);
  const [sortMode, setSortMode] = useState<'custom' | 'name' | 'xp' | 'streak'>('custom');
  const [categoryFilter, setCategoryFilter] = useState<HabitCategory | 'all'>('all');
  const [focusMode, setFocusMode] = useState(false);
  const [quickComplete, setQuickComplete] = useState(false);
  const [longPressHabit, setLongPressHabit] = useState<string | null>(null);
  const [contextMenuHabit, setContextMenuHabit] = useState<Habit | null>(null);
  const [showCoachOpinion, setShowCoachOpinion] = useState(false);
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  const [comboCount, setComboCount] = useState(0);
  const [comboTimer, setComboTimer] = useState<NodeJS.Timeout | null>(null);
  const [showCombo, setShowCombo] = useState(false);
  const [showConfetti, setShowConfetti] = useState(false);
  const [showFreezeUsed, setShowFreezeUsed] = useState(false);
  const [dailyChallenge, setDailyChallenge] = useState<DailyChallenge | null>(null);
  const [showHomeInfo, setShowHomeInfo] = useState(() => {
    try {
      return localStorage.getItem('habitquest_home_info') !== 'dismissed';
    } catch {
      return true;
    }
  });
  // Modal de onboarding de copia de seguridad: aparece la primera vez.
  const [showBackupOnboarding, setShowBackupOnboarding] = useState(false);
  // Banner-recordatorio "X días sin copia". Aparece cada 7 días.
  const [showBackupReminder, setShowBackupReminder] = useState(false);
  const [showGuide, setShowGuide] = useState(false);
  const [calendarMonth, setCalendarMonth] = useState(() => {
    const now = new Date();
    return { year: now.getFullYear(), month: now.getMonth() };
  });

  // --- Logic ---
  const today = new Date().toISOString().split('T')[0];
  const level = useMemo(() => Math.floor(userData.xp / LEVEL_XP) + 1, [userData.xp]);
  const currentLevelXp = useMemo(() => userData.xp % LEVEL_XP, [userData.xp]);

  // Mensaje diario de motivación (modal antes de entrar a la app).
  const motivation = useDailyMotivation();

  // Hidratación async: si LS parece INITIAL_HABITS sin progreso (probable
  // residuo o LS evict), vamos a IDB para ver si tiene algo mejor. Adopta
  // IDB si tiene más hábitos o si LS está vacío.
  useEffect(() => {
    if (hydrated) return;
    let cancelled = false;
    void (async () => {
      try {
        const lsRaw = (() => { try { return localStorage.getItem(NS.MANUAL); } catch { return null; } })();
        const lsData = lsRaw ? (JSON.parse(lsRaw) as UserData) : null;
        const lsCount = Array.isArray(lsData?.habits) ? lsData!.habits.length : 0;
        const lsHasProgress = lsData?.habits?.some((h) => h.completedDates?.length > 0) ?? false;
        const idbValue = await idbGet<UserData>(NS.MANUAL);
        if (cancelled) return;
        // Adoptar IDB si LS está vacío O si LS parece INITIAL_HABITS sin progreso
        // e IDB tiene más hábitos. (Cubre el caso del bug "cada día se borra todo":
        // LS evictado pero IDB persiste con los hábitos personalizados.)
        const lsIsEmpty = !lsRaw || lsCount === 0;
        const lsIsDefault = lsCount <= INITIAL_HABITS.length && !lsHasProgress;
        const idbIsBetter = idbValue && Array.isArray(idbValue.habits) && idbValue.habits.length > lsCount;
        if ((lsIsEmpty && idbValue && idbValue.habits?.length > 0) || (lsIsDefault && idbIsBetter)) {
          setUserData(idbValue);
          try { localStorage.setItem(NS.MANUAL, JSON.stringify(idbValue)); } catch { /* ignore */ }
        } else if (!lsRaw && !idbValue) {
          // Cold start genuino: sembrar IDB con INITIAL_HABITS para tener un respaldo
          // desde el principio (sobrevive a futuras evictions de LS).
          try { await idbSet(NS.MANUAL, freshUserData()); } catch { /* ignore */ }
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

  // Save to localStorage + IndexedDB on every change.
  // Solo después de hidratar, para no machacar IDB con INITIAL_HABITS.
  useEffect(() => {
    if (!hydrated) return;
    savePrimary(NS.MANUAL, userData);
  }, [userData, hydrated]);

  // Theme effect
  useEffect(() => {
    const saved = localStorage.getItem('habitquest_data');
    if (saved) {
      const data = JSON.parse(saved);
      if (data.theme) setTheme(data.theme);
    }
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    setUserData(prev => ({ ...prev, theme }));
  }, [theme]);

  // Onboarding de copia de seguridad: solo la primera vez que se abre la app.
  useEffect(() => {
    if (!getOnboardingDismissed()) setShowBackupOnboarding(true);
    if (shouldShowReminder()) setShowBackupReminder(true);
  }, []);

  const getLevelTitle = (lvl: number) => {
    if (lvl <= 5) return 'Iniciado';
    if (lvl <= 10) return 'Aventurero';
    if (lvl <= 20) return 'Guardián';
    if (lvl <= 35) return 'Paladín';
    return 'Leyenda';
  };

  const checkAchievements = (prevData: UserData, newData: UserData) => {
    const newAchievements: string[] = [];
    ACHIEVEMENTS.forEach(ach => {
      if (!newData.unlockedAchievements.includes(ach.id) && ach.condition(newData)) {
        newAchievements.push(ach.id);
      }
    });
    if (newAchievements.length > 0) {
      setTimeout(() => {
        setShowCelebration({ xp: 0, gems: newAchievements.length * 10 });
      }, 2000);
    }
    return newAchievements;
  };

  const toggleHabit = (id: string) => {
    const habit = userData.habits.find(h => h.id === id);
    if (!habit) return;

    const isCompleted = habit.completedDates.includes(today);

    if (isCompleted) {
      // Desmarcar hábito
      setUserData(prev => {
        const newData = { ...prev };
        const hIndex = newData.habits.findIndex(h => h.id === id);
        const habitData = newData.habits[hIndex];
        
        // Calcular XP y gemas a restar (incluye bonus si había combo)
        const baseXp = habitData.xp;
        const bonusXp = habitData.streak >= 3 ? Math.floor(baseXp * 0.5) : 0; // Estima si tenía bonus
        const xpToSubtract = baseXp + bonusXp;
        const gemsToSubtract = 5;
        
        // Quitar de completedDates
        newData.habits[hIndex].completedDates = habitData.completedDates.filter(d => d !== today);
        // Decrementar streak (no por debajo de 0)
        newData.habits[hIndex].streak = Math.max(0, habitData.streak - 1);
        // Restar XP y gemas
        newData.xp = Math.max(0, newData.xp - xpToSubtract);
        newData.gems = Math.max(0, newData.gems - gemsToSubtract);
        
        return newData;
      });
      return;
    }

    // Completar hábito
    const prevXp = userData.xp;
    const prevLevel = Math.floor(prevXp / LEVEL_XP) + 1;
    
    let baseXp = habit.xp;
    let bonusXp = 0;
    let bonusGems = 0;
    
    // Check for combo
    const now = Date.now();
    const recentCompletion = !comboTimer || (now - lastComboTime < COMBO_WINDOW);
    if (recentCompletion) {
      const newCombo = comboCount + 1;
      setComboCount(newCombo);
      if (newCombo >= COMBO_MIN) {
        bonusXp = Math.floor(baseXp * COMBO_BONUS);
        setShowCombo(true);
        setTimeout(() => setShowCombo(false), 2000);
      }
    } else {
      setComboCount(1);
    }
    setLastComboTime(now);
    
    if (comboTimer) clearTimeout(comboTimer);
    const timer = setTimeout(() => {
      setComboCount(0);
      setLastComboTime(0);
    }, COMBO_WINDOW);
    setComboTimer(timer);

    const newXp = baseXp + bonusXp;
    const newGems = 5 + bonusGems;
    
    const yesterdayStr = new Date(Date.now() - 86400000).toISOString().split('T')[0];
    
    setUserData(prev => {
      const newData = { ...prev };
      const hIndex = newData.habits.findIndex(h => h.id === id);
      newData.habits[hIndex].completedDates.push(today);
      newData.habits[hIndex].streak += 1;
      newData.xp += newXp;
      newData.gems += newGems;
      
      // Update group streaks
      const groupId = newData.habits[hIndex].group;
      if (groupId) {
        const lastActivity = newData.lastGroupActivity[groupId];
        if (lastActivity === yesterdayStr) {
          newData.groupStreaks[groupId] = (newData.groupStreaks[groupId] || 0) + 1;
        } else if (lastActivity !== today) {
          newData.groupStreaks[groupId] = 1;
        }
        newData.lastGroupActivity[groupId] = today;
      }
      
      // Update global streak
      const anyCompletedToday = newData.habits.some(h => h.id !== id && h.completedDates.includes(today));
      if (!anyCompletedToday) {
        const wasActiveYesterday = prev.lastActiveDate === yesterdayStr;
        if (wasActiveYesterday) {
          newData.globalStreak += 1;
        } else if (prev.lastActiveDate !== today) {
          newData.globalStreak = 1;
        }
      }
      newData.lastActiveDate = today;
      
      // Check perfect day
      if (newData.habits.every(h => h.completedDates.includes(today))) {
        if (!newData.unlockedAchievements.includes('perfect_day')) {
          newData.unlockedAchievements.push('perfect_day');
          newData.gems += 10;
        }
      }
      
      // Check achievements
      const newAchievements = checkAchievements(prev, newData);
      if (newAchievements.length > 0) {
        newData.unlockedAchievements = [...newData.unlockedAchievements, ...newAchievements];
      }
      
      return newData;
    });

    setShowCelebration({ xp: newXp, gems: newGems });
    setTimeout(() => setShowCelebration(null), 3000);
    
    // Check for level up
    const newLevel = Math.floor((prevXp + newXp) / LEVEL_XP) + 1;
    if (newLevel > prevLevel) {
      setIsLevelUp(true);
      setShowConfetti(true);
      setTimeout(() => {
        setIsLevelUp(false);
        setShowConfetti(false);
      }, 5000);
    }
  };

  const [lastComboTime, setLastComboTime] = useState(0);

  const addHabit = (name: string, icon: string, xp: number, group: string, category: HabitCategory) => {
    setUserData(prev => ({
      ...prev,
      habits: [...prev.habits, { id: Date.now().toString(), name, icon, xp, streak: 0, completedDates: [], group, category }]
    }));
  };

  const editHabit = (id: string, updates: Partial<Habit>) => {
    setUserData(prev => ({
      ...prev,
      habits: prev.habits.map(h => h.id === id ? { ...h, ...updates } : h)
    }));
  };

  const deleteHabit = (id: string) => {
    setUserData(prev => ({ ...prev, habits: prev.habits.filter(h => h.id !== id) }));
  };

  const moveHabit = (id: string, direction: 'up' | 'down') => {
    setUserData(prev => {
      const idx = prev.habits.findIndex(h => h.id === id);
      if (direction === 'up' && idx === 0) return prev;
      if (direction === 'down' && idx === prev.habits.length - 1) return prev;
      const newIdx = direction === 'up' ? idx - 1 : idx + 1;
      const newHabits = [...prev.habits];
      [newHabits[idx], newHabits[newIdx]] = [newHabits[newIdx], newHabits[idx]];
      return { ...prev, habits: newHabits };
    });
  };

  const exportData = () => {
    downloadBackup('manual', userData);
    markManualDownloaded();
    setShowBackupReminder(false);
  };

  const importData = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    void (async () => {
      // Acepta sobre nuevo (manual/full/coach) y archivos legacy.
      const envelope = await parseBackup(file);
      if (envelope && envelope.type === 'manual') {
        setUserData(envelope.data as UserData);
        savePrimary(NS.MANUAL, envelope.data);
        flushPendingWrites();
        return;
      }
      if (envelope && envelope.type === 'full') {
        const data = envelope.data as { manual?: unknown; coach?: unknown };
        if (data.manual && typeof data.manual === 'object' && Array.isArray((data.manual as UserData).habits)) {
          setUserData(data.manual as UserData);
          savePrimary(NS.MANUAL, data.manual);
        }
        if (data.coach && typeof data.coach === 'object') {
          savePrimary(NS.COACH, data.coach);
          flushPendingWrites();
        }
        // Restaurar desde copia cuenta como copia realizada: reseteamos el recordatorio.
        markManualDownloaded();
        alert('Copia completa restaurada. Recargando…');
        window.location.reload();
        return;
      }
      // Fallback legacy: leer como texto y aceptar si parece UserData.
      const reader = new FileReader();
      reader.onload = (ev) => {
        try {
          const raw = ev.target?.result as string;
          const parsed = JSON.parse(raw);
          if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.habits)) {
            alert('Archivo inválido: no se reconoce el formato.');
            return;
          }
          setUserData(parsed as UserData);
          savePrimary(NS.MANUAL, parsed);
        } catch {
          alert('Archivo inválido');
        }
      };
      reader.readAsText(file);
    })();
    // Limpia el input para permitir re-importar el mismo archivo.
    e.target.value = '';
  };

  /** Backup completo: incluye manual + coach (objetivos/hábitos del Coach). */
  const exportFull = () => {
    void downloadFullBackup();
    markManualDownloaded();
    setShowBackupReminder(false);
  };

  // --- Datos del Coach (v2, storage independiente) ---
  const exportCoach = () => {
    // Lee la capa MÁS FRESCA (LS + IDB): si localStorage fue evictado o está
    // desfasado por cuota, el archivo salía vacío o viejo (#8, #3).
    void (async () => {
      const payload = (await readSnapshotFresh(NS.COACH)) ?? {};
      downloadBackup('coach', payload);
    })();
  };
  const importCoach = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    void (async () => {
      const envelope = await parseBackup(file);
      if (envelope && envelope.type === 'coach') {
        const data = envelope.data;
        if (typeof data !== 'object' || !data || !Array.isArray((data as { behaviors?: unknown }).behaviors)) {
          alert('Archivo de Coach inválido');
          return;
        }
        savePrimary(NS.COACH, data);
        flushPendingWrites();
        alert('Datos del Coach importados. Recargando…');
        window.location.reload();
        return;
      }
      if (envelope && envelope.type === 'full') {
        const data = envelope.data as { coach?: unknown };
        if (data.coach && typeof data.coach === 'object' && Array.isArray((data.coach as { behaviors?: unknown }).behaviors)) {
          savePrimary(NS.COACH, data.coach);
          flushPendingWrites();
          markManualDownloaded();
          alert('Copia completa (Coach) importada. Recargando…');
          window.location.reload();
          return;
        }
        alert('Este archivo no contiene datos del Coach.');
        return;
      }
      // Fallback legacy: JSON crudo con { behaviors, goals, ... }.
      const reader = new FileReader();
      reader.onload = (ev) => {
        try {
          const data = JSON.parse(ev.target?.result as string);
          if (typeof data !== 'object' || !data || !Array.isArray(data.behaviors)) throw new Error('formato');
          savePrimary(NS.COACH, data);
          flushPendingWrites();
          alert('Datos del Coach importados. Recargando…');
          window.location.reload();
        } catch {
          alert('Archivo de Coach inválido');
        }
      };
      reader.readAsText(file);
    })();
    e.target.value = '';
  };
  const resetCoach = () => {
    if (!confirm('¿Borrar TODOS los datos del Coach (objetivos, hábitos, historial y chat)? No afecta al modo manual de Inicio.')) return;
    clearPrimary(NS.COACH);
    try { localStorage.removeItem('habitquest_migrated'); } catch { /* ignore */ }
    window.location.reload();
  };

  const resetAll = () => {
    setUserData(prev => ({
      ...prev,
      xp: 0,
      gems: 0,
      globalStreak: 0,
      unlockedAchievements: [],
      streakFreeze: 0,
      groupStreaks: { morning: 0, midday: 0, afternoon: 0, night: 0 },
      lastGroupActivity: {},
      dailyChallenges: [],
      habits: prev.habits.map(h => ({ ...h, streak: 0, completedDates: [] }))
    }));
  };

  const buyStreakFreeze = () => {
    if (userData.gems >= 50) {
      setUserData(prev => ({
        ...prev,
        gems: prev.gems - 50,
        streakFreeze: prev.streakFreeze + 1
      }));
    }
  };

  const checkDailyReset = () => {
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    const yesterdayStr = yesterday.toISOString().split('T')[0];
    if (userData.lastActiveDate !== today && userData.lastActiveDate !== yesterdayStr) {
      setUserData(prev => ({
        ...prev,
        globalStreak: 0,
        groupStreaks: { morning: 0, midday: 0, afternoon: 0, night: 0 },
        lastActiveDate: today,
        habits: prev.habits.map(h => ({ ...h, streak: 0 }))
      }));
    }
  };

  const completedToday = userData.habits.filter(h => h.completedDates.includes(today)).length;
  const totalHabits = userData.habits.length;

  const getSortedHabits = () => {
    let habits = [...userData.habits];
    if (categoryFilter !== 'all') {
      habits = habits.filter((h) => (h.category ?? CATEGORY_DEFAULT) === categoryFilter);
    }
    switch (sortMode) {
      case 'name': return habits.sort((a, b) => a.name.localeCompare(b.name));
      case 'xp': return habits.sort((a, b) => b.xp - a.xp);
      case 'streak': return habits.sort((a, b) => b.streak - a.streak);
      default: return habits;
    }
  };

  const getWeeklyStats = () => {
    const weekStart = new Date();
    weekStart.setDate(weekStart.getDate() - weekStart.getDay());
    return weekStart.toISOString().split('T')[0];
  };

  // Opinión local del coach sobre los hábitos recurrentes del día
  const computeCoachOpinion = () => {
    const todayHabits = userData.habits.filter((h) => h.group !== 'night' && h.group !== 'evening');
    if (todayHabits.length === 0) {
      return {
        done: [] as Habit[],
        pending: [] as Habit[],
        best: null as Habit | null,
        worst: null as Habit | null,
        pct: 0,
        title: 'Sin misiones todavía',
        message: 'Añade misiones manuales en Heroe → Gestionar Habitos para que pueda orientarte.',
      };
    }
    const done = todayHabits.filter((h) => h.completedDates.includes(today));
    const pending = todayHabits.filter((h) => !h.completedDates.includes(today));
    const withStreak = todayHabits.filter((h) => h.streak > 0);
    const best = withStreak.length > 0 ? withStreak.reduce((a, b) => (b.streak > a.streak ? b : a)) : null;
    const worst = pending.length > 0
      ? pending.reduce((a, b) => (((b as any).lastMissedDays ?? 0) > ((a as any).lastMissedDays ?? 0) ? b : a))
      : null;
    const pct = Math.round((done.length / todayHabits.length) * 100);
    let title = '';
    let main = '';
    if (pct === 100) {
      title = 'Dia limpio';
      main = `${done.length} de ${todayHabits.length} misiones completadas. Manana mantén el mismo ritmo y no subas el listón: la constancia gana.`;
    } else if (pct >= 70) {
      title = 'Buen dia';
      main = `${pct}% hecho. Te queda poco: cierra el dia sin culpa y descansa.`;
    } else if (pct >= 40) {
      title = 'Mitad de camino';
      main = `Vas al ${pct}%. Manana reduce el plan: empieza por lo mas pequeno y suma.`;
    } else {
      title = 'Dia duro';
      main = `Solo ${pct}% hecho. Manana sal con lo minimo: 1 mision a la manana, y ya.`;
    }
    return { done, pending, best, worst, pct, title, message: main };
  };

  // --- Render ---
  const renderHome = () => {
    const opinion = computeCoachOpinion();
    return (
    <div className="space-y-6">
      <section className="rpg-card p-5">
        <div className="flex justify-between items-start mb-4">
          <div className="flex items-center gap-3">
            <div className="text-4xl">{userData.avatar}</div>
            <div>
              <h2 className="font-heading font-bold text-xl">¡Hola, {userData.name}!</h2>
              <p className="text-xs text-rpg-text-secondary">Lvl {level} - {getLevelTitle(level)}</p>
            </div>
          </div>
          <div className="flex flex-col items-end gap-1">
            <div className="flex items-center gap-1 bg-black/30 px-2 py-1 rounded-full"><Gem size={14} className="text-cyan-400" /><span className="text-xs font-bold text-cyan-400">{userData.gems}</span></div>
            <div className="flex items-center gap-1 bg-black/30 px-2 py-1 rounded-full"><Flame size={14} className="text-orange-500" /><span className="text-xs font-bold text-orange-500">{userData.globalStreak} días</span></div>
          </div>
        </div>
        <div className="relative w-full h-3 bg-black/40 rounded-full overflow-hidden">
          <motion.div key={userData.xp} initial={{ width: `${(currentLevelXp / LEVEL_XP) * 100}%` }} animate={{ width: `${(currentLevelXp / LEVEL_XP) * 100}%` }} transition={{ duration: 0.5 }} className="h-full rpg-gradient" />
        </div>
        <div className="flex justify-between mt-2">
          <span className="text-[10px] text-rpg-text-secondary">Progreso</span>
          <span className="text-[10px] text-rpg-text-secondary">{currentLevelXp} / {LEVEL_XP} XP</span>
        </div>
        <div className="mt-3 text-center">
          <span className="text-[10px] text-rpg-text-secondary">{completedToday}/{totalHabits} completados hoy</span>
        </div>
      </section>

      {showHomeInfo && (
        <section className="rpg-card p-4 border-l-4 border-l-amber-400">
          <p className="text-[10px] uppercase tracking-widest text-amber-400 font-bold mb-1">Modo manual</p>
          <p className="text-xs text-rpg-text-secondary leading-relaxed">
            Estas misiones las eliges tú y no se adaptan: los retos son iguales todos los días.
            Si quieres hábitos que se ajusten a tu energía, se replanifiquen cuando no puedes y suban
            de dificultad solos, usa el <b>Coach</b> ✨.
          </p>
          <button onClick={() => setActiveTab('coach')} className="mt-2 w-full py-2.5 rpg-gradient rounded-xl font-bold text-sm text-white">
            Ir al Coach ✨
          </button>
          <button
            onClick={() => {
              setShowHomeInfo(false);
              try { localStorage.setItem('habitquest_home_info', 'dismissed'); } catch { /* ignore */ }
            }}
            className="mt-2 w-full py-1.5 text-[10px] text-rpg-text-secondary"
          >
            Entendido, ocultar
          </button>
        </section>
      )}

      <section>
        <div className="flex justify-between items-center mb-4">
          <h3 className="font-heading font-bold text-lg">Misiones de Hoy <span className="text-[9px] text-amber-400/90 align-middle tracking-wide">MANUAL</span></h3>
          <div className="flex gap-2">
            <button onClick={() => setFocusMode(!focusMode)} className={`p-2 rounded-lg ${focusMode ? 'bg-cyan-500/30' : 'bg-white/5'}`}>
              {focusMode ? '👁️' : '🔍'}
            </button>
            <button onClick={() => setQuickComplete(!quickComplete)} className={`p-2 rounded-lg ${quickComplete ? 'bg-green-500/30' : 'bg-white/5'}`}>
              ⚡
            </button>
          </div>
        </div>

        <div className="space-y-6">
          {HABIT_GROUPS.map(group => {
            let habits = userData.habits.filter(h => h.group === group.id);
            if (focusMode) habits = habits.filter(h => !h.completedDates.includes(today));
            if (habits.length === 0) return null;
            const completed = habits.filter(h => h.completedDates.includes(today)).length;
            const total = habits.length;

            return (
              <div key={group.id}>
                <div className="flex items-center justify-between mb-3">
                  <div className="flex items-center gap-2">
                    <span className="text-lg">{group.icon}</span>
                    <h4 className={`font-bold text-sm uppercase tracking-wider ${group.color}`}>{group.name}</h4>
                    {(userData.groupStreaks?.[group.id] || 0) > 0 && (
                      <span className="text-xs text-orange-500">🔥{userData.groupStreaks[group.id]}</span>
                    )}
                  </div>
                  <span className="text-xs text-rpg-text-secondary">{completed}/{total}</span>
                </div>
                <div className="space-y-2">
                  {habits.map(habit => {
                    const isCompleted = habit.completedDates.includes(today);
                    return (
                      <motion.div
                        key={habit.id}
                        whileTap={{ scale: 0.95 }}
                        onClick={() => toggleHabit(habit.id)}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          setContextMenuHabit(habit);
                        }}
                        className={`rpg-card p-3 flex items-center gap-3 transition-all cursor-pointer ${isCompleted ? 'opacity-60 border-green-500/30' : 'hover:border-white/20'}`}
                      >
                        <div className="text-xl">{habit.icon}</div>
                        <div className="flex-1">
                          <h5 className={`text-sm font-medium ${isCompleted ? 'line-through opacity-70' : ''}`}>{habit.name}</h5>
                        </div>
                        {habit.streak > 0 && (
                          <span className="text-xs text-orange-500">🔥{habit.streak}</span>
                        )}
                        <span className="text-[10px] text-cyan-400">+{habit.xp}</span>
                        {isCompleted ? (
                          <CheckCircle2 className="text-green-500" size={20} />
                        ) : (
                          <Circle className="text-white/20" size={20} />
                        )}
                      </motion.div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>

        <button
          onClick={() => setShowCoachOpinion((v) => !v)}
          className="w-full py-3 mt-4 rounded-xl bg-cyan-500/20 text-cyan-400 font-bold text-sm flex items-center justify-center gap-2"
        >
          🤖 {showCoachOpinion ? 'Ocultar opinión del coach' : 'Pedirle al coach su opinión del día'}
        </button>

        {showCoachOpinion && (
          <section className="rpg-card p-5 mt-3 border-l-4 border-l-cyan-400">
            <p className="text-[10px] uppercase tracking-widest text-cyan-400 font-bold mb-2">Voz del coach</p>
            <h3 className="font-heading font-bold text-lg mb-2">{opinion.title} · {opinion.pct}%</h3>
            <p className="text-sm text-rpg-text-secondary leading-relaxed whitespace-pre-line">{opinion.message}</p>

            {opinion.done.length > 0 && (
              <div className="mt-3">
                <p className="text-[10px] uppercase tracking-widest text-green-400 font-bold mb-1">Hoy hecho</p>
                <div className="flex flex-wrap gap-1.5">
                  {opinion.done.map((h) => (
                    <span key={h.id} className="text-xs bg-green-500/15 text-green-300 px-2 py-1 rounded-full">
                      ✓ {h.icon} {h.name}
                    </span>
                  ))}
                </div>
              </div>
            )}
            {opinion.pending.length > 0 && (
              <div className="mt-3">
                <p className="text-[10px] uppercase tracking-widest text-amber-400 font-bold mb-1">Aun pendiente</p>
                <div className="flex flex-wrap gap-1.5">
                  {opinion.pending.map((h) => (
                    <span key={h.id} className="text-xs bg-amber-500/15 text-amber-300 px-2 py-1 rounded-full">
                      ○ {h.icon} {h.name}
                    </span>
                  ))}
                </div>
              </div>
            )}
            {opinion.best && (
              <p className="mt-3 text-xs text-rpg-text-secondary">
                <span className="text-orange-400 font-bold">Tu fuerte:</span> {opinion.best.icon} {opinion.best.name} (racha {opinion.best.streak} días).
              </p>
            )}
            {opinion.worst && (
              <p className="mt-1 text-xs text-rpg-text-secondary">
                <span className="text-amber-400 font-bold">Donde mas te cuesta:</span> {opinion.worst.icon} {opinion.worst.name}. Prueba a anclarla a algo que ya hagas.
              </p>
            )}
            <p className="mt-3 text-xs italic text-rpg-text-secondary">
              Plan para mañana: replica el orden de las misiones que ya cerraste hoy.
            </p>
          </section>
        )}
      </section>
    </div>
  );
  };

  const renderStats = () => {
    const weeklyTotal = userData.habits.reduce((acc, h) => {
      return acc + h.completedDates.filter(d => d >= getWeeklyStats()).length;
    }, 0);
    
    const monthlyTotal = userData.habits.reduce((acc, h) => {
      const monthStart = new Date();
      monthStart.setDate(1);
      return acc + h.completedDates.filter(d => d >= monthStart.toISOString().split('T')[0]).length;
    }, 0);
    
    return (
      <div className="space-y-6">
        <h2 className="font-heading font-bold text-2xl">Estadísticas</h2>
        
        <div className="grid grid-cols-2 gap-4">
          <div className="rpg-card p-4 flex flex-col items-center">
            <TrendingUp className="text-cyan-400 mb-2" />
            <span className="text-2xl font-bold">{userData.habits.reduce((a, h) => a + h.completedDates.length, 0)}</span>
            <span className="text-[10px] text-rpg-text-secondary">Total Completados</span>
          </div>
          <div className="rpg-card p-4 flex flex-col items-center">
            <Flame className="text-orange-500 mb-2" />
            <span className="text-2xl font-bold">{userData.globalStreak}</span>
            <span className="text-[10px] text-rpg-text-secondary">Racha Global</span>
          </div>
          <div className="rpg-card p-4 flex flex-col items-center">
            <Trophy className="text-yellow-400 mb-2" />
            <span className="text-2xl font-bold">{weeklyTotal}</span>
            <span className="text-[10px] text-rpg-text-secondary">Esta Semana</span>
          </div>
          <div className="rpg-card p-4 flex flex-col items-center">
            <Clock className="text-purple-400 mb-2" />
            <span className="text-2xl font-bold">{monthlyTotal}</span>
            <span className="text-[10px] text-rpg-text-secondary">Este Mes</span>
          </div>
        </div>
        
        {/* Calendario Mensual */}
        <div className="rpg-card p-5">
          <div className="flex items-center justify-between mb-4">
            <button 
              onClick={() => setCalendarMonth(prev => {
                const d = new Date(prev.year, prev.month - 1, 1);
                return { year: d.getFullYear(), month: d.getMonth() };
              })}
              className="p-2 hover:bg-white/10 rounded-lg"
            >
              ‹
            </button>
            <h3 className="font-bold">
              {new Date(calendarMonth.year, calendarMonth.month).toLocaleDateString('es-ES', { month: 'long', year: 'numeric' })}
            </h3>
            <button 
              onClick={() => setCalendarMonth(prev => {
                const d = new Date(prev.year, prev.month + 1, 1);
                return { year: d.getFullYear(), month: d.getMonth() };
              })}
              className="p-2 hover:bg-white/10 rounded-lg"
            >
              ›
            </button>
          </div>
          
          <div className="grid grid-cols-7 gap-1 mb-2">
            {['L', 'M', 'X', 'J', 'V', 'S', 'D'].map(d => (
              <div key={d} className="text-center text-xs text-rpg-text-secondary py-2">{d}</div>
            ))}
          </div>
          
          <div className="grid grid-cols-7 gap-1">
            {(() => {
              const firstDay = new Date(calendarMonth.year, calendarMonth.month, 1);
              const lastDay = new Date(calendarMonth.year, calendarMonth.month + 1, 0);
              const startDay = (firstDay.getDay() + 6) % 7;
              const days = [];
              for (let i = 0; i < startDay; i++) days.push(<div key={`empty-${i}`} />);
              for (let day = 1; day <= lastDay.getDate(); day++) {
                const dateStr = `${calendarMonth.year}-${String(calendarMonth.month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
                const completedCount = userData.habits.filter(h => h.completedDates.includes(dateStr)).length;
                const isToday = dateStr === today;
                const isFuture = dateStr > today;
                let bgColor = 'bg-white/5';
                if (completedCount > 0) {
                  const percentage = completedCount / userData.habits.length;
                  if (percentage >= 1) bgColor = 'bg-green-500/40';
                  else if (percentage >= 0.5) bgColor = 'bg-yellow-500/40';
                  else bgColor = 'bg-orange-500/30';
                }
                days.push(
                  <div key={day} className={`aspect-square flex items-center justify-center rounded-lg text-sm ${bgColor} ${isToday ? 'ring-2 ring-cyan-400' : ''} ${isFuture ? 'opacity-30' : ''}`}>
                    {day}
                  </div>
                );
              }
              return days;
            })()}
          </div>
          
          <div className="flex justify-center gap-4 mt-4 text-xs">
            <span className="flex items-center gap-1"><div className="w-3 h-3 rounded bg-green-500/40" />100%</span>
            <span className="flex items-center gap-1"><div className="w-3 h-3 rounded bg-yellow-500/40" />50-99%</span>
            <span className="flex items-center gap-1"><div className="w-3 h-3 rounded bg-orange-500/30" />1-49%</span>
          </div>
        </div>
        
        <div className="rpg-card p-5">
          <h3 className="font-bold mb-4">📅 Progreso de Hoy</h3>
          <div className="space-y-3">
            {HABIT_GROUPS.map(group => {
              const groupHabits = userData.habits.filter(h => h.group === group.id);
              const completed = groupHabits.filter(h => h.completedDates.includes(today)).length;
              const total = groupHabits.length;
              return (
                <div key={group.id}>
                  <div className="flex justify-between text-xs mb-1">
                    <span>{group.icon} {group.name}</span>
                    <span className="text-cyan-400">{completed}/{total}</span>
                  </div>
                  <div className="h-2 bg-black/40 rounded-full overflow-hidden">
                    <div 
                      className={`h-full ${group.id === 'morning' ? 'bg-yellow-500' : group.id === 'midday' ? 'bg-orange-500' : group.id === 'afternoon' ? 'bg-blue-500' : 'bg-purple-500'}`} 
                      style={{ width: total > 0 ? `${(completed / total) * 100}%` : '0%' }} 
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
        
        <div className="rpg-card p-5">
          <h3 className="font-bold mb-4">🏆 Top Hábitos</h3>
          <div className="space-y-2">
            {[...userData.habits].sort((a, b) => b.streak - a.streak).slice(0, 5).map((habit, idx) => (
              <div key={habit.id} className="flex items-center justify-between text-sm">
                <div className="flex items-center gap-2">
                  <span className="text-cyan-400 font-bold">#{idx + 1}</span>
                  <span>{habit.icon}</span>
                  <span>{habit.name}</span>
                </div>
                <span className="text-orange-500">🔥 {habit.streak}</span>
              </div>
            ))}
          </div>
        </div>
        
        <div className="rpg-card p-5">
          <h3 className="font-bold mb-4">📆 Este Mes</h3>
          <div className="space-y-3">
            {userData.habits.map(h => {
              const count = h.completedDates.filter(d => d.startsWith(today.substring(0, 7))).length;
              const daysInMonth = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0).getDate();
              return (
                <div key={h.id}>
                  <div className="flex justify-between text-xs mb-1">
                    <span>{h.icon} {h.name}</span>
                    <span className="text-cyan-400">{count}/{daysInMonth} días</span>
                  </div>
                  <div className="h-2 bg-black/40 rounded-full overflow-hidden">
                    <div className="h-full bg-cyan-500" style={{ width: `${(count / daysInMonth) * 100}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    );
  };

  const renderAchievements = () => (
    <div className="space-y-6">
      <h2 className="font-heading font-bold text-2xl">Logros</h2>
      <div className="grid grid-cols-2 gap-4">
        {ACHIEVEMENTS.map(ach => {
          const unlocked = userData.unlockedAchievements.includes(ach.id);
          return (
            <div key={ach.id} className={`rpg-card p-5 flex flex-col items-center ${!unlocked ? 'opacity-50 grayscale' : ''}`}>
              <div className="text-4xl mb-2">{ach.icon}</div>
              <h4 className="font-bold text-sm text-center">{ach.name}</h4>
              <p className="text-[10px] text-rpg-text-secondary text-center mt-1">{ach.description}</p>
              {unlocked && <span className="text-[10px] text-green-400 mt-2">✓ Desbloqueado</span>}
            </div>
          );
        })}
      </div>
      
      <div className="rpg-card p-5">
        <div className="flex justify-between items-center mb-4">
          <h3 className="font-bold">❄️ Streak Freeze</h3>
          <span className="text-cyan-400 font-bold">{userData.streakFreeze}</span>
        </div>
        <p className="text-xs text-rpg-text-secondary mb-3">Protege tu racha cuando pierdas un día. Cuesta 50 💎</p>
        <button 
          onClick={buyStreakFreeze}
          disabled={userData.gems < 50}
          className={`w-full py-3 rounded-xl font-bold ${userData.gems >= 50 ? 'bg-cyan-500/20 text-cyan-400' : 'bg-white/5 text-rpg-text-secondary'}`}
        >
          Comprar por 50 💎
        </button>
      </div>
    </div>
  );

  const renderHero = () => (
    <div className="space-y-6">
      <div className="flex flex-col items-center p-6 rpg-card">
        <div className="text-7xl mb-4">{userData.avatar}</div>
        <h2 className="font-heading font-bold text-2xl">{userData.name}</h2>
        <p className="text-rpg-text-secondary">{getLevelTitle(level)} Nivel {level}</p>
      </div>

      <div className="rpg-card p-5">
        <div className="flex justify-between items-center mb-4">
          <h3 className="font-bold">Tema</h3>
          <button
            onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
            className="px-4 py-2 rounded-lg bg-white/10"
          >
            {theme === 'dark' ? '🌙' : '☀️'}
          </button>
        </div>
      </div>

      {/* Tarjeta de copia de seguridad — la ÚNICA capa que sobrevive a TODO */}
      <div className="rpg-card p-4 space-y-3">
        <div className="flex items-start gap-3">
          <ShieldCheck size={22} className="text-cyan-400 mt-0.5 flex-shrink-0" />
          <div className="flex-1 min-w-0">
            <h3 className="font-bold">Copia de seguridad</h3>
            <p className="text-xs text-rpg-text-secondary mt-1">
              Tus datos viven en este navegador. Descarga una copia cada cierto tiempo y guárdala en Drive o iCloud:
              es la única forma de recuperarlos si se reinstala la app o se borra la caché.
            </p>
          </div>
        </div>
        <div className="flex flex-col sm:flex-row gap-2">
          <button
            onClick={exportFull}
            className="flex-1 py-2.5 rounded-lg bg-cyan-500/20 text-cyan-300 font-bold text-sm"
          >
            📥 Descargar copia completa
          </button>
          <label className="flex-1 py-2.5 rounded-lg bg-white/10 text-sm font-bold text-center cursor-pointer">
            📤 Restaurar
            <input type="file" className="hidden" onChange={importData} accept=".json" />
          </label>
        </div>
        <p className="text-[10px] text-rpg-text-secondary">
          Incluye: hábitos, progreso, <strong>objetivos del Coach</strong>, historial y configuración.
        </p>
        <p className="text-[10px] text-rpg-text-secondary">
          Última descarga: {(() => {
            const d = daysSinceLastDownload();
            if (d < 0) return 'nunca';
            if (d === 0) return 'hoy';
            if (d === 1) return 'hace 1 día';
            return `hace ${d} días`;
          })()}
        </p>
      </div>

      <div className="rpg-card p-1">
        <div className="flex items-center justify-between p-4">
          <div className="flex items-center gap-3"><Download size={20} className="text-cyan-400" /><span>Exportar Datos</span></div>
          <button onClick={exportData} className="px-4 py-2 rounded-lg bg-white/10 text-sm">Exportar</button>
        </div>
        <div className="h-px bg-white/5 mx-4" />
        <div className="flex items-center justify-between p-4">
          <div className="flex items-center gap-3"><Upload size={20} className="text-green-400" /><span>Importar Datos</span></div>
          <label className="px-4 py-2 rounded-lg bg-white/10 text-sm cursor-pointer">
            Importar
            <input type="file" className="hidden" onChange={importData} accept=".json" />
          </label>
        </div>
        <div className="h-px bg-white/5 mx-4" />
        <div className="flex items-center justify-between p-4">
          <div className="flex items-center gap-3"><RefreshCw size={20} className="text-red-400" /><span>Reiniciar Progreso</span></div>
          <button onClick={resetAll} className="px-4 py-2 rounded-lg bg-red-500/20 text-red-400 text-sm">Reiniciar</button>
        </div>
      </div>
      
      <div className="rpg-card p-1">
        <div className="px-4 pt-4 pb-2">
          <p className="font-bold">🧠 Datos del Coach</p>
          <p className="text-[10px] text-rpg-text-secondary">Objetivos, hábitos, historial y chat (independiente del modo manual)</p>
        </div>
        <div className="flex items-center justify-between p-4 pt-2">
          <div className="flex items-center gap-3"><Download size={18} className="text-cyan-400" /><span className="text-sm">Exportar Coach</span></div>
          <button onClick={exportCoach} className="px-4 py-2 rounded-lg bg-white/10 text-sm">Exportar</button>
        </div>
        <div className="h-px bg-white/5 mx-4" />
        <div className="flex items-center justify-between p-4">
          <div className="flex items-center gap-3"><Upload size={18} className="text-green-400" /><span className="text-sm">Importar Coach</span></div>
          <label className="px-4 py-2 rounded-lg bg-white/10 text-sm cursor-pointer">
            Importar
            <input type="file" className="hidden" onChange={importCoach} accept=".json" />
          </label>
        </div>
        <div className="h-px bg-white/5 mx-4" />
        <div className="flex items-center justify-between p-4">
          <div className="flex items-center gap-3"><RefreshCw size={18} className="text-red-400" /><span className="text-sm">Reiniciar Coach</span></div>
          <button onClick={resetCoach} className="px-4 py-2 rounded-lg bg-red-500/20 text-red-400 text-sm">Reiniciar</button>
        </div>
      </div>

      <div className="rpg-card p-1">
        <div className="flex items-center justify-between p-4">
          <span className="font-bold">Gestionar Hábitos</span>
          <button onClick={() => setShowHabitManager(true)} className="px-4 py-2 rounded-lg bg-white/10 text-sm">Abrir</button>
        </div>
      </div>

      {/* Mensajes diarios de motivación (pool editable + on/off) */}
      <div className="my-2">
        <MotivationSettings
          pool={motivation.pool}
          enabled={motivation.enabled}
          onUpdatePool={motivation.updatePool}
          onToggleEnabled={motivation.toggleEnabled}
        />
      </div>
      
      <div className="rpg-card p-1">
        <div className="flex items-center justify-between p-4">
          <div className="flex items-center gap-3"><span className="text-xl">📖</span><span className="font-bold">Guía: cómo funciona la app</span></div>
          <button onClick={() => setShowGuide(true)} className="px-4 py-2 rounded-lg bg-white/10 text-sm">Abrir</button>
        </div>
      </div>
      
      <div className="text-center text-xs text-rpg-text-secondary">
        {APP_VERSION}
      </div>
    </div>
  );
  const renderHabitManager = () => (
    <motion.div 
      initial={{ opacity: 0 }} 
      animate={{ opacity: 1 }} 
      exit={{ opacity: 0 }}
      className="fixed inset-0 z-[100] bg-black/80 flex items-center justify-center p-4"
    >
      <motion.div 
        initial={{ scale: 0.9 }} 
        animate={{ scale: 1 }} 
        exit={{ scale: 0.9 }}
        className="bg-rpg-card rounded-2xl w-full max-w-lg max-h-[80vh] overflow-hidden flex flex-col"
      >
        <div className="p-4 border-b border-white/10 flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-bold text-lg">Gestionar Hábitos</h3>
          <div className="flex gap-2 flex-wrap">
            <select
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value as any)}
              className="bg-black/40 border border-white/10 rounded-lg px-3 py-2 text-sm"
              title="Filtrar por categoría"
            >
              <option value="all">Todas las categorías</option>
              {HABIT_CATEGORIES.map(c => (
                <option key={c.id} value={c.id}>{c.icon} {c.name}</option>
              ))}
            </select>
            <select
              value={sortMode}
              onChange={(e) => setSortMode(e.target.value as any)}
              className="bg-black/40 border border-white/10 rounded-lg px-3 py-2 text-sm"
            >
              <option value="custom">Ordenar por...</option>
              <option value="name">Nombre</option>
              <option value="xp">XP</option>
              <option value="streak">Racha</option>
            </select>
            <button onClick={() => setShowHabitManager(false)} className="p-2">✕</button>
          </div>
        </div>
        <div className="flex-1 overflow-y-auto p-4 space-y-2">
          {getSortedHabits().map(habit => {
            const catMeta = CATEGORY_META[habit.category ?? CATEGORY_DEFAULT];
            return (
              <div key={habit.id} className="flex items-center gap-2 p-3 bg-black/20 rounded-xl">
                <div className="flex items-center gap-2 flex-1 min-w-0">
                  <span className="text-xl">{habit.icon}</span>
                  <div className="min-w-0">
                    <div className="text-sm font-medium truncate">{habit.name}</div>
                    <div className="text-[10px] text-rpg-text-secondary flex items-center gap-2">
                      <span>{HABIT_GROUPS.find(g => g.id === habit.group)?.name} • +{habit.xp} XP</span>
                      <span className={`inline-flex items-center gap-1 ${catMeta.color}`}>
                        {catMeta.icon} {catMeta.name}
                      </span>
                    </div>
                  </div>
                </div>
                <button onClick={() => moveHabit(habit.id, 'up')} className="p-2 hover:bg-white/10 rounded-lg"><ChevronUp size={18} /></button>
                <button onClick={() => moveHabit(habit.id, 'down')} className="p-2 hover:bg-white/10 rounded-lg"><ChevronDown size={18} /></button>
                <button onClick={() => { setEditingHabit(habit); setShowHabitManager(false); }} className="p-2 hover:bg-white/10 rounded-lg">✏️</button>
                <button onClick={() => { if(confirm('¿Eliminar?')) deleteHabit(habit.id); }} className="p-2 hover:bg-red-500/20 rounded-lg text-red-400">🗑️</button>
              </div>
            );
          })}
          {getSortedHabits().length === 0 && (
            <p className="text-center text-rpg-text-secondary text-sm py-6">
              No hay hábitos en esta categoría.
            </p>
          )}
        </div>
        <div className="p-4 border-t border-white/10">
          <button onClick={() => { setShowAddHabit(true); setShowHabitManager(false); }} className="w-full py-3 bg-cyan-500/20 text-cyan-400 rounded-xl font-bold">
            + Nueva Misión
          </button>
        </div>
      </motion.div>
    </motion.div>
  );

  // --- Render ---
  return (
    <div className="min-h-screen max-w-lg mx-auto pb-24 px-5 pt-8 select-none">
      {/* Modal diario de motivación (aparece antes de entrar a la app) */}
      <AnimatePresence>
        {motivation.showModal && (
          <MotivationModal message={motivation.message} onClose={motivation.dismiss} />
        )}
      </AnimatePresence>

      {/* Onboarding de copia de seguridad (solo la primera vez). */}
      <AnimatePresence>
        {showBackupOnboarding && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-[110] bg-black/80 flex items-center justify-center p-6"
            onClick={() => { dismissOnboarding(); setShowBackupOnboarding(false); }}
          >
            <motion.div
              initial={{ scale: 0.92, y: 10 }}
              animate={{ scale: 1, y: 0 }}
              exit={{ scale: 0.92, y: 10 }}
              onClick={(e) => e.stopPropagation()}
              className="rpg-card p-6 w-full max-w-sm"
            >
              <div className="flex items-center gap-2 mb-2">
                <ShieldCheck size={22} className="text-cyan-400" />
                <h3 className="font-bold text-lg">Tus datos están seguros… a medias</h3>
              </div>
              <p className="text-sm text-rpg-text-secondary mt-3">
                HabitQuest guarda tu progreso en este navegador. Si se borra la caché, se reinstala la app o cambias de dispositivo,
                <b> puedes perderlo todo</b>.
              </p>
              <p className="text-sm text-rpg-text-secondary mt-2">
                Desde <b>Héroe → Copia de seguridad</b> puedes descargar un archivo <code>.json</code> con tus hábitos, racha y gastos.
                Guárdalo en Drive o iCloud y, si pasa algo, restáuralo con un toque.
              </p>
              <div className="mt-4 flex gap-2">
                <button
                  onClick={() => { exportData(); dismissOnboarding(); setShowBackupOnboarding(false); }}
                  className="flex-1 py-2.5 rpg-gradient rounded-xl font-bold text-sm text-white"
                >
                  Descargar ahora
                </button>
                <button
                  onClick={() => { dismissOnboarding(); setShowBackupOnboarding(false); }}
                  className="px-4 py-2.5 rounded-xl bg-white/10 text-sm"
                >
                  Más tarde
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Banner-recordatorio: "X días sin copia". */}
      <AnimatePresence>
        {showBackupReminder && (
          <motion.div
            initial={{ opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            className="mb-4 rpg-card p-3 flex items-center gap-3 border border-amber-500/30"
          >
            <span className="text-xl">⏰</span>
            <div className="flex-1 text-xs">
              {(() => {
                const d = daysSinceLastDownload();
                return d < 0
                  ? <span>Aún no has descargado ninguna copia de seguridad.</span>
                  : <span>Hace <b>{d} días</b> desde tu última copia.</span>;
              })()}
            </div>
            <button
              onClick={() => { exportData(); setShowBackupReminder(false); }}
              className="px-3 py-1.5 rounded-lg bg-cyan-500/20 text-cyan-300 text-xs font-bold flex-shrink-0"
            >
              Descargar
            </button>
            <button
              onClick={() => { dismissReminder(); setShowBackupReminder(false); }}
              className="text-rpg-text-secondary text-xs flex-shrink-0"
              aria-label="Cerrar recordatorio"
            >
              ✕
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      <WhyPanel />

      <AnimatePresence>
        {activeTab === 'coach' && (
          <motion.div key="coach" initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
            <CoachView
              onGoManual={() => setActiveTab('home')}
              onOpenGuide={() => setShowGuide(true)}
              legacySnapshot={hydrated ? userData : undefined}
              manualMissions={{
                items: userData.habits.map((h) => ({
                  id: h.id,
                  name: h.name,
                  icon: h.icon,
                  done: h.completedDates.includes(today),
                })),
                onToggle: (id) => toggleHabit(id),
              }}
            />
          </motion.div>
        )}
        {activeTab === 'home' && <motion.div key="home" initial={{ opacity: 0 }} animate={{ opacity: 1 }}>{renderHome()}</motion.div>}
        {activeTab === 'stats' && <motion.div key="stats" initial={{ opacity: 0 }} animate={{ opacity: 1 }}>{renderStats()}</motion.div>}
        {activeTab === 'quests' && <motion.div key="quests" initial={{ opacity: 0 }} animate={{ opacity: 1 }}>{renderAchievements()}</motion.div>}
        {activeTab === 'hero' && <motion.div key="hero" initial={{ opacity: 0 }} animate={{ opacity: 1 }}>{renderHero()}</motion.div>}
      </AnimatePresence>

      {/* Versión visible en todas las pantallas (arriba de la nav) */}
      <div className="fixed bottom-20 left-0 right-0 max-w-lg mx-auto px-5 py-1 flex justify-between items-center text-[10px] text-rpg-text-secondary z-40 pointer-events-none tracking-wide">
        <span className="font-semibold">HabitQuest</span>
        <span className="font-mono tracking-wider">{APP_VERSION}</span>
      </div>

      <nav className="fixed bottom-0 left-0 right-0 max-w-lg mx-auto h-20 bg-rpg-card/80 backdrop-blur-lg border-t border-white/5 flex items-center justify-around z-50">
        <button onClick={() => setActiveTab('coach')} className={`flex flex-col items-center gap-1 px-3 py-2 ${activeTab === 'coach' ? 'text-white' : 'text-rpg-text-secondary'}`}><Home size={20} /><span className="text-[9px]">Inicio</span></button>
        <button onClick={() => setActiveTab('home')} className={`flex flex-col items-center gap-1 px-3 py-2 ${activeTab === 'home' ? 'text-white' : 'text-rpg-text-secondary'}`}><Sparkles size={20} /><span className="text-[9px]">Manual</span></button>
        <button onClick={() => setActiveTab('stats')} className={`flex flex-col items-center gap-1 px-3 py-2 ${activeTab === 'stats' ? 'text-white' : 'text-rpg-text-secondary'}`}><BarChart2 size={20} /><span className="text-[9px]">Stats</span></button>
        <button onClick={() => setActiveTab('quests')} className={`flex flex-col items-center gap-1 px-3 py-2 ${activeTab === 'quests' ? 'text-white' : 'text-rpg-text-secondary'}`}><Award size={20} /><span className="text-[9px]">Logros</span></button>
        <button onClick={() => setActiveTab('hero')} className={`flex flex-col items-center gap-1 px-3 py-2 ${activeTab === 'hero' ? 'text-white' : 'text-rpg-text-secondary'}`}><User size={20} /><span className="text-[9px]">Héroe</span></button>
      </nav>

      {/* Add/Edit Habit */}
      {(showAddHabit || editingHabit) && (
        <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} onClick={() => { setShowAddHabit(false); setEditingHabit(null); }} className="fixed inset-0 z-[100] bg-black/80 flex items-center justify-center p-6">
          <motion.div initial={{ scale: 0.9 }} animate={{ scale: 1 }} onClick={e => e.stopPropagation()} className="rpg-card p-6 w-full max-w-sm">
            <h3 className="font-bold text-xl mb-4">{editingHabit ? 'Editar' : 'Nueva Misión'}</h3>
            <div className="space-y-4">
              <input 
                type="text" 
                value={editingHabit ? editingHabit.name : newHabit.name} 
                onChange={e => editingHabit ? setEditingHabit({ ...editingHabit, name: e.target.value }) : setNewHabit({ ...newHabit, name: e.target.value })} 
                placeholder="Nombre de la misión" 
                className="w-full bg-black/40 border border-white/10 rounded-xl px-4 py-3 placeholder:text-rpg-text-secondary" 
              />
              <div>
                <label className="text-xs text-rpg-text-secondary mb-2 block">Icono</label>
                <div className="flex gap-2 flex-wrap">
                  {['📚', '🧘', '💧', '🏃', '💪', '🥗', '😴', '📝', '🎯', '🧠', '🎨', '✨', '⭐', '🔥', '🌬️', '📖', '🚿', '📥', '⚙️', '🌇'].map(icon => (
                    <button 
                      key={icon} 
                      onClick={() => editingHabit ? setEditingHabit({ ...editingHabit, icon }) : setNewHabit({ ...newHabit, icon })} 
                      className={`w-9 h-9 rounded-lg flex items-center justify-center text-lg ${(editingHabit?.icon || newHabit.icon) === icon ? 'bg-cyan-500/30 ring-2 ring-cyan-500' : 'bg-black/40'}`}
                    >{icon}</button>
                  ))}
                </div>
              </div>
              <div>
                <label className="text-xs text-rpg-text-secondary mb-2 block">XP</label>
                <div className="flex gap-2">
                  {[10, 15, 20, 25, 30].map(xp => (
                    <button 
                      key={xp} 
                      onClick={() => editingHabit ? setEditingHabit({ ...editingHabit, xp }) : setNewHabit({ ...newHabit, xp })} 
                      className={`flex-1 py-2 rounded-lg text-sm ${(editingHabit?.xp || newHabit.xp) === xp ? 'bg-cyan-500/30 ring-2 ring-cyan-500' : 'bg-black/40'}`}
                    >{xp}</button>
                  ))}
                </div>
              </div>
              <div>
                <label className="text-xs text-rpg-text-secondary mb-2 block">Grupo</label>
                <div className="grid grid-cols-2 gap-2">
                  {HABIT_GROUPS.map(g => (
                    <button
                      key={g.id}
                      onClick={() => editingHabit ? setEditingHabit({ ...editingHabit, group: g.id }) : setNewHabit({ ...newHabit, group: g.id })}
                      className={`py-2 px-3 rounded-lg text-xs flex items-center gap-1 ${(editingHabit?.group || newHabit.group) === g.id ? 'bg-cyan-500/30 ring-2 ring-cyan-500' : 'bg-black/40'}`}
                    >{g.icon} {g.name}</button>
                  ))}
                </div>
              </div>
              <div>
                <label className="text-xs text-rpg-text-secondary mb-2 block">Categoría</label>
                <div className="grid grid-cols-4 gap-2">
                  {HABIT_CATEGORIES.map(c => {
                    const active = (editingHabit?.category ?? newHabit.category) === c.id;
                    return (
                      <button
                        key={c.id}
                        onClick={() => editingHabit
                          ? setEditingHabit({ ...editingHabit, category: c.id })
                          : setNewHabit({ ...newHabit, category: c.id })}
                        title={c.name}
                        className={`py-2 px-2 rounded-lg text-base flex items-center justify-center ${active ? 'bg-cyan-500/30 ring-2 ring-cyan-500' : 'bg-black/40'}`}
                      >{c.icon}</button>
                    );
                  })}
                </div>
                <p className="text-[10px] text-rpg-text-secondary mt-1">
                  Para distinguir Deporte, Alimentación, etc. (distinto del momento del día)
                </p>
              </div>
            </div>
            <button 
              onClick={() => {
                if (editingHabit && editingHabit.name.trim()) {
                  editHabit(editingHabit.id, {
                    name: editingHabit.name,
                    icon: editingHabit.icon,
                    xp: editingHabit.xp,
                    group: editingHabit.group,
                    category: editingHabit.category ?? CATEGORY_DEFAULT,
                  });
                  setEditingHabit(null);
                } else if (newHabit.name.trim()) {
                  addHabit(newHabit.name.trim(), newHabit.icon, newHabit.xp, newHabit.group, newHabit.category);
                  setNewHabit({ name: '', icon: '✨', xp: 25, group: 'morning', category: CATEGORY_DEFAULT });
                  setShowAddHabit(false);
                }
              }} 
              disabled={editingHabit ? !editingHabit.name.trim() : !newHabit.name.trim()} 
              className="w-full py-3 rounded-xl font-bold mt-4 bg-cyan-500 disabled:opacity-50"
            >
              {editingHabit ? 'Guardar' : 'Crear'}
            </button>
          </motion.div>
        </motion.div>
      )}

      {/* Habit Manager Modal */}
      {showHabitManager && renderHabitManager()}

      {/* Context Menu */}
      {contextMenuHabit && (
        <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} onClick={() => setContextMenuHabit(null)} className="fixed inset-0 z-[100] bg-black/80 flex items-center justify-center">
          <motion.div initial={{ scale: 0.9 }} animate={{ scale: 1 }} className="rpg-card p-5 text-center w-64">
            <div className="text-4xl mb-2">{contextMenuHabit.icon}</div>
            <h4 className="font-bold mb-4">{contextMenuHabit.name}</h4>
            <p className="text-xs text-rpg-text-secondary mb-4">+{contextMenuHabit.xp} XP</p>
            <div className="space-y-2">
              <button onClick={() => { setEditingHabit(contextMenuHabit); setContextMenuHabit(null); }} className="w-full bg-cyan-500/20 text-cyan-400 py-3 rounded-xl">✏️ Editar</button>
              <button onClick={() => { deleteHabit(contextMenuHabit.id); setContextMenuHabit(null); }} className="w-full bg-red-500/20 text-red-400 py-3 rounded-xl">🗑️ Eliminar</button>
            </div>
          </motion.div>
        </motion.div>
      )}

      {/* Celebration */}
      {showCelebration && (
        <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60">
          <motion.div initial={{ scale: 0.9 }} animate={{ scale: 1 }} className="rpg-card p-8 text-center">
            <div className="text-6xl mb-4">✨</div>
            <h3 className="font-bold text-2xl mb-2">¡Misión Cumplida!</h3>
            <div className="flex gap-4 justify-center mb-4">
              <span className="bg-cyan-500/20 px-4 py-2 rounded-full text-cyan-400">+{showCelebration.xp} XP</span>
              {showCelebration.gems > 0 && <span className="bg-orange-500/20 px-4 py-2 rounded-full text-orange-400">+{showCelebration.gems} 💎</span>}
            </div>
            <button onClick={() => setShowCelebration(null)} className="w-full py-3 rounded-xl font-bold bg-cyan-500">Continuar</button>
          </motion.div>
        </motion.div>
      )}

      {/* Combo */}
      {showCombo && (
        <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} className="fixed bottom-40 left-1/2 -translate-x-1/2 z-[90] bg-gradient-to-r from-orange-500 to-red-500 px-6 py-3 rounded-full">
          <span className="font-bold text-white">🔥 COMBO x{comboCount}! +50% XP</span>
        </motion.div>
      )}

      {/* Level Up */}
      {isLevelUp && (
        <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60">
          <motion.div initial={{ scale: 0.8 }} animate={{ scale: 1 }} className="text-center">
            <div className="text-8xl mb-4">🎉</div>
            <h2 className="font-heading font-bold text-4xl mb-2">¡LEVEL UP!</h2>
            <p className="text-2xl text-cyan-400">Nivel {level}</p>
            <p className="text-lg text-rpg-text-secondary">{getLevelTitle(level)}</p>
          </motion.div>
        </motion.div>
      )}

      {/* Confetti */}
      {showConfetti && (
        <div className="fixed inset-0 z-[99] pointer-events-none">
          {Array.from({ length: 50 }).map((_, i) => (
            <motion.div
              key={i}
              initial={{ y: -20, x: Math.random() * 100 + 'vw', rotate: 0 }}
              animate={{ y: '100vh', rotate: Math.random() * 720 }}
              transition={{ duration: 2 + Math.random(), delay: Math.random() * 0.5 }}
              className="absolute w-3 h-3 rounded-full"
              style={{ backgroundColor: ['#00d4ff', '#ff6b6b', '#ffd93d', '#6bcb77', '#9b59b6'][Math.floor(Math.random() * 5)] }}
            />
          ))}
        </div>
      )}

      {/* Freeze Used */}
      {showFreezeUsed && (
        <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} onClick={() => setShowFreezeUsed(false)} className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60">
          <motion.div initial={{ scale: 0.9 }} animate={{ scale: 1 }} className="rpg-card p-6 text-center">
            <div className="text-5xl mb-4">❄️</div>
            <h3 className="font-bold text-xl mb-2">¡Streak Freeze Activado!</h3>
            <p className="text-rpg-text-secondary">Tu racha está protegida.</p>
            <button onClick={() => setShowFreezeUsed(false)} className="mt-4 px-6 py-2 bg-cyan-500 rounded-xl font-bold">Ok</button>
          </motion.div>
        </motion.div>
      )}

      {/* Add Button */}
      {activeTab === 'home' && (
        <button onClick={() => setShowAddHabit(true)} className="fixed bottom-28 right-5 w-14 h-14 rpg-gradient rounded-full shadow-lg flex items-center justify-center z-40">
          <Plus size={32} />
        </button>
      )}

      {/* Guía */}
      {showGuide && <GuideView open onClose={() => setShowGuide(false)} />}
    </div>
  );
}
