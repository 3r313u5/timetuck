import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import type { GoogleCalendarEventPayload } from "../connectors.ts";
import { GOOGLE_PUBLICATION_MARKER } from "../connectors.ts";
import type { Reservation } from "../planning-model.ts";
import { withAccountTransaction } from "./account-transaction.ts";
import { isoTime, mapUser } from "./auth.ts";
import type { AppContext } from "./context.ts";
import { encryptSecret } from "./crypto.ts";
import { createPgliteExecutor } from "./db.ts";
import type { GooglePublicationObservation } from "./google-calendar.ts";
import { drainPublicationQueue } from "./google-publication-queue.ts";
import type { OpenPublicationTransport } from "./google-publication-queue.ts";
import {
  enqueueReservation, listGooglePublications, publishReservation, reconcilePublication, resolveGooglePublication,
} from "./google-publications.ts";
import type { PublicationIntent, PublicationLink } from "./google-publications.ts";
import { ensureSchema } from "./migrations.ts";
import type { ApplyRemoteReservation } from "./planning-ports.ts";
import { MemoryCacheStore } from "./redis.ts";
import {
  completeGoogleOAuth, disconnectConnection, drainGooglePublications, listConnectorState, startGoogleOAuth, syncUserSources, updateSourceSettings,
} from "./sync-service.ts";

const request = new Request("http://localhost/api/connectors/sync");
const scope = { userId: "ana", sourceId: "source-ana" };
const start = "2026-10-25T10:00:00.000Z";
const end = "2026-10-25T11:00:00.000Z";

async function setup(t: TestContext) {
  const db = await createPgliteExecutor();
  t.after(() => db.close?.());
  let time = Date.parse("2026-10-24T11:00:00Z");
  const advance = (ms: number) => { time += ms; };
  const ctx: AppContext = {
    db, cache: new MemoryCacheStore(), now: () => new Date(time),
    google: {
      clientId: "local-fixture", clientSecret: "local-fixture", calendarApiBaseUrl: "https://calendar.test",
      tokenUrl: "https://calendar.test/token", userInfoUrl: "https://calendar.test/userinfo",
    },
  };
  await ensureSchema(db);
  const token = encryptSecret(JSON.stringify({ accessToken: "fixture", expiresAt: time + 86_400_000, refreshToken: "fixture-refresh" }));
  for (const id of ["ana", "bea"]) {
    await db.query(`INSERT INTO users (id,email,password_hash,display_name,role,default_zone,ai_quota_tier,daily_ai_limit,daily_voice_limit,created_at,updated_at)
      VALUES ($1,$1,'fixture',$1,'user','Europe/Madrid','demo',10,5,now(),now())`, [id]);
    await db.query(`INSERT INTO agenda_items (id,user_id,title,kind,status,certainty,deadline,estimate_minutes,created_at,updated_at)
      VALUES ($1,$2,'Preparar factura','task','open','confirmed','2026-11-03',90,now(),now())`, ["task-" + id, id]);
    await db.query(`INSERT INTO reservations (id,user_id,task_id,title,starts_at,ends_at,time_zone)
      VALUES ('res',$1,$4,'Preparar  factura',$2,$3,'Europe/Madrid')`, [id, start, end, "task-" + id]);
    await db.query(`INSERT INTO calendar_connections (id,user_id,provider,external_account_id,account_email,encrypted_tokens,scopes,created_at,updated_at)
      VALUES ($1,$2,'google',$3,$2,$4,'',now(),now())`, ["conn-" + id, id, "external-" + id, token]);
    await db.query(`INSERT INTO calendar_sources (id,user_id,connection_id,external_id,name,access_role,selected,sync_mode,time_zone,created_at,updated_at)
      VALUES ($1,$2,$3,'cal','Trabajo','writer',TRUE,'bidirectional','Europe/Madrid',now(),now())`, ["source-" + id, id, "conn-" + id]);
  }
  const user = mapUser((await db.query("SELECT * FROM users WHERE id='ana'"))[0] as Parameters<typeof mapUser>[0]);
  const edit = async (title: string, deleted = false) => withAccountTransaction(ctx, "ana", async tx => {
    const [{ revision }] = await tx.query<{ revision: number }>(`UPDATE reservations SET title=$1, deleted_at=$2
      WHERE user_id='ana' AND id='res' RETURNING revision`, [title, deleted ? ctx.now().toISOString() : null]);
    await enqueueReservation(tx, "ana", {
      id: "res", title, start, end, taskId: "task-ana", categoryId: null, fixed: false, timeZone: "Europe/Madrid",
      revision, deletedAt: deleted ? ctx.now().toISOString() : null,
    }, ctx.now());
  });
  let applied = 0;
  const apply: ApplyRemoteReservation = async (tx, owner, id, change, now) => {
    applied++;
    // Doble del puerto C. La prueba exige el ejecutor de la misma transacción.
    const [row] = await tx.query<{
      task_id: string; title: string; starts_at: Date; ends_at: Date; revision: number; deleted_at: Date | null;
    }>(`UPDATE reservations SET title=COALESCE($3,title), starts_at=COALESCE($4,starts_at),
       ends_at=COALESCE($5,ends_at), deleted_at=$6 WHERE user_id=$1 AND id=$2 RETURNING *`,
      [owner, id, change?.title ?? null, change?.start ?? null, change?.end ?? null, change ? null : now.toISOString()]);
    return {
      id, title: row.title, taskId: row.task_id, categoryId: null, timeZone: "Europe/Madrid", fixed: false,
      revision: row.revision, start: isoTime(row.starts_at), end: isoTime(row.ends_at), deletedAt: row.deleted_at ? isoTime(row.deleted_at) : null,
    } satisfies Reservation;
  };
  const links = () => db.query<PublicationLink>("SELECT * FROM publication_links WHERE user_id='ana' ORDER BY generation");
  const intents = () => db.query<PublicationIntent & { next_attempt_at: Date }>(
    "SELECT * FROM publication_intents WHERE user_id='ana' ORDER BY generation,revision");
  const views = () => listGooglePublications(db, "ana");
  const publish = () => publishReservation(ctx, "ana", {
    commandId: "publish", reservationId: "res", sourceId: "source-ana", revision: 1,
  });
  const pullObservation = (remote: GooglePublicationObservation) => withAccountTransaction(ctx, "ana", async tx => {
    const [link] = await tx.query<PublicationLink>("SELECT * FROM publication_links WHERE user_id='ana' AND active");
    return reconcilePublication(tx, link, remote, ctx.now(), apply);
  });
  return { ctx, advance, edit, apply, applied: () => applied, links, intents, views, publish, pullObservation, user, token };
}

function fakeCalendar(ctx: AppContext) {
  const events = new Map<string, GoogleCalendarEventPayload>();
  const calls: { method: string; path: string; etag: string | null }[] = [];
  let accessRole = "writer";
  let sequence = 0;
  let losePost = false;
  let cursorGone = false;
  let incomplete = false;
  let omit = false;
  let fail: { status: number; retryAfter?: string } | null = null;
  let account = "external-ana";
  ctx.fetchFn = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://calendar.test");
    const path = url.pathname;
    const method = init?.method ?? "GET";
    const etag = new Headers(init?.headers).get("if-match");
    calls.push({ method, path, etag });
    if (path === "/token") return Response.json({ access_token: "fixture-rotated", refresh_token: "fixture-rotated-refresh", expires_in: 3600 });
    if (path === "/userinfo") return Response.json({ sub: account, email: account + "@example.test" });
    if (path === "/users/me/calendarList") {
      return Response.json({ items: [{ id: "cal", summary: "Trabajo", primary: true, accessRole, timeZone: "Europe/Madrid" }] });
    }
    if (path === "/users/me/calendarList/cal") {
      return accessRole === "missing" ? Response.json({}, { status: 404 }) : Response.json({ id: "cal", accessRole });
    }
    const id = path.match(/^\/calendars\/cal\/events\/([^/]+)$/)?.[1];
    if (method === "GET" && id) {
      const event = events.get(id);
      return event ? Response.json(event) : Response.json({}, { status: 404 });
    }
    if (method === "GET" && ["/calendars/cal/events", "/calendars/second/events"].includes(path)) {
      if (cursorGone && url.searchParams.has("syncToken")) return Response.json({}, { status: 410 });
      return Response.json({
        items: omit ? [] : [...events.values()],
        ...(incomplete ? { nextPageToken: "more" } : { nextSyncToken: "s" + ++sequence }),
      });
    }
    if (method === "POST" || method === "PATCH" || method === "DELETE") {
      if (fail) return Response.json({}, { status: fail.status, headers: fail.retryAfter ? { "retry-after": fail.retryAfter } : undefined });
      const body = method === "DELETE" ? {} : JSON.parse(String(init?.body)) as GoogleCalendarEventPayload;
      const eventId = id ?? body.id!;
      const current = events.get(eventId);
      if (method === "POST" && current) return Response.json({}, { status: 409 });
      if (method !== "POST" && etag !== current?.etag) return Response.json({}, { status: 412 });
      const event = { ...current, ...body, id: eventId, etag: "g" + ++sequence };
      if (method === "DELETE") {
        events.delete(eventId);
        return new Response(null, { status: 204 });
      }
      events.set(eventId, event);
      if (losePost && method === "POST") throw new Error("respuesta perdida");
      return Response.json(event);
    }
    throw new Error("Petición inesperada: " + path);
  };
  return {
    events, calls, setRole: (role: string) => { accessRole = role; }, losePost: () => { losePost = true; },
    expireCursor: () => { cursorGone = true; }, truncate: (value: boolean) => { incomplete = value; },
    skipListItems: () => { omit = true; },
    setAccount: (id: string) => { account = id; },
    fail: (value: typeof fail) => { fail = value; },
  };
}

function holdFirstRefresh(ctx: AppContext) {
  const fetchFn = ctx.fetchFn!;
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  let attempts = 0;
  ctx.fetchFn = async (input, init) => {
    if (new URL(String(input)).pathname !== "/token"
      || new URLSearchParams(String(init?.body)).get("grant_type") !== "refresh_token") return fetchFn(input, init);
    if (++attempts === 1) {
      started.resolve();
      return response.promise;
    }
    return Response.json({ error: "invalid_grant" }, { status: 400 });
  };
  return { started: started.promise, respond: response.resolve, attempts: () => attempts };
}

test("una renovación exitosa tardía no reactiva una conexión ya revocada por el drenador", { timeout: 8000 }, async t => {
  const f = await setup(t);
  const fake = fakeCalendar(f.ctx);
  f.advance(86_400_000);
  const held = holdFirstRefresh(f.ctx);
  const pull = assert.rejects(syncUserSources(f.ctx, f.user, scope.sourceId, request), { code: "connector_revoked" });
  await held.started;
  try {
    await f.publish();
    assert.equal(await drainGooglePublications(f.ctx, request, scope), 1);
    const [revoked] = (await listConnectorState(f.ctx, "ana", request)).connections;
    assert.equal(revoked.status, "revoked");
  } finally {
    held.respond(Response.json({ access_token: "fixture-late", expires_in: 3600 }));
    await pull;
  }
  assert.equal(held.attempts(), 2);
  assert.deepEqual(await f.ctx.db.query("SELECT status, encrypted_tokens=$1 AS original FROM calendar_connections WHERE id='conn-ana'", [f.token]),
    [{ status: "revoked", original: true }]);
  assert.equal((await f.intents())[0].state, "error");
  assert.deepEqual(fake.calls, []);
});

test("un invalid_grant tardío respeta las credenciales de una reconexión OAuth", { timeout: 8000 }, async t => {
  const f = await setup(t);
  const fake = fakeCalendar(f.ctx);
  f.advance(86_400_000);
  const held = holdFirstRefresh(f.ctx);
  const pull = assert.rejects(syncUserSources(f.ctx, f.user, scope.sourceId, request), { code: "connector_changed" });
  await held.started;
  try {
    const { authUrl, stateCookie } = await startGoogleOAuth(f.ctx, f.user, request);
    const url = new URL("/api/connectors/google/callback", request.url);
    url.searchParams.set("state", new URL(authUrl).searchParams.get("state")!);
    url.searchParams.set("code", "fixture");
    const renewed = await completeGoogleOAuth(f.ctx, f.user, new Request(url, { headers: { cookie: stateCookie.split(";")[0] } }));
    assert.ok(renewed.ok);
    assert.equal(renewed.connectionId, "conn-ana");
  } finally {
    held.respond(Response.json({ error: "invalid_grant" }, { status: 400 }));
    await pull;
  }
  const state = await listConnectorState(f.ctx, "ana", request);
  assert.equal(state.connections[0].status, "active");
  assert.equal(state.sources[0].lastError, null);
  assert.equal(fake.calls.some(call => call.path.endsWith("/events")), false);
  await syncUserSources(f.ctx, f.user, scope.sourceId, request);
  assert.equal(held.attempts(), 1);
  assert.ok(fake.calls.some(call => call.path.endsWith("/events")));
});

test("eco del alta antes del acuse, segunda revisión y emisor antiguo", async t => {
  const f = await setup(t);
  const fake = fakeCalendar(f.ctx);
  assert.equal((await f.publish()).publication.state, "pending");
  assert.deepEqual(await f.publish(), await f.publish());
  const [link] = await f.links();
  const [intent] = await f.intents();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const open: OpenPublicationTransport = async job => ({
    access: async () => "writer",
    read: async () => ({ version: null, etag: null }),
    write: async () => {
      assert.equal(job.event_id, link.event_id);
      fake.events.set(link.event_id, {
        id: link.event_id, etag: "created", summary: intent.desired_body!.title,
        start: { dateTime: start, timeZone: "Europe/Madrid" }, end: { dateTime: end, timeZone: "Europe/Madrid" },
        extendedProperties: { private: { [GOOGLE_PUBLICATION_MARKER]: link.marker } },
      });
      started.resolve();
      await release.promise;
      throw new Error("el emisor salió tras enviar");
    },
  });
  const old = drainPublicationQueue(f.ctx, open, f.apply, scope);
  await started.promise;
  try {
    await f.edit("Segunda revisión");
    assert.equal(await drainGooglePublications(f.ctx, request, scope), 0);
    // El pull reconoce el alta mientras el emisor todavía conserva el lease.
    const newContext = { ...f.ctx, cache: new MemoryCacheStore() };
    const pulled = await syncUserSources(newContext, f.user, scope.sourceId, request);
    assert.equal(pulled.synced, 1);
    assert.equal(fake.events.size, 1);
    assert.equal((await f.intents())[1].base_etag, "created");
    assert.equal(await drainGooglePublications(newContext, request, scope), 1);
    assert.equal(fake.events.get(link.event_id)?.summary, "Segunda revisión");
    assert.equal(fake.calls.find(call => call.method === "PATCH")?.etag, "created");
    assert.equal(fake.calls.filter(call => call.method === "POST").length, 0);
    assert.equal((await f.views())[0].state, "synced");
    assert.deepEqual(await f.ctx.db.query("SELECT id FROM agenda_items WHERE source_id IS NOT NULL"), []);
  } finally { release.resolve(); await old; }
  assert.deepEqual((await f.intents()).map(row => row.state), ["synced", "synced"]);
  assert.equal(f.applied(), 0);
});

test("un POST real simulado con respuesta perdida se confirma por GET, incluso tras un 410 de cursor", async t => {
  const f = await setup(t);
  const fake = fakeCalendar(f.ctx);
  await syncUserSources(f.ctx, f.user, scope.sourceId, request);
  fake.losePost();
  await f.publish();
  await drainGooglePublications(f.ctx, request, scope);
  assert.equal((await f.intents())[0].state, "pending");
  const [link] = await f.links();
  assert.deepEqual([...fake.events.keys()], [link.event_id]);
  // Estado que deja un proceso que muere antes de reconocer una escritura.
  await f.ctx.db.query(`UPDATE publication_intents SET state='claimed',lease_owner='old',lease_until=$1 WHERE user_id='ana'`,
    [new Date(f.ctx.now().getTime() + 1000).toISOString()]);
  f.advance(10_000);
  fake.expireCursor();
  fake.skipListItems();
  await syncUserSources(f.ctx, f.user, scope.sourceId, request);
  assert.equal((await f.views())[0].state, "synced");
  assert.equal(fake.calls.filter(call => call.method === "POST").length, 1);
  assert.equal(fake.events.get(link.event_id)?.summary, "Preparar  factura");
});

test("429 con Retry-After y 5xx mantienen el trabajo; el calendario de solo lectura suspende y reanuda", async t => {
  const f = await setup(t);
  const fake = fakeCalendar(f.ctx);
  await f.publish();
  fake.fail({ status: 429, retryAfter: "120" });
  await drainGooglePublications(f.ctx, request, scope);
  assert.equal(isoTime((await f.intents())[0].next_attempt_at), new Date(f.ctx.now().getTime() + 120_000).toISOString());
  f.advance(119_999);
  assert.equal(await drainGooglePublications(f.ctx, request, scope), 0);
  f.advance(1);
  fake.fail({ status: 503 });
  await drainGooglePublications(f.ctx, request, scope);
  assert.equal((await f.intents())[0].state, "pending");
  f.advance(15_000);
  fake.fail(null);
  fake.setRole("reader");
  await drainGooglePublications(f.ctx, request, scope);
  assert.equal((await f.intents())[0].state, "error");
  assert.equal(fake.events.size, 0);
  await updateSourceSettings(f.ctx, f.user, scope.sourceId, { syncMode: "readonly" }, request);
  fake.setRole("writer");
  assert.equal(await drainGooglePublications(f.ctx, request, scope), 0);
  await updateSourceSettings(f.ctx, f.user, scope.sourceId, { syncMode: "bidirectional" }, request);
  assert.equal(await drainGooglePublications(f.ctx, request, scope), 1);
  assert.equal((await f.views())[0].state, "synced");
});

test("edición local frente a borrado remoto permite restaurar una sola generación", async t => {
  const f = await setup(t);
  fakeCalendar(f.ctx);
  await f.publish();
  await drainGooglePublications(f.ctx, request, scope);
  await f.edit("Horario elegido aquí");
  const deleted = { version: null, etag: null };
  assert.equal(await f.pullObservation(deleted), "conflict");
  const [view] = await f.views();
  assert.equal(view.conflict?.local?.title, "Horario elegido aquí");
  assert.equal(view.conflict?.remote, null);
  const input = {
    commandId: "resolve", reservationId: "res", conflictId: view.conflict!.id, choice: "timetuck",
  } as const;
  const resolve = () => resolveGooglePublication(f.ctx, "ana", input, async () => deleted, f.apply);
  assert.equal((await resolve()).publication?.state, "pending");
  await resolve();
  const [old, next] = await f.links();
  assert.deepEqual([old.active, next.active, next.generation, old.reservation_id, next.reservation_id], [false, true, 2, "res", "res"]);
  assert.notEqual(old.event_id, next.event_id);
  assert.notEqual(old.marker, next.marker);
});

test("borrado local frente a edición remota: la elección caduca tras otro cambio y Google restaura la reserva", async t => {
  const f = await setup(t);
  fakeCalendar(f.ctx);
  await f.publish();
  await drainGooglePublications(f.ctx, request, scope);
  const [link] = await f.links();
  await f.edit("Preparar  factura", true);
  const first = { version: { ...link.common_body!, title: "Google 1" }, etag: "first", marker: link.marker };
  const second = { ...first, version: { ...first.version, title: "Google 2" }, etag: "second" };
  assert.equal(await f.pullObservation(first), "conflict");
  assert.deepEqual((await f.views())[0].conflictIntervals, [{ start, end }]);
  const input = {
    commandId: "choose", reservationId: "res", conflictId: (await f.views())[0].conflict!.id, choice: "google",
  } as const;
  await assert.rejects(resolveGooglePublication(f.ctx, "ana", input, async () => second, f.apply),
    { code: "publication_changed" });
  assert.equal(f.applied(), 0);
  const updated = (await f.views())[0].conflict!;
  assert.notEqual(updated.id, input.conflictId);
  await resolveGooglePublication(f.ctx, "ana", { ...input, commandId: "choose-2", conflictId: updated.id }, async () => second, f.apply);
  assert.equal(f.applied(), 1);
  assert.deepEqual(await f.ctx.db.query("SELECT title,task_id,deleted_at FROM reservations WHERE user_id='ana'"),
    [{ title: "Google 2", task_id: "task-ana", deleted_at: null }]);
  assert.deepEqual(await f.ctx.db.query("SELECT estimate_minutes,deadline FROM agenda_items WHERE user_id='ana'"),
    [{ estimate_minutes: 90, deadline: "2026-11-03" }]);
});

test("la versión local se envía con el ETag elegido y un borrado sin acceso queda pendiente de intervención", async t => {
  const f = await setup(t);
  const fake = fakeCalendar(f.ctx);
  await f.publish();
  await drainGooglePublications(f.ctx, request, scope);
  const [link] = await f.links();
  const current = fake.events.get(link.event_id)!;
  await f.edit("Preparar  factura", true);
  fake.events.set(link.event_id, { ...current, summary: "Cambio en Google", etag: "shown" });
  await drainGooglePublications(f.ctx, request, scope);
  const [view] = await f.views();
  await resolveGooglePublication(f.ctx, "ana", {
    commandId: "choose-local", reservationId: "res", conflictId: view.conflict!.id, choice: "timetuck",
  }, async () => ({ etag: "shown", marker: link.marker, version: { ...link.common_body!, title: "Cambio en Google" } }), f.apply);
  fake.setRole("missing");
  await drainGooglePublications(f.ctx, request, scope);
  assert.equal((await f.views())[0].state, "error");
  assert.equal(fake.events.size, 1);
  fake.setRole("writer");
  await syncUserSources(f.ctx, f.user, scope.sourceId, request);
  assert.equal(fake.calls.find(call => call.method === "DELETE")?.etag, "shown");
  assert.equal(fake.events.size, 0);
  assert.deepEqual(await f.views(), []);
});

test("lectura incompleta conserva el cursor, disponibilidad previa y datos transparentes", async t => {
  const f = await setup(t);
  const fake = fakeCalendar(f.ctx);
  fake.events.set("free", {
    id: "free", summary: "Libre", transparency: "transparent", start: { date: "2026-10-25" }, end: { date: "2026-10-26" },
  });
  await syncUserSources(f.ctx, f.user, scope.sourceId, request);
  const [before] = (await listConnectorState(f.ctx, "ana", request)).sources;
  const cursor = () => f.ctx.db.query("SELECT sync_cursor FROM calendar_sources WHERE id='source-ana'");
  const original = await cursor();
  assert.ok(before.coverage);
  assert.deepEqual(await f.ctx.db.query("SELECT busy,schedule_zone FROM agenda_items WHERE external_id='free'"),
    [{ busy: false, schedule_zone: "Europe/Madrid" }]);
  f.advance(10_000);
  fake.expireCursor();
  fake.truncate(true);
  fake.skipListItems();
  await assert.rejects(syncUserSources(f.ctx, f.user, scope.sourceId, request), /lectura de eventos de Google está incompleta/);
  assert.deepEqual(await cursor(), original);
  const [after] = (await listConnectorState(f.ctx, "ana", request)).sources;
  assert.deepEqual([after.coverage, after.lastSyncedAt], [before.coverage, before.lastSyncedAt]);
  assert.ok(after.lastError);
  assert.ok((await f.ctx.db.query("SELECT id FROM agenda_items WHERE external_id='free'")).length);
  assert.equal((await updateSourceSettings(f.ctx, f.user, scope.sourceId, { countsForAvailability: false }, request)).selected, true);
  assert.equal((await listConnectorState(f.ctx, "ana", request)).sources[0].countsForAvailability, false);
});

test("una colisión de identificador entra como evento ordinario y nunca se adopta", async t => {
  const f = await setup(t);
  const fake = fakeCalendar(f.ctx);
  await f.publish();
  const [link] = await f.links();
  fake.events.set(link.event_id, {
    id: link.event_id, etag: "colisión", summary: "Evento ajeno",
    start: { dateTime: start }, end: { dateTime: end }, extendedProperties: { private: { [GOOGLE_PUBLICATION_MARKER]: "ajeno" } },
  });
  await syncUserSources(f.ctx, f.user, scope.sourceId, request);
  assert.equal((await f.views())[0].state, "error");
  assert.deepEqual(await f.ctx.db.query("SELECT title FROM agenda_items WHERE external_id=$1", [link.event_id]), [{ title: "Evento ajeno" }]);
  assert.deepEqual(await listGooglePublications(f.ctx.db, "bea"), []);
  await assert.rejects(publishReservation(f.ctx, "bea", {
    commandId: "cross", reservationId: "res", sourceId: scope.sourceId, revision: 1,
  }), { code: "not_found" });
});

test("el mismo ID externo con marca copiada en otro calendario o cuenta sigue siendo un evento ordinario", async t => {
  const f = await setup(t);
  const fake = fakeCalendar(f.ctx);
  await f.publish();
  await drainGooglePublications(f.ctx, request, scope);
  const [link] = await f.links();
  await f.ctx.db.query(`INSERT INTO calendar_sources (id,user_id,connection_id,external_id,name,access_role,selected,sync_mode,created_at,updated_at)
    VALUES ('second','ana','conn-ana','second','Segundo','writer',TRUE,'bidirectional',now(),now())`);
  const bea = mapUser((await f.ctx.db.query("SELECT * FROM users WHERE id='bea'"))[0] as Parameters<typeof mapUser>[0]);
  await syncUserSources(f.ctx, f.user, null, request);
  await syncUserSources(f.ctx, bea, "source-bea", request);
  assert.deepEqual(await f.ctx.db.query("SELECT user_id, source_id FROM agenda_items WHERE external_id=$1 ORDER BY user_id, source_id", [link.event_id]),
    [{ user_id: "ana", source_id: "second" }, { user_id: "bea", source_id: "source-bea" }]);
  assert.equal((await f.views())[0].state, "synced");
  assert.deepEqual(await listGooglePublications(f.ctx.db, "bea"), []);
  assert.equal(fake.events.size, 1);
});

test("desconexión y reconexión reanudan la misma identidad solo con la cuenta y calendario originales", async t => {
  const f = await setup(t);
  const fake = fakeCalendar(f.ctx);
  await f.publish();
  await drainGooglePublications(f.ctx, request, scope);
  const [link] = await f.links();
  await f.edit("Cambio pendiente");
  await disconnectConnection(f.ctx, "ana", "conn-ana", true, request);
  const [detached] = await f.links();
  assert.deepEqual([detached.source_id, detached.event_id, detached.marker], [null, link.event_id, link.marker]);
  assert.equal((await f.ctx.db.query("SELECT id FROM reservations WHERE user_id='ana'")).length, 1);
  assert.equal(fake.calls.filter(call => call.method === "DELETE").length, 0);
  const reconnect = async () => {
    const { authUrl, stateCookie } = await startGoogleOAuth(f.ctx, f.user, request);
    const url = new URL("/api/connectors/google/callback", request.url);
    url.searchParams.set("state", new URL(authUrl).searchParams.get("state")!);
    url.searchParams.set("code", "fixture");
    const result = await completeGoogleOAuth(f.ctx, f.user, new Request(url, { headers: { cookie: stateCookie.split(";")[0] } }));
    assert.equal(result.ok, true);
  };
  fake.setAccount("another-account");
  await reconnect();
  assert.equal((await f.links())[0].source_id, null);
  assert.equal(await drainGooglePublications(f.ctx, request), 0);
  fake.setAccount("external-ana");
  await reconnect();
  const [restored] = await f.links();
  assert.ok(restored.source_id);
  assert.notEqual(restored.source_id, scope.sourceId);
  assert.deepEqual([restored.id, restored.event_id, restored.marker], [link.id, link.event_id, link.marker]);
  assert.equal(await drainGooglePublications(f.ctx, request), 1);
  assert.equal(fake.events.get(link.event_id)?.summary, "Cambio pendiente");
  assert.equal(fake.calls.filter(call => call.method === "POST" && call.path.endsWith("/events")).length, 1);
});

test("una mutación de Google a día completo se presenta en conflicto y conserva su intervalo civil", async t => {
  const f = await setup(t);
  fakeCalendar(f.ctx);
  await f.publish();
  await drainGooglePublications(f.ctx, request, scope);
  const [link] = await f.links();
  const observation = {
    version: { title: "Todo el día", schedule: {
      precision: "day", start: "2026-10-25", endExclusive: false, timeZone: "Europe/Madrid",
    } },
    etag: "day", marker: link.marker,
  } as const;
  assert.equal(await f.pullObservation(observation), "conflict");
  const [view] = await f.views();
  assert.ok(view.conflictIntervals?.some(interval =>
    interval.start === "2026-10-24T22:00:00.000Z" && interval.end === "2026-10-25T23:00:00.000Z"));
  assert.equal(f.applied(), 0);
  await assert.rejects(resolveGooglePublication(f.ctx, "ana", {
    commandId: "cannot-apply", reservationId: "res", choice: "google", conflictId: view.conflict!.id,
  }, async () => observation, f.apply), { code: "unrepresentable_publication" });
  assert.equal((await f.views())[0].conflict?.id, view.conflict?.id);
});

test("una edición y un borrado exclusivos de Google se aplican una vez sobre la misma reserva", async t => {
  const f = await setup(t);
  const fake = fakeCalendar(f.ctx);
  await f.publish();
  const pull = () => syncUserSources(f.ctx, f.user, scope.sourceId, request, f.apply);
  await pull();
  const [link] = await f.links();
  fake.events.set(link.event_id, { ...fake.events.get(link.event_id), summary: "Título en Google", etag: "moved" });
  await pull();
  await pull();
  assert.equal(f.applied(), 1);
  fake.expireCursor();
  fake.skipListItems();
  await pull();
  assert.equal(f.applied(), 1, "la ausencia en la lista no demuestra el borrado");
  fake.events.delete(link.event_id);
  fake.setRole("missing");
  await assert.rejects(pull());
  assert.equal(f.applied(), 1, "un 404 del evento y del calendario no acredita el borrado");
  fake.setRole("writer");
  await pull();
  await pull();
  assert.equal(f.applied(), 2);
  assert.deepEqual(await f.views(), []);
  assert.deepEqual(await f.ctx.db.query("SELECT revision, task_id FROM reservations WHERE user_id='ana'"), [{ revision: 3, task_id: "task-ana" }]);
  assert.deepEqual((await f.intents()).map(row => row.state), ["synced"]);
});
