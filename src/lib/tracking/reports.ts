import { addDays, dayKey, validDay, validZone, wallTimeInstant, weekStart } from "../calendar-model.ts";
import type { CalendarItem } from "../calendar-model.ts";
import type { DurationSuggestion, Measurement, Reservation, TimeSegment, WeeklyReport } from "../planning-model.ts";
import { normalizeTrackingTitle, segmentMilliseconds, TrackingError, withReviewStatus } from "./measurements.ts";

const MINUTE = 60_000;

// Si un cambio horario toca medianoche, buscar el primer instante del día civil.
function dayStart(day: string, timeZone: string): number {
  try { return Date.parse(wallTimeInstant(day, "00:00", timeZone)); }
  catch {
    const nominal = Date.parse(day);
    const margin = 36 * 3_600_000;
    for (let instant = nominal - margin; instant <= nominal + margin; instant += MINUTE) {
      if (dayKey(instant, timeZone) < day) continue;
      let before = instant - MINUTE;
      let after = instant;
      while (after - before > 1) {
        const middle = Math.floor((before + after) / 2);
        if (dayKey(middle, timeZone) < day) before = middle;
        else after = middle;
      }
      return after;
    }
    throw new TrackingError("La fecha queda fuera del calendario admitido.", 400, "invalid");
  }
}

interface ReportInput {
  measurements: readonly Measurement[];
  reservations: readonly Reservation[];
  items: readonly CalendarItem[];
  day: string;
  timeZone: string;
  now: Date;
  wholeTrackedMinutes?: boolean;
}

/** Distribuir una vez entre todas las semanas con tramos, con desempate por lunes. */
function wholeWeekShare(segments: readonly TimeSegment[], duration: number, minutes: number, monday: string,
  timeZone: string, boundary: (day: string) => number): number {
  const weights = new Map<string, number>();
  for (const segment of segments) {
    if (segment.end === null) continue;
    let cursor = Date.parse(segment.start);
    const stop = Date.parse(segment.end);
    for (let week = weekStart(dayKey(cursor, timeZone)); cursor < stop; week = addDays(week, 7)) {
      const end = Math.min(stop, boundary(addDays(week, 7)));
      if (end <= cursor) continue;
      weights.set(week, (weights.get(week) ?? 0) + end - cursor);
      cursor = end;
    }
  }
  const divisor = BigInt(duration);
  const shares = [...weights].map(([week, elapsed]) => {
    const numerator = BigInt(minutes) * BigInt(elapsed);
    return { week, base: Number(numerator / divisor), remainder: numerator % divisor };
  });
  shares.sort((a, b) => a.remainder === b.remainder ? a.week.localeCompare(b.week) : a.remainder > b.remainder ? -1 : 1);
  const leftover = minutes - shares.reduce((sum, share) => sum + share.base, 0);
  const index = shares.findIndex(share => share.week === monday);
  return index < 0 ? 0 : shares[index].base + Number(index < leftover);
}

export function weeklyReport({ measurements, reservations, items, day, timeZone, now, wholeTrackedMinutes }: ReportInput): WeeklyReport {
  if (!validDay(day) || !validZone(timeZone)) throw new TrackingError("Elige una fecha y una zona válidas.", 400, "invalid");
  const monday = weekStart(day);
  const nextMonday = addDays(monday, 7);
  const boundaries = new Map<string, number>();
  const boundary = (date: string) => {
    let instant = boundaries.get(date);
    if (instant === undefined) {
      instant = dayStart(date, timeZone);
      boundaries.set(date, instant);
    }
    return instant;
  };
  const start = boundary(monday);
  const end = boundary(nextMonday);
  const overlap = (from: string, to: string) => Math.max(0, Math.min(end, Date.parse(to)) - Math.max(start, Date.parse(from)));
  const inWeek = (date: string) => validDay(date) ? monday <= date && date < nextMonday : start <= Date.parse(date) && Date.parse(date) < end;

  const categories = new Map<string | null, WeeklyReport["categories"][number]>();
  const totals = (categoryId: string | null) => {
    let category = categories.get(categoryId);
    if (!category) {
      category = { categoryId, reservedMinutes: 0, trackedMinutes: 0 };
      categories.set(categoryId, category);
    }
    return category;
  };
  const live = new Map(reservations.filter(reservation => reservation.deletedAt === null).map(reservation => [reservation.id, reservation]));
  const planned = new Set<string>();
  for (const reservation of live.values()) {
    if (reservation.taskId) planned.add(reservation.taskId);
    const minutes = overlap(reservation.start, reservation.end) / MINUTE;
    if (minutes) totals(reservation.categoryId).reservedMinutes += minutes;
  }

  const tasks = new Map(items.filter(item => item.kind === "task").map(item => [item.id, item]));
  for (const task of tasks.values()) {
    if (task.sourceProvider && task.sourceProvider !== "local") continue;
    const schedule = task.schedule;
    if (!schedule?.end || validDay(schedule.start) || validDay(schedule.end) || Date.parse(schedule.end) <= Date.parse(schedule.start)) continue;
    planned.add(task.id);
    // La proyección heredada, cuando ya viene en el snapshot, lleva el ID derivado de la tarea.
    if (live.has("legacy:" + task.id)) continue;
    const minutes = overlap(schedule.start, schedule.end) / MINUTE;
    if (minutes) totals(task.categoryId ?? null).reservedMinutes += minutes;
  }

  const unfinished: Measurement[] = [];
  for (const measurement of measurements) {
    if (measurement.state !== "finalized" || measurement.needsReview || measurement.acceptedMinutes === null) {
      unfinished.push(withReviewStatus(measurement, now));
      continue;
    }
    let duration = 0;
    let withinWeek = 0;
    for (const segment of measurement.segments) {
      if (segment.end === null) continue;
      duration += segmentMilliseconds(segment, now);
      withinWeek += overlap(segment.start, segment.end);
    }
    if (duration > 0 && withinWeek > 0) {
      const minutes = wholeTrackedMinutes && withinWeek !== duration
        ? wholeWeekShare(measurement.segments, duration, measurement.acceptedMinutes, monday, timeZone, boundary)
        : measurement.acceptedMinutes * (withinWeek / duration);
      totals(measurement.categoryId).trackedMinutes += minutes;
    } else if (duration === 0 && measurement.attributionDay && inWeek(measurement.attributionDay)) {
      totals(measurement.categoryId).trackedMinutes += measurement.acceptedMinutes;
    }
  }
  const unplannedDeadlines = [...tasks.values()].filter(task =>
    task.status === "open" && task.deadline && inWeek(task.deadline) && !planned.has(task.id));
  return { categories: [...categories.values()], unplannedDeadlines, unfinished };
}

export function suggestDuration(
  measurements: readonly Measurement[], title: string, categoryId: string | null,
): DurationSuggestion | null {
  const target = normalizeTrackingTitle(title);
  if (!target) return null;
  const distinct = new Map<string, Measurement>();
  for (const measurement of measurements) {
    const previous = distinct.get(measurement.id);
    if (!previous || previous.revision < measurement.revision) distinct.set(measurement.id, measurement);
  }
  const minutes: number[] = [];
  for (const measurement of distinct.values()) {
    if (measurement.state === "finalized" && !measurement.needsReview && measurement.categoryId === categoryId &&
        measurement.acceptedMinutes !== null && measurement.acceptedMinutes > 0 && normalizeTrackingTitle(measurement.title) === target) {
      minutes.push(measurement.acceptedMinutes);
    }
  }
  if (minutes.length < 3) return null;
  minutes.sort((a, b) => a - b);
  const middle = Math.floor(minutes.length / 2);
  const median = minutes.length % 2 ? minutes[middle] : (minutes[middle - 1] + minutes[middle]) / 2;
  return { minutes: Math.max(1, Math.round(median)), samples: minutes.length };
}
