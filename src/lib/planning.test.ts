import assert from "node:assert/strict";
import test from "node:test";
import { addDays, wallTimeInstant } from "./calendar-model.ts";
import type { CalendarItem, Schedule } from "./calendar-model.ts";
import type { Interval, PlanningSnapshot, ReplanRequest, Reservation, SearchRequest, SourceCoverage } from "./planning-model.ts";
import { allocate } from "./planning/allocate.ts";
import { planningAvailability, replanPlanning, searchPlanning, taskDeadline, taskPendingMinutes } from "./planning/index.ts";
import { MINUTE, toSpan } from "./planning/intervals.ts";

const monday = "2026-03-23";
const utc = (day: string, time: string) => `${day}T${time}:00.000Z`;
const when = (start: string, end: string, day = monday): Interval => ({ start: utc(day, start), end: utc(day, end) });
const now = new Date(utc(addDays(monday, -1), "12:00"));
const mondayWindow = { weekday: 1, start: "09:00", end: "12:00" };
const search: SearchRequest = { day: monday, timeZone: "UTC", durationMinutes: 60, minimumMinutes: 25 };
const replan: ReplanRequest = { day: monday, timeZone: "UTC", taskIds: ["A"], minimumMinutes: 25 };

function snapshot(overrides: Partial<PlanningSnapshot> = {}): PlanningSnapshot {
  return {
    items: [], reservations: [], publications: [], sources: [],
    preferences: { timeZone: "UTC", windows: [mondayWindow] },
    ...overrides,
  };
}

function event(id: string, span: Interval, overrides: Partial<CalendarItem> = {}): CalendarItem {
  return {
    id, title: id, kind: "event", status: "open", certainty: "confirmed",
    schedule: { ...span, precision: "range", timeZone: "UTC", endExclusive: true },
    ...overrides,
  };
}

function task(id: string, estimateMinutes: number, deadline?: string): CalendarItem {
  return { id, title: id, estimateMinutes, deadline, deadlineZone: "UTC", kind: "task", status: "open",
    certainty: "confirmed", revision: 3 };
}

function reservation(id: string, span: Interval, overrides: Partial<Reservation> = {}): Reservation {
  return {
    id, title: id, taskId: null, categoryId: null, revision: 4, deletedAt: null, fixed: false, timeZone: "UTC",
    ...span, ...overrides,
  };
}

function source(id: string, overrides: Partial<SourceCoverage> = {}): SourceCoverage {
  return {
    id, name: id, selected: true, countsForAvailability: true, timeZone: "UTC",
    lastSyncedAt: now.toISOString(), lastError: null, refreshPending: false,
    coverage: { start: utc(addDays(monday, -1), "00:00"), end: utc(addDays(monday, 40), "00:00") },
    ...overrides,
  };
}

function minutes(slots: Interval[]): number {
  return slots.reduce((total, slot) => total + (Date.parse(slot.end) - Date.parse(slot.start)) / MINUTE, 0);
}

test("disponibilidad une adyacentes y respeta transparencia, calendario excluido y reservas publicadas", () => {
  const data = snapshot({
    sources: [source("activo"), source("excluido", { countsForAvailability: false }), source("suspendido", { active: false })],
    items: [
      event("cita 1", when("09:00", "09:30"), { sourceProvider: "google", sourceId: "activo" }),
      event("cita 2", when("09:30", "10:00")),
      event("libre", when("10:00", "10:20"), { busy: false }),
      event("excluida", when("11:00", "12:00"), { sourceProvider: "google", sourceId: "excluido" }),
      event("suspendida", when("10:00", "12:00"), { sourceProvider: "google", sourceId: "suspendido" }),
      event("eco", when("10:20", "11:00"), { sourceProvider: "google", sourceId: "excluido" }),
    ],
    reservations: [reservation("r", when("10:20", "11:00"))],
    publications: [{ reservationId: "r", sourceId: "excluido", calendarName: "excluido", state: "synced", writable: true }],
  });
  assert.deepEqual(planningAvailability(data, search, now), {
    slots: [when("10:00", "10:20"), when("11:00", "12:00")], warnings: [],
  });
  data.publications[0] = { ...data.publications[0], state: "conflict", conflictIntervals: [when("11:30", "12:00")] };
  assert.deepEqual(planningAvailability(data, search, now).slots, [when("10:00", "10:20"), when("11:00", "11:30")]);
  data.sources[0].countsForAvailability = false;
  assert.deepEqual(planningAvailability(data, search, now).slots,
    [when("09:00", "09:30"), when("10:00", "10:20"), when("11:00", "11:30")]);
});

test("conserva la última lectura, advierte cobertura desconocida y redondea hacia dentro", () => {
  const point: Schedule = { precision: "instant", start: utc(monday, "11:00"), timeZone: "UTC", endExclusive: false };
  const data = snapshot({
    sources: [source("sin lectura", { lastSyncedAt: null }), source("lectura previa", {
      coverage: when("09:00", "10:00"), lastError: "timeout",
    })],
    items: [
      event("previa", { start: utc(monday, "09:30"), end: `${monday}T10:00:01Z` },
        { sourceProvider: "google", sourceId: "lectura previa" }),
      event("puntual", when("11:00", "11:01"), { schedule: point }),
    ],
  });
  const result = planningAvailability(data, search, new Date(`${monday}T09:00:01Z`), {
    deadline: `${monday}T11:59:59Z`,
  });
  assert.deepEqual(result.slots, [when("09:01", "09:30"), when("10:01", "11:59")]);
  assert.match(result.warnings.join("\n"), /sin lectura: cobertura desconocida/);
  assert.match(result.warnings.join("\n"), /lectura previa: datos fuera del periodo cubierto/);
  assert.match(result.warnings.join("\n"), /lectura previa: última lectura correcta/);
  assert.deepEqual(planningAvailability(data, { ...search, windows: [] }, now).slots, []);
});

test("Madrid materializa 120 y 240 minutos y separa una hora repetida por su desfase", () => {
  const spring = "2026-03-29";
  const autumn = "2026-10-25";
  const zone = "Europe/Madrid";
  const windows = [{ weekday: 7, start: "01:00", end: "04:00" }];
  const data = snapshot();
  const before = new Date("2026-01-01T00:00:00Z");
  assert.equal(minutes(planningAvailability(data, { day: spring, timeZone: zone, windows }, before).slots), 120);
  assert.equal(minutes(planningAvailability(data, { day: autumn, timeZone: zone, windows }, before).slots), 240);
  const repeated = [{ weekday: 7, start: "02:15", end: "02:45" }];
  assert.deepEqual(planningAvailability(data, { day: autumn, timeZone: zone, windows: repeated }, before).slots,
    [when("00:15", "00:45", autumn), when("01:15", "01:45", autumn)]);
  assert.throws(() => wallTimeInstant(spring, "02:30", zone), /no existe/);
  assert.throws(() => wallTimeInstant(autumn, "02:30", zone), /ambigua/);
});

test("día completo de Madrid ocupa 25 horas al proyectarse a UTC y conserva el fin exclusivo", () => {
  const day = "2026-10-25";
  const request = { day: addDays(day, -1), timeZone: "UTC", windows: [6, 7, 1]
    .map(weekday => ({ weekday, start: "00:00", end: "24:00" })) };
  const items = [event("todo el día", when("09:00", "10:00"), {
    sourceProvider: "google", sourceId: "madrid",
    schedule: { start: day, end: addDays(day, 1), precision: "day", timeZone: "UTC", endExclusive: true },
  })];
  const data = snapshot({ sources: [source("madrid", { timeZone: "Europe/Madrid" })], items });
  const result = planningAvailability(data, request, now, { days: 3 });
  assert.deepEqual(result.slots, [
    when("00:00", "22:00", "2026-10-24"),
    { start: utc("2026-10-25", "23:00"), end: utc("2026-10-26", "00:00") },
    { start: utc("2026-10-26", "00:00"), end: utc("2026-10-27", "00:00") },
  ]);
  assert.equal(3 * 24 * 60 - minutes(result.slots), 25 * 60);
  const schedule = items[0].schedule!;
  items[0].schedule = { ...schedule, end: day, endExclusive: false };
  assert.deepEqual(planningAvailability(data, request, now, { days: 3 }).slots, result.slots);
  data.sources[0].timeZone = null;
  data.preferences.timeZone = "Europe/Madrid";
  const fallback = planningAvailability(data, request, now, { days: 3 });
  assert.deepEqual(fallback.slots, result.slots);
  assert.match(fallback.warnings.join("\n"), /zona del calendario ausente/);
});

test("franjas nocturnas ocupan fechas civiles separadas", () => {
  const sunday = addDays(monday, -1);
  const windows = [{ weekday: 7, start: "23:00", end: "01:30" }];
  const result = planningAvailability(snapshot(), { day: sunday, timeZone: "UTC", windows }, now, { days: 2 });
  assert.deepEqual(result.slots, [
    { start: utc(sunday, "23:00"), end: utc(monday, "00:00") }, when("00:00", "01:30"),
  ]);
  assert.deepEqual(planningAvailability(snapshot(), { ...search, windows }, now).slots, [when("00:00", "01:30")]);
});

test("reparto elige bloque único, conserva mínimos y maximiza el parcial", () => {
  const data = snapshot({ items: [event("cita", when("10:05", "11:25"))] });
  const result = searchPlanning(data, { ...search, durationMinutes: 90, title: "Estudio", categoryId: "x" }, now);
  assert.deepEqual(result.rows.map(row => row.minutes), [65, 25]);
  assert.equal(result.remainingMinutes, 0);
  assert.ok(result.rows.every(row => row.title === "Estudio" && row.categoryId === "x"));
  const partial = searchPlanning(snapshot({ items: [event("cita", when("09:20", "11:20"))] }),
    { ...search, durationMinutes: 90 }, now);
  assert.deepEqual(partial.rows.map(row => row.minutes), [40]);
  assert.equal(partial.remainingMinutes, 50);
  const before = snapshot({ items: [event("cita", when("09:30", "10:00"))] });
  assert.deepEqual(searchPlanning(before, search, now).rows.map(row => row.after), [when("10:00", "11:00")]);
  assert.deepEqual(searchPlanning(before, { ...search, durationMinutes: 15 }, now).rows.map(row => row.after),
    [when("09:00", "09:15")]);
  const independent = searchPlanning(before, { ...search, title: "Llamada", categoryId: "personal" }, now).rows[0];
  assert.equal(independent.title, "Llamada");
  assert.equal(independent.categoryId, "personal");
  assert.throws(() => searchPlanning(before, { ...search, durationMinutes: 0 }, now), RangeError);
  assert.throws(() => searchPlanning(before, { ...search, minimumMinutes: -1 }, now), RangeError);
  assert.throws(() => searchPlanning(before, { ...search, timeZone: "+02:00" }, now), RangeError);
});

test("reparto escoge la primera combinación factible y no rebasa el saldo", () => {
  const slots = [when("09:00", "09:25"), when("10:00", "10:26"), when("11:00", "11:50")].map(toSpan);
  assert.deepEqual(allocate(slots, 75, 25), [slots[0], slots[2]]);
  assert.deepEqual(allocate(slots.slice(0, 2), 49, 25), [slots[1]]);
});

test("vencimiento civil incluye el día entero y el instante permite acabar justo en él", () => {
  const civil = { ...task("A", 60, "2026-10-25"), deadlineZone: "Europe/Madrid" };
  assert.equal(taskDeadline(civil), utc("2026-10-25", "23:00"));
  const instant = { ...civil, deadline: `${monday}T10:00:00+00:00` };
  const exact = searchPlanning(snapshot({ items: [instant] }), { ...search, taskId: "A", title: "Otro" }, now);
  assert.equal(exact.remainingMinutes, 0);
  assert.equal(exact.rows[0].title, "A");
  assert.deepEqual(exact.rows[0].after, when("09:00", "10:00"));
});

test("saldo incluye reservas concluidas y planificación fija heredada una sola vez", () => {
  const legacy = { ...task("A", 90, monday),
    schedule: { ...when("09:00", "09:30"), precision: "range", endExclusive: true, timeZone: "UTC" } as const };
  const deleted = reservation("borrada", when("10:00", "10:40"), { taskId: "A", deletedAt: utc(monday, "08:00") });
  const data = snapshot({ items: [legacy], reservations: [deleted,
    reservation("anterior", when("14:00", "14:20", addDays(monday, -1)), { taskId: "A" })] });
  assert.equal(taskPendingMinutes(data, legacy), 40);
  assert.equal(taskPendingMinutes(data, { ...legacy, estimateMinutes: null }), null);
  assert.equal(taskPendingMinutes(data, { ...legacy, status: "done" }), 0);
  const result = searchPlanning(data, { ...search, taskId: "A" }, now);
  assert.deepEqual(result.rows[0].after, when("09:30", "10:10"));
});

function urgentFixture(fixed = false): PlanningSnapshot {
  return snapshot({
    items: [task("A", 60, utc(monday, "10:00")), task("B", 60, addDays(monday, 1)),
      event("cita", when("10:00", "11:00"))],
    reservations: [reservation("reserva B", when("09:00", "10:00"), { taskId: "B", fixed })],
    publications: [{ reservationId: "reserva B", sourceId: "calendario", calendarName: "Google", state: "synced", writable: true }],
  });
}

test("urgente desplaza una flexible y declara la dependencia y precondiciones", () => {
  const data = urgentFixture();
  const before = structuredClone(data);
  const { rows, remainingMinutes, manualAlternatives } = replanPlanning(data, replan, now);
  assert.deepEqual(data, before);
  assert.equal(remainingMinutes, 0);
  assert.deepEqual(manualAlternatives, []);
  const [a, b] = rows;
  assert.equal(a.taskId, "A");
  assert.equal(a.taskRevision, 3);
  assert.deepEqual(a.after, when("09:00", "10:00"));
  assert.deepEqual(a.dependsOn, [b.id]);
  assert.equal(b.reservationId, "reserva B");
  assert.equal(b.reservationRevision, 4);
  assert.equal(b.publication?.calendarName, "Google");
  assert.deepEqual(b.before, when("09:00", "10:00"));
  assert.deepEqual(b.after, when("11:00", "12:00"));
  assert.deepEqual(b.dependsOn, []);
  assert.ok(data.reservations.some(r => r.id === b.reservationId && r.start === a.after.start));
});

test("una cadena de dos movimientos mantiene las duraciones y los vencimientos individuales", () => {
  const data = snapshot({
    items: [task("A", 60, utc(monday, "10:00")), task("B", 60, utc(monday, "11:00")),
      task("C", 60, utc(monday, "12:00"))],
    reservations: [reservation("b", when("09:00", "10:00"), { taskId: "B" }),
      reservation("c", when("10:00", "11:00"), { taskId: "C" })],
  });
  const result = replanPlanning(data, replan, now);
  assert.deepEqual(result.rows.map(row => row.after), [when("09:00", "10:00"), when("10:00", "11:00"), when("11:00", "12:00")]);
  assert.deepEqual(result.rows.map(row => row.dependsOn), [["move:b"], ["move:c"], []]);
  assert.deepEqual(result.rows.map(row => row.minutes), [60, 60, 60]);
});

test("recoloca la flexible aunque la urgente deba ceder su destino preferido", () => {
  const data = snapshot({
    items: [task("A", 70, utc(monday, "12:10")), task("B", 90, utc(monday, "12:15"))],
    reservations: [reservation("b", when("10:00", "11:30"), { taskId: "B" })],
    preferences: { timeZone: "UTC", windows: [
      { weekday: 1, start: "09:00", end: "10:30" }, { weekday: 1, start: "11:00", end: "12:10" },
    ] },
  });
  const result = replanPlanning(data, { ...replan, minimumMinutes: 70 }, now);
  assert.equal(result.partialSearch, false);
  assert.equal(result.remainingMinutes, 0);
  assert.deepEqual(result.rows.map(row => row.after), [when("11:00", "12:10"), when("09:00", "10:30")]);
  assert.deepEqual(result.rows.map(row => row.dependsOn), [["move:b"], []]);
});

test("una fija o en conflicto permanece y A tiene una alternativa tardía manual", () => {
  const fixed = urgentFixture(true);
  const conflict = urgentFixture();
  conflict.publications[0].state = "conflict";
  for (const data of [fixed, conflict]) {
    const result = replanPlanning(data, replan, now);
    assert.deepEqual(result.rows, []);
    assert.equal(result.remainingMinutes, 60);
    assert.deepEqual(result.manualAlternatives.map(row => row.after), [when("11:00", "12:00")]);
    assert.equal(result.manualAlternatives[0].lateByMinutes, 120);
  }
  const starting = replanPlanning(urgentFixture(), replan, new Date(utc(monday, "09:00")));
  assert.deepEqual(starting.rows, []);
  assert.equal(starting.manualAlternatives[0].lateByMinutes, 120);
});

test("resuelve choques de D y desempata por el ID estable", () => {
  const first = reservation("a", when("09:00", "09:30"));
  const second = reservation("b", when("09:00", "09:30"));
  for (const reservations of [[first, second], [second, first]]) {
    const result = replanPlanning(snapshot({ reservations }), { ...replan, taskIds: [] }, now);
    assert.deepEqual(result.rows.map(row => [row.reservationId, row.after]), [["b", when("09:30", "10:00")]]);
  }
  const result = replanPlanning(snapshot({ items: [task("z", 120), task("A", 120)] }),
    { ...replan, taskIds: ["z", "A"] }, now);
  assert.equal(result.rows[0].taskId, "A");
  assert.deepEqual(result.rows[0].after, when("09:00", "11:00"));
});

test("replanificar prefiere completar el trabajo en D antes de extenderlo a mañana", () => {
  const data = snapshot({
    items: [task("A", 60), event("cita", when("09:30", "11:30"))],
    preferences: { timeZone: "UTC", windows: [mondayWindow, { ...mondayWindow, weekday: 2 }] },
  });
  const result = replanPlanning(data, replan, now);
  assert.deepEqual(result.rows.map(row => row.after), [when("09:00", "09:30"), when("11:30", "12:00")]);
});

test("horizonte incluye D+14, excluye D+15 y la alternativa tardía tiene ventana propia", () => {
  const day14 = addDays(monday, 14);
  const day15 = addDays(monday, 15);
  const data = snapshot({
    items: [task("A", 60, utc(day15, "10:00")), ...[0, 7].map(n => event(`ocupado ${n}`, when("09:00", "12:00", addDays(monday, n))))],
    preferences: { timeZone: "UTC", windows: [mondayWindow, { ...mondayWindow, weekday: 2 }] },
  });
  // Block Tuesdays through D+8 and leave Monday D+14 as the last automatic opportunity.
  data.items.push(...[1, 8].map(n => event(`ocupado ${n}`, when("09:00", "12:00", addDays(monday, n)))));
  const within = replanPlanning(data, replan, now);
  assert.deepEqual(within.rows.map(row => row.after), [when("09:00", "10:00", day14)]);
  data.items.push(event("ocupado D+14", when("09:00", "12:00", day14)));
  const later = replanPlanning(data, replan, now);
  assert.deepEqual(later.rows, []);
  assert.equal(later.remainingMinutes, 60);
  assert.deepEqual(later.manualAlternatives.map(row => row.after), [when("10:00", "11:00", day15)]);
  assert.equal(later.manualAlternatives[0].lateByMinutes, 60);
  const none = replanPlanning(data, { ...replan, windows: [] }, now);
  assert.match(none.warnings.join("\n"), /sin hueco en el periodo consultado/);
  assert.equal(none.lateSearches?.[0].until, "2026-04-21T10:00:00.000Z");
});

test("reanuda desde el fin exclusivo sin repetir el hueco previo ni aceptar el retraso automáticamente", () => {
  const deadline = utc(monday, "10:00");
  const data = snapshot({
    items: [task("A", 60, deadline), event("ocupada antes del vencimiento", when("09:00", "10:00"))],
  });
  const initial = searchPlanning(data, { ...search, taskId: "A" }, now);
  const [first] = initial.manualAlternatives;
  const [period] = initial.lateSearches!;
  assert.deepEqual(initial.rows, []);
  assert.equal(first.after.start, deadline);
  assert.equal(first.lateByMinutes, 60);
  const next = searchPlanning(data, { ...search, taskId: "A", lateFrom: period.until }, now);
  assert.equal(next.lateSearches?.[0].from, period.until);
  assert.equal(next.manualAlternatives[0].after.start, period.until);
  assert.notEqual(next.manualAlternatives[0].id, first.id);
  assert.deepEqual(next.rows, []);
  assert.throws(() => searchPlanning(data, { ...search, taskId: "A", lateFrom: utc(monday, "09:59") }, now), RangeError);
  assert.throws(() => searchPlanning(data, { ...search, taskId: "A", lateFrom: `${monday}T10:00` }, now), RangeError);
});

test("reanuda un movimiento tardío conservando reserva, duración y revisión", () => {
  const data = urgentFixture();
  data.items[1].deadline = utc(monday, "10:00");
  data.items.push(event("cita sobre B", when("09:00", "10:00")));
  data.reservations[0].start = `${monday}T09:00:30.000Z`;
  const initial = replanPlanning(data, { ...replan, taskIds: [] }, now);
  const [period] = initial.lateSearches!;
  assert.equal(period.reservationId, "reserva B");
  const next = searchPlanning(data, { ...search, durationMinutes: 25, lateFrom: period.until, reservationId: "reserva B" }, now);
  const [row] = next.manualAlternatives;
  assert.deepEqual(next.rows, []);
  assert.equal(row.reservationId, "reserva B");
  assert.equal(row.taskId, "B");
  assert.equal(row.reservationRevision, 4);
  assert.equal(row.minutes, 59.5);
  assert.equal(row.after.start, period.until);
  assert.equal(row.before?.start, data.reservations[0].start);
  assert.throws(() => searchPlanning(data, { ...search, taskId: "A", lateFrom: period.until, reservationId: "reserva B" }, now),
    RangeError);
});

test("el presupuesto agotado conserva propuestas válidas e indica búsqueda parcial", () => {
  const data = snapshot({
    items: [task("A", 1140, utc(monday, "19:00")), task("B", 1, utc(monday, "19:01")), task("Z", 1200)],
    reservations: [reservation("b", when("10:00", "10:01"), { taskId: "B" })],
    preferences: { timeZone: "UTC", windows: [
      { weekday: 1, start: "00:00", end: "19:00" }, { weekday: 2, start: "00:00", end: "24:00" },
    ] },
  });
  const result = replanPlanning(data, { ...replan, minimumMinutes: 1140, taskIds: ["A", "Z"] }, now);
  assert.equal(result.partialSearch, true);
  assert.equal(result.remainingMinutes, 1140);
  assert.match(result.warnings.join("\n"), /Búsqueda parcial/);
  assert.deepEqual(result.rows.map(row => [row.taskId, row.minutes]), [["Z", 1200]]);
  assert.equal(result.manualAlternatives[0].minutes, 1140);
});
