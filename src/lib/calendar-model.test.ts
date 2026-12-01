import test from "node:test";
import assert from "node:assert/strict";
import { addDays, dayKey, itemsForDay, itemsForWeek, moveToDay, occursOn, validDay, validZone, wallTimeInstant } from "./calendar-model.ts";
import type { CalendarItem } from "./calendar-model.ts";
import { BrowserCalendarRepository, STORAGE_KEY, demoAgenda } from "./storage.ts";

const zone = "Europe/Madrid";
const block: CalendarItem = { id: "b", title: "Bloque", kind: "event", status: "open", certainty: "confirmed",
  schedule: { start: "2026-03-28", end: "2026-03-30", timeZone: zone, precision: "range", endExclusive: true } };
const meeting: CalendarItem = { ...block, id: "m", schedule: { ...block.schedule!, start: "2026-03-28T22:30:12.345Z", end: "2026-03-28T23:00:00Z" } };
const task: CalendarItem = { id: "t", title: "Entrega", kind: "task", status: "open", certainty: "forecast", deadline: "2026-03-29" };

test("hora civil normal en las cinco zonas y validación general", () => {
  for (const [tz, hour] of [[zone, "08"], ["UTC", "09"], ["America/New_York", "13"], ["America/Mexico_City", "15"], ["Asia/Tokyo", "00"]]) {
    assert.equal(wallTimeInstant("2026-03-28", "09:00", tz), "2026-03-28T" + hour + ":00:00.000Z");
  }
  assert.ok(validZone("Australia/Lord_Howe"));
  assert.equal(validZone("Falsa/Zona"), false);
  assert.equal(validDay("2026-02-29"), false);
  assert.throws(() => wallTimeInstant("2026-02-28", "26:30", zone));
});
test("el salto de primavera y la repetición otoñal se rechazan", () => {
  assert.throws(() => wallTimeInstant("2026-03-29", "02:30", zone), /no existe/);
  assert.throws(() => wallTimeInstant("2026-10-25", "02:30", zone), /ambigua/);
  assert.throws(() => wallTimeInstant("2026-11-01", "01:30", "America/New_York"), /ambigua/);
});
test("un día civil flota y el extremo exclusivo se respeta", () => {
  assert.ok(occursOn(block, "2026-03-29", "Asia/Tokyo"));
  assert.equal(occursOn(block, "2026-03-30", "America/New_York"), false);
  assert.ok(occursOn({ ...block, schedule: { ...block.schedule!, endExclusive: false } }, "2026-03-30"));
});
test("medianoche exacta exclusiva e inclusión de un milisegundo", () => {
  assert.equal(occursOn(meeting, "2026-03-29", zone), false);
  assert.ok(occursOn(meeting, "2026-03-29", "Asia/Tokyo"));
  assert.ok(occursOn({ ...meeting, schedule: { ...meeting.schedule!, end: "2026-03-28T23:00:00.001Z" } }, "2026-03-29"));
});
test("proyección diaria sin duplicar vencimientos y semana completa desde lunes", () => {
  const scheduled = { ...task, schedule: { ...block.schedule!, start: task.deadline! } };
  assert.deepEqual(itemsForDay([meeting, scheduled, block], "2026-03-29").map(i => i.id), ["b", "t"]);
  const week = itemsForWeek([task], "2026-03-29");
  assert.equal(week.length, 7);
  assert.equal(week[0].day, "2026-03-23");
  assert.deepEqual(week[6].items, [task]);
  const earlier = { ...meeting, id: "earlier", schedule: { ...meeting.schedule!, start: "2026-03-28T23:00:00+02:00" } };
  assert.deepEqual(itemsForDay([meeting, earlier], "2026-03-28").map(i => i.id), ["earlier", "m"]);
});
test("mover mantiene hora local, fracciones, duración y fechas relacionadas al cruzar el DST", () => {
  const moved = moveToDay({ ...meeting, deadline: "2026-03-30" }, "2026-03-29");
  assert.equal(moved.schedule?.start, "2026-03-29T21:30:12.345Z");
  assert.equal(moved.schedule?.end, "2026-03-29T22:00:00.000Z");
  assert.equal(moved.deadline, "2026-03-31");
  assert.equal(moveToDay(block, "2026-04-04").schedule?.end, "2026-04-06");
  assert.equal(moveToDay(task, "2026-04-04").deadline, "2026-04-04");
  assert.throws(() => moveToDay({ ...meeting, schedule: { ...meeting.schedule!, start: "2026-03-28T01:30:00Z" } }, "2026-03-29"), /no existe/);
});
test("almacenamiento relativo, vacío persistente y recuperación íntegra antes de reemplazar", () => {
  const data = new Map<string, string>();
  const repo = new BrowserCalendarRepository({ getItem: k => data.get(k) ?? null, setItem: (k,v) => { data.set(k,v); } },
    () => new Date("2026-03-28T23:30:00Z"));
  assert.deepEqual(repo.load(), demoAgenda("2026-03-29"));
  repo.replace([]);
  assert.deepEqual(repo.load(), []);
  data.set(STORAGE_KEY, "{roto");
  assert.throws(() => repo.update(() => []), /intacto/);
  assert.equal(data.size, 1);
  repo.replace([]);
  assert.ok([...data.entries()].some(([k,v]) => k.startsWith(STORAGE_KEY + ".recovery.") && v === "{roto"));
  assert.equal(dayKey("2026-03-28T23:30:00Z"), addDays("2026-03-28", 1));
});
test("si falla la copia de recuperación se conserva el original", () => {
  const repo = new BrowserCalendarRepository({ getItem: () => "roto", setItem: () => { throw new Error(); } });
  assert.throws(() => repo.replace([]), /original sigue intacta/);
});
