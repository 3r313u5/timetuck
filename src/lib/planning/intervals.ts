import { addDays, validDay, validZone } from "../calendar-model.ts";
import type { Interval, WeeklyWindow } from "../planning-model.ts";

export const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export type Span = { start: number; end: number };
export const iso = (instant: number) => new Date(instant).toISOString();
export const toInterval = ({ start, end }: Span): Interval => ({ start: iso(start), end: iso(end) });
export const toSpan = ({ start, end }: Interval): Span => ({ start: Date.parse(start), end: Date.parse(end) });
export const overlaps = (a: Span, b: Span) => a.start < b.end && b.start < a.end;
export const byStart = (a: Span, b: Span) => a.start - b.start || a.end - b.end;
export const compareId = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
export const length = (span: Span) => span.end - span.start;

export function union(spans: readonly Span[]): Span[] {
  const result: Span[] = [];
  for (const span of spans.filter(span => span.start < span.end).sort(byStart)) {
    const last = result.at(-1);
    if (last && last.end >= span.start) last.end = Math.max(last.end, span.end);
    else result.push({ ...span });
  }
  return result;
}

export function freeSlots(windows: readonly Span[], occupied: readonly Span[], start: number, end: number): Span[] {
  const result: Span[] = [];
  const busy = union(occupied);
  let busyIndex = 0;
  const append = (from: number, to: number) => {
    const rounded = { start: Math.ceil(from / MINUTE) * MINUTE, end: Math.floor(to / MINUTE) * MINUTE };
    if (rounded.start < rounded.end) result.push(rounded);
  };
  for (const window of windows) {
    let cursor = Math.max(window.start, start);
    const limit = Math.min(window.end, end);
    while (busyIndex < busy.length && busy[busyIndex].end <= cursor) busyIndex++;
    while (cursor < limit && busyIndex < busy.length && busy[busyIndex].start < limit) {
      const block = busy[busyIndex];
      append(cursor, block.start);
      cursor = Math.max(cursor, block.end);
      if (cursor >= limit) break;
      busyIndex++;
    }
    append(cursor, limit);
  }
  return result;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function wallOffset(instant: number, zone: string): number {
  let formatter = formatters.get(zone);
  if (!formatter) {
    if (!validZone(zone)) throw new RangeError("Elige una zona horaria IANA válida.");
    formatter = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    });
    formatters.set(zone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(instant).map(part => [part.type, part.value]));
  const wall = parts.year.padStart(4, "0") + "-" + parts.month + "-" + parts.day
    + "T" + parts.hour + ":" + parts.minute + ":" + parts.second + "Z";
  return Date.parse(wall) - Math.floor(instant / 1000) * 1000;
}

type OffsetPeriod = Span & { offset: number };

// Each constant-offset piece maps bijectively to civil time. Projecting each piece
// separately includes both occurrences of a repeated hour and excludes skipped time.
function offsetPeriods(start: number, end: number, zone: string): OffsetPeriod[] {
  const from = Math.floor((start - DAY) / HOUR) * HOUR;
  const to = Math.ceil((end + DAY) / HOUR) * HOUR;
  const result: OffsetPeriod[] = [];
  let periodStart = from;
  let offset = wallOffset(from, zone);
  for (let sample = from + HOUR; sample <= to; sample += HOUR) {
    const nextOffset = wallOffset(sample, zone);
    if (nextOffset === offset) continue;
    let lo = sample - HOUR;
    let hi = sample;
    while (hi - lo > 1000) {
      const mid = Math.floor((lo + hi) / 2000) * 1000;
      if (wallOffset(mid, zone) === offset) lo = mid;
      else hi = mid;
    }
    result.push({ start: periodStart, end: hi, offset });
    periodStart = hi;
    offset = nextOffset;
  }
  result.push({ start: periodStart, end: to, offset });
  return result;
}

function project(civil: Span, periods: OffsetPeriod[]): Span[] {
  return periods.map(period => ({
    start: Math.max(period.start, civil.start - period.offset),
    end: Math.min(period.end, civil.end - period.offset),
  })).filter(span => span.start < span.end);
}

function civilBoundary(nominal: number, zone: string): number {
  const civil = { start: nominal, end: nominal + 2 * DAY };
  return project(civil, offsetPeriods(civil.start, civil.end, zone))[0].start;
}

export function dayStart(day: string, zone: string): number {
  if (!validDay(day)) throw new RangeError("Fecha civil no válida.");
  return civilBoundary(Date.parse(day), zone);
}

export function civilDayEnds(day: string, days: number, zone: string): number[] {
  const first = Date.parse(day);
  const last = Date.parse(addDays(day, days));
  const periods = offsetPeriods(first, last + 2 * DAY, zone);
  return Array.from({ length: days }, (_, i) => {
    const start = Date.parse(addDays(day, i + 1));
    return project({ start, end: start + 2 * DAY }, periods)[0].start;
  });
}

export function afterCivilDays(instant: number, days: number, zone: string): number {
  const nominal = instant + wallOffset(instant, zone);
  const day = iso(nominal).slice(0, 10);
  return civilBoundary(Date.parse(addDays(day, days)) + (nominal - Date.parse(day)), zone);
}

function clockMinutes(time: string, allowEndOfDay: boolean): number {
  if (allowEndOfDay && time === "24:00") return 24 * 60;
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new RangeError("Hora de franja no válida.");
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
}

export function workingSpans(day: string, days: number, zone: string, windows: readonly WeeklyWindow[]): Span[] {
  if (!validDay(day) || !validZone(zone) || !Number.isSafeInteger(days) || days < 1) {
    throw new RangeError("Revisa el día, la zona y la duración de la ventana.");
  }
  const civilWeek = Array.from({ length: 7 }, (): Span[] => []);
  for (const window of windows) {
    if (!Number.isInteger(window.weekday) || window.weekday < 1 || window.weekday > 7) {
      throw new RangeError("Día de franja semanal no válido.");
    }
    const index = window.weekday - 1;
    const start = clockMinutes(window.start, false) * MINUTE;
    const end = clockMinutes(window.end, true) * MINUTE;
    if (end < start) {
      civilWeek[index].push({ start, end: DAY });
      civilWeek[(index + 1) % 7].push({ start: 0, end });
    } else civilWeek[index].push({ start, end });
  }
  if (!windows.length) return [];
  const from = Date.parse(day);
  const endDay = Date.parse(addDays(day, days));
  const periods = offsetPeriods(from, endDay, zone);
  const result: Span[] = [];
  for (let i = 0; i < days; i++) {
    const midnight = Date.parse(addDays(day, i));
    const weekday = (new Date(midnight).getUTCDay() + 6) % 7;
    const pieces = civilWeek[weekday].flatMap(span =>
      project({ start: midnight + span.start, end: midnight + span.end }, periods));
    result.push(...union(pieces));
  }
  return result.sort(byStart);
}
