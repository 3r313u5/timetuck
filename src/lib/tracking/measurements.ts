import { dayKey, validDay, validZone } from "../calendar-model.ts";
import type { Measurement, TimeSegment, TrackingCommand } from "../planning-model.ts";

const MINUTE = 60_000;
const MAX_MINUTES = 2_147_483_647;

export class TrackingError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const invalid = (message: string) => new TrackingError(message, 400, "invalid");
const conflict = (message: string, code = "tracking_conflict") => new TrackingError(message, 409, code);
const validId = (id: unknown): id is string =>
  typeof id === "string" && !!id.trim() && id.length <= 200 && !id.includes("\0");

export function parseTrackingCommand(raw: Record<string, unknown>): TrackingCommand {
  const { action, commandId, minutes, day } = raw;
  if (!validId(commandId)) throw invalid("Identificador de comando no válido.");
  if (minutes !== undefined && (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 0 || minutes > MAX_MINUTES)) {
    throw invalid("Introduce un total en minutos enteros no negativos.");
  }
  if (day !== undefined && (typeof day !== "string" || !validDay(day))) throw invalid("Elige un día de imputación válido.");
  const totals = { ...(minutes !== undefined && { minutes }), ...(day !== undefined && { day }) };
  if (action === "start" || action === "manual") {
    const { taskId, reservationId, title, categoryId, timeZone } = raw;
    if ((taskId != null && !validId(taskId)) || (reservationId != null && !validId(reservationId)) ||
        typeof title !== "string" || title.length > 180 || title.includes("\0") ||
        (categoryId !== null && !validId(categoryId)) || !validZone(timeZone)) {
      throw invalid("Revisa el objetivo, el título, el ámbito y la zona de la medición.");
    }
    if (action === "manual" && minutes === undefined) throw invalid("Introduce el total del registro manual.");
    if (action === "start" && (minutes !== undefined || day !== undefined)) throw invalid("Indica el total al cerrar la medición.");
    return { action, commandId, taskId: taskId ?? null, reservationId: reservationId ?? null, title, categoryId, timeZone, ...totals };
  }
  if (action === "pause" || action === "resume" || action === "finalize" || action === "correct") {
    const { measurementId, revision } = raw;
    if (!validId(measurementId) || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) {
      throw invalid("Indica la medición y la revisión que estás viendo.");
    }
    if (action === "correct" && minutes === undefined) throw invalid("Introduce el total corregido.");
    if ((action === "pause" || action === "resume") && (minutes !== undefined || day !== undefined)) {
      throw invalid("Indica el total al cerrar la medición.");
    }
    return { action, commandId, measurementId, revision, ...totals };
  }
  throw invalid("Comando de medición desconocido.");
}

export function segmentMilliseconds(segment: TimeSegment, now: Date): number {
  return Math.max(0, (segment.end === null ? +now : Date.parse(segment.end)) - Date.parse(segment.start));
}

function measuredMilliseconds(measurement: Measurement, now: Date): number {
  return measurement.segments.reduce((sum, segment) => sum + segmentMilliseconds(segment, now), 0);
}

export function measuredMinutes(measurement: Measurement, now: Date): number {
  return measuredMilliseconds(measurement, now) / MINUTE;
}

export function withReviewStatus(measurement: Measurement, now: Date): Measurement {
  if (measurement.needsReview || measurement.state === "finalized") return measurement;
  const needsReview = measurement.segments.some(segment => {
    const end = segment.end ?? now;
    return new Date(end).getTime() < Date.parse(segment.start)
      || dayKey(segment.start, measurement.timeZone) !== dayKey(end, measurement.timeZone);
  });
  return needsReview ? { ...measurement, needsReview } : measurement;
}

type StartCommand = Extract<TrackingCommand, { action: "start" | "manual" }>;
interface TrackingClock { now: Date; newId: () => string }
interface TrackingResult { measurement: Measurement; changed: Measurement[] }

export function normalizeTrackingTitle(title: string): string {
  return title.normalize("NFC").trim().replace(/\s+/gu, " ").toLocaleLowerCase("es");
}

function sameTarget(measurement: Measurement, command: StartCommand): boolean {
  if (measurement.reservationId || command.reservationId) return measurement.reservationId === command.reservationId;
  if (measurement.taskId || command.taskId) return measurement.taskId === command.taskId;
  return measurement.categoryId === command.categoryId && normalizeTrackingTitle(measurement.title) === normalizeTrackingTitle(command.title);
}

function createMeasurement(command: StartCommand, newId: () => string): Measurement {
  return {
    id: newId(), taskId: command.taskId ?? null, reservationId: command.reservationId ?? null,
    title: command.title, categoryId: command.categoryId, timeZone: command.timeZone, revision: 1,
    state: "paused", needsReview: false, acceptedMinutes: null, attributionDay: null, segments: [],
  };
}

function closeOpenSegment(measurement: Measurement, now: Date): Measurement {
  const observed = withReviewStatus(measurement, now);
  return {
    ...observed,
    state: "paused",
    segments: observed.segments.map(segment => segment.end === null
      ? { ...segment, end: new Date(Math.max(+now, Date.parse(segment.start))).toISOString() }
      : segment),
  };
}

function finalize(measurement: Measurement, command: { minutes?: number; day?: string }, now: Date): Measurement {
  const closed = closeOpenSegment(measurement, now);
  if (closed.needsReview && command.minutes === undefined) {
    throw conflict("Confirma o corrige el total antes de finalizar.", "review_required");
  }
  const measured = measuredMinutes(closed, now);
  return {
    ...closed, state: "finalized", needsReview: false,
    acceptedMinutes: command.minutes ?? Math.round(measured),
    attributionDay: measured === 0 ? command.day ?? closed.attributionDay ?? dayKey(now, closed.timeZone) : null,
  };
}

/** Ambos repositorios llaman al dominio con el estado de una cuenta ya serializada. */
export function applyTrackingCommand(
  measurements: readonly Measurement[], input: TrackingCommand, { now, newId }: TrackingClock,
): TrackingResult {
  const command = parseTrackingCommand(input);
  const active = measurements.find(measurement => measurement.state === "running");
  const edit = (original: Measurement, updated: Measurement) => ({ ...updated, revision: original.revision + 1 });
  const save = (measurement: Measurement, previous?: Measurement): TrackingResult => ({
    measurement, changed: previous ? [previous, measurement] : [measurement],
  });
  const unchanged = (measurement: Measurement): TrackingResult => ({ measurement: withReviewStatus(measurement, now), changed: [] });

  function run(measurement: Measurement, existing: boolean): TrackingResult {
    const earliestStart = measurement.segments.reduce(
      (instant, segment) => segment.end === null ? instant : Math.max(instant, Date.parse(segment.end)), +now,
    );
    const oldStart = active?.segments.find(segment => segment.end === null)?.start;
    const switchTime = new Date(Math.max(+now, oldStart ? Date.parse(oldStart) : +now));
    const transition = new Date(Math.max(earliestStart, +switchTime));
    const observed = withReviewStatus(measurement, now);
    const running: Measurement = {
      ...observed, state: "running",
      needsReview: observed.needsReview || +transition > +now,
      segments: [...measurement.segments, { id: newId(), start: transition.toISOString(), end: null }],
    };
    const previous = active && edit(active, closeOpenSegment(withReviewStatus(active, now), switchTime));
    return save(existing ? edit(measurement, running) : running, previous);
  }

  if (!("measurementId" in command)) {
    const blockMeasurement = command.reservationId ? measurements.find(measurement => sameTarget(measurement, command)) : undefined;
    if (blockMeasurement?.state === "finalized") return unchanged(blockMeasurement);
    if (command.action === "manual") {
      const measurement = blockMeasurement || createMeasurement(command, newId);
      const closed = finalize(measurement, command, now);
      return save(blockMeasurement ? edit(blockMeasurement, closed) : closed);
    }
    if (active && sameTarget(active, command)) return unchanged(active);
    return run(blockMeasurement || createMeasurement(command, newId), !!blockMeasurement);
  }

  const measurement = measurements.find(item => item.id === command.measurementId);
  if (!measurement) throw new TrackingError("La medición no existe.", 404, "not_found");
  if (measurement.state === "finalized" && command.action === "finalize") return unchanged(measurement);
  if (measurement.revision !== command.revision) throw conflict("La medición cambió. Vuelve a cargarla.", "stale_measurement");
  switch (command.action) {
    case "pause":
      if (measurement.state !== "running") throw conflict("La medición ya no está en marcha.");
      return save(edit(measurement, closeOpenSegment(measurement, now)));
    case "resume":
      if (measurement.state !== "paused") throw conflict("La medición ya no está pausada.");
      return run(measurement, true);
    case "finalize":
      return save(edit(measurement, finalize(measurement, command, now)));
    case "correct":
      if (measurement.state !== "finalized") throw conflict("Finaliza la medición antes de corregirla.");
      return save(edit(measurement, finalize(measurement, command, now)));
  }
}
