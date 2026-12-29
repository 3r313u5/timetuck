import type { CalendarItem } from "../calendar-model.ts";
import type { Interval, Measurement, PlanningPreferences, PublicationView, Reservation, SourceCoverage } from "../planning-model.ts";

export type MeasurementGuard = Pick<Measurement, "id" | "revision" | "taskId" | "reservationId" | "state" | "needsReview">;
export interface ReorganizationState {
  // La consulta de origen incluye identidades externas que no presenta la agenda.
  localItemIds: string[];
  measurements: MeasurementGuard[];
  last: ReorganizationReceipt | null;
  deleted: Reservation[]; // Solo las bajas de la última aplicación, para comprobar su inversa.
}

export interface OriginChoice {
  reservationId: string;
  unstarted: boolean;
  allowUnscheduled: boolean;
}
export interface TaskChoice {
  taskId: string;
  includePending: boolean;
  split: boolean;
  startToday: boolean;
  origins: OriginChoice[];
}
export interface EventEnd { itemId: string; end: string }
export interface ReorganizeRequest {
  day: string;
  timeZone: string;
  start: string; // Instante anclado al mostrar la previa, en minutos completos.
  startMode: "now" | "time";
  energy: "low" | "medium" | "high";
  priorityId: string | null;
  stepMinutes: number;
  minimumMinutes: number;
  todayLimit: number | null;
  breakMinutes: number;
  tasks: TaskChoice[];
  eventEnds: EventEnd[];
}

export interface OriginPlan {
  reservationId: string | null; // null identifica el saldo de la bandeja.
  before: Interval | null;
  minutes: number;
  destinations: Interval[];
  remaining: number;
  reason: string | null;
}
export interface TaskPlan {
  taskId: string;
  title: string;
  revision: number;
  deadline: string | null;
  pending: number;
  released: number;
  protectedMinutes: number;
  today: number;
  later: number;
  remaining: number;
  origins: OriginPlan[];
}
export type Revision = [id: string, revision: number];
export interface ReorganizationProposal {
  basis: {
    lastId: string | null;
    preferences: PlanningPreferences;
    sources: SourceCoverage[];
    items: Revision[];
    reservations: Revision[];
    measurements: MeasurementGuard[];
    publications: PublicationView[];
  };
  tasks: TaskPlan[];
  days: { day: string; minutes: number }[];
  pause: Interval | null;
  warnings: string[];
  needsPermission: string[];
  problem: string | null;
  changed: boolean;
}

export type ReorganizeCommand = { commandId: string } & (
  | { action: "apply"; request: ReorganizeRequest; proposal: ReorganizationProposal }
  | { action: "undo"; operationId: string }
);

export interface ReservationChange {
  before: Reservation | null;
  after: Reservation;
  unstarted: boolean;
}
export interface TaskBalance {
  task: Pick<CalendarItem, "id" | "revision" | "title" | "estimateMinutes" | "categoryId" | "schedule" | "deadline" | "deadlineZone">;
  before: number;
  after: number;
}
export interface ReorganizationReceipt {
  commandId: string;
  action: "apply" | "undo";
  sequence: number;
  day: string;
  timeZone: string;
  at: string;
  changes: ReservationChange[];
  balances: TaskBalance[];
  otherReservations: Revision[];
  measurements: MeasurementGuard[];
  eventEnds: (EventEnd & { revision: number })[];
}

export class ReorganizationError extends Error {
  readonly status: number;
  constructor(message: string, status = 409) {
    super(message);
    this.status = status;
  }
}

export function changedPlan(): never {
  throw new ReorganizationError("La agenda o la hora han cambiado. Actualiza la propuesta y vuelve a revisarla.");
}
