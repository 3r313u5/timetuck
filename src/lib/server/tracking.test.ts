import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import type { DurationSuggestion, Measurement, WeeklyReport } from "../planning-model.ts";
import { dispatch } from "./api.ts";
import type { Handler } from "./api.ts";
import { SESSION_COOKIE, SESSION_USER_HEADER } from "./auth.ts";
import type { AppContext } from "./context.ts";
import { hashToken } from "./crypto.ts";
import { createPgliteExecutor } from "./db.ts";
import { ensureSchema } from "./migrations.ts";
import { MemoryCacheStore } from "./redis.ts";
import { getTracking, getTrackingReport, getTrackingSuggestion, postTrackingCommand } from "./tracking/handlers.ts";
import { trackingCommand, trackingList } from "./tracking/service.ts";

const origin = "http://timetuck.test";
const timeZone = "Europe/Madrid";
const target = { categoryId: null, timeZone };
const token = (id: string, device: string) => `medicion-de-prueba-${id}-${device}`;
let ctx: AppContext;
let now = new Date("2026-03-01T22:50:00Z");

before(async () => {
  ctx = { db: await createPgliteExecutor(), cache: new MemoryCacheStore(), now: () => now };
  await ensureSchema(ctx.db);
  for (const id of ["ana", "bea", "carla"]) {
    await ctx.db.query(`INSERT INTO users(id,email,password_hash,display_name,role,ai_quota_tier,daily_ai_limit,daily_voice_limit,created_at,updated_at)
      VALUES ($1,$2,'test',$1,'user','standard',0,0,$3,$3)`, [id, id + "@example.test", now.toISOString()]);
    for (const device of ["a", "b"]) {
      await ctx.db.query(`INSERT INTO user_sessions(id,user_id,token_hash,expires_at,last_seen_at,created_at)
        VALUES ($1,$2,$3,'2026-12-31T23:59:59Z',$4,$4)`, [id + device, id, hashToken(token(id, device)), now.toISOString()]);
    }
  }
});

after(async () => { await ctx?.db.close?.(); });

async function call<T>(handler: Handler, path: string, user: string | null, body?: unknown, device = "a", declaredUser = user) {
  const headers = new Headers();
  if (user) headers.set("cookie", `${SESSION_COOKIE}=${token(user, device)}`);
  if (declaredUser) headers.set(SESSION_USER_HEADER, declaredUser);
  if (body !== undefined) headers.set("origin", origin);
  const response = await dispatch(ctx, handler, new Request(origin + path, {
    method: body === undefined ? "GET" : "POST", headers, body: body === undefined ? undefined : JSON.stringify(body),
  }));
  return { status: response.status, body: await response.json() as T };
}
const command = (user: string, body: unknown, device = "a") =>
  call<Measurement>(postTrackingCommand, "/api/tracking/commands", user, body, device);
const list = (user: string, device = "a") => call<{ measurements: Measurement[] }>(getTracking, "/api/tracking", user, undefined, device);
const report = (user: string, day: string) =>
  call<WeeklyReport>(getTrackingReport, "/api/tracking/report?day=" + day + "&timeZone=Europe%2FMadrid", user);

test("dos sesiones leen el mismo temporizador y su finalización de medianoche persiste en SQL", async () => {
  const input = { action: "start", commandId: "start", title: "Revisión", ...target };
  const a = await command("ana", input);
  assert.equal(a.status, 200);
  assert.deepEqual((await list("ana", "b")).body.measurements, [a.body]);
  now = new Date("2026-03-01T23:10:00Z");
  assert.equal((await list("ana", "b")).body.measurements[0].needsReview, true);
  const b = await command("ana", { ...input, commandId: "switch", title: "Siguiente" }, "b");
  assert.equal(b.status, 200);
  const paused = (await list("ana")).body.measurements.find(item => item.id === a.body.id)!;
  assert.equal(paused.segments[0].end, b.body.segments[0].start);
  assert.equal(paused.revision, a.body.revision + 1);
  assert.equal(paused.needsReview, true);
  const stale = await command("ana", { action: "pause", commandId: "stale", measurementId: a.body.id, revision: a.body.revision });
  assert.equal(stale.status, 409);

  const close = { action: "finalize", commandId: "close", measurementId: paused.id, revision: paused.revision };
  assert.equal((await command("ana", close)).status, 409);
  const confirmed = await command("ana", { ...close, minutes: 30 });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.body.revision, paused.revision + 1);
  assert.deepEqual(await command("ana", { minutes: 30, ...close }, "b"), confirmed);
  assert.equal((await command("ana", { ...close, minutes: 31 })).status, 409);
  assert.deepEqual(await command("ana", { ...close, commandId: "repeated-close", minutes: 30 }), confirmed);
  for (const day of ["2026-03-01", "2026-03-02"]) {
    const snapshot = await report("ana", day);
    assert.equal(snapshot.status, 200);
    assert.deepEqual(snapshot.body.categories, [{ categoryId: null, reservedMinutes: 0, trackedMinutes: 15 }]);
    assert.deepEqual(snapshot.body.unfinished.map(item => item.id), [b.body.id]);
  }
  assert.deepEqual((await report("bea", "2026-03-01")).body, { categories: [], unplannedDeadlines: [], unfinished: [] });
  const foreign = { action: "finalize", commandId: "lookup", measurementId: a.body.id, revision: 1 };
  assert.deepEqual(await command("bea", foreign), await command("bea", { ...foreign, measurementId: "missing" }));
  assert.equal((await command("bea", foreign)).status, 404);
  assert.equal((await call(getTracking, "/api/tracking", null)).status, 401);
  assert.equal((await call(getTracking, "/api/tracking", "ana", undefined, "a", "bea")).status, 409);
});

test("inicios simultáneos contra una cuenta y dos cuentas conservan un tramo abierto por cuenta en SQL", async () => {
  now = new Date("2026-03-02T09:00:00Z");
  const results = await Promise.all([
    command("bea", { action: "start", commandId: "same-key", title: "B1", ...target }),
    command("bea", { action: "start", commandId: "distinct", title: "B2", ...target }, "b"),
    command("carla", { action: "start", commandId: "same-key", title: "C1", ...target }),
  ]);
  assert.ok(results.every(item => item.status === 200));
  const second = await list("bea");
  assert.equal(second.body.measurements.filter(item => item.state === "running").length, 1);
  assert.equal(second.body.measurements.filter(item => item.state === "paused").length, 1);
  const third = await list("carla");
  assert.deepEqual(third.body.measurements.map(item => item.title), ["C1"]);
  const open = await ctx.db.query(`SELECT user_id,count(*)::int AS total FROM time_segments WHERE ends_at IS NULL
    GROUP BY user_id ORDER BY user_id`);
  assert.deepEqual(open, [{ user_id: "ana", total: 1 }, { user_id: "bea", total: 1 }, { user_id: "carla", total: 1 }]);
  const active = second.body.measurements.find(item => item.state === "running")!;
  await assert.rejects(ctx.db.query(`INSERT INTO time_segments(user_id,id,measurement_id,starts_at)
    VALUES ('bea','second-open',$1,$2)`, [active.id, now.toISOString()]), { code: "23505" });
});

test("un fallo después de pausar revierte el cambio completo y permite repetir el comando", async () => {
  const before = await trackingList(ctx, "carla");
  const failing: AppContext = { ...ctx, db: { ...ctx.db, mode: ctx.db.mode, query: ctx.db.query.bind(ctx.db),
    transaction: work => ctx.db.transaction(tx => work({ ...tx, query: (sql, params) => {
      if (sql.startsWith("INSERT INTO time_segments")) throw new Error("Fallo de prueba al abrir el tramo");
      return tx.query(sql, params);
    } })),
  } };
  const input = { action: "start", commandId: "retry", title: "Nuevo", ...target };
  await assert.rejects(trackingCommand(failing, "carla", input), /Fallo de prueba/);
  assert.deepEqual(await trackingList(ctx, "carla"), before);
  assert.equal((await command("carla", input)).body.title, "Nuevo");
});

test("cierres de una reserva, correcciones y sugerencias conservan identidad, referencias y ámbito", async () => {
  await ctx.db.query(`INSERT INTO reservations(user_id,id,title,starts_at,ends_at,time_zone)
    VALUES ('carla','block','Revisión','2026-03-02T09:00:00Z','2026-03-02T09:30:00Z',$1)`, [timeZone]);
  const block = { action: "manual", commandId: "manual-block", title: "Copia atrasada", reservationId: "block", minutes: 20, ...target };
  assert.equal((await command("bea", block)).status, 404);
  const [first, repeated] = await Promise.all([
    command("carla", block),
    command("carla", { ...block, commandId: "manual-block-2" }, "b"),
  ]);
  assert.equal(first.status, 200);
  assert.deepEqual(first, repeated);
  assert.equal(first.body.title, "Revisión");
  assert.equal(first.body.attributionDay, "2026-03-02");
  const suggestion = (id: string) => call<DurationSuggestion | null>(
    getTrackingSuggestion, "/api/tracking/suggestion?title=REVISIO%CC%81N", id,
  );
  assert.equal((await suggestion("carla")).body, null);
  for (const minutes of [30, 100]) {
    const created = await command("carla", { action: "manual", commandId: "sample-" + minutes, title: "Revisión", minutes, ...target });
    assert.equal(created.status, 200);
  }
  assert.deepEqual((await suggestion("carla")).body, { minutes: 30, samples: 3 });
  assert.equal((await suggestion("bea")).body, null);
  const row = first.body;
  const corrected = await command("carla", { action: "correct", commandId: "correct", measurementId: row.id, revision: row.revision, minutes: 0 });
  assert.equal(corrected.status, 200);
  assert.equal((await suggestion("carla")).body, null);
});
