/**
 * Modelo de dominio del "coach adaptativo" (HabitQuest v2).
 *
 * Filosofía: "Nunca abandones el objetivo. Adapta el camino."
 * El objetivo es estable; cambian duración, intensidad, momento y dificultad.
 *
 * Este módulo es 100 % puro (sin React, sin DOM) para poder testearlo en Node.
 */

export type DaySlot = 'morning' | 'midday' | 'afternoon' | 'night';

export type DayIntention = 'advance' | 'maintain' | 'recover';
export type TimeAvailable = 'little' | 'normal' | 'plenty';

/** Check-in matutino ultrarrápido (máx. 20–30 s). */
export interface DayCheckIn {
  date: string; // YYYY-MM-DD
  energy: number; // 1..10
  mood: number; // 1..10
  focus: number; // 1..10
  stress: number; // 1..10
  timeAvailable: TimeAvailable;
  intention: DayIntention;
  submittedAt?: string; // ISO
}

/** Modo del día que decide la dificultad del plan. */
export type DayMode = 'recovery' | 'minimal' | 'normal' | 'progress';

export type BehaviorCategory =
  | 'movement'
  | 'strength'
  | 'mobility'
  | 'reading'
  | 'learning'
  | 'mindfulness'
  | 'sleep'
  | 'nutrition'
  | 'order'
  | 'productivity'
  | 'other';

/**
 * Tipo de hábito:
 * - 'volume': cuantificable (leer 10 min) — hacer 5 es éxito parcial, no fracaso.
 * - 'binary': sí/no (tomar vitaminas) — se completa o no, sin medir volumen.
 */
export type BehaviorKind = 'volume' | 'binary';

/**
 * Reglas de cuándo aplica un hábito:
 * - undefined (o type 'daily'): todos los días.
 * - type 'days': solo los días de la semana indicados (0=domingo … 6=sábado).
 * - type 'weekly': N veces por semana, sin importar qué días (el coach reparte).
 */
export interface BehaviorSchedule {
  type?: 'days' | 'weekly';
  days?: number[];
  timesPerWeek?: number;
}

/**
 * Estrategias del hábito basadas en el bucle de Atomic Habits (todo opcional).
 * Son notas del propio usuario: NO afectan a la lógica ni a las métricas.
 *  - cue:      Señal — hacerlo obvio / invisible (dónde/cuándo aparece o se retira).
 *  - craving:  Anhelo — hacerlo atractivo (fórmula de la tentación) o ver sus costes.
 *  - response: Respuesta — reducir fricción / aumentarla al mal hábito.
 *  - reward:   Recompensa — hacerla satisfactoria o rendir cuentas (socio).
 */
export interface HabitStrategies {
  cue?: string;
  craving?: string;
  response?: string;
  reward?: string;
}

/** Un escalón de un comportamiento (Habit Installation). */
export interface BehaviorLevelDef {
  level: number; // 1-based
  minutes: number; // objetivo completo en minutos
  label?: string; // texto si no es genérico ("Abrir el libro")
  minimal?: number; // versión mínima de mantenimiento en minutos
  need?: number; // éxitos completos necesarios para consolidar (default 5)
  window?: number; // ventana de intentos (default 7)
}

/** Comportamiento concreto derivado de un objetivo (ej: "Caminar"). */
export interface Behavior {
  id: string;
  /** Asociación histórica opcional; los hábitos nuevos no necesitan objetivo contenedor. */
  goalId?: string;
  /** Estado propio del hábito. Si falta, se aplica compatibilidad con Goal.status. */
  status?: 'active' | 'paused' | 'completed';
  /** Duración prevista en días; undefined significa hábito sin fecha final. */
  durationDays?: number;
  /** Contexto antes guardado en Goal; ahora pertenece al hábito. */
  description?: string;
  /** Resultado amplio que antes se guardaba en Goal.title. */
  outcome?: string;
  area?: string;
  detail?: string;
  /** Siguientes hábitos sugeridos, antes almacenados en Goal.pipeline. */
  pipeline?: string[];
  templateId: string; // plantilla del catálogo que define su curva
  name: string;
  icon: string;
  category: BehaviorCategory;
  enabled: boolean; // true = ya introducido en el plan diario
  order: number; // orden de introducción
  introducedAt: string; // fecha de alta (YYYY-MM-DD)
  kind?: BehaviorKind; // por defecto 'volume'
  /** Micro-pasos de arranque (romper la resistencia inicial al empezar). */
  startRitual?: string[];
  schedule?: BehaviorSchedule; // undefined = todos los días
  strategies?: HabitStrategies; // bucle Atomic Habits (opcional)
  currentLevel: number; // nivel actual (1-based)
  preferredSlots: DaySlot[];
  /** Hora exacta preferida (minutos desde medianoche, ej: 540 = 09:00). Si no está definida, el plan usa la hora por defecto de la franja. */
  startMinute?: number;
  customLevels?: BehaviorLevelDef[]; // curva personalizada (opcional)
}

/** Objetivo del usuario en lenguaje natural ya estructurado. */
export interface Goal {
  id: string;
  raw: string; // "Quiero ponerme en forma"
  title: string; // nombre histórico del objetivo
  /** Resultado amplio que persigue el hábito (compatibilidad con Goal.title). */
  outcome?: string;
  area: string; // área canónica
  createdAt: string;
  status: 'active' | 'paused' | 'achieved';
  pipeline: string[]; // templateIds pendientes de introducir (¡no saturar!)
  /** Contexto libre del usuario para el coach IA (lesiones, horarios,
   *  preferencias, restricciones…). Solo lo lee el agente, nunca se muestra
   *  como parte del objetivo. */
  detail?: string;
}

export type ReasonCode =
  | 'work'
  | 'tired'
  | 'no_time'
  | 'outside'
  | 'family'
  | 'illness'
  | 'no_motivation'
  | 'distraction'
  | 'postpone' // elección explícita: dejarlo para mañana
  | 'other';

export type LogKind = 'full' | 'minimal' | 'excused' | 'miss';

/** Registro diario por comportamiento. */
export interface BehaviorLogEntry {
  date: string;
  behaviorId: string;
  kind: LogKind;
  minutes: number; // minutos reales (0 si no se hizo)
  dayMode: DayMode; // modo del plan ese día
  reasonCode?: ReasonCode;
  resilience?: boolean; // se completó pese a condiciones adversas
  plannedMinutes: number; // objetivo planificado ese día
}

/**
 * Comentario libre de un día ("qué pasó hoy").
 * Una nota por fecha; se edita y se sobrescribe.
 */
export interface DayNote {
  date: string; // YYYY-MM-DD
  text: string;
  updatedAt: string; // ISO
}

export type PlanPriority = 'essential' | 'important' | 'optional';
export type PlanItemStatus =
  | 'pending'
  | 'done_full'
  | 'done_minimal'
  | 'skipped'
  | 'rescheduled'
  | 'excused';

/** Elemento del plan diario. */
export interface PlanItem {
  id: string;
  behaviorId: string;
  goalId?: string;
  slot: DaySlot;
  startMinute: number; // minutos desde medianoche
  label: string; // "Lectura — 10 min"
  version: 'full' | 'minimal';
  minutes: number; // minutos planificados (full o mínimo)
  priority: PlanPriority;
  status: PlanItemStatus;
  reasonCode?: ReasonCode;
}

export interface DayPlan {
  date: string;
  mode: DayMode;
  headline: string;
  items: PlanItem[];
  coachNote?: string;
  updatedAt: string; // ISO
}

export type ProgressionAction = 'advance' | 'maintain' | 'reduce' | 'not_enough_data';

export interface LevelRecommendation {
  behaviorId: string;
  action: ProgressionAction;
  fromLevel: number;
  toLevel: number; // = fromLevel si no cambia
  fromMinutes: number;
  toMinutes: number;
  reason: string;
  message: string; // mensaje de coach (español, sin frases vacías)
}

export interface CoachCounters {
  resilienceWins: number;
  totalDone: number;
  totalMinimal: number;
  replans: number;
  consolidated: string[]; // behaviorIds consolidados
  xp: number; // XP acumulada del coach (para nivel/panel HOY)
  gems: number; // saldo único de gemas de la app
  streakFreeze: number; // congelaciones de racha disponibles
  legacyGamificationImported?: boolean; // evita reimportar saldos antiguos tras gastarlos
}

/** Memoria del usuario que la app construye con el tiempo. */
export interface UserMemory {
  reasonCounts: Partial<Record<ReasonCode, number>>;
  weakWeekdays: string[]; // claves '3' (0=domingo) detectadas como débiles
  lastInsights: string[];
  bestSlotByBehavior: Record<string, DaySlot>;
}

/**
 * La prioridad del día: UNA sola cosa que hace que el día valga.
 *
 * Regla de producto (aprendida de Monkway): el día no tiene una lista de
 * intenciones, tiene UNA. Es lo que se decide por la mañana y lo que se
 * marca al terminar. Opcionalmente se define qué es "suficiente" para no
 * convertirla en una meta inalcanzable.
 */
export interface DayPriority {
  date: string; // YYYY-MM-DD
  text: string; // "Caminar 10 min" — redactada como acción, no como deseo
  behaviorId?: string; // comportamiento del plan al que apunta (opcional)
  done: boolean;
  /** Qué cuenta como "hecho suficiente" (opcional). */
  enough?: string;
  updatedAt: string; // ISO
}

/**
 * Un hábito candidato que el usuario suelta sin decidir (el "cajón").
 * Todo lo que entra aquí es un HÁBITO (algo que quieres repetir), no una tarea.
 */
export interface InboxItem {
  id: string;
  text: string; // lo que escribió el usuario ("caminar por la tarde")
  templateId?: string; // plantilla del catálogo detectada (si la hubo)
  name: string; // nombre del hábito propuesto
  icon: string;
  createdAt: string; // ISO
  status: 'pending' | 'promoted' | 'dropped';
  goalId?: string; // objetivo al que se promovió
}

/** Estado completo y persistible del motor adaptativo. */
export interface CoachState {
  version: number;
  goals: Goal[];
  behaviors: Behavior[];
  logs: BehaviorLogEntry[];
  checkins: DayCheckIn[];
  plans: Record<string, DayPlan>; // por fecha
  notes: DayNote[]; // comentario del día (uno por fecha)
  /** Prioridad del día, por fecha (UNA por día). */
  priorities: Record<string, DayPriority>;
  /** Cajón de hábitos candidatos (capturar sin decidir). */
  inbox: InboxItem[];
  /** Último briefing matutino mostrado: fecha + texto final (motor o IA).
   *  Evita regenerarlo y volver a llamar a la IA el mismo día. */
  brief?: { date: string; text: string };
  counters: CoachCounters;
  memory: UserMemory;
  chat: ChatMessage[]; // conversación ACTIVA con el coach (en curso)
  conversations: Conversation[]; // conversaciones CERRADAS (histórico para análisis del LLM)
}

/** Eventos de gamificación generados por el motor (para integrar con XP actual). */
export interface CoachEvent {
  type: 'done' | 'resilience' | 'consolidated' | 'consistency_week' | 'replan';
  xp: number;
  gems: number;
  icon: string;
  title: string;
  message: string;
}

export type CoachInsightType = 'schedule_change' | 'reason_pattern' | 'sleep_relation';

export interface CoachInsight {
  type: CoachInsightType;
  severity: 'info' | 'suggestion';
  message: string;
  data?: Record<string, unknown>;
}

export interface CoachReply {
  action: 'rescheduled' | 'reduced' | 'excused' | 'kept_minimal' | 'mode_change';
  message: string;
  plan: DayPlan;
  events: CoachEvent[];
}

/** Mensaje de la conversación con el coach. */
export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  ts: string; // ISO
}

/** Un hecho relevante extraído del texto del usuario en una conversación.
 *  Se muestra como tag en Insights y se inyecta al SYSTEM_PROMPT para que el
 *  LLM tenga contexto personal (trabajo, familia, horarios que rinde...).
 *  Determinista, no requiere API: lo extrae el motor al archivar la conversación. */
export interface ExtractedFact {
  category: 'work' | 'family' | 'health' | 'travel' | 'time_pref' | 'place' | 'activity_pref' | 'obstacle';
  /** Frase corta legible ("Trabaja en remoto / desde casa"). */
  text: string;
  /** Fecha ISO de la conversación de la que salió (YYYY-MM-DD). */
  sourceDate: string;
}

/** Una conversación cerrada con el coach. Persistida en Appwrite para que el
 *  LLM pueda analizarlas en futuras sesiones (tendencias, motivos, ánimos).
 *  Solo guardamos metadata ligera + mensajes para análisis retrospectivo;
 *  la conversación activa (en curso) sigue viviendo en `state.chat`. */
export interface Conversation {
  id: string;
  startedAt: string;
  endedAt: string;
  messageCount: number;
  /** Primer mensaje del usuario en la conversación (para identificar el tema). */
  firstUserMessage: string;
  /** Motivo más repetido en los "no puedo" de esta conversación (si aplica). */
  topReason?: ReasonCode;
  /** Ánimo detectado en la conversación (heurística ligera, opcional). */
  mood?: 'positive' | 'neutral' | 'frustrated' | 'tired' | 'proud';
  /** Hechos deterministas extraídos del texto del usuario (contexto personal).
   *  Puede faltar en conversaciones muy viejas (migramos al vuelo). */
  facts?: ExtractedFact[];
  messages: ChatMessage[]; // contenido completo para análisis
}
