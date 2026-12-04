import assert from "node:assert/strict";
import test from "node:test";
import type { CalendarItem } from "./calendar-model.ts";
import type { Measurement, Reservation, TrackingCommand } from "./planning-model.ts";
import { applyTrackingCommand, measuredMinutes, suggestDuration, weeklyReport, withReviewStatus } from "./tracking/index.ts";

const zone = "Europe/Madrid";
const utc = (value: string) => new Date(value);
const target = { categoryId: null, timeZone: zone };
const start = (title: string, commandId = title): TrackingCommand => ({ action: "start", commandId, title, ...target });

function fixture() {
  const state = new Map<string, Measurement>();
  let nextId = 0;
  const apply = (command: TrackingCommand, now: Date) => {
    const result = applyTrackingCommand([...state.values()], command, { now, newId: () => String(++nextId) });
    result.changed.forEach(measurement => state.set(measurement.id, structuredClone(measurement)));
    assert.ok([...state.values()].filter(measurement => measurement.state === "running").length <= 1);
    return result;
  };
  return { state, apply };
}

test("cambiar de objetivo cierra A y abre B en el mismo instante, y la revisión protege al nuevo activo", () => {
  const { state, apply } = fixture();
  const at = (time: string) => utc(`2026-03-02T${time}:00Z`);
  const a = apply(start("A"), at("09:00")).measurement;
  const { measurement: b, changed } = apply(start("B"), at("09:10"));
  assert.deepEqual(changed.map(measurement => [measurement.id, measurement.state]), [[a.id, "paused"], [b.id, "running"]]);
  assert.equal(changed[0].segments[0].end, b.segments[0].start);
  assert.deepEqual(apply(start(" b ", "start-again"), at("09:12")), { measurement: b, changed: [] });
  assert.throws(() => apply({
    action: "pause", commandId: "stale", measurementId: a.id, revision: a.revision,
  }, at("09:13")), { code: "stale_measurement" });
  const stoppedB = apply({ action: "pause", commandId: "stop-b", measurementId: b.id, revision: b.revision }, at("09:25")).measurement;
  assert.equal(measuredMinutes(state.get(a.id)!, at("09:25")), 10);
  assert.equal(measuredMinutes(stoppedB, at("09:25")), 15);
  const pausedA = state.get(a.id)!;
  const runningA = apply({ action: "resume", commandId: "resume-a", measurementId: a.id, revision: pausedA.revision }, at("09:30")).measurement;
  assert.equal(runningA.segments.length, 2);
  assert.equal(measuredMinutes(runningA, at("09:32")), 12);
});

test("la medianoche se detecta al releer, se conserva al pausar y los 30 minutos confirmados se reparten entre semanas", () => {
  const { state, apply } = fixture();
  const sunday = utc("2026-03-01T22:50:00Z");
  const monday = utc("2026-03-01T23:10:00Z");
  const a = apply(start("A"), sunday).measurement;
  assert.equal(withReviewStatus(a, monday).needsReview, true);
  assert.equal(a.needsReview, false);
  assert.equal(measuredMinutes(a, monday), 20);
  apply(start("B"), monday);
  const paused = state.get(a.id)!;
  assert.equal(paused.needsReview, true);
  const close = { action: "finalize", commandId: "close", measurementId: a.id, revision: paused.revision } as const;
  assert.throws(() => apply(close, monday), { code: "review_required" });
  const result = apply({ ...close, minutes: 30 }, monday).measurement;
  assert.equal(result.needsReview, false);
  assert.deepEqual(apply({ ...close, commandId: "close-again", minutes: 30 }, monday), { measurement: result, changed: [] });
  for (const day of ["2026-03-01", "2026-03-02"]) {
    const report = weeklyReport({ measurements: [...state.values()], items: [], reservations: [], day, timeZone: zone, now: monday });
    assert.deepEqual(report.categories, [{ categoryId: null, trackedMinutes: 15, reservedMinutes: 0 }]);
    assert.deepEqual(report.unfinished.map(measurement => measurement.title), ["B"]);
  }
  const corrected = apply({ action: "correct", commandId: "correct", measurementId: a.id, revision: result.revision, minutes: 21 }, monday).measurement;
  const report = (day: string, wholeTrackedMinutes = false) =>
    weeklyReport({ measurements: [corrected], items: [], reservations: [], day, timeZone: zone, now: monday, wholeTrackedMinutes });
  assert.equal(report("2026-03-01").categories[0].trackedMinutes, 10.5);
  assert.equal(report("2026-03-02").categories[0].trackedMinutes, 10.5);
  assert.equal(report("2026-03-01", true).categories[0].trackedMinutes, 11);
  assert.equal(report("2026-03-02", true).categories[0].trackedMinutes, 10);
});

test("un retroceso del reloj conserva tramos no negativos, pide revisión e imputa el total sin tramos al día elegido", () => {
  const { state, apply } = fixture();
  const now = utc("2026-03-02T09:00:00Z");
  const earlier = utc("2026-03-02T08:15:00Z");
  const a = apply(start("A"), now).measurement;
  const { measurement: b } = apply(start("B"), earlier);
  const stoppedA = state.get(a.id)!;
  assert.equal(stoppedA.segments[0].end, b.segments[0].start);
  assert.equal(measuredMinutes(stoppedA, earlier), 0);
  assert.equal(stoppedA.needsReview, true);
  assert.equal(b.needsReview, true);
  const accepted = apply({
    action: "finalize", commandId: "c", measurementId: a.id, revision: stoppedA.revision, minutes: 40, day: "2026-03-04",
  }, earlier).measurement;
  assert.equal(accepted.acceptedMinutes, 40);
  assert.equal(accepted.attributionDay, "2026-03-04");
});

test("un bloque conserva un solo registro al repetir su cierre manual y acepta cero", () => {
  const { state, apply } = fixture();
  const now = utc("2026-03-02T09:00:00Z");
  const block = { title: "Bloque", reservationId: "r", ...target };
  const a = apply({ ...block, action: "start", commandId: "start" }, now).measurement;
  const first = apply({ ...block, action: "manual", commandId: "close", minutes: 0 }, now).measurement;
  assert.equal(first.id, a.id);
  assert.equal(first.acceptedMinutes, 0);
  assert.equal(first.attributionDay, "2026-03-02");
  assert.deepEqual(apply({ ...block, action: "manual", commandId: "repeat", minutes: 1 }, now), { measurement: first, changed: [] });
  assert.equal(state.size, 1);
});

test("radiografía cuenta reservas solapadas, horario heredado y vencimientos únicos sin bloque", () => {
  const now = utc("2026-03-02T12:00:00Z");
  const task = { id: "due", title: "Vence", deadline: "2026-03-03", kind: "task", status: "open", certainty: "confirmed" } as const;
  const range = { precision: "range", start: "2026-03-02T09:00:00Z", end: "2026-03-02T09:30:00Z", endExclusive: true, timeZone: zone } as const;
  const items: CalendarItem[] = [
    task, { ...task }, { ...task, id: "done", status: "done" }, { ...task, id: "booked" },
    { ...task, id: "old", schedule: range, categoryId: "work" },
    { ...task, id: "echo", kind: "event", sourceProvider: "google", schedule: range },
    { ...task, id: "other-week", deadline: "2026-03-08T23:00:00Z" },
  ];
  const reservation: Reservation = { id: "r", title: "Reserva", categoryId: null, taskId: null, revision: 1, deletedAt: null, fixed: true, ...range };
  const reservations = [
    reservation, { ...reservation, id: "overlap" }, { ...reservation, id: "deleted", deletedAt: now.toISOString() },
    { ...reservation, id: "next", taskId: "booked", start: "2026-03-10T09:00:00Z", end: "2026-03-10T09:30:00Z" },
  ];
  const args = { items, reservations, now, measurements: [], timeZone: zone };
  const report = weeklyReport({ ...args, day: "2026-03-02" });
  assert.deepEqual(report.categories, [
    { categoryId: null, reservedMinutes: 60, trackedMinutes: 0 },
    { categoryId: "work", reservedMinutes: 30, trackedMinutes: 0 },
  ]);
  assert.deepEqual(report.unplannedDeadlines, [task]);
  assert.deepEqual(weeklyReport({ ...args, day: "2026-03-16" }), { categories: [], unplannedDeadlines: [], unfinished: [] });
});

test("la semana civil recorta por instantes y mide 167 horas durante el salto horario de marzo", () => {
  const reservation: Reservation = {
    id: "r", title: "Reserva", categoryId: null, taskId: null, revision: 1, deletedAt: null, fixed: true, timeZone: zone,
    start: "2026-03-22T00:00:00Z", end: "2026-03-31T00:00:00Z",
  };
  const now = utc("2026-03-26T10:00:00Z");
  const report = weeklyReport({ day: "2026-03-29", timeZone: zone, now, items: [], reservations: [reservation], measurements: [] });
  assert.equal(report.categories[0].reservedMinutes, 167 * 60);
});

test("sugerencia por ámbito y título normalizado con muestras distintas y corrección de la misma medición", () => {
  const { state, apply } = fixture();
  const now = utc("2026-03-02T12:00:00Z");
  const record = (minutes: number, title = "  Revisio\u0301N   mensual.  ", categoryId: string | null = null) =>
    apply({ action: "manual", commandId: String(minutes), title, ...target, minutes, categoryId }, now).measurement;
  const matching = [record(20), record(30), record(100)];
  record(0);
  record(60, "revision mensual.");
  record(70, "Revisión mensual");
  record(80, "Revisión mensual.", "work");
  const title = "revisión mensual.";
  assert.deepEqual(suggestDuration([...state.values()], title, null), { minutes: 30, samples: 3 });
  assert.equal(suggestDuration(matching.slice(1), title, null), null);
  assert.equal(suggestDuration([...state.values()], title, "work"), null);
  assert.equal(suggestDuration([...state.values()], " ", null), null);
  const corrected = apply({
    action: "correct", commandId: "correct", measurementId: matching[1].id, revision: matching[1].revision, minutes: 65,
  }, now).measurement;
  assert.deepEqual(suggestDuration([...matching, corrected], title, null), { minutes: 65, samples: 3 });
  record(40);
  assert.deepEqual(suggestDuration([...state.values()], title, null), { minutes: 53, samples: 4 });
});
