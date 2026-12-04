import { addDays, dayKey, formatDay, validDay, type CalendarItem } from "@/lib/calendar-model";
import type { Interval, Reservation } from "@/lib/planning-model";

const minutesFormat = new Intl.NumberFormat("es-ES", { maximumFractionDigits: 2 });
export const minutesText = (minutes: number) => minutesFormat.format(minutes) + " min";
export function dateText(value: string, zone: string) {
  if (validDay(value)) return formatDay(value, { dateStyle: "medium" });
  return new Intl.DateTimeFormat("es-ES", { timeZone: zone, day: "numeric", month: "short", year: "numeric",
    hour: "2-digit", minute: "2-digit", timeZoneName: "shortOffset" }).format(new Date(value));
}
export const intervalText = (interval: Interval, zone: string) => dateText(interval.start, zone) + " → " + dateText(interval.end, zone);

export function deadlineText(task: CalendarItem, zone: string) {
  return task.deadline ? "Vence el " + dateText(task.deadline, task.deadlineZone ?? zone) : "Sin vencimiento";
}
export const reservationKey = (id: string) => "reservation:" + id;
export const overlaps = (a: Interval, b: Interval) => Date.parse(a.start) < Date.parse(b.end) && Date.parse(b.start) < Date.parse(a.end);
export function canvasReservation(reservation: Reservation, clash: boolean): CalendarItem {
  return { id: reservationKey(reservation.id), title: reservation.title, kind: "event", status: "open", certainty: "confirmed",
    categoryId: reservation.categoryId, syncStatus: clash ? "conflict" : undefined,
    schedule: { start: reservation.start, end: reservation.end, timeZone: reservation.timeZone, precision: "range", endExclusive: true } };
}
export function localDateTime(instant: string, zone: string) {
  const civil = dayKey(instant, zone);
  const hhmm = new Intl.DateTimeFormat("es-ES", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(instant));
  return civil + "T" + hhmm;
}
export function weekLabel(monday: string) {
  return dateText(monday, "UTC") + " – " + dateText(addDays(monday, 6), "UTC");
}
