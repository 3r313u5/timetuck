import assert from "node:assert/strict";
import test from "node:test";
import { addDays, dayKey, wallTimeInstant } from "./calendar-model.ts";
import type { CalendarItem } from "./calendar-model.ts";
import { defaultPlanningPreferences } from "./planning-model.ts";
import type { Interval, PlanningSnapshot, Reservation, SourceCoverage } from "./planning-model.ts";
import { taskPendingMinutes } from "./planning/availability.ts";
import { MINUTE, overlaps, toSpan } from "./planning/intervals.ts";
import { prepareReorganization, verifyReorganization } from "./planning/reorganize-command.ts";
import { hasReorganizationState, minutes, nextMinute, reorganizationClashes, reorganizeOptions } from "./planning/reorganize-context.ts";
import { parseReorganizeCommand } from "./planning/reorganize-input.ts";
import type { ReorganizeRequest, ReorganizationReceipt } from "./planning/reorganize-model.ts";
import { initialReorganization, reorganizeToday } from "./planning/reorganize.ts";

const tuesday = "2026-03-31";
const wed = addDays(tuesday, 1);
const utc = (time: string, day = tuesday) => day + "T" + time + ":00.000Z";
const when = (start: string, end: string, day = tuesday) => ({ start: utc(start, day), end: utc(end, day) });
const now = new Date(utc("08:00"));
const date = { start: tuesday, timeZone: "UTC", precision: "day" as const, endExclusive: false };
const range = (span: Interval) => ({ ...span, precision: "range" as const, endExclusive: true, timeZone: "UTC" });
const task = (id: string, estimateMinutes = 20, options: Partial<CalendarItem> = {}): CalendarItem => ({
  id, title: id, kind: "task", status: "open", certainty: "confirmed", schedule: date, revision: 3, estimateMinutes, ...options,
});
const event = (id: string, span: Interval, options: Partial<CalendarItem> = {}): CalendarItem => ({
  id, title: id, kind: "event", status: "open", certainty: "confirmed", schedule: range(span), revision: 1, ...options,
});
const reservation = (id: string, span: Interval, taskId: string | null = "A"): Reservation => ({
  id, taskId, title: id, revision: 4, categoryId: "personal", timeZone: "UTC", fixed: false, deletedAt: null, ...span,
});
const source = (options: Partial<SourceCoverage> = {}): SourceCoverage => ({
  id: "s", name: "Trabajo", timeZone: "UTC", selected: true, countsForAvailability: true, refreshPending: false,
  lastSyncedAt: now.toISOString(), lastError: null, coverage: { start: utc("00:00"), end: utc("00:00", "2026-04-06") },
  ...options,
});
function agenda(items: CalendarItem[] = [task("A")], reservations: Reservation[] = []): PlanningSnapshot {
  return {
    items, reservations, sources: [], publications: [], preferences: defaultPlanningPreferences("UTC"),
    reorganization: { localItemIds: items.map(item => item.id), measurements: [], last: null, deleted: [] },
  };
}
const request = (s: PlanningSnapshot, opts: Partial<ReorganizeRequest> = {}, clock = now): ReorganizeRequest => ({
  ...initialReorganization(reorganizeOptions(s, clock), clock), energy: "high", ...opts,
});
function command(s: PlanningSnapshot, input = request(s), clock = now) {
  return { action: "apply" as const, commandId: "guardar", request: input, proposal: reorganizeToday(s, input, clock) };
}
function materialize(s: PlanningSnapshot, receipt: ReorganizationReceipt) {
  const rows = new Map(s.reservations.map(row => [row.id, row]));
  for (const change of receipt.changes) rows.set(change.after.id, change.after);
  const values = [...rows.values()];
  const state = { ...s, reservations: values.filter(row => !row.deletedAt),
    reorganization: { ...s.reorganization!, last: structuredClone(receipt), deleted: values.filter(row => !!row.deletedAt) } };
  verifyReorganization(state, receipt, state.reorganization.deleted);
  return state;
}
let serial = 0;
const newId = () => "nueva-" + ++serial;
const undo = { action: "undo" as const, operationId: "guardar", commandId: "deshacer" };
const matrix = [task("A"), task("B"), task("C", 40), event("Comida", when("13:00", "14:00")), event("Cine", when("20:00", "21:30"))];

test("54 combinaciones reales de hora, energía, prioridad y miércoles conservan cada saldo", () => {
  let total = 0;
  for (const start of ["09:45", "12:40", "19:30"]) {
    for (const energy of ["low", "medium", "high"] as const) {
      for (const priorityId of ["A", "B", "C"]) {
        for (const closed of [true, false]) {
          const s = agenda(matrix);
          if (closed) s.preferences.windows = s.preferences.windows.filter(window => window.weekday !== 3);
          const input = request(s, { energy, priorityId, startMode: "time", start: utc(start) });
          if (energy === "low") {
            input.breakMinutes = start === "12:40" ? 0 : 5;
            for (const option of input.tasks) option.split = option.startToday = option.taskId !== "C";
          }
          const before = structuredClone({ s, input });
          const cmd = command(s, input);
          const { tasks, days, pause } = cmd.proposal;
          assert.equal(tasks[0].taskId, priorityId);
          assert.deepEqual({ s, input }, before);
          const shuffled = structuredClone(s);
          shuffled.items.reverse();
          shuffled.preferences.windows.reverse();
          assert.deepEqual(reorganizeToday(shuffled, { ...input, tasks: input.tasks.slice().reverse() }, now), cmd.proposal);
          const occupied = [toSpan(when("13:00", "14:00")), toSpan(when("20:00", "21:30"))];
          const applied = materialize(s, prepareReorganization(s, parseReorganizeCommand(cmd), now, newId));
          for (const row of tasks) {
            assert.equal(row.today + row.later + row.remaining, row.taskId === "C" ? 40 : 20);
            const item = applied.items.find(item => item.id === row.taskId)!;
            assert.equal(taskPendingMinutes(applied, item), row.remaining);
            assert.equal(row.remaining, 0);
            for (const destination of row.origins.flatMap(origin => origin.destinations)) {
              assert.ok(destination.start >= input.start && destination.end <= utc("00:00", "2026-04-06"));
              assert.ok(destination.start.slice(11, 16) >= "09:00" && destination.end.slice(11, 16) <= "18:00");
              assert.ok(!occupied.some(span => overlaps(span, toSpan(destination))));
              occupied.push(toSpan(destination));
            }
          }
          assert.equal(days.reduce((n, d) => n + d.minutes, 0), 80);
          if (closed) assert.equal(days.find(row => row.day === wed)?.minutes, 0);
          if (start === "19:30") { assert.equal(days[0].minutes, 0); assert.equal(pause, null); }
          if (start === "09:45" && energy === "low") {
            assert.equal(days[0].minutes, 20);
            assert.deepEqual(pause, when("10:05", "10:10"));
            assert.deepEqual(tasks.slice().sort((a, b) => a.taskId.localeCompare(b.taskId)).map(row => row.later), [10, 10, 40]);
            assert.ok(applied.reservations.some(r => r.fixed && r.taskId === null && r.title === "Pausa"));
          }
          if (start === "12:40") {
            assert.ok(tasks.find(row => row.taskId === "C")!.origins[0].destinations[0].start >= utc("14:00"));
            if (energy !== "medium") assert.equal(tasks.flatMap(row => row.origins.flatMap(o => o.destinations))
              .filter(span => span.start < utc("13:00")).reduce((n, i) => n + minutes(toSpan(i)), 0), 20);
          }
          const restored = materialize(applied, prepareReorganization(applied, undo, now, newId));
          assert.deepEqual(restored.reservations, []);
          assert.deepEqual(restored.items, s.items);
          total++;
        }
      }
    }
  }
  assert.equal(total, 54);
});

test("empezar tarde recorta huecos, nunca trabajo. Miércoles único, todo cerrado y franja nocturna", () => {
  const s = agenda(matrix);
  s.preferences.windows = [{ weekday: 3, start: "09:00", end: "18:00" }];
  const input = request(s, { startMode: "time", start: utc("19:30") });
  assert.equal(reorganizeToday(s, input, now).days[1].minutes, 80);
  s.preferences.windows = [];
  const empty = reorganizeToday(s, input, now);
  assert.deepEqual(empty.tasks.map(row => row.remaining), [20, 20, 40]);
  assert.equal(empty.changed, false);
  assert.ok(empty.tasks.every(row => row.origins[0].reason?.includes("franjas")));
  s.preferences.windows = [{ weekday: 2, start: "19:00", end: "01:00" }];
  const evening = reorganizeToday(s, input, now);
  assert.deepEqual(evening.tasks.map(row => row.origins[0].destinations[0].start), [utc("19:30"), utc("21:30"), utc("21:50")]);
});

test("solo divide con permiso por tarea, conserva el mínimo, deja el resto visible y nunca crea una pausa aislada", () => {
  const s = agenda([task("A", 25), task("B", 8)]);
  s.preferences.windows = [{ weekday: 2, start: "09:00", end: "09:20" }, { weekday: 2, start: "10:00", end: "10:08" }];
  const input = request(s);
  assert.deepEqual(reorganizeToday(s, input, now).tasks.map(row => row.remaining), [25, 0]);
  input.tasks[0].split = true;
  const split = reorganizeToday(s, input, now);
  assert.deepEqual(split.tasks.map(row => row.remaining), [10, 0]);
  assert.deepEqual(split.tasks[0].origins[0].destinations, [when("09:00", "09:15")]);
  const low = { ...input, energy: "low" as const, todayLimit: 10, breakMinutes: 12 };
  const proposal = reorganizeToday(s, low, now);
  assert.match(proposal.problem!, /pausa/);
  assert.throws(() => prepareReorganization(s, command(s, low), now, newId), /pausa/);
  low.todayLimit = 0;
  assert.equal(reorganizeToday(s, low, now).pause, null);
  s.items[0].estimateMinutes = 15;
  low.todayLimit = 10;
  low.breakMinutes = 0;
  assert.match(reorganizeToday(s, low, now).tasks[0].origins[0].reason!, /mínimo/);
  low.stepMinutes = 5;
  assert.match(reorganizeToday(s, low, now).warnings.join(" "), /paso corto es menor/);
});

test("ofrece el vencimiento civil de Hoy y respeta su zona aunque el límite sea mañana en la franja", () => {
  const s = agenda([task("B", 20, { schedule: null, deadline: tuesday, deadlineZone: "America/New_York" })]);
  const input = request(s, { startMode: "time", start: utc("19:30") });
  assert.equal(input.tasks[0].taskId, "B");
  s.preferences.windows = [{ weekday: 3, start: "03:40", end: "04:30" }];
  const plan = reorganizeToday(s, input, now);
  assert.deepEqual(plan.tasks[0].origins[0].destinations, [when("03:40", "04:00", wed)]);
  s.preferences.windows[0].start = "03:41";
  assert.equal(reorganizeToday(s, input, now).tasks[0].remaining, 20);
  assert.equal(reorganizeOptions(s, new Date(utc("03:10", wed))).tasks[0].forToday, true);
});

test("plazo antes que prioridad, equilibrio según carga, desempate por hora e ID", () => {
  const s = agenda([task("B"), task("A", 20, { deadline: utc("09:20") }), task("C"), event("mañana", when("09:00", "16:00", wed))]);
  const input = request(s, { priorityId: "C" });
  const result = reorganizeToday(s, input, now);
  assert.deepEqual(result.tasks.map(row => row.taskId), ["A", "C", "B"]);
  assert.match(result.warnings[0], /vence antes/);
  assert.deepEqual(result.tasks[0].origins[0].destinations, [when("09:00", "09:20")]);
  input.energy = "medium";
  assert.equal(reorganizeToday(s, input, now).days[1].minutes, 0);
  s.items[1].deadline = utc("09:19");
  assert.equal(reorganizeToday(s, input, now).tasks[0].remaining, 20);
  s.items[1].deadline = tuesday;
  s.items[1].deadlineZone = "Asia/Tokyo";
  input.start = utc("14:45");
  input.startMode = "time";
  assert.equal(reorganizeToday(s, input, now).tasks[0].remaining, 20);
});

test("una reserva pasada exige declaración y una baja exige permiso adicional, incluso con saldo cero", () => {
  const past = reservation("antes", when("09:00", "09:20"));
  const late = new Date(utc("19:30"));
  const s = agenda([task("A", 20, { deadline: tuesday, deadlineZone: "UTC" }), event("cita", when("08:00", "09:00"))], [past]);
  const input = request(s, {}, late);
  assert.equal(input.tasks.length, 0);
  const origin = { reservationId: past.id, unstarted: false, allowUnscheduled: false };
  input.tasks.push({ taskId: "A", includePending: false, startToday: true, split: false, origins: [origin] });
  assert.throws(() => reorganizeToday(s, input, late), /revisarla/);
  origin.unstarted = true;
  const preview = command(s, input, late);
  assert.deepEqual(preview.proposal.needsPermission, [past.id]);
  assert.throws(() => prepareReorganization(s, preview, late, newId), /Autoriza/);
  origin.allowUnscheduled = true;
  const saved = materialize(s, prepareReorganization(s, command(s, input, late), late, newId));
  assert.equal(taskPendingMinutes(saved, s.items[0]), 20);
  assert.equal(saved.reorganization.deleted[0].revision, 5);
  assert.deepEqual(saved.items, s.items);
  const restored = materialize(saved, prepareReorganization(saved, undo, late, newId));
  assert.deepEqual(restored.reservations, [{ ...past, revision: 6 }]);
  assert.equal(taskPendingMinutes(restored, s.items[0]), 0);
  saved.reorganization.deleted[0].revision++;
  assert.throws(() => prepareReorganization(saved, undo, late, newId), /reserva/);
});

test("preserva ID y ámbito al dividir, cuenta el legado y las reservas de otros días una vez", () => {
  const original = reservation("r", when("10:00", "10:40"));
  const s = agenda([task("A", 90, { schedule: range(when("11:00", "11:20")) })],
    [original, reservation("otra", when("11:00", "11:20", wed))]);
  const input = request(s, { energy: "low" });
  input.tasks[0].split = true;
  const cmd = command(s, input);
  const [row] = cmd.proposal.tasks;
  assert.deepEqual([row.pending, row.released, row.protectedMinutes, row.today, row.later, row.remaining], [10, 40, 40, 10, 40, 0]);
  const saved = materialize(s, prepareReorganization(s, cmd, now, newId));
  assert.equal(saved.reservations.find(r => r.id === "r")?.start, utc("09:00"));
  assert.equal(saved.reservations.filter(r => r.title === "r" && r.categoryId === "personal").length, 2);
  assert.equal(saved.reservations.find(r => r.id === "otra")?.revision, 4);
  const restored = materialize(saved, prepareReorganization(saved, undo, now, newId));
  assert.equal(restored.reservations.length, 2);
  assert.equal(taskPendingMinutes(restored, restored.items[0]), 10);
  input.tasks[0].includePending = false;
  assert.equal(reorganizeToday(s, input, now).tasks[0].remaining, 10);
});

test("controles de procedencia, progreso, medición, asignación excesiva y fracciones", () => {
  const s = agenda([
    task("hecha", 20, { status: "done" }), task("externa", 20, { externalId: "copia" }), task("desconectada"),
    task("vacia", 20, { estimateMinutes: null }), task("exceso", 10), task("fraccion"), task("activa"),
    task("pausada"), task("revisar"), task("finalizada"), task("en curso"), task("A", 180),
  ], [
    reservation("grande", when("09:00", "09:20"), "exceso"),
    reservation("parte", { start: utc("09:00"), end: "2026-03-31T09:00:30.000Z" }, "fraccion"),
    reservation("ahora", when("07:45", "08:05"), "en curso"), reservation("publicada", when("10:00", "10:30")),
    reservation("medida", when("10:30", "11:00")), { ...reservation("fija", when("11:00", "11:30")), fixed: true },
    reservation("sola", when("11:30", "12:00"), null), reservation("otra", when("09:00", "09:30", wed)),
    reservation("dos dias", { start: utc("23:45"), end: utc("00:15", wed) }),
  ]);
  s.reorganization!.localItemIds = s.reorganization!.localItemIds.filter(id => id !== "desconectada");
  s.reorganization!.measurements = ["activa", "pausada", "revisar", "finalizada", "A"].map((id, i) => ({
    id, revision: 1, taskId: id, reservationId: id === "A" ? "medida" : null, needsReview: id === "revisar",
    state: i === 0 ? "running" : i === 1 ? "paused" : "finalized",
  }));
  s.publications = [{ reservationId: "publicada", sourceId: "s", calendarName: "Trabajo", state: "synced", writable: true }];
  const options = reorganizeOptions(s, now);
  assert.deepEqual(options.tasks.filter(task => !task.reason).map(option => option.task.id), ["A", "finalizada"]);
  assert.equal(options.tasks.find(row => row.task.id === "A")?.pending, 30);
  assert.equal(options.tasks.find(row => row.task.id === "finalizada")?.pending, 20);
  assert.ok(options.tasks.find(row => row.task.id === "A")!.blocks.every(row => !!row.protection));
  assert.deepEqual(options.independent.map(row => row.id), ["sola"]);
  assert.match(options.tasks.find(row => row.task.id === "vacia")!.reason!, /estimar/);
  assert.throws(() => reorganizeOptions({ ...s, reorganization: undefined }, now), /Faltan datos/);
});

test("eventos sin fin, día completo, conflicto de agenda y de publicación, transparencia y fuentes excluidas", () => {
  const s = agenda([
    task("A"), event("marca", when("09:00", "09:10"), { schedule: { ...date, precision: "instant", start: utc("09:00") } }),
    event("conflicto", when("09:30", "09:50"), { sourceProvider: "google", sourceId: "s", syncStatus: "conflict",
      conflictRemote: { title: "nuevo", kind: "event", certainty: "confirmed", externalEtag: null, externalUpdatedAt: null,
        schedule: range(when("09:50", "10:10")) } }),
    event("transparente", when("09:00", "18:00"), { busy: false }),
    event("no cuenta", when("10:10", "18:00"), { sourceId: "otra", sourceProvider: "google" }),
    event("día", when("10:00", "11:00"), { schedule: { ...date, start: wed } }),
  ]);
  s.sources = [source(), source({ id: "otra", name: "Otra", countsForAvailability: false })];
  s.publications = [{ reservationId: "r", calendarName: "Trabajo", writable: false, state: "conflict",
    sourceId: "s", conflictIntervals: [when("10:10", "10:25"), when("10:20", "10:40")] }];
  const input = request(s);
  const protectedPlan = reorganizeToday(s, input, now);
  assert.equal(protectedPlan.tasks[0].origins[0].destinations[0].start, utc("09:00", addDays(wed, 1)));
  assert.match(protectedPlan.warnings.join(" "), /Otra/);
  input.eventEnds.push({ itemId: "marca", end: utc("09:20") });
  assert.equal(reorganizeToday(s, input, now).tasks[0].origins[0].destinations[0].start, utc("10:40"));
  assert.equal(s.items[1].schedule?.end, undefined);
  input.eventEnds[0].end = utc("08:59");
  assert.throws(() => reorganizeToday(s, input, now), /posterior/);
});

test("una cita sin fin o un conflicto posterior se señalan sin mover el plan ni reeditar la agenda", () => {
  const mark = event("marca", when("09:00", "09:10"), { schedule: { ...date, precision: "instant", start: utc("09:00") } });
  const s = agenda([task("A"), mark]);
  assert.equal(hasReorganizationState({ ...s, reorganization: undefined }), false);
  const cmd = command(s, request(s, { eventEnds: [{ itemId: mark.id, end: utc("09:20") }] }));
  const saved = materialize(s, prepareReorganization(s, cmd, now, newId));
  const rows = structuredClone(saved.reservations);
  assert.equal(rows[0].start, utc("09:20"));
  assert.equal(reorganizationClashes(saved).size, 0);
  saved.items[1] = { ...mark, revision: 2 };
  assert.deepEqual([...reorganizationClashes(saved)], [rows[0].id]);
  saved.items[1] = { ...mark, revision: 2, busy: false };
  assert.equal(reorganizationClashes(saved).size, 0);
  saved.sources = [source()];
  saved.items.push(event("remota", when("12:00", "13:00"), { sourceProvider: "google", sourceId: "s",
    syncStatus: "conflict", conflictRemote: { title: "cambio", kind: "event", certainty: "confirmed",
      externalEtag: null, externalUpdatedAt: null, schedule: range(when("09:35", "09:55")) } }));
  assert.deepEqual([...reorganizationClashes(saved)], [rows[0].id]);
  saved.sources[0].selected = false;
  assert.equal(reorganizationClashes(saved).size, 0);
  assert.deepEqual(saved.reservations, rows);
  assert.equal(saved.items[1].schedule?.end, undefined);
});

test("solo se usa cobertura simultánea y verificada. Un error o actualización pendiente invalida todos sus huecos", () => {
  const s = agenda([task("A", 30)]);
  s.sources = [source({ coverage: when("10:15", "10:50") })];
  const input = request(s);
  assert.deepEqual(reorganizeToday(s, input, now).tasks[0].origins[0].destinations, [when("10:15", "10:45")]);
  for (const issue of [{ active: false }, { refreshPending: true }, { lastError: "Error" }, { coverage: null }, { lastSyncedAt: null }]) {
    s.sources = [source(issue)];
    const proposal = reorganizeToday(s, input, now);
    assert.equal(proposal.tasks[0].remaining, 30);
    assert.match(proposal.warnings.join(" "), /Trabajo/);
  }
  s.sources = [source({ timeZone: null })];
  s.items.push(event("día remoto", when("09:00", "11:00"), { sourceId: "s", sourceProvider: "google", schedule: date }));
  assert.equal(reorganizeToday(s, input, now).days[0].minutes, 0);
});

test("domingo exclusivo, medianoche y ambos saltos horarios. Rechaza horas elegidas ambiguas", () => {
  for (const [day, expected] of [["2026-03-29", 120], ["2026-10-25", 240]] as const) {
    const zone = "Europe/Madrid";
    const clock = new Date(wallTimeInstant(day, "00:30", zone));
    const s = agenda([task("A", 300, { schedule: { ...date, start: day } })]);
    s.preferences = { timeZone: zone, windows: [{ weekday: 7, start: "01:00", end: "04:00" }, { weekday: 1, start: "06:00", end: "12:00" }] };
    const input = request(s, {}, clock);
    input.tasks[0].split = true;
    const plan = reorganizeToday(s, input, clock);
    assert.deepEqual(plan.days, [{ day, minutes: expected }]);
    assert.equal(plan.tasks[0].remaining, 300 - expected);
    if (expected === 240) {
      input.startMode = "time";
      input.start = utc("00:30", day);
      assert.throws(() => reorganizeToday(s, input, clock), /ambigua/);
    } else assert.throws(() => wallTimeInstant(day, "02:30", zone), /no existe/);
    s.preferences.windows = [{ weekday: 7, start: "23:00", end: "02:00" }];
    input.startMode = "now"; input.start = nextMinute(clock);
    const late = reorganizeToday(s, input, clock);
    assert.equal(late.tasks[0].today, 60);
    assert.equal(late.tasks[0].origins[0].destinations[0].end, wallTimeInstant(addDays(day, 1), "00:00", zone));
    assert.equal(late.tasks[0].later, 0);
  }
});

test("Ahora admite revisión durante el minuto e incluso después si sigue disponible el primer destino", () => {
  const s = agenda();
  const clock = new Date("2026-03-31T09:05:13.104Z");
  const input = request(s, {}, clock);
  const cmd = command(s, input, clock);
  assert.equal(cmd.proposal.tasks[0].origins[0].destinations[0].start, utc("09:06"));
  assert.doesNotThrow(() => prepareReorganization(s, cmd, new Date("2026-03-31T09:05:59.999Z"), newId));
  assert.throws(() => prepareReorganization(s, cmd, new Date(utc("09:06")), newId), /revisarla/);
  assert.throws(() => prepareReorganization(s, cmd, new Date(utc("08:00", wed)), newId), /revisarla/);
  const early = command(s);
  assert.doesNotThrow(() => prepareReorganization(s, early, new Date(utc("08:59")), newId));
  assert.throws(() => reorganizeToday(s, { ...input, start: utc("08:00"), startMode: "time" }, clock), /ya pasó/);
  const last = new Date("2026-03-31T23:59:50Z");
  const next = reorganizeToday(s, request(s, {}, last), last);
  assert.equal(dayKey(next.tasks[0].origins[0].destinations[0].start, "UTC"), wed);
  assert.equal(next.tasks[0].today, 0);
});

test("rechaza datos inventados, permisos mal tipados, referencias duplicadas y retoque de propuesta", () => {
  const s = agenda([task("A")], [reservation("r", when("11:00", "11:20"))]);
  const cmd = command(s);
  const { tasks } = cmd.request;
  const bad = [
    { ...cmd, commandId: "" }, { ...cmd, extra: true }, { ...cmd, action: "other" },
    { ...cmd, request: { ...cmd.request, minimumMinutes: 0 } },
    { ...cmd, request: { ...cmd.request, tasks: [tasks[0], tasks[0]] } },
    { ...cmd, request: { ...cmd.request, tasks: [{ ...tasks[0], split: "sí" }] } },
    { ...cmd, request: { ...cmd.request, tasks: [{ ...tasks[0], origins: [...tasks[0].origins, ...tasks[0].origins] }] } },
    { ...cmd, request: { ...cmd.request, priorityId: "ajena" } }, { ...cmd, proposal: { ...cmd.proposal, extra: "x".repeat(530000) } },
  ];
  for (const value of bad) assert.throws(() => parseReorganizeCommand(value), { name: "Error" });
  const tampered = structuredClone(cmd);
  tampered.proposal.tasks[0].origins[0].destinations[0].end = utc("16:00");
  assert.throws(() => prepareReorganization(s, tampered, now, newId), /revisarla/);
  const forged = structuredClone(cmd);
  forged.request.tasks[0].origins[0].reservationId = "ajena";
  assert.throws(() => prepareReorganization(s, forged, now, newId), /revisarla/);
  const started = new Date(utc("11:05"));
  assert.throws(() => prepareReorganization(s, cmd, started, newId), /revisarla/);
  s.preferences.windows.push({ weekday: 7, start: "10:00", end: "12:00" });
  assert.throws(() => prepareReorganization(s, cmd, now, newId), /revisarla/);
});

test("deshacer comprueba originales, destinos, publicaciones, mediciones, saldo y operación vigente", () => {
  const s = agenda([task("A")], [reservation("r", when("10:00", "10:20"))]);
  const cmd = command(s, request(s, { startMode: "time", start: utc("11:00") }));
  const applied = materialize(s, prepareReorganization(s, cmd, now, newId));
  const later = new Date(utc("10:30"));
  assert.throws(() => prepareReorganization(applied, undo, later, newId), /empezó/);
  assert.throws(() => prepareReorganization(applied, undo, new Date(utc("11:00")), newId), /curso|empezó/);
  assert.throws(() => prepareReorganization(applied, { ...undo, operationId: "otra" }, now, newId), /última/);
  const mutations: ((s: PlanningSnapshot) => void)[] = [
    s => { s.items[0].title = "otro"; }, s => { s.items[0].estimateMinutes = 21; },
    s => { s.items[0].status = "done"; }, s => { s.reservations[0].revision++; },
    s => { s.items.push(event("colisión", when("10:00", "10:01"))); },
    s => { s.items.push(event("colisión", when("11:00", "11:01"))); },
    s => { s.sources = [source({ refreshPending: true })]; },
    s => { s.preferences.windows = []; },
    s => { s.publications.push({ reservationId: "r", sourceId: "s", calendarName: "Lectura", state: "synced", writable: true }); },
    s => { s.reorganization!.measurements.push({ id: "m", taskId: "A", reservationId: "r", state: "finalized", needsReview: false, revision: 1 }); },
    s => { s.reorganization!.localItemIds = []; },
  ];
  for (const mutate of mutations) {
    const modified: PlanningSnapshot = structuredClone(applied);
    mutate(modified);
    const before = structuredClone(modified);
    assert.throws(() => prepareReorganization(modified, undo, now, newId));
    assert.deepEqual(modified, before);
  }
  applied.items.push(event("ajeno", when("15:00", "15:30")));
  const restored = materialize(applied, prepareReorganization(applied, undo, now, newId));
  assert.deepEqual(restored.reservations[0], { ...s.reservations[0], revision: 6 });
  assert.throws(() => prepareReorganization(restored, undo, now, newId), /última/);
  assert.throws(() => prepareReorganization(restored, cmd, now, newId), /revisarla/);
});

test("los huecos empiezan en minutos completos aunque el compromiso termine a mitad de minuto", () => {
  const s = agenda([task("A"), event("cita", { start: utc("09:00"), end: new Date(Date.parse(utc("09:10")) + MINUTE / 2).toISOString() })]);
  assert.equal(command(s).proposal.tasks[0].origins[0].destinations[0].start, utc("09:11"));
});
