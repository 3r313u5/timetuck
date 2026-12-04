import { addDays, dayKey, validDay, validZone } from "../calendar-model.ts";
import type { CalendarItem, Schedule } from "../calendar-model.ts";
import type { Interval, PlanningSnapshot, SearchRequest } from "../planning-model.ts";
import {
  MINUTE, afterCivilDays, dayStart, freeSlots, iso, length, toInterval, toSpan, workingSpans,
} from "./intervals.ts";
import type { Span } from "./intervals.ts";

type WindowRequest = Pick<SearchRequest, "day" | "timeZone" | "windows">;
type AvailabilityOptions = { days?: number; deadline?: string; omitReservationIds?: readonly string[] };

function measuredSchedule(schedule: Schedule | null | undefined): Span | null {
  if (!schedule?.end || validDay(schedule.start) || validDay(schedule.end)) return null;
  const span = toSpan({ start: schedule.start, end: schedule.end });
  return span.start < span.end ? span : null;
}

function eventDays(schedule: Schedule, startOfDay: (day: string) => number): Span {
  const endDay = schedule.end && validDay(schedule.end) ? schedule.end : schedule.start;
  return {
    start: startOfDay(schedule.start),
    end: startOfDay(addDays(endDay, schedule.end && schedule.endExclusive ? 0 : 1)),
  };
}

export function taskDeadline(task: CalendarItem, fallbackZone = task.schedule?.timeZone ?? "Europe/Madrid"): string | null {
  if (!task.deadline) return null;
  return validDay(task.deadline)
    ? iso(dayStart(addDays(task.deadline, 1), task.deadlineZone ?? fallbackZone))
    : iso(Date.parse(task.deadline));
}

export function taskPendingMinutes(snapshot: PlanningSnapshot, task: CalendarItem): number | null {
  if (task.kind !== "task" || task.status === "done") return 0;
  if (task.estimateMinutes == null) return null;
  const legacy = measuredSchedule(task.schedule);
  let reserved = legacy ? length(legacy) : 0;
  for (const reservation of snapshot.reservations) {
    if (reservation.taskId === task.id && reservation.deletedAt == null) reserved += length(toSpan(reservation));
  }
  return Math.max(0, task.estimateMinutes - reserved / MINUTE);
}

export function createPlanningContext(snapshot: PlanningSnapshot, request: WindowRequest, now: Date, days: number) {
  const { day, timeZone } = request;
  if (!Number.isFinite(+now)) throw new RangeError("Reloj no válido.");
  const windows = request.windows ?? snapshot.preferences.windows;
  const working = workingSpans(day, days, timeZone, windows);
  const start = Math.max(+now, dayStart(day, timeZone));
  const end = dayStart(addDays(day, days), timeZone);
  const active = snapshot.sources.filter(source =>
    source.active !== false && source.selected && source.countsForAvailability);
  const sources = new Map(active.map(source => [source.id, source]));
  const commitments = snapshot.publications.flatMap(publication =>
    publication.state === "conflict" ? (publication.conflictIntervals ?? []).map(toSpan) : []);
  const missingZones = new Map<string, Span[]>();
  const boundaries = new Map<string, number>();
  function boundary(date: string, zone: string) {
    const key = zone + "/" + date;
    let instant = boundaries.get(key);
    if (instant == null) {
      instant = dayStart(date, zone);
      boundaries.set(key, instant);
    }
    return instant;
  }
  for (const item of snapshot.items) {
    const local = !item.sourceProvider || item.sourceProvider === "local";
    const source = item.sourceId ? sources.get(item.sourceId) : undefined;
    if (item.kind === "task") {
      const legacy = local && measuredSchedule(item.schedule);
      if (legacy) commitments.push(legacy);
      continue;
    }
    if ((!local && !source) || item.busy === false || !item.schedule) continue;
    const schedule = item.schedule;
    if (validDay(schedule.start)) {
      const sourceZone = source?.timeZone;
      const fallback = snapshot.preferences.timeZone;
      const zone = source ? (validZone(sourceZone) ? sourceZone : fallback) : schedule.timeZone ?? fallback;
      const block = eventDays(schedule, date => boundary(date, zone));
      if (source && !validZone(sourceZone)) {
        const spans = missingZones.get(source.id) ?? [];
        spans.push(block);
        missingZones.set(source.id, spans);
      }
      commitments.push(block);
    } else {
      const interval = measuredSchedule(schedule);
      if (interval) commitments.push(interval);
    }
  }

  function warnings(from: number, to: number): string[] {
    if (from >= to) return [];
    return active.flatMap(source => {
      const result: string[] = [];
      if (!source.lastSyncedAt) result.push(`${source.name}: cobertura desconocida (sin datos).`);
      else {
        const coverage = source.coverage && toSpan(source.coverage);
        if (!coverage || coverage.start > from || coverage.end < to) {
          result.push(`${source.name}: datos fuera del periodo cubierto.`);
        }
        if (source.lastError || source.refreshPending) {
          result.push(`${source.name}: última lectura correcta ${source.lastSyncedAt}; actualización pendiente.`);
        }
      }
      if (missingZones.get(source.id)?.some(span => span.start < to && from < span.end)) {
        result.push(`${source.name}: zona del calendario ausente; se usa la zona de la cuenta.`);
      }
      return result;
    });
  }

  // The snapshot producer resolves publication identity and leaves its single
  // authoritative interval in reservations, even for an excluded source.
  const reservations = snapshot.reservations.filter(reservation => reservation.deletedAt == null);
  return {
    start, end, working, commitments, warnings, reservations,
    taskLimit: (task: CalendarItem) => {
      const deadline = taskDeadline(task, snapshot.preferences.timeZone);
      return deadline == null ? Infinity : Date.parse(deadline);
    },
    lateWindows: (from: number) => {
      const day = dayKey(from, timeZone);
      return { from, to: afterCivilDays(from, 14, timeZone), working: workingSpans(day, 15, timeZone, windows) };
    },
  };
}

export function planningAvailability(
  snapshot: PlanningSnapshot, request: WindowRequest, now: Date, options: AvailabilityOptions = {},
): { slots: Interval[]; warnings: string[] } {
  const context = createPlanningContext(snapshot, request, now, options.days ?? 1);
  const end = options.deadline ? Math.min(context.end, Date.parse(options.deadline)) : context.end;
  const omit = new Set(options.omitReservationIds);
  const busy = context.commitments.concat(context.reservations.filter(r => !omit.has(r.id)).map(toSpan));
  return {
    slots: freeSlots(context.working, busy, context.start, end).map(toInterval),
    warnings: context.warnings(context.start, end),
  };
}
