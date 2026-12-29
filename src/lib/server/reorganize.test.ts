import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import type { PlanningSnapshot } from "../planning-model.ts";
import { taskPendingMinutes } from "../planning/availability.ts";
import { reorganizeOptions } from "../planning/reorganize-context.ts";
import type { ReorganizeRequest } from "../planning/reorganize-model.ts";
import { initialReorganization, reorganizeToday } from "../planning/reorganize.ts";
import { withAccountTransaction } from "./account-transaction.ts";
import { dispatch } from "./api.ts";
import { registerUser, sessionCookie } from "./auth.ts";
import type { AppContext } from "./context.ts";
import { createPgliteExecutor } from "./db.ts";
import type { SqlExecutor, SqlParams } from "./db.ts";
import { listGooglePublications } from "./google-publications.ts";
import { ensureSchema } from "./migrations.ts";
import { planningReorganize, planningSnapshot } from "./planning/api.ts";
import { createPlanningService } from "./planning/service.ts";
import { MemoryCacheStore } from "./redis.ts";
import { createItem, updateItem } from "./repositories.ts";
import { trackingCommand, trackingReport } from "./tracking/service.ts";

const day = "2026-03-31";
const at = (time: string) => day + "T" + time + ":00.000Z";
const schedule = { start: day, precision: "day", timeZone: "UTC", endExclusive: false };
const range = (start: string, end: string) => ({ ...schedule, start: at(start), end: at(end), precision: "range", endExclusive: true });
const undo = { action: "undo", operationId: "aplicar", commandId: "deshacer" };
const conflict = { status: 409, code: "reorganization_changed" };

async function fixture(t: TestContext) {
  const db = await createPgliteExecutor();
  t.after(() => db.close?.());
  await ensureSchema(db);
  for (const id of ["ana", "bea"]) {
    await db.query(`INSERT INTO users(id,email,password_hash,display_name,role,default_zone,ai_quota_tier,
      daily_ai_limit,daily_voice_limit,created_at,updated_at) VALUES($1,$1,'fixture',$1,'user','UTC','demo',10,5,now(),now())`, [id]);
  }
  let now = new Date(at("08:00"));
  const ctx: AppContext = { db, now: () => now, cache: new MemoryCacheStore(), google: null,
    fetchFn: async () => { throw new Error("No debe usarse el transporte"); } };
  const service = createPlanningService({
    readPublications: async (tx, id) => (await listGooglePublications(tx, id))
      .map(({ reservationId, state, writable, sourceId, calendarName, conflictIntervals }) =>
        ({ reservationId, state, writable, sourceId, calendarName, conflictIntervals })),
    enqueueReservation: async () => { throw new Error("No se debe encolar"); },
  });
  const task = (title: string, estimateMinutes = 20, owner = "ana") =>
    createItem(ctx, owner, { title, kind: "task", estimateMinutes, schedule });
  const reserve = async (id: string, taskId: string, start = "11:00", end = "11:20") => {
    await db.query(`INSERT INTO reservations(user_id,id,task_id,title,starts_at,ends_at,time_zone)
      VALUES('ana',$1,$2,$1,$3,$4,'UTC')`, [id, taskId, at(start), at(end)]);
  };
  const snapshot = (owner = "ana") => service.snapshot(ctx, owner);
  const receipts = () => db.query("SELECT command_id FROM command_receipts WHERE kind='planning-reorganize' ORDER BY command_id");
  const apply = (command: unknown, owner = "ana") => service.reorganize(ctx, owner, command);
  const preview = (state: PlanningSnapshot, configure?: (request: ReorganizeRequest) => void) => {
    const request = initialReorganization(reorganizeOptions(state, now), now);
    request.energy = "high";
    configure?.(request);
    return { action: "apply" as const, commandId: "aplicar", request, proposal: reorganizeToday(state, request, now) };
  };
  return { db, ctx, task, reserve, snapshot, apply, preview, service, receipts, clock: (value: string) => { now = new Date(value); } };
}

function low(request: ReorganizeRequest) {
  request.energy = "low";
  request.breakMinutes = 5;
  for (const task of request.tasks) task.split = task.startToday = true;
}

// PGlite serializa. Retenemos la primera transacción tras la escritura para
// comprobar que el segundo comando reconstruye su plan después del commit.
async function duringWrite(ctx: AppContext, edit: (writer: AppContext) => Promise<unknown>, save: () => Promise<unknown>) {
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const writer: AppContext = { ...ctx, db: {
    mode: ctx.db.mode, query: ctx.db.query.bind(ctx.db),
    transaction: work => ctx.db.transaction(async tx => {
      const result = await work(tx);
      ready.resolve();
      await release.promise;
      return result;
    }),
  } };
  const editPromise = edit(writer);
  await Promise.race([ready.promise, editPromise]);
  const saving = save();
  release.resolve();
  await Promise.all([editPromise, assert.rejects(saving, conflict)]);
}

test("cuenta · movimiento, división, pausa fija e inversa con recarga y recibos idempotentes", async t => {
  const { ctx, task, reserve, snapshot, apply, preview, receipts, db } = await fixture(t);
  const a = await task("Preparar");
  const b = await task("Llamar");
  await reserve("r", a.id);
  const before = await snapshot();
  const cmd = preview(before, low);
  assert.deepEqual(await receipts(), []);
  assert.equal(cmd.proposal.days[0].minutes, 20);
  assert.equal(cmd.proposal.pause?.start, at("09:20"));
  const result = await apply(JSON.parse(JSON.stringify(cmd)));
  assert.equal(result.sequence, 1);
  assert.deepEqual(await apply(cmd), result);
  await assert.rejects(apply({ ...cmd, request: { ...cmd.request, stepMinutes: 9 } }), { code: "command_conflict" });
  await assert.rejects(apply({ ...undo, commandId: cmd.commandId }), { code: "command_conflict" });
  const saved = await snapshot();
  assert.deepEqual(saved.reorganization.last, result);
  assert.deepEqual(saved.items, before.items);
  assert.equal(saved.reservations.length, 5);
  assert.equal(saved.reservations.find(row => row.id === "r")?.revision, 2);
  assert.deepEqual(saved.reservations.map(row => [row.start, row.end, row.fixed]), [
    [at("09:00"), at("09:10"), false], [at("09:10"), at("09:20"), false], [at("09:20"), at("09:25"), true],
    ["2026-04-01T09:00:00.000Z", "2026-04-01T09:10:00.000Z", false],
    ["2026-04-02T09:00:00.000Z", "2026-04-02T09:10:00.000Z", false],
  ]);
  assert.equal(saved.reservations.find(row => row.fixed)?.taskId, null);
  assert.deepEqual([a, b].map(item => taskPendingMinutes(saved, item)), [0, 0]);
  assert.equal((await trackingReport(ctx, "ana", day, "UTC")).categories[0].reservedMinutes, 45);
  const inverse = await apply(undo);
  assert.equal(inverse.sequence, 2);
  assert.deepEqual(await apply(undo), inverse);
  assert.deepEqual(await apply(cmd), result);
  await assert.rejects(apply({ ...undo, commandId: "otra" }), conflict);
  const restored = await snapshot();
  assert.deepEqual(restored.reorganization.last, inverse);
  assert.deepEqual(restored.reservations, [{ ...before.reservations[0], revision: 3 }]);
  assert.deepEqual([a, b].map(item => taskPendingMinutes(restored, item)), [0, 20]);
  assert.equal((await db.query("SELECT id FROM reservations WHERE deleted_at IS NOT NULL AND revision=2")).length, 4);
  assert.deepEqual(await db.query("SELECT * FROM publication_intents"), []);
  assert.equal((await receipts()).length, 2);
});

test("cuenta · la referencia desconectada sigue excluida y dos agendas no comparten comandos ni orígenes", async t => {
  const { task, db, snapshot, preview, apply, receipts } = await fixture(t);
  const copy = await task("Copia");
  const local = await task("Local");
  const other = await task("De otra cuenta", 20, "bea");
  await db.query("UPDATE agenda_items SET external_id='remota' WHERE id=$1", [copy.id]);
  const s = await snapshot();
  assert.equal(s.items.find(row => row.id === copy.id)?.externalId, undefined);
  assert.deepEqual(s.reorganization.localItemIds, [local.id]);
  const cmd = preview(s);
  assert.deepEqual(cmd.request.tasks.map(choice => choice.taskId), [local.id]);
  await assert.rejects(apply(cmd, "bea"), conflict);
  for (const id of [copy.id, other.id, "inexistente"]) {
    const wrong = structuredClone(cmd);
    wrong.request.tasks[0].taskId = id;
    await assert.rejects(apply(wrong), conflict);
  }
  assert.deepEqual(await receipts(), []);
  await apply(cmd);
  const bea = await snapshot("bea");
  assert.equal(bea.reorganization.last, null);
  await assert.rejects(apply(undo, "bea"), conflict);
  const result = await apply(preview(bea), "bea");
  assert.equal(result.sequence, 1);
  assert.deepEqual(result.balances.map(row => row.task.id), [other.id]);
  await apply(undo);
  assert.equal((await snapshot()).reservations.length, 0);
  assert.equal((await snapshot("bea")).reservations.length, 1);
});

test("cuenta · dos confirmaciones compiten y una edición de la tarea invalida la inversa", async t => {
  const { task, ctx, snapshot, preview, apply, receipts } = await fixture(t);
  const item = await task("A");
  const cmd = preview(await snapshot());
  const results = await Promise.allSettled([apply(cmd), apply({ ...cmd, commandId: "otra" })]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(results.find(result => result.status === "rejected")?.reason.code, "reorganization_changed");
  const saved = await snapshot();
  assert.equal(saved.reservations.length, 1);
  await updateItem(ctx, "ana", item.id, { title: "Cambio posterior" });
  await assert.rejects(apply({ ...undo, operationId: saved.reorganization.last!.commandId }), conflict);
  assert.equal((await receipts()).length, 1);
  assert.deepEqual((await snapshot()).reservations, saved.reservations);
});

test("cuenta · relectura bajo bloqueo contra edición, medición, cambio de reloj y propuesta alterada", async t => {
  const { ctx, task, apply, preview, snapshot, receipts, clock } = await fixture(t);
  const a = await task("A");
  await task("B");
  const event = await createItem(ctx, "ana", { title: "Comida", kind: "event", schedule: range("13:00", "14:00") });
  const cmd = preview(await snapshot());
  const altered = structuredClone(cmd);
  altered.proposal.tasks[0].origins[0].destinations[0].end = at("09:01");
  await assert.rejects(apply(altered), conflict);
  const duplicate = structuredClone(cmd);
  duplicate.request.tasks.push(duplicate.request.tasks[0]);
  await assert.rejects(apply(duplicate), { status: 400 });
  await duringWrite(ctx, writer => updateItem(writer, "ana", event.id, { schedule: range("09:20", "09:40") }), () => apply(cmd));
  const afterEdit = preview(await snapshot());
  clock(at("09:00"));
  await assert.rejects(apply(afterEdit), conflict);
  clock(at("08:05"));
  await trackingCommand(ctx, "ana", { commandId: "medir", action: "start", taskId: a.id, title: "", categoryId: null, timeZone: "UTC" });
  await assert.rejects(apply(afterEdit), conflict);
  const after = await snapshot();
  assert.equal(after.reorganization.measurements[0].state, "running");
  assert.ok(preview(after).request.tasks.every(option => option.taskId !== a.id));
  assert.deepEqual(after.reservations, []);
  assert.deepEqual(await receipts(), []);
});

test("cuenta · una publicación concurrente protege la reserva aun siendo escribible y la cola queda intacta", async t => {
  const { task, reserve, db, ctx, snapshot, apply, preview, receipts } = await fixture(t);
  const a = await task("A");
  await reserve("r", a.id);
  await task("B");
  await db.query(`INSERT INTO calendar_connections(id,user_id,provider,external_account_id,account_email,
    encrypted_tokens,scopes,created_at,updated_at) VALUES('con','ana','google','external','fixture','fixture','',now(),now())`);
  await db.query(`INSERT INTO calendar_sources(id,user_id,connection_id,external_id,name,access_role,selected,
    time_zone,last_synced_at,coverage_start,coverage_end,created_at,updated_at)
    VALUES('s','ana','con','cal','Trabajo','writer',TRUE,'UTC',now(),$1,'2026-04-06 00:00Z',now(),now())`, [at("00:00")]);
  const cmd = preview(await snapshot());
  const link = (writer: AppContext, id: string) => withAccountTransaction(writer, "ana", async tx => {
    await tx.query(`INSERT INTO publication_links(user_id,id,reservation_id,source_id,external_account_id,calendar_id,event_id,marker)
      VALUES('ana',$1,$1,'s','external','cal',$1,'marca')`, [id]);
    await tx.query(`INSERT INTO publication_intents(user_id,link_id,generation,revision,operation)
      VALUES('ana',$1,1,1,'create')`, [id]);
  });
  await duringWrite(ctx, writer => link(writer, "r"), () => apply(cmd));
  assert.deepEqual(await receipts(), []);
  const state = await snapshot();
  assert.equal(state.publications[0].writable, true);
  assert.equal(state.reservations[0].revision, 1);
  const publications = async () => [await db.query("SELECT * FROM publication_links"), await db.query("SELECT * FROM publication_intents")];
  const before = await publications();
  const after = await apply(preview(state));
  assert.equal(after.changes.length, 1);
  assert.deepEqual(await publications(), before);
  assert.deepEqual((await snapshot()).reservations.find(row => row.id === "r"), state.reservations[0]);
  await link(ctx, after.changes[0].after.id);
  const linked = await publications();
  await assert.rejects(apply(undo), conflict);
  assert.deepEqual(await publications(), linked);
});

function onFirstWrite(ctx: AppContext, effect: (tx: SqlExecutor, id: string) => Promise<void>,
  match = /^(INSERT INTO|UPDATE) reservations/i): AppContext {
  const { db } = ctx;
  let triggered = false;
  return { ...ctx, db: { mode: db.mode, query: db.query.bind(db),
    transaction: work => db.transaction(tx => work({ ...tx,
      query: async <T>(sql: string, params: SqlParams = []) => {
        const rows = await tx.query<T>(sql, params);
        if (!triggered && match.test(sql)) {
          triggered = true;
          await effect(tx, String(params[1]));
        }
        return rows;
      },
    })),
  } };
}

test("cuenta · rollback de reservas, pausa y recibo tras primera escritura, comprobación final o reloj vencido", async t => {
  const { task, ctx, apply, service, snapshot, preview, receipts, clock } = await fixture(t);
  await task("A");
  const cmd = preview(await snapshot(), low);
  const execute = (writer: AppContext) => service.reorganize(writer, "ana", cmd);
  await assert.rejects(execute(onFirstWrite(ctx, async () => { throw new Error("Fallo simulado"); })), /Fallo simulado/);
  await assert.rejects(execute(onFirstWrite(ctx, async (tx, id) => {
    await tx.query("UPDATE reservations SET title='Otra' WHERE id=$1", [id]);
  })), conflict);
  await assert.rejects(execute(onFirstWrite(ctx, async () => { clock(at("09:00")); })), conflict);
  assert.deepEqual(await receipts(), []);
  assert.deepEqual(await ctx.db.query("SELECT * FROM reservations"), []);
  clock(at("08:05"));
  const result = await apply(cmd);
  assert.equal(result.changes.length, 3);
  await assert.rejects(service.reorganize(onFirstWrite(ctx, async () => { throw new Error("Interrumpida"); }), "ana", undo), /Interrumpida/);
  assert.equal((await snapshot()).reservations.length, 3);
  assert.deepEqual(await receipts(), [{ command_id: "aplicar" }]);
  assert.equal((await apply(undo)).action, "undo");
});

test("cuenta · revierte si durante el guardado arranca un bloque seleccionado que iba a mantener su hora", async t => {
  const { task, reserve, ctx, service, snapshot, preview, receipts, clock } = await fixture(t);
  const a = await task("A");
  await reserve("r", a.id, "09:00", "09:20");
  await task("B");
  const state = await snapshot();
  const cmd = preview(state);
  const [kept, added] = cmd.proposal.tasks;
  assert.equal(kept.origins[0].destinations[0].start, at("09:00"));
  assert.equal(added.origins[0].destinations[0].start, at("09:20"));
  const advancing = onFirstWrite(ctx, async () => { clock(at("09:00")); }, /^INSERT INTO command_receipts/i);
  await assert.rejects(service.reorganize(advancing, "ana", cmd), conflict);
  assert.deepEqual((await snapshot()).reservations, state.reservations);
  assert.deepEqual(await receipts(), []);
});

test("cuenta · recuperar sin hueco deja el saldo en la bandeja y deshacer revisa la baja y los ocupados", async t => {
  const { task, reserve, ctx, db, snapshot, apply, preview, clock } = await fixture(t);
  const item = await task("A");
  await updateItem(ctx, "ana", item.id, { deadline: day, deadlineZone: "UTC" });
  await reserve("r", item.id);
  clock(at("19:30"));
  const original = await snapshot();
  const recover = (r: ReorganizeRequest) => r.tasks.push({
    taskId: item.id, includePending: false, startToday: false, split: false,
    origins: [{ reservationId: "r", unstarted: true, allowUnscheduled: true }],
  });
  await apply(preview(original, recover));
  const pending = await snapshot();
  assert.equal(taskPendingMinutes(pending, pending.items[0]), 20);
  assert.deepEqual(pending.reorganization.deleted.map(row => [row.id, row.revision, row.deletedAt]), [["r", 2, at("19:30")]]);
  await apply(undo);
  const restored = await snapshot();
  assert.deepEqual(restored.reservations, [{ ...original.reservations[0], revision: 3 }]);
  assert.equal(taskPendingMinutes(restored, restored.items[0]), 0);
  await apply({ ...preview(restored, recover), commandId: "nueva" });
  const inverse = { ...undo, commandId: "inversa", operationId: "nueva" };
  const collision = await createItem(ctx, "ana", { title: "Reunión", kind: "event", schedule: range("11:00", "12:00") });
  await assert.rejects(apply(inverse), /choque/);
  await updateItem(ctx, "ana", collision.id, { busy: false });
  await db.query("UPDATE reservations SET title='Otra' WHERE id='r' AND user_id='ana'");
  await assert.rejects(apply(inverse), /reserva/);
  assert.equal((await snapshot()).reservations.length, 0);
});

test("HTTP · requiere sesión, respeta X-TimeTuck-User y el origen y revalida el JSON transmitido", async t => {
  const { ctx, task, preview } = await fixture(t);
  const { session, user } = await registerUser(ctx, { displayName: "Prueba", email: "local@example.test", password: "fixture-password" });
  const url = "http://localhost/api/planning";
  const cookie = sessionCookie(session, new Request(url), ctx.now()).split(";")[0];
  const headers = { cookie, "X-TimeTuck-User": user.id };
  const get = async () => (await dispatch(ctx, planningSnapshot, new Request(url, { headers }))).json() as Promise<PlanningSnapshot>;
  const post = (body: unknown, extra: Record<string, string> = {}) => dispatch(ctx, planningReorganize, new Request(url + "/reorganize", {
    method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body),
  }));
  await task("Prueba", 20, user.id);
  const cmd = preview(await get());
  assert.equal((await post(cmd, { cookie: "" })).status, 401);
  assert.equal((await post(cmd, { Origin: "https://otro.example.test" })).status, 403);
  const mismatch = await post(cmd, { "X-TimeTuck-User": "bea" });
  assert.equal(mismatch.status, 409);
  assert.equal((await mismatch.json()).code, "session_mismatch");
  assert.equal((await post({ ...cmd, commandId: "" })).status, 400);
  assert.equal((await post({ ...cmd, body: "x".repeat(530000) })).status, 413);
  assert.equal((await get()).reorganization?.last, null);
  const saved = await post(cmd);
  assert.equal(saved.status, 200);
  assert.deepEqual((await get()).reorganization?.last, await saved.json());
  assert.equal((await post({ ...cmd, commandId: "obsoleta" })).status, 409);
  assert.equal((await post(undo)).status, 200);
  assert.equal((await get()).reservations.length, 0);
});
