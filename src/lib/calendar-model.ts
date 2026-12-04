export type Kind = "task" | "event";
export type Certainty = "confirmed" | "forecast" | "unknown";
export type Status = "open" | "done";
export type SourceProvider = "local" | "google" | "notion";
export const SOURCE_PROVIDERS: readonly SourceProvider[] = ["local", "google", "notion"];
export type SyncStatus = "synced" | "pending" | "conflict" | "error";
export const SYNC_STATUSES: readonly SyncStatus[] = ["synced", "pending", "conflict", "error"];
export interface Schedule {
  precision: "day" | "instant" | "range";
  start: string;
  end?: string | null;
  timeZone: string;
  endExclusive: boolean;
}
export interface RemoteConflictSnapshot {
  title: string;
  kind: Kind;
  certainty: Certainty;
  schedule: Schedule | null;
  externalEtag: string | null;
  externalUpdatedAt: string | null;
}
export interface CalendarItem {
  id: string;
  title: string;
  kind: Kind;
  status: Status;
  certainty: Certainty;
  schedule?: Schedule | null;
  deadline?: string | null;
  deadlineZone?: string | null;
  estimateMinutes?: number | null;
  revision?: number;
  busy?: boolean;
  categoryId?: string | null;
  categoryLocked?: boolean;
  sourceProvider?: SourceProvider;
  sourceName?: string | null;
  sourceId?: string | null;
  externalId?: string | null;
  externalEtag?: string | null;
  externalUpdatedAt?: string | null;
  syncStatus?: SyncStatus;
  syncError?: string | null;
  conflictRemote?: RemoteConflictSnapshot | null;
}

export const DEFAULT_ZONE = "Europe/Madrid";
export const ZONES = [DEFAULT_ZONE, "UTC", "America/Mexico_City", "America/New_York", "Asia/Tokyo"];
export const certaintyLabels: Record<Certainty, string> = {
  confirmed: "Confirmado", forecast: "Previsto", unknown: "Sin definir",
};
const DAY = 86_400_000;
const partsCache = new Map<string, Intl.DateTimeFormat>();

export function validZone(zone: unknown): zone is string {
  if (typeof zone !== "string" || !zone || /^[+-]/.test(zone)) return false;
  try {
    if (!partsCache.has(zone)) {
      partsCache.set(zone, new Intl.DateTimeFormat("en-GB", {
        timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
      }));
    }
    return true;
  } catch { return false; }
}

export function validDay(value: unknown): boolean {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === value;
}

function validDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  return validDay(value) || (/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value)
    && validDay(value.slice(0, 10)) && Number.isFinite(Date.parse(value)));
}

function wallStamp(value: number | Date | string, zone: string) {
  if (!validZone(zone)) throw new Error("Elige una zona horaria IANA válida.");
  const fields = Object.fromEntries(partsCache.get(zone)!.formatToParts(new Date(value)).map(p => [p.type, p.value]));
  return fields.year.padStart(4, "0") + "-" + fields.month + "-" + fields.day + "T" + fields.hour + ":" + fields.minute + ":" + fields.second;
}

export function dayKey(value: number | Date | string, zone = DEFAULT_ZONE) {
  return typeof value === "string" && validDay(value) ? value : wallStamp(value, zone).slice(0, 10);
}
export function localTime(instant: string, zone: string) { return wallStamp(instant, zone).slice(11, 16); }
export function addDays(day: string, amount: number) {
  if (!validDay(day) || !Number.isInteger(amount)) throw new Error("Fecha no válida.");
  return new Date(Date.parse(day) + amount * DAY).toISOString().slice(0, 10);
}
export function weekStart(day: string) {
  return addDays(day, -((new Date(day + "T12:00:00Z").getUTCDay() + 6) % 7));
}
export function formatDay(day: string, options: Intl.DateTimeFormatOptions) {
  return new Intl.DateTimeFormat("es-ES", { ...options, timeZone: "UTC" }).format(new Date(day + "T12:00:00Z"));
}

// Recoge los desfases a ambos lados de la transición y verifica cada inversa.
export function wallTimeInstant(day: string, time: string, zone: string): string {
  if (!validDay(day) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time) || !validZone(zone)) {
    throw new Error("Revisa la fecha, la hora y la zona horaria.");
  }
  const requested = day + "T" + time + ":00";
  const nominal = Date.parse(requested + "Z");
  const matches = new Set<number>();
  for (const hours of [-36, -12, 0, 12, 36]) {
    const sample = nominal + hours * 3_600_000;
    const offset = Date.parse(wallStamp(sample, zone) + "Z") - sample;
    const candidate = nominal - offset;
    if (wallStamp(candidate, zone) === requested) matches.add(candidate);
  }
  if (!matches.size) throw new Error("Esta hora no existe por el cambio horario. Elige otra hora.");
  if (matches.size > 1) throw new Error("Esta hora es ambigua por el cambio horario. Elige otra hora.");
  return new Date([...matches][0]).toISOString();
}

export function occursOn(item: CalendarItem, day: string, zone = DEFAULT_ZONE) {
  const s = item.schedule;
  if (!s || !validDay(day)) return false;
  if (validDay(s.start)) {
    if (!s.end) return day === s.start;
    return day >= s.start && (s.endExclusive ? day < s.end : day <= s.end);
  }
  const last = s.end ? Date.parse(s.end) - Number(s.endExclusive) : Date.parse(s.start);
  return day >= dayKey(s.start, zone) && day <= dayKey(last, zone);
}

export function itemsForDay(items: readonly CalendarItem[], day: string, zone = DEFAULT_ZONE) {
  const order = (item: CalendarItem) => Date.parse((occursOn(item, day, zone) ? item.schedule?.start : item.deadline)!);
  return items.filter(item => occursOn(item, day, zone) ||
    (item.kind === "task" && item.deadline && dayKey(item.deadline, zone) === day))
    .sort((a, b) => order(a) - order(b) || (a.id < b.id ? -1 : Number(a.id > b.id)));
}
export function itemsForWeek(items: readonly CalendarItem[], day: string, zone = DEFAULT_ZONE) {
  const monday = weekStart(day);
  return Array.from({ length: 7 }, (_, index) => {
    const date = addDays(monday, index);
    return { day: date, items: itemsForDay(items, date, zone) };
  });
}

function shiftDate(value: string, delta: number, zone: string) {
  if (validDay(value)) return addDays(value, delta);
  const date = Date.parse(value);
  const stamp = wallStamp(date, zone);
  const minute = wallTimeInstant(addDays(stamp.slice(0, 10), delta), stamp.slice(11, 16), zone);
  return new Date(Date.parse(minute) + Number(stamp.slice(17)) * 1000 + new Date(date).getUTCMilliseconds()).toISOString();
}

export function moveToDay(item: CalendarItem, target: string, fallbackZone = DEFAULT_ZONE): CalendarItem {
  if (!validDay(target)) throw new Error("Elige una fecha válida.");
  const s = item.schedule;
  const zone = s?.timeZone ?? fallbackZone;
  const anchor = s?.start ?? item.deadline;
  if (!anchor) return { ...item, schedule: { precision: "day", timeZone: zone, start: target, endExclusive: false } };
  const delta = (Date.parse(target) - Date.parse(dayKey(anchor, zone))) / DAY;
  if (!delta) return { ...item };
  const moved = { ...item };
  if (item.deadline) moved.deadline = shiftDate(item.deadline, delta, zone);
  if (s) {
    const start = shiftDate(s.start, delta, zone);
    const end = s.end && (validDay(s.end) ? addDays(s.end, delta)
      : new Date(Date.parse(start) + (Date.parse(s.end) - Date.parse(s.start))).toISOString());
    moved.schedule = { ...s, start, end };
  }
  return moved;
}

export function isCalendarItem(raw: unknown): raw is CalendarItem {
  if (!raw || typeof raw !== "object") return false;
  const i = raw as Partial<CalendarItem>;
  if (typeof i.id !== "string" || !i.id.trim() || typeof i.title !== "string" || !i.title.trim()
    || !["event", "task"].includes(i.kind ?? "") || !["open", "done"].includes(i.status ?? "")
    || !Object.hasOwn(certaintyLabels, i.certainty ?? "") || (i.deadline != null && !validDate(i.deadline))) return false;
  // Campos opcionales de categoría, origen y sincronización externa: ausentes o null son válidos.
  if ((i.deadlineZone != null && !validZone(i.deadlineZone))
    || (i.estimateMinutes != null && (i.kind !== "task" || !Number.isSafeInteger(i.estimateMinutes)
      || i.estimateMinutes <= 0 || i.estimateMinutes > 2147483647))
    || (i.revision != null && (!Number.isSafeInteger(i.revision) || i.revision < 1))
    || (i.busy != null && (typeof i.busy !== "boolean" || i.kind !== "event"))
    || (i.categoryId != null && (typeof i.categoryId !== "string" || !i.categoryId.trim()))
    || (i.categoryLocked != null && typeof i.categoryLocked !== "boolean")
    || (i.sourceProvider != null && !SOURCE_PROVIDERS.includes(i.sourceProvider))
    || (i.sourceName != null && typeof i.sourceName !== "string")
    || (i.sourceId != null && typeof i.sourceId !== "string")
    || (i.externalId != null && typeof i.externalId !== "string")
    || (i.externalEtag != null && typeof i.externalEtag !== "string")
    || (i.externalUpdatedAt != null && typeof i.externalUpdatedAt !== "string")
    || (i.syncStatus != null && !SYNC_STATUSES.includes(i.syncStatus))
    || (i.syncError != null && typeof i.syncError !== "string")
    || (i.conflictRemote != null && typeof i.conflictRemote !== "object")) return false;
  const s = i.schedule;
  if (s == null) return true;
  if (!validZone(s.timeZone) || !validDate(s.start) || typeof s.endExclusive !== "boolean"
    || !["day", "instant", "range"].includes(s.precision)
    || (s.precision === "day" && !validDay(s.start)) || (s.precision === "instant" && validDay(s.start))
    || (s.precision === "range" && !s.end)) return false;
  if (s.end == null) return true;
  if (!validDate(s.end) || validDay(s.start) !== validDay(s.end)) return false;
  return s.endExclusive ? Date.parse(s.end) > Date.parse(s.start) : Date.parse(s.end) >= Date.parse(s.start);
}

function sameSchedule(a: Schedule | null | undefined, b: Schedule | null | undefined): boolean {
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  return a.precision === b.precision
    && a.start === b.start
    && (a.end ?? null) === (b.end ?? null)
    && a.timeZone === b.timeZone
    && a.endExclusive === b.endExclusive;
}

/** Construye un PATCH mínimo con solo los campos modificados entre `current` y `next`. */
export function diffCalendarItemPatch(current: CalendarItem, next: CalendarItem): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (next.title !== current.title) patch.title = next.title;
  if (next.kind !== current.kind) patch.kind = next.kind;
  if (next.status !== current.status) patch.status = next.status;
  if (next.certainty !== current.certainty) patch.certainty = next.certainty;
  if (!sameSchedule(current.schedule, next.schedule)) patch.schedule = next.schedule ?? null;
  if ((next.deadline ?? null) !== (current.deadline ?? null)) patch.deadline = next.deadline ?? null;
  if ((next.deadlineZone ?? null) !== (current.deadlineZone ?? null)) patch.deadlineZone = next.deadlineZone ?? null;
  if ((next.estimateMinutes ?? null) !== (current.estimateMinutes ?? null)) patch.estimateMinutes = next.estimateMinutes ?? null;
  if (next.kind === "event" && (next.busy ?? true) !== (current.busy ?? true)) patch.busy = next.busy ?? true;
  // La categoría solo viaja cuando cambia: enviarla la marca como elegida a mano.
  if ((next.categoryId ?? null) !== (current.categoryId ?? null)) patch.categoryId = next.categoryId ?? null;
  return patch;
}
