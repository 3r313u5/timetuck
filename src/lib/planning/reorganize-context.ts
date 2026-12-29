import { addDays, dayKey, localTime, occursOn, validDay, validZone, wallTimeInstant, weekStart } from "../calendar-model.ts";
import type { CalendarItem, Schedule } from "../calendar-model.ts";
import type { Measurement, PlanningSnapshot, Reservation, SourceCoverage } from "../planning-model.ts";
import { createPlanningContext, taskDeadline, taskPendingMinutes } from "./availability.ts";
import { civilDayEnds, compareId, dayStart, iso, length, MINUTE, overlaps, toSpan } from "./intervals.ts";
import type { Span } from "./intervals.ts";
import { changedPlan, ReorganizationError } from "./reorganize-model.ts";
import type { EventEnd, MeasurementGuard, ReorganizationState, Revision } from "./reorganize-model.ts";

export const byId = (a: { id: string }, b: { id: string }) => compareId(a.id, b.id);
export const byTime = (a: Reservation, b: Reservation) => Date.parse(a.start) - Date.parse(b.start) || byId(a, b);
export const minutes = (span: Span) => length(span) / MINUTE;
export const nextMinute = (now: Date) => iso((Math.floor(+now / MINUTE) + 1) * MINUTE);

export function measurementGuards(measurements: Measurement[]): MeasurementGuard[] {
  return measurements.filter(row => row.taskId || row.reservationId)
    .map(({ id, revision, taskId, reservationId, state, needsReview }) =>
      ({ id, revision, taskId, reservationId, state, needsReview })).sort(byId);
}

export function localIdentity(item: CalendarItem) {
  return (!item.sourceProvider || item.sourceProvider === "local") && item.sourceId == null && item.externalId == null
    && item.externalEtag == null && item.externalUpdatedAt == null && !item.conflictRemote
    && (!item.syncStatus || item.syncStatus === "synced");
}

export function hasReorganizationState(snapshot: PlanningSnapshot): snapshot is PlanningSnapshot & { reorganization: ReorganizationState } {
  const state = snapshot.reorganization;
  return !!state && Array.isArray(state.localItemIds) && Array.isArray(state.measurements) && Array.isArray(state.deleted)
    && (state.last === null || (!!state.last && Array.isArray(state.last.changes) && Array.isArray(state.last.balances)
      && Array.isArray(state.last.eventEnds)));
}

export function requireState(snapshot: PlanningSnapshot): ReorganizationState {
  if (!hasReorganizationState(snapshot)) {
    throw new ReorganizationError("Faltan datos de la agenda. Actualízala antes de reorganizar.");
  }
  return snapshot.reorganization;
}

function measured(schedule?: Schedule | null) {
  if (!schedule?.end || validDay(schedule.start) || validDay(schedule.end)) return null;
  const span = toSpan({ start: schedule.start, end: schedule.end });
  return span.start < span.end ? span : null;
}

function week(day: string, zone: string) {
  const monday = addDays(weekStart(day), 7);
  const count = (Date.parse(monday) - Date.parse(day)) / 86_400_000;
  const start = dayStart(day, zone);
  const ends = civilDayEnds(day, count, zone);
  return { start, end: ends[count - 1], ends, count };
}

function counted(source: SourceCoverage) {
  return source.selected && source.countsForAvailability && source.active !== false;
}

function openAppointment(item: CalendarItem) {
  return item.kind === "event" && item.busy !== false && item.schedule && !item.schedule.end
    && !validDay(item.schedule.start);
}

export function reorganizeOptions(snapshot: PlanningSnapshot, now: Date) {
  const state = requireState(snapshot);
  const timeZone = snapshot.preferences.timeZone;
  const day = dayKey(now, timeZone);
  const horizon = week(day, timeZone);
  const today = { start: horizon.start, end: horizon.ends[0] };
  const local = new Set(state.localItemIds);
  const published = new Set(snapshot.publications.map(link => link.reservationId));
  const measuredIds = new Set(state.measurements.map(row => row.reservationId));
  const unfinished = state.measurements.filter(row => row.needsReview || row.state !== "finalized");
  const inProgress = new Set(unfinished.map(row => row.taskId));
  const runningBlocks = new Set(unfinished.map(row => row.reservationId));
  const reservations = snapshot.reservations.filter(row => !row.deletedAt).sort(byTime);
  const deadlines = new Map<string, string>();
  function deadlineFor(task: CalendarItem) {
    if (!validDay(task.deadline)) return taskDeadline(task, timeZone);
    const key = (task.deadlineZone ?? timeZone) + "/" + task.deadline;
    const deadline = deadlines.get(key) ?? taskDeadline(task, timeZone)!;
    deadlines.set(key, deadline);
    return deadline;
  }
  const tasks = snapshot.items.filter(item => item.kind === "task").map(task => {
    const rows = reservations.filter(row => row.taskId === task.id);
    const legacy = measured(task.schedule);
    const intervals = rows.map(toSpan);
    if (legacy) intervals.push(legacy);
    const pending = taskPendingMinutes(snapshot, task);
    const reserved = intervals.reduce((total, span) => total + minutes(span), 0);
    const deadline = deadlineFor(task);
    // Hoy muestra el día escrito de un plazo civil. Su límite absoluto puede
    // caer en otro día de la franja. También ofrecer la tarea ese último día.
    const due = task.deadline === day || (!!deadline && dayKey(Date.parse(deadline) - Number(validDay(task.deadline)), timeZone) === day);
    const forToday = occursOn(task, day, timeZone) || due || rows.some(row => overlaps(toSpan(row), today));
    let reason: string | null = null;
    if (!local.has(task.id) || !localIdentity(task) || !task.revision) reason = "Origen externo o sin verificar";
    else if (task.status !== "open") reason = "Tarea hecha";
    else if (inProgress.has(task.id) || rows.some(row => runningBlocks.has(row.id))) reason = "Medición activa, pausada o por revisar";
    else if (intervals.some(span => span.start <= +now && +now < span.end)) reason = "Trabajo en curso";
    else if (pending == null) reason = "Por estimar";
    else if (intervals.some(span => !Number.isSafeInteger(minutes(span)) || minutes(span) <= 0)
      || !Number.isSafeInteger(pending)) reason = "Duración con fracciones de minuto";
    else if (reserved + pending !== task.estimateMinutes) reason = "Hay más minutos reservados que estimados";
    const blocks = rows.map(row => {
      const span = toSpan(row);
      const past = span.end <= +now;
      const protection = published.has(row.id) ? "Vinculada a Google"
        : measuredIds.has(row.id) ? "Tiene una medición"
          : row.fixed ? "Reserva fija"
            : span.start < today.start || span.end > today.end ? "Fuera de hoy"
              : !past && span.start <= +now ? "En curso" : reason;
      return { row, past, protection };
    });
    return { task, pending, reserved, legacy, forToday, deadline, reason, blocks };
  }).sort((a, b) => Number(b.forToday) - Number(a.forToday)
    || (a.deadline ? Date.parse(a.deadline) : Infinity) - (b.deadline ? Date.parse(b.deadline) : Infinity)
    || byId(a.task, b.task));
  const sources = new Set(snapshot.sources.filter(counted).map(source => source.id));
  const events = snapshot.items.filter(item => openAppointment(item) && (!item.sourceId || sources.has(item.sourceId))
    && !item.conflictRemote && dayKey(item.schedule!.start, timeZone) >= day
    && dayKey(item.schedule!.start, timeZone) <= addDays(day, horizon.count - 1)).sort(byId);
  const independent = reservations.filter(row => !row.taskId && overlaps(toSpan(row), today));
  return { day, timeZone, tasks, events, independent };
}

export type ReorganizeOptions = ReturnType<typeof reorganizeOptions>;

export function wallInstant(day: string, time: string, zone: string) {
  try { return wallTimeInstant(day, time, zone); }
  catch (error) {
    throw new ReorganizationError(error instanceof Error ? error.message : "Revisa la hora elegida.", 400);
  }
}

// Solo se completa el intervalo en esta proyección. La cita original nunca se edita.
function occupiedItems(snapshot: PlanningSnapshot, day: string, horizon: ReturnType<typeof week>, ends: EventEnd[]) {
  const zone = snapshot.preferences.timeZone;
  const sources = new Map(snapshot.sources.filter(counted).map(source => [source.id, source]));
  const endById = new Map(ends.map(value => [value.itemId, value.end]));
  const items: CalendarItem[] = [];
  const revisions: Revision[] = [];
  const uncertain = new Map<string, Set<string>>();
  const warnings = new Set<string>();
  const lastDay = addDays(day, horizon.count - 1);
  for (const item of snapshot.items.slice().sort(byId)) {
    const source = item.sourceId ? sources.get(item.sourceId) : undefined;
    if (item.sourceId && !source) continue;
    if (item.busy === false && !item.conflictRemote) continue;
    const before = items.length;
    const project = (schedule: Schedule | null | undefined, remote: boolean) => {
      if (!schedule) return;
      const isTask = !remote && item.kind === "task";
      if (isTask && !measured(schedule)) return;
      const allDay = validDay(schedule.start);
      if (allDay) {
        // Una fecha civil de otra zona puede alcanzar la víspera o el día siguiente.
        if (schedule.start > addDays(lastDay, 2) || (schedule.end ?? schedule.start) < addDays(day, -2)) return;
        if (source && !validZone(source.timeZone)) {
          const affected = uncertain.get(source.name) ?? new Set<string>();
          for (let i = 0; i < horizon.count; i++) {
            const date = addDays(day, i);
            if (occursOn({ ...item, schedule }, date, zone)) affected.add(date);
          }
          if (affected.size) uncertain.set(source.name, affected);
        }
      } else {
        const start = Date.parse(schedule.start);
        if (start >= horizon.end) return;
        if (!schedule.end) {
          const date = dayKey(start, zone);
          if (date < day || date > lastDay) return;
          const limit = horizon.ends[(Date.parse(date) - Date.parse(day)) / 86_400_000];
          const chosen = !remote && !item.conflictRemote ? endById.get(item.id) : undefined;
          if (chosen) {
            if (Date.parse(chosen) <= start || Date.parse(chosen) > limit
              || wallInstant(date, localTime(chosen, zone), zone) !== chosen) {
              throw new ReorganizationError("El fin aclarado debe ser posterior al inicio y del mismo día.", 400);
            }
            endById.delete(item.id);
          } else warnings.add(item.title + " no tiene fin. Se protege hasta medianoche.");
          schedule = { ...schedule, precision: "range", end: chosen ?? iso(limit), endExclusive: true };
        }
        if (Date.parse(schedule.end!) <= horizon.start) return;
      }
      items.push({ ...item, kind: "event", busy: true, schedule,
        sourceProvider: source ? item.sourceProvider : "local" });
    };
    project(item.schedule, false);
    project(item.conflictRemote?.schedule, true);
    if (items.length > before) revisions.push([item.id, item.revision ?? 0]);
  }
  if (endById.size) changedPlan();
  return { items, revisions, uncertain, warnings };
}

export function reorganizationCalendar(snapshot: PlanningSnapshot, day: string, ends: EventEnd[]) {
  const { timeZone } = snapshot.preferences;
  const horizon = week(day, timeZone);
  const { items, revisions, uncertain, warnings } = occupiedItems(snapshot, day, horizon, ends);
  const context = createPlanningContext({ ...snapshot, items }, { day, timeZone }, new Date(horizon.start), horizon.count);
  let from = horizon.start;
  let until = horizon.end;
  let coverageLimited = false;
  for (const source of snapshot.sources.slice().sort(byId)) {
    if (!source.selected || !source.countsForAvailability) {
      warnings.add(source.name + " se excluye de la disponibilidad.");
      continue;
    }
    const coverage = source.coverage && toSpan(source.coverage);
    const issue = source.lastError ? "error de lectura" : source.refreshPending ? "actualización pendiente"
      : !counted(source) || !source.lastSyncedAt || !coverage || !(coverage.start < coverage.end)
        ? "sin cobertura verificada" : null;
    if (issue || !coverage) {
      warnings.add(source.name + " · " + issue + ". No se usan sus horas sin verificar.");
      until = from;
      coverageLimited = true;
    } else {
      from = Math.max(from, coverage.start);
      until = Math.min(until, coverage.end);
      if (coverage.start > horizon.start || coverage.end < horizon.end) {
        warnings.add(source.name + " solo cubre parte de la semana. Se descartan las horas sin datos.");
        coverageLimited = true;
      }
    }
  }
  const days = horizon.ends.map((end, i) => {
    const start = i === 0 ? horizon.start : horizon.ends[i - 1];
    const date = addDays(day, i);
    const missing = [...uncertain].filter(([, dates]) => dates.has(date));
    for (const [name] of missing) warnings.add(name + " no tiene zona verificada para el " + date + ".");
    if (missing.length) coverageLimited = true;
    const working = missing.length ? [] : context.working.map(span => ({
      start: Math.max(start, span.start, from), end: Math.min(end, span.end, until),
    })).filter(span => span.start < span.end);
    return { day: date, start, end, working };
  });
  return { ...context, days, revisions, coverageLimited, notices: [...warnings].sort(compareId) };
}

// Las tarjetas normales ya detectan intervalos medibles. Para las reservas del
// último plan también cuentan el otro lado de un conflicto y las citas sin fin.
// Una aclaración solo sigue siendo válida para la misma revisión de esa cita.
export function reorganizationClashes(snapshot: PlanningSnapshot) {
  const last = hasReorganizationState(snapshot) && snapshot.reorganization.last;
  const clashes = new Set<string>();
  if (!last) return clashes;
  const sources = new Set(snapshot.sources.filter(counted).map(source => source.id));
  const items = snapshot.items.filter(item => (openAppointment(item) || item.conflictRemote)
    && (!item.sourceId || sources.has(item.sourceId)));
  if (!items.length) return clashes;
  const ends = last.eventEnds.filter(end => items.some(item => item.id === end.itemId && item.revision === end.revision
    && openAppointment(item) && !item.conflictRemote));
  const { commitments } = reorganizationCalendar({
    ...snapshot, items, publications: [], preferences: { timeZone: last.timeZone, windows: [] },
  }, last.day, ends);
  const affected = new Set(last.changes.map(change => change.after.id));
  for (const row of snapshot.reservations) {
    if (!row.deletedAt && affected.has(row.id) && commitments.some(span => overlaps(toSpan(row), span))) clashes.add(row.id);
  }
  return clashes;
}
