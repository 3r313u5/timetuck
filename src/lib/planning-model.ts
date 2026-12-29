import type { CalendarItem } from "./calendar-model.ts";
import type { ReorganizationState } from "./planning/reorganize-model.ts";

export interface Interval { start: string; end: string } // Instantes ISO, fin exclusivo.
export interface WeeklyWindow { weekday: number; start: string; end: string } // ISO 1=lunes; HH:mm.
export interface PlanningPreferences { timeZone: string; windows: WeeklyWindow[] }
export const defaultPlanningPreferences = (timeZone: string): PlanningPreferences => ({
  timeZone, windows: [1, 2, 3, 4, 5].map(weekday => ({ weekday, start: "09:00", end: "18:00" })),
});

export interface Reservation extends Interval {
  id: string;
  taskId: string | null;
  title: string;
  categoryId: string | null;
  timeZone: string;
  fixed: boolean;
  revision: number;
  deletedAt: string | null;
}
export interface SourceCoverage {
  id: string; name: string; selected: boolean; countsForAvailability: boolean;
  // La conexión puede estar suspendida aunque la fuente siga seleccionada.
  // Las proyecciones antiguas sin active conservan el comportamiento de selected.
  active?: boolean;
  timeZone: string | null; lastSyncedAt: string | null; lastError: string | null;
  coverage: Interval | null; refreshPending: boolean;
}
export interface PublicationView {
  reservationId: string; sourceId: string | null; calendarName: string;
  state: "synced" | "pending" | "conflict" | "error"; writable: boolean;
  // Sumar a la ocupación local incluso cuando la fuente publicada esté excluida.
  conflictIntervals?: Interval[];
}
export interface PlanningSnapshot {
  items: CalendarItem[]; reservations: Reservation[]; preferences: PlanningPreferences;
  sources: SourceCoverage[]; publications: PublicationView[];
  // Solo la lectura íntegra de la agenda permite reorganizar.
  reorganization?: ReorganizationState;
}
export interface SearchRequest {
  day: string; timeZone: string; durationMinutes: number; minimumMinutes: number;
  windows?: WeeklyWindow[]; taskId?: string | null;
  lateFrom?: string; reservationId?: string; // Continuación manual; la reserva conserva identidad y duración.
  // Para una reserva independiente. Con taskId se copian título y ámbito de la tarea.
  title?: string; categoryId?: string | null;
}
export interface ReplanRequest {
  day: string; timeZone: string; taskIds: string[]; minimumMinutes: number; windows?: WeeklyWindow[];
}
export interface ProposalRow {
  id: string; reservationId: string | null; taskId: string | null; title: string;
  categoryId: string | null; reservationRevision: number | null; taskRevision: number | null;
  before: Interval | null; after: Interval; minutes: number; dependsOn: string[];
  publication: PublicationView | null; warnings: string[]; lateByMinutes: number;
}
export interface PlanProposal {
  rows: ProposalRow[]; remainingMinutes: number; partialSearch: boolean; warnings: string[];
  manualAlternatives: ProposalRow[];
  lateSearches?: { taskId: string | null; reservationId: string | null; from: string; until: string }[];
}
export interface ConfirmRequest {
  commandId: string; request: SearchRequest | ReplanRequest; proposal: PlanProposal;
  selectedIds: string[]; acceptedLateIds: string[]; acceptIncompleteCoverage: boolean;
}
export interface ConfirmRow {
  id: string; status: "aplicada" | "obsoleta" | "ocupada" | "vencida" | "dependencia";
  reservationId: string | null; before: Interval | null; after: Interval | null;
  remainingMinutes: number | null; alternatives: ProposalRow[];
}
export interface ConfirmResult { rows: ConfirmRow[] }

export interface TimeSegment { id: string; start: string; end: string | null }
export interface Measurement {
  id: string; reservationId: string | null; taskId: string | null; title: string;
  categoryId: string | null; timeZone: string; revision: number;
  state: "running" | "paused" | "finalized"; needsReview: boolean;
  acceptedMinutes: number | null; attributionDay: string | null; segments: TimeSegment[];
}
export type TrackingCommand = { commandId: string } & (
  | { action: "start" | "manual"; taskId?: string | null; reservationId?: string | null;
      title: string; categoryId: string | null; timeZone: string; minutes?: number; day?: string }
  | { action: "pause" | "resume" | "finalize" | "correct"; measurementId: string; revision: number;
      minutes?: number; day?: string }
);
export interface WeeklyReport {
  categories: { categoryId: string | null; reservedMinutes: number; trackedMinutes: number }[];
  unplannedDeadlines: CalendarItem[]; unfinished: Measurement[];
}
export interface DurationSuggestion { minutes: number; samples: number }

export const planningRoutes = {
  snapshot: "/api/planning", preferences: "/api/planning/preferences", search: "/api/planning/search",
  reorganize: "/api/planning/reorganize",
  replan: "/api/planning/replan", confirm: "/api/planning/confirm", reservations: "/api/planning/reservations",
  tracking: "/api/tracking", trackingCommand: "/api/tracking/commands",
  report: "/api/tracking/report", suggestion: "/api/tracking/suggestion",
} as const;
