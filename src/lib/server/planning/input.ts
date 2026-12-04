import { validDay, validZone } from "../../calendar-model.ts";
import type { ConfirmRequest, Interval, PlanningPreferences, PublicationView, ReplanRequest, SearchRequest, WeeklyWindow } from "../../planning-model.ts";
import { HttpError } from "../http.ts";

type Input = Record<string, unknown>;
export type PublicationTarget = Pick<PublicationView, "sourceId" | "calendarName" | "writable">;
export interface EditReservation {
  commandId: string; revision: number; fixed?: boolean; title?: string; interval?: Interval; timeZone?: string;
  publication?: PublicationTarget | null; acceptLate?: boolean; acceptIncompleteCoverage?: boolean;
}

export const invalidPlanning = (message: string) => new HttpError(400, message, "invalid_planning");
const invalidInput = () => invalidPlanning("Revisa los datos de planificación.");
export function idInput(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 200) throw invalidInput();
  return value;
}
function integer(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) throw invalidInput();
  return value;
}
function titleInput(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.length > 512) throw invalidInput();
  return value.trim();
}
function bool(value: unknown) {
  if (typeof value !== "boolean") throw invalidInput();
  return value;
}
function object(value: unknown): Input {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidInput();
  return value as Input;
}
function optional<T>(value: unknown, parse: (value: unknown) => T) {
  return value === undefined ? undefined : parse(value);
}
function nullableId(value: unknown) { return value === null ? null : idInput(value); }
function list<T>(value: unknown, parse: (entry: unknown) => T): T[] {
  if (!Array.isArray(value)) throw invalidInput();
  return value.map(parse);
}
function zone(value: unknown) {
  if (!validZone(value)) throw invalidPlanning("Elige una zona horaria IANA válida.");
  return value;
}
function minutesText(value: unknown, end: boolean) {
  if (typeof value !== "string" || (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value) && !(end && value === "24:00"))) {
    throw invalidPlanning("Revisa las horas de las franjas.");
  }
  return value;
}
function weeklyWindows(value: unknown): WeeklyWindow[] {
  return list(value, entry => {
    const window = object(entry);
    const weekday = integer(window.weekday);
    if (weekday > 7) throw invalidPlanning("Revisa el día de la franja.");
    return { weekday, start: minutesText(window.start, false), end: minutesText(window.end, true) };
  });
}
export function preferencesInput(value: Input): PlanningPreferences {
  return { timeZone: zone(value.timeZone), windows: weeklyWindows(value.windows) };
}
function requestWindow(value: Input) {
  if (typeof value.day !== "string" || !validDay(value.day)) throw invalidPlanning("Elige un día válido.");
  return { day: value.day, timeZone: zone(value.timeZone), minimumMinutes: integer(value.minimumMinutes),
    windows: optional(value.windows, weeklyWindows) };
}
function instant(value: unknown) {
  if (typeof value !== "string" || !validDay(value.slice(0, 10))
    || !/^T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value.slice(10))
    || !Number.isFinite(Date.parse(value))) throw invalidPlanning("Indica un instante con desfase horario.");
  return new Date(value).toISOString();
}
function intervalInput(value: unknown): Interval {
  const raw = object(value);
  const start = instant(raw.start);
  const end = instant(raw.end);
  if (Date.parse(end) <= Date.parse(start)) throw invalidPlanning("El fin debe ser posterior al inicio.");
  return { start, end };
}
export function searchInput(value: Input): SearchRequest {
  const input = {
    ...requestWindow(value), durationMinutes: integer(value.durationMinutes), taskId: optional(value.taskId, nullableId),
    title: optional(value.title, titleInput), categoryId: optional(value.categoryId, nullableId),
    lateFrom: optional(value.lateFrom, instant), reservationId: value.reservationId == null ? undefined : idInput(value.reservationId),
  };
  if ((input.reservationId && !input.lateFrom) || (input.lateFrom && !input.taskId && !input.reservationId)) throw invalidInput();
  return input;
}
export function replanInput(value: Input): ReplanRequest {
  return { ...requestWindow(value), taskIds: [...new Set(list(value.taskIds, idInput))] };
}
function opaqueId(value: unknown) {
  if (typeof value !== "string" || !value || value.length > 1000) throw invalidInput();
  return value;
}
export function confirmInput(value: Input): ConfirmRequest {
  const request = object(value.request);
  const proposal = object(value.proposal);
  for (const raw of [...list(proposal.rows, object), ...list(proposal.manualAlternatives, object)]) {
    opaqueId(raw.id);
    list(raw.dependsOn, opaqueId);
  }
  return {
    commandId: idInput(value.commandId), request: "taskIds" in request ? replanInput(request) : searchInput(request),
    // El servidor autentica el DTO íntegro antes de consumir sus precondiciones.
    proposal: proposal as unknown as ConfirmRequest["proposal"],
    selectedIds: list(value.selectedIds, opaqueId), acceptedLateIds: list(value.acceptedLateIds, opaqueId),
    acceptIncompleteCoverage: bool(value.acceptIncompleteCoverage),
  };
}
function publicationInput(value: unknown): PublicationTarget | null {
  if (value === null) return null;
  const raw = object(value);
  if (typeof raw.calendarName !== "string") throw invalidInput();
  return { sourceId: nullableId(raw.sourceId), calendarName: raw.calendarName, writable: bool(raw.writable) };
}
export function editInput(value: Input): EditReservation {
  return {
    commandId: idInput(value.commandId), revision: integer(value.revision),
    fixed: optional(value.fixed, bool), title: optional(value.title, titleInput), interval: optional(value.interval, intervalInput),
    timeZone: optional(value.timeZone, zone), publication: optional(value.publication, publicationInput),
    acceptLate: optional(value.acceptLate, bool), acceptIncompleteCoverage: optional(value.acceptIncompleteCoverage, bool),
  };
}
export function deleteInput(value: Input): Pick<EditReservation, "commandId" | "revision" | "publication"> {
  return { commandId: idInput(value.commandId), revision: integer(value.revision), publication: optional(value.publication, publicationInput) };
}
