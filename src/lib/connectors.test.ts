// Pruebas puras del traductor Google ↔ TimeTuck y de la categorización en tres niveles. Sin red ni base de datos.
import test from "node:test";
import assert from "node:assert/strict";
import { isCalendarItem } from "./calendar-model.ts";
import type { CalendarItem } from "./calendar-model.ts";
import type { CategoryRule } from "./categories.ts";
import { calendarItemToGoogleEvent, canWriteToAccessRole, googleEventToRemoteChange, remoteChangeToSnapshot, resolveSyncedCategory, sanitizeSyncError } from "./connectors.ts";

const item = (patch: Partial<CalendarItem> = {}): CalendarItem => ({
  id: "i1", title: "Revisión", kind: "event", status: "open", certainty: "confirmed", ...patch,
});
const rule = (patch: Partial<CategoryRule> = {}): CategoryRule => ({
  id: "r1", categoryId: "cat-trabajo", matchField: "title", matchType: "contains", pattern: "revisión", priority: 100, enabled: true, ...patch,
});

test("all-day: el fin exclusivo de Google de un solo día se guarda sin fin", () => {
  const change = googleEventToRemoteChange({ id: "a1", etag: "\"e1\"", updated: "2026-03-01T10:00:00.000Z", summary: "  Festivo \n local ",
    start: { date: "2026-03-28" }, end: { date: "2026-03-29" } }, "Europe/Madrid");
  assert.deepEqual(change, { externalId: "a1", externalEtag: "\"e1\"", externalUpdatedAt: "2026-03-01T10:00:00.000Z", deleted: false,
    title: "Festivo local", kind: "event", certainty: "confirmed",
    schedule: { precision: "day", start: "2026-03-28", end: null, timeZone: "Europe/Madrid", endExclusive: false }, attendees: [], busy: true });
  // Sin end, o con un end no válido, sigue siendo un único día.
  for (const end of [undefined, { date: "no-es-fecha" }, { date: "2026-03-28" }]) {
    assert.deepEqual(googleEventToRemoteChange({ id: "a2", start: { date: "2026-03-28" }, end })?.schedule,
      { precision: "day", start: "2026-03-28", end: null, timeZone: "Europe/Madrid", endExclusive: false });
  }
});

test("Google usa transparencia independiente de certeza y zona del calendario para día completo", () => {
  const event = googleEventToRemoteChange({
    id: "free", status: "confirmed", transparency: "transparent", start: { date: "2026-10-25", timeZone: "UTC" },
  }, "Europe/Madrid");
  assert.deepEqual([event?.busy, event?.certainty, event?.schedule?.timeZone], [false, "confirmed", "Europe/Madrid"]);
});

test("all-day de varios días: conserva el fin exclusivo y es un elemento válido", () => {
  const change = googleEventToRemoteChange({ id: "a3", summary: "Viaje", start: { date: "2026-03-28" }, end: { date: "2026-03-31" } }, "UTC")!;
  assert.deepEqual(change.schedule, { precision: "day", start: "2026-03-28", end: "2026-03-31", timeZone: "UTC", endExclusive: true });
  assert.ok(isCalendarItem(item({ title: change.title!, schedule: change.schedule })));
  // Ida y vuelta: Google recibe exactamente las mismas fechas.
  assert.deepEqual(calendarItemToGoogleEvent(item({ title: "Viaje", schedule: change.schedule })),
    { summary: "Viaje", status: "confirmed", start: { date: "2026-03-28" }, end: { date: "2026-03-31" } });
});

test("eventos con hora: instantes en UTC, rango exclusivo y zona del evento", () => {
  const change = googleEventToRemoteChange({ id: "t1", summary: "Reunión",
    start: { dateTime: "2026-03-28T10:00:00+01:00", timeZone: "Europe/Madrid" }, end: { dateTime: "2026-03-28T11:30:00+01:00", timeZone: "Europe/Madrid" } }, "UTC")!;
  assert.deepEqual(change.schedule, { precision: "range", start: "2026-03-28T09:00:00.000Z", end: "2026-03-28T10:30:00.000Z", timeZone: "Europe/Madrid", endExclusive: true });
  assert.ok(isCalendarItem(item({ schedule: change.schedule })));
  // Sin fin, o con un fin que no es posterior, queda como instante.
  for (const end of [undefined, { dateTime: "2026-03-28T10:00:00+01:00" }, { dateTime: "basura" }]) {
    assert.deepEqual(googleEventToRemoteChange({ id: "t2", start: { dateTime: "2026-03-28T10:00:00+01:00" }, end }, "UTC")?.schedule,
      { precision: "instant", start: "2026-03-28T09:00:00.000Z", end: null, timeZone: "UTC", endExclusive: false });
  }
});

test("zonas: manda la del inicio, después la del fin y por último la del usuario", () => {
  const zoneOf = (start: object, end: object, fallback?: string) =>
    googleEventToRemoteChange({ id: "z", start: { dateTime: "2026-06-01T12:00:00Z", ...start }, end: { dateTime: "2026-06-01T13:00:00Z", ...end } }, fallback)?.schedule?.timeZone;
  assert.equal(zoneOf({ timeZone: "Asia/Tokyo" }, { timeZone: "America/New_York" }, "UTC"), "Asia/Tokyo");
  assert.equal(zoneOf({}, { timeZone: "America/New_York" }, "UTC"), "America/New_York");
  assert.equal(zoneOf({ timeZone: "No/Existe" }, {}, "America/Mexico_City"), "America/Mexico_City");
  // Una zona de usuario no válida cae a la zona por defecto de la aplicación.
  assert.equal(zoneOf({}, {}, "Tampoco/Existe"), "Europe/Madrid");
  assert.equal(zoneOf({}, {}), "Europe/Madrid");
});

test("estado: tentative es previsto, cancelled es un borrado y lo ilegible se descarta", () => {
  assert.equal(googleEventToRemoteChange({ id: "s1", status: "tentative", start: { date: "2026-03-28" } })?.certainty, "forecast");
  assert.equal(googleEventToRemoteChange({ id: "s2", status: "confirmed", start: { date: "2026-03-28" } })?.certainty, "confirmed");
  // Un cancelado no necesita fechas: solo identifica qué borrar.
  assert.deepEqual(googleEventToRemoteChange({ id: " s3 ", status: "cancelled", etag: "\"e9\"", updated: "no-fecha" }),
    { externalId: "s3", externalEtag: "\"e9\"", externalUpdatedAt: null, deleted: true });
  assert.equal(remoteChangeToSnapshot(googleEventToRemoteChange({ id: "s3", status: "cancelled" })!), null);
  for (const raw of [{}, { id: "   " }, { id: "x" }, { id: "x", start: { dateTime: "basura" } }, { id: "x", start: { date: "2026-02-30" } }]) {
    assert.equal(googleEventToRemoteChange(raw), null, JSON.stringify(raw));
  }
});

test("título y asistentes: se sanean y se acotan", () => {
  assert.equal(googleEventToRemoteChange({ id: "n1", start: { date: "2026-03-28" } })?.title, "(Sin título)");
  assert.equal(googleEventToRemoteChange({ id: "n2", summary: "x".repeat(400), start: { date: "2026-03-28" } })?.title?.length, 180);
  const attendees = googleEventToRemoteChange({ id: "n3", start: { date: "2026-03-28" }, attendees: [
    { email: " ana@example.test ", displayName: "Ana", responseStatus: "accepted" }, {}, { displayName: "  " , email: "b@example.test" },
    ...Array.from({ length: 80 }, (_, i) => ({ email: "p" + i + "@example.test" }))] })!.attendees!;
  assert.equal(attendees.length, 50);
  assert.deepEqual(attendees.slice(0, 2), [{ email: "ana@example.test", displayName: "Ana", responseStatus: "accepted" }, { email: "b@example.test" }]);
});

test("instantánea de conflicto: solo los campos que se comparan", () => {
  const change = googleEventToRemoteChange({ id: "c1", etag: "\"e2\"", updated: "2026-03-02T08:00:00Z", summary: "Remoto", status: "tentative", start: { date: "2026-04-01" } })!;
  assert.deepEqual(remoteChangeToSnapshot(change), { title: "Remoto", kind: "event", certainty: "forecast",
    schedule: { precision: "day", start: "2026-04-01", end: null, timeZone: "Europe/Madrid", endExclusive: false },
    externalEtag: "\"e2\"", externalUpdatedAt: "2026-03-02T08:00:00.000Z" });
});

test("push inverso: día, rango, instante y vencimiento", () => {
  const day = { precision: "day", start: "2026-03-28", timeZone: "Europe/Madrid", endExclusive: false } as const;
  assert.deepEqual(calendarItemToGoogleEvent(item({ schedule: day })),
    { summary: "Revisión", status: "confirmed", start: { date: "2026-03-28" }, end: { date: "2026-03-29" } });
  // Un fin inclusivo local se convierte en el fin exclusivo que espera Google.
  assert.deepEqual(calendarItemToGoogleEvent(item({ schedule: { ...day, end: "2026-03-30" } })).end, { date: "2026-03-31" });
  assert.deepEqual(calendarItemToGoogleEvent(item({ certainty: "forecast",
    schedule: { precision: "range", start: "2026-03-28T09:00:00.000Z", end: "2026-03-28T10:30:00.000Z", timeZone: "Asia/Tokyo", endExclusive: true } })),
    { summary: "Revisión", status: "tentative", start: { dateTime: "2026-03-28T09:00:00.000Z", timeZone: "Asia/Tokyo" }, end: { dateTime: "2026-03-28T10:30:00.000Z", timeZone: "Asia/Tokyo" } });
  // Un instante ocupa media hora en Google, que no admite eventos sin duración.
  assert.deepEqual(calendarItemToGoogleEvent(item({ certainty: "unknown", schedule: { precision: "instant", start: "2026-03-28T09:00:00.000Z", timeZone: "UTC", endExclusive: false } })),
    { summary: "Revisión", status: "confirmed", start: { dateTime: "2026-03-28T09:00:00.000Z", timeZone: "UTC" }, end: { dateTime: "2026-03-28T09:30:00.000Z", timeZone: "UTC" } });
  assert.deepEqual(calendarItemToGoogleEvent(item({ kind: "task", deadline: "2026-05-01" })),
    { summary: "Revisión", status: "confirmed", start: { date: "2026-05-01" }, end: { date: "2026-05-02" } });
  assert.equal(calendarItemToGoogleEvent(item({ kind: "task", deadline: "2026-05-01T08:00:00Z" })).end.dateTime, "2026-05-01T08:30:00.000Z");
  assert.throws(() => calendarItemToGoogleEvent(item()), /necesitan una fecha u hora/);
});

test("ida y vuelta: lo que se envía a Google vuelve igual", () => {
  for (const schedule of [
    { precision: "day", start: "2026-03-28", end: null, timeZone: "Europe/Madrid", endExclusive: false },
    { precision: "day", start: "2026-03-28", end: "2026-04-02", timeZone: "Europe/Madrid", endExclusive: true },
    { precision: "range", start: "2026-03-28T09:00:00.000Z", end: "2026-03-28T10:00:00.000Z", timeZone: "America/New_York", endExclusive: true },
  ] as const) {
    const sent = calendarItemToGoogleEvent(item({ schedule }));
    assert.deepEqual(googleEventToRemoteChange({ id: "rt", ...sent }, "Europe/Madrid")?.schedule, schedule);
  }
});

test("categorización en tres niveles: bloqueo manual, reglas y categoría del calendario", () => {
  const subject = { title: "Revisión semanal", categoryId: null, categoryLocked: false, sourceProvider: "google", sourceName: "Trabajo" } as const;
  // 1. Lo que el usuario fijó a mano gana a todo.
  assert.deepEqual(resolveSyncedCategory({ categoryId: "cat-personal", categoryLocked: true }, subject, [rule()], "cat-defecto"),
    { categoryId: "cat-personal", categoryLocked: true });
  // 2. Sin bloqueo deciden las reglas, también por nombre del calendario de origen.
  assert.deepEqual(resolveSyncedCategory({ categoryId: "cat-vieja", categoryLocked: false }, subject, [rule()], "cat-defecto"),
    { categoryId: "cat-trabajo", categoryLocked: false });
  assert.deepEqual(resolveSyncedCategory(null, { ...subject, title: "Otra cosa" }, [rule({ matchField: "source", matchType: "exact", pattern: "trabajo", categoryId: "cat-origen" })], null),
    { categoryId: "cat-origen", categoryLocked: false });
  // 3. Sin regla aplicable, la categoría por defecto del calendario; sin ella, se conserva la que hubiera.
  assert.deepEqual(resolveSyncedCategory(null, { ...subject, title: "Otra cosa" }, [rule()], "cat-defecto"), { categoryId: "cat-defecto", categoryLocked: false });
  assert.deepEqual(resolveSyncedCategory({ categoryId: "cat-vieja" }, { ...subject, title: "Otra cosa" }, [rule({ enabled: false })], null), { categoryId: "cat-vieja", categoryLocked: false });
  assert.deepEqual(resolveSyncedCategory(undefined, { ...subject, title: "Otra cosa" }, [], null), { categoryId: null, categoryLocked: false });
  // Un bloqueo sin categoría no bloquea nada.
  assert.deepEqual(resolveSyncedCategory({ categoryId: null, categoryLocked: true }, subject, [rule()], null), { categoryId: "cat-trabajo", categoryLocked: false });
});

test("permisos y errores: solo owner y writer escriben, y los secretos no salen en los mensajes", () => {
  assert.deepEqual(["owner", "writer", "reader", "freeBusyReader", "", null, undefined].map(canWriteToAccessRole), [true, true, false, false, false, false, false]);
  const leaked = sanitizeSyncError(new Error("fallo con Bearer ya29.A0AbC-dEf_123 y refresh_token=1//0gSecreto&client_secret=GOCSPX-abc  \n code_verifier=xyz ya29.suelto"));
  for (const secret of ["ya29.A0AbC", "1//0gSecreto", "GOCSPX-abc", "=xyz", "ya29.suelto"]) assert.ok(!leaked.includes(secret), leaked);
  assert.match(leaked, /Bearer \[oculto\]/);
  assert.equal(sanitizeSyncError("x".repeat(900)).length, 240);
  assert.equal(sanitizeSyncError({}), "Error de sincronización.");
  assert.equal(sanitizeSyncError("   "), "Error de sincronización.");
});
