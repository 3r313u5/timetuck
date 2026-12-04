import test from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import type { ConfirmRequest, ConfirmResult, Interval, PlanProposal, ProposalRow, PublicationView, SearchRequest } from "../planning-model.ts";
import { taskPendingMinutes } from "../planning/index.ts";
import { withAccountTransaction } from "./account-transaction.ts";
import { dispatch } from "./api.ts";
import { agendaCacheKey, registerUser, sessionCookie } from "./auth.ts";
import type { AppContext } from "./context.ts";
import { createPgliteExecutor } from "./db.ts";
import { ensureSchema } from "./migrations.ts";
import { planningConfirm, planningSearch, updatePlanningPreferences } from "./planning/api.ts";
import { confirmInput, searchInput } from "./planning/input.ts";
import { applyRemoteReservation } from "./planning/remote-reservation.ts";
import { createPlanningService } from "./planning/service.ts";
import { MemoryCacheStore } from "./redis.ts";
import { createItem, getItem, updateItem } from "./repositories.ts";

const userId = "ana";
const day = "2026-03-30";
const stamp = (hour: string, date = day) => `${date}T${hour}:00.000Z`;
const interval = (from: string, to: string, date = day): Interval => ({ start: stamp(from, date), end: stamp(to, date) });
const window = (start: string, end: string, weekday = 1) => ({ weekday, start, end });
const schedule = (range: Interval) => ({ ...range, precision: "range", timeZone: "UTC", endExclusive: true });

async function fixture(t: TestContext) {
  const db = await createPgliteExecutor();
  t.after(() => db.close?.());
  await ensureSchema(db);
  for (const id of [userId, "bea"]) {
    await db.query(`INSERT INTO users(id,email,password_hash,display_name,role,default_zone,ai_quota_tier,
      daily_ai_limit,daily_voice_limit,created_at,updated_at) VALUES($1,$1,'fixture',$1,'user','UTC','demo',10,5,now(),now())`, [id]);
  }
  let now = new Date(stamp("08:00"));
  const ctx: AppContext = { db, now: () => now, cache: new MemoryCacheStore() };
  const publications = new Map<string, PublicationView>();
  const enqueued: string[] = [];
  let failEnqueue = false;
  const service = createPlanningService({
    readPublications: async (_tx, account) => account === userId ? [...publications.values()] : [],
    enqueueReservation: async (tx, account, reservation) => {
      const [stored] = await tx.query<{ revision: number }>("SELECT revision FROM reservations WHERE user_id=$1 AND id=$2", [account, reservation.id]);
      assert.equal(stored.revision, reservation.revision);
      if (failEnqueue) throw new Error("doble de encolado");
      enqueued.push(reservation.id);
    },
  });
  const task = (title: string, estimateMinutes = 90, deadline = "2026-03-31") =>
    createItem(ctx, userId, { kind: "task", title, estimateMinutes, deadline, deadlineZone: "UTC" });
  const event = (range: Interval) => createItem(ctx, userId, { kind: "event", title: "Compromiso", schedule: schedule(range) });
  return { ctx, service, task, event, publications, enqueued, time: (value: string) => { now = new Date(value); },
    breakEnqueue: () => { failEnqueue = true; } };
}

function command(commandId: string, request: ConfirmRequest["request"], proposal: PlanProposal,
  chosen: ProposalRow[] = proposal.rows, acceptedLateIds: string[] = []): ConfirmRequest {
  return { commandId, request, proposal, selectedIds: chosen.map(row => row.id), acceptedLateIds, acceptIncompleteCoverage: false };
}
const search = (fields: Partial<SearchRequest> = {}): SearchRequest => ({
  day, timeZone: "UTC", durationMinutes: 30, minimumMinutes: 25, ...fields,
});

async function confirmDuringWrite(ctx: AppContext, write: (writer: AppContext) => Promise<unknown>,
  confirm: () => Promise<ConfirmResult>) {
  const holding = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const writer: AppContext = { ...ctx, db: {
    mode: ctx.db.mode, query: ctx.db.query.bind(ctx.db),
    transaction: work => ctx.db.transaction(async tx => {
      const result = await work(tx);
      holding.resolve();
      await release.promise;
      return result;
    }),
  } };
  const transaction = write(writer);
  await Promise.race([holding.promise, transaction]);
  // El escritor ya ha cambiado la ocupación, pero su commit sigue en la barrera.
  const confirmation = confirm();
  release.resolve();
  return Promise.all([transaction, confirmation]);
}

test("reservar, mover y borrar deja 60, 60 y 90 minutos pendientes y conserva la tarea", async t => {
  const { ctx, service, task, enqueued } = await fixture(t);
  const original = await task("Preparar");
  const request = search({ taskId: original.id });
  const proposal = await service.search(ctx, userId, request);
  assert.equal((await service.snapshot(ctx, userId)).reservations.length, 0);
  const result = await service.confirm(ctx, userId, command("reservar", request, proposal));
  const [created] = (await service.snapshot(ctx, userId)).reservations;
  assert.deepEqual(result.rows.map(row => [row.status, row.remainingMinutes, row.reservationId]), [["aplicada", 60, created.id]]);
  assert.equal(created.fixed, false);
  assert.equal(created.title, original.title);
  const edited = await service.editReservation(ctx, userId, created.id, {
    commandId: "mover", revision: created.revision, interval: interval("11:00", "11:30"),
  });
  assert.deepEqual([edited.reservation.id, edited.reservation.revision, edited.remainingMinutes], [created.id, 2, 60]);
  const fixed = await service.editReservation(ctx, userId, created.id, {
    commandId: "fijar", revision: edited.reservation.revision, fixed: true,
  });
  assert.equal(fixed.reservation.fixed, true);
  assert.equal(enqueued.length, 1, "fijar no cambia la representación de Google");
  const removed = await service.deleteReservation(ctx, userId, created.id, { commandId: "borrar", revision: fixed.reservation.revision });
  assert.equal(removed.remainingMinutes, 90);
  assert.equal(removed.reservation.deletedAt, stamp("08:00"));
  assert.deepEqual(await getItem(ctx, userId, original.id), original);
  assert.deepEqual((await service.snapshot(ctx, userId)).reservations, []);
});

test("revalida fragmentos independientes contra SQL después de una edición antigua y ofrece otro hueco", async t => {
  const { ctx, service, task, event } = await fixture(t);
  const target = await task("Divisible");
  const legacy = await event(interval("16:00", "17:00"));
  const request = search({ taskId: target.id, durationMinutes: 90, windows: [
    window("09:00", "09:30"), window("10:00", "11:00"), window("13:00", "14:00"),
  ] });
  const proposal = await service.search(ctx, userId, request);
  assert.deepEqual(proposal.rows.map(row => row.minutes), [30, 60]);
  const cached = { ...ctx, cache: new MemoryCacheStore() };
  await cached.cache.set(agendaCacheKey(userId), JSON.stringify([target, legacy]), 60);
  const [, result] = await confirmDuringWrite(ctx,
    writer => updateItem(writer, userId, legacy.id, { schedule: schedule(interval("10:00", "11:00")) }),
    () => service.confirm(cached, userId, command("parcial", request, proposal)));
  assert.deepEqual(result.rows.map(row => [row.status, row.remainingMinutes]), [["aplicada", 60], ["ocupada", 60]]);
  assert.deepEqual(result.rows[1].alternatives[0].after, interval("13:00", "14:00"));
  assert.equal((await service.snapshot(ctx, userId)).reservations.length, 1);
});

test("varios fragmentos de una tarea comparten el saldo vigente sin recortar duraciones", async t => {
  const { ctx, service, task } = await fixture(t);
  const target = await task("Pendiente compartido");
  const request = search({ taskId: target.id, durationMinutes: 90, windows: [window("09:00", "09:30"), window("10:00", "11:00")] });
  const proposal = await service.search(ctx, userId, request);
  const previous = search({ taskId: target.id, durationMinutes: 60, windows: [window("15:00", "16:00")] });
  const before = await service.search(ctx, userId, previous);
  await service.confirm(ctx, userId, command("desde-otro-dispositivo", previous, before));
  const response = await service.confirm(ctx, userId, command("saldo-compartido", request, proposal));
  assert.deepEqual(response.rows.map(row => [row.status, row.remainingMinutes]), [["aplicada", 0], ["obsoleta", 0]]);
  assert.deepEqual(response.rows[0].after, interval("09:00", "09:30"));
});

async function chainFixture(t: TestContext) {
  const base = await fixture(t);
  const { ctx, service, task, event } = base;
  const lower = await task("Menos urgente", 60);
  const urgent = await task("Urgente", 60, stamp("10:00"));
  const independent = await task("Independiente", 60, "2026-04-01");
  const reserveRequest = search({ taskId: lower.id, durationMinutes: 60 });
  const initial = await service.search(ctx, userId, reserveRequest);
  await service.confirm(ctx, userId, command("original", reserveRequest, initial));
  await event(interval("10:00", "11:00"));
  const request = { day, timeZone: "UTC", minimumMinutes: 25,
    taskIds: [urgent.id, independent.id], windows: [window("09:00", "12:00"), window("09:00", "12:00", 2)] };
  const proposal = await service.replan(ctx, userId, request);
  const move = proposal.rows.find(row => row.taskId === lower.id)!;
  const placement = proposal.rows.find(row => row.taskId === urgent.id)!;
  assert.deepEqual(placement.dependsOn, [move.id]);
  assert.deepEqual(move.after, interval("11:00", "12:00"));
  return { ...base, request, proposal, move, placement, independent };
}

test("una dependencia desmarcada conserva su origen y un impedimento posterior revierte solo su cadena", async t => {
  const { ctx, service, event, request, proposal, move, placement, independent } = await chainFixture(t);
  const [before] = (await service.snapshot(ctx, userId)).reservations;
  const deselected = await service.confirm(ctx, userId, command("desmarcada", request, proposal, [placement]));
  assert.equal(deselected.rows[0].status, "dependencia");
  assert.deepEqual((await service.snapshot(ctx, userId)).reservations, [before]);
  await event(interval("11:00", "12:00"));
  const result = await service.confirm(ctx, userId, command("cadena", request, proposal));
  assert.equal(result.rows.find(row => row.id === move.id)?.status, "ocupada");
  assert.equal(result.rows.find(row => row.id === placement.id)?.status, "dependencia");
  const current = (await service.snapshot(ctx, userId)).reservations;
  assert.deepEqual(current.find(r => r.id === before.id), before);
  assert.ok(current.some(r => r.taskId === independent.id));
});

test("confirma la cadena completa con el ID original y conserva las duraciones", async t => {
  const { ctx, service, request, proposal, move, placement, enqueued } = await chainFixture(t);
  const result = await service.confirm(ctx, userId, command("cadena", request, proposal, [move, placement]));
  assert.deepEqual(result.rows.map(row => row.status), ["aplicada", "aplicada"]);
  const [urgent, original] = (await service.snapshot(ctx, userId)).reservations;
  assert.equal(original.id, move.reservationId);
  assert.deepEqual([urgent.start, urgent.end, original.start, original.end],
    [stamp("09:00"), stamp("10:00"), stamp("11:00"), stamp("12:00")]);
  assert.deepEqual(enqueued, [original.id]);
});

test("una revisión obsoleta no arrastra un destino que ya no necesita evacuar su origen", async t => {
  const { ctx, service, request, proposal, move, placement } = await chainFixture(t);
  await service.editReservation(ctx, userId, move.reservationId!, {
    commandId: "otro-movimiento", revision: move.reservationRevision!, interval: interval("15:00", "16:00"),
  });
  const confirmed = await service.confirm(ctx, userId, command("origen-liberado", request, proposal, [move, placement]));
  assert.deepEqual(confirmed.rows.map(row => row.status), ["aplicada", "obsoleta"]);
  assert.deepEqual(confirmed.rows[1].after, interval("15:00", "16:00"));
});

test("con dos comandos competidores, el recibo repite al ganador y su clave pertenece a la cuenta", async t => {
  // PGlite serializa. El bloqueo real entre conexiones se comprueba en un PostgreSQL aislado.
  const { ctx, service } = await fixture(t);
  const request = search({ title: "Reserva propia" });
  const proposal = await service.search(ctx, userId, request);
  const commands = ["uno", "dos"].map(id => command(id, request, proposal));
  const results = await Promise.all(commands.map(input => service.confirm(ctx, userId, input)));
  assert.deepEqual(results.map(result => result.rows[0].status).sort(), ["aplicada", "ocupada"]);
  const index = results.findIndex(result => result.rows[0].status === "aplicada");
  assert.deepEqual(await service.confirm(ctx, userId, commands[index]), results[index]);
  assert.deepEqual(await ctx.db.query("SELECT result FROM command_receipts WHERE user_id=$1 AND kind='planning-confirm' AND command_id=$2",
    [userId, commands[index].commandId]), [{ result: results[index] }]);
  await assert.rejects(service.confirm(ctx, userId, { ...commands[index], acceptIncompleteCoverage: true }), { code: "command_conflict" });
  await assert.rejects(service.confirm(ctx, "bea", commands[index]), { code: "invalid_planning" });
  const other = await service.search(ctx, "bea", request);
  assert.equal((await service.confirm(ctx, "bea", command(commands[index].commandId, request, other))).rows[0].status, "aplicada");
  const id = results[index].rows[0].reservationId!;
  for (const unknown of [id, "inexistente"]) {
    await assert.rejects(service.deleteReservation(ctx, "bea", unknown, { commandId: "borrar", revision: 1 }), { code: "not_found" });
  }
});

test("valida la propuesta íntegra, el envío JSON, las selecciones y las referencias ajenas", async t => {
  const { ctx, service, task, time } = await fixture(t);
  const own = await task("Privada");
  const request = searchInput(search({ taskId: own.id }) as unknown as Record<string, unknown>);
  const proposal = await service.search(ctx, userId, request);
  const input = command("firma", request, proposal);
  const transmitted = confirmInput(JSON.parse(JSON.stringify(input)));
  const forged = structuredClone(transmitted);
  forged.proposal.rows[0].after = interval("14:00", "14:30");
  await assert.rejects(service.confirm(ctx, userId, forged), { code: "invalid_planning" });
  await assert.rejects(service.confirm(ctx, userId, { ...transmitted, selectedIds: ["inventado"] }), { code: "invalid_planning" });
  await assert.rejects(service.search(ctx, "bea", request), { code: "not_found" });
  assert.equal((await service.confirm(ctx, userId, transmitted)).rows[0].status, "aplicada");
  const current = await service.search(ctx, userId, request);
  time(stamp("09:45"));
  assert.equal((await service.confirm(ctx, userId, command("reloj", request, current))).rows[0].status, "obsoleta");
});

test("el pull desplaza o borra sin eco y la confirmación posterior observa su commit", async t => {
  const { ctx, service, task, enqueued } = await fixture(t);
  const target = await task("Enlace");
  const request = search({ taskId: target.id });
  const first = await service.search(ctx, userId, request);
  await service.confirm(ctx, userId, command("original", request, first));
  const [reservation] = (await service.snapshot(ctx, userId)).reservations;
  const preview = await service.search(ctx, userId, request);
  const changedByPull = {
    ...preview.rows[0].after, timeZone: "UTC", title: "Título en Google",
  };
  const [, response] = await confirmDuringWrite(ctx,
    writer => withAccountTransaction(writer, userId, tx => applyRemoteReservation(tx, userId, reservation.id, changedByPull, writer.now())),
    () => service.confirm(ctx, userId, command("durante-pull", request, preview)));
  assert.equal(response.rows[0].status, "ocupada");
  const repeated = await withAccountTransaction(ctx, userId, tx => applyRemoteReservation(tx, userId, reservation.id, changedByPull, ctx.now()));
  assert.equal(repeated.revision, 2);
  assert.equal(repeated.taskId, target.id);
  await withAccountTransaction(ctx, userId, tx => applyRemoteReservation(tx, userId, reservation.id, null, ctx.now()));
  assert.deepEqual(enqueued, []);
  const snapshot = await service.snapshot(ctx, userId);
  assert.equal(taskPendingMinutes(snapshot, target), 90);
  assert.deepEqual(await getItem(ctx, userId, target.id), target);
});

test("respeta el efecto de Google mostrado y revierte reserva y recibo si falla el encolado", async t => {
  const { ctx, service, request, proposal, move, placement, publications, breakEnqueue } = await chainFixture(t);
  const id = move.reservationId!;
  const publication: PublicationView = { reservationId: id, writable: true, sourceId: "cal", calendarName: "Trabajo", state: "synced" };
  publications.set(id, publication);
  const stale = await service.confirm(ctx, userId, command("cambio-efecto", request, proposal, [move, placement]));
  assert.deepEqual(stale.rows.map(row => row.status), ["dependencia", "obsoleta"]);
  const refreshed = await service.replan(ctx, userId, request);
  const before = (await service.snapshot(ctx, userId)).reservations;
  breakEnqueue();
  await assert.rejects(service.confirm(ctx, userId, command("fallo", request, refreshed)), /doble de encolado/);
  assert.deepEqual((await service.snapshot(ctx, userId)).reservations, before);
  assert.deepEqual(await ctx.db.query("SELECT command_id FROM command_receipts WHERE command_id='fallo'"), []);
});

test("continuar después del vencimiento exige aceptar la fila tardía explícitamente", async t => {
  const { ctx, service, task } = await fixture(t);
  const target = await task("Tras el vencimiento", 30, stamp("08:30"));
  const request = search({ taskId: target.id });
  const initial = await service.search(ctx, userId, request);
  const period = initial.lateSearches![0];
  const continuation = { ...request, lateFrom: period.until };
  const proposal = await service.search(ctx, userId, continuation);
  const [late] = proposal.manualAlternatives;
  assert.deepEqual(proposal.rows, []);
  assert.ok(Date.parse(late.after.start) >= Date.parse(period.until));
  const rejected = await service.confirm(ctx, userId, command("sin-permiso", continuation, proposal, [late]));
  assert.equal(rejected.rows[0].status, "vencida");
  const accepted = await service.confirm(ctx, userId, command("tardía", continuation, proposal, [late], [late.id]));
  assert.equal(accepted.rows[0].status, "aplicada");
});

test("una fuente revocada conserva su última ocupación y su copia publicada exige identidad y ETag comunes", async t => {
  const { ctx, service } = await fixture(t);
  const { db } = ctx;
  await db.query(`INSERT INTO calendar_connections(id,user_id,provider,external_account_id,account_email,
    encrypted_tokens,scopes,status,created_at,updated_at)
    VALUES('con','ana','google','external','fixture','fixture','','revoked',now(),now())`);
  for (const id of ["uno", "dos"]) {
    await db.query(`INSERT INTO calendar_sources(id,user_id,connection_id,external_id,name,access_role,selected,
      time_zone,last_synced_at,coverage_start,coverage_end,created_at,updated_at)
      VALUES($1,'ana','con',$1,$1,'writer',TRUE,'UTC',now(),$2,$3,now(),now())`, [id, stamp("00:00"), stamp("23:59")]);
    await db.query(`INSERT INTO agenda_items(id,user_id,title,kind,status,certainty,source_provider,source_id,external_id,
      external_etag,schedule_precision,schedule_start,schedule_end,schedule_zone,schedule_end_exclusive,created_at,updated_at)
      VALUES($1,'ana','Importado','event','open','confirmed','google',$1,'común','versión','range',$2,$3,'UTC',TRUE,now(),now())`,
    [id, id === "uno" ? stamp("09:00") : stamp("10:00"), id === "uno" ? stamp("10:00") : stamp("11:00")]);
  }
  await db.query(`INSERT INTO reservations(user_id,id,title,starts_at,ends_at,time_zone)
    VALUES('ana','r','Reserva',$1,$2,'UTC')`, [stamp("09:00"), stamp("10:00")]);
  await db.query(`INSERT INTO publication_links(user_id,id,reservation_id,source_id,external_account_id,calendar_id,event_id,marker,etag,common_body)
    VALUES('ana','link','r','uno','external','uno','común','marca','versión','{}')`);
  const state = await service.snapshot(ctx, userId);
  assert.deepEqual(state.items.map(item => item.id), ["dos"]);
  assert.equal(state.sources[0].active, true);
  assert.match(state.sources[0].lastError!, /revocada/);
  const request = search();
  const proposal = await service.search(ctx, userId, request);
  assert.deepEqual(proposal.rows[0].after, interval("11:00", "11:30"));
  const primary = command("datos-disponibles", request, proposal);
  assert.equal((await service.confirm(ctx, userId, primary)).rows[0].status, "obsoleta");
  assert.equal((await service.confirm(ctx, userId, { ...primary, commandId: "aceptada", acceptIncompleteCoverage: true })).rows[0].status, "aplicada");
  await db.query("UPDATE agenda_items SET external_etag='otro' WHERE id='uno'");
  assert.deepEqual((await service.snapshot(ctx, userId)).items.map(item => item.id).sort(), ["dos", "uno"]);
});

test("las rutas exigen sesión, respetan franjas explícitas vacías y rechazan una vista con preferencias obsoletas", async t => {
  const { ctx } = await fixture(t);
  const { session } = await registerUser(ctx, { email: "rutas@example.test", password: "fixture-password", displayName: "Rutas" });
  const endpoint = "http://localhost/api/planning/";
  const cookie = sessionCookie(session, new Request(endpoint), ctx.now()).split(";")[0];
  const post = (path: string, value: unknown, authenticated = true, method = "POST") => new Request(endpoint + path, {
    method, headers: authenticated ? { cookie } : {}, body: JSON.stringify(value),
  });
  const request = search();
  assert.equal((await dispatch(ctx, planningSearch, post("search", request, false))).status, 401);
  const preview = await dispatch(ctx, planningSearch, post("search", { ...request, timeZone: "Europe/Madrid" }));
  assert.equal(preview.status, 200);
  const proposal = await preview.json() as PlanProposal;
  assert.equal(proposal.rows.length, 1);
  const updated = await dispatch(ctx, updatePlanningPreferences, post("preferences", { timeZone: "Europe/Madrid", windows: [] }, true, "PATCH"));
  assert.equal(updated.status, 200);
  const response = await dispatch(ctx, planningConfirm, post("confirm", command("cambio-franjas",
    { ...request, timeZone: "Europe/Madrid" }, proposal)));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).rows[0].status, "obsoleta");
  const empty = await dispatch(ctx, planningSearch, post("search", { ...request, windows: [] }));
  assert.deepEqual((await empty.json()).rows, []);
});
