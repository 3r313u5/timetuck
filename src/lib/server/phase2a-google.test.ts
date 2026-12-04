// Integración de la Fase 2A: PostgreSQL real (PGlite en memoria), MemoryCacheStore y un Google falso que
// escucha por HTTP en 127.0.0.1. Las peticiones pasan por dispatch, el mismo camino que usan las rutas /api.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { addDays } from "../calendar-model.ts";
import { demoAgenda } from "../storage.ts";
import * as api from "./api.ts";
import type { AppContext } from "./context.ts";
import { decryptSecret, hashToken } from "./crypto.ts";
import { createPgliteExecutor } from "./db.ts";
import { ensureSchema } from "./migrations.ts";
import { MemoryCacheStore } from "./redis.ts";
import { maintainGoogleWatches } from "./sync-service.ts";
import { startGoogleWatchMaintenance } from "./google-publication-drainer.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
const OWNER_SECRET = "codigo-de-activacion-0123456789";
const PASSWORD = "clave-segura-123";
const ORIGIN = "http://timetuck.test";
const PUBLIC_URL = "https://agenda.example.test";
const CLIENT_ID = "cliente-de-prueba.apps.example", CLIENT_SECRET = "GOCSPX-secreto-de-prueba";
const TODAY = new Date().toISOString().slice(0, 10);
const day = (offset: number) => addDays(TODAY, offset);

// ---------- Google falso ----------
interface FakeEvent { id: string; etag: string; status: string; summary?: string; updated: string; seq: number; start?: any; end?: any; attendees?: any[] }
interface FakeAccount { sub: string; email: string; calendars: { id: string; summary: string; primary?: boolean; accessRole: string }[]; events: Map<string, Map<string, FakeEvent>> }
const fake = {
  accounts: new Map<string, FakeAccount>(),
  codes: new Map<string, { sub: string; challenge: string; redirectUri: string }>(),
  access: new Map<string, string>(), refresh: new Map<string, string>(),
  syncTokens: new Set<string>(), watches: new Map<string, { calendar: string; token: string; address: string }>(), stopped: [] as string[],
  log: [] as { method: string; path: string; query: URLSearchParams; headers: IncomingMessage["headers"]; body: string }[],
  seq: 0, tokenCounter: 0, revokeRefresh: false,
  // Fallos transitorios de Google: cuántas renovaciones de token o lecturas de un evento responden 503.
  failRefresh: 0, failEventGet: 0, failWatch: new Set<string>(), failPull: new Set<string>(),
  // Proyecto de Google Cloud mal preparado: API de Calendar sin activar o secreto de cliente rechazado.
  calendarApiDisabled: false, rejectClient: false,
};
function account(sub: string, email: string, calendars: FakeAccount["calendars"]) {
  const created: FakeAccount = { sub, email, calendars, events: new Map(calendars.map(c => [c.id, new Map()])) };
  fake.accounts.set(sub, created);
  return created;
}
function putEvent(owner: FakeAccount, calendar: string, id: string, patch: Partial<FakeEvent>) {
  const events = owner.events.get(calendar)!;
  const seq = ++fake.seq;
  const next: FakeEvent = { status: "confirmed", ...events.get(id), ...patch, id, seq, etag: "\"v" + seq + "\"", updated: new Date(Date.now() + seq).toISOString() };
  events.set(id, next);
  return next;
}
const allDay = (summary: string, offset: number, extra: Partial<FakeEvent> = {}) => ({ summary, start: { date: day(offset) }, end: { date: day(offset + 1) }, ...extra });
// Lo que hace el navegador en la pantalla de consentimiento: Google emite un código ligado al code_challenge.
function consent(authUrl: string, sub: string) {
  const url = new URL(authUrl);
  const code = "codigo-" + (++fake.tokenCounter);
  fake.codes.set(code, { sub, challenge: url.searchParams.get("code_challenge")!, redirectUri: url.searchParams.get("redirect_uri")! });
  return { code, state: url.searchParams.get("state")! };
}
function issueTokens(sub: string, withRefresh: boolean) {
  const n = ++fake.tokenCounter;
  const accessToken = "ya29.acceso-" + n, refreshToken = "1//refresco-" + n;
  fake.access.set(accessToken, sub);
  if (withRefresh) fake.refresh.set(refreshToken, sub);
  return { access_token: accessToken, ...(withRefresh ? { refresh_token: refreshToken } : {}), expires_in: 3600, token_type: "Bearer", scope: "openid email https://www.googleapis.com/auth/calendar" };
}
const publicEvent = (e: FakeEvent) => ({ id: e.id, etag: e.etag, status: e.status, summary: e.summary, updated: e.updated, start: e.start, end: e.end, attendees: e.attendees });

function handleFake(method: string, url: URL, headers: IncomingMessage["headers"], body: string): [number, unknown] {
  const path = url.pathname;
  if (path === "/token" && method === "POST") {
    const form = new URLSearchParams(body);
    if (fake.rejectClient || form.get("client_id") !== CLIENT_ID || form.get("client_secret") !== CLIENT_SECRET) return [401, { error: "invalid_client", error_description: "Unauthorized" }];
    if (form.get("grant_type") === "authorization_code") {
      const grant = fake.codes.get(form.get("code") ?? "");
      fake.codes.delete(form.get("code") ?? "");
      const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
      if (!grant || grant.challenge !== challenge || grant.redirectUri !== form.get("redirect_uri")) return [400, { error: "invalid_grant", error_description: "Bad Request" }];
      return [200, issueTokens(grant.sub, true)];
    }
    if (fake.failRefresh > 0) { fake.failRefresh -= 1; return [503, { error: "backend_error", error_description: "Backend Error" }]; }
    const sub = fake.refresh.get(form.get("refresh_token") ?? "");
    if (!sub || fake.revokeRefresh) return [400, { error: "invalid_grant", error_description: "Token has been expired or revoked." }];
    return [200, issueTokens(sub, false)];
  }
  const bearer = /^Bearer (.+)$/.exec(String(headers.authorization ?? ""))?.[1] ?? "";
  const owner = fake.accounts.get(fake.access.get(bearer) ?? "");
  if (!owner) return [401, { error: { code: 401, message: "Invalid Credentials" } }];
  if (path === "/userinfo") return [200, { sub: owner.sub, email: owner.email }];
  if (fake.calendarApiDisabled && path.startsWith("/calendar/v3/")) {
    return [403, { error: { code: 403, status: "PERMISSION_DENIED", message: "Google Calendar API has not been used in project 123456789 before or it is disabled. Enable it by visiting the console then retry." } }];
  }
  if (path === "/calendar/v3/users/me/calendarList") return [200, { items: owner.calendars }];
  if (path === "/calendar/v3/channels/stop" && method === "POST") { fake.stopped.push(JSON.parse(body).id); return [204, ""]; }
  const match = /^\/calendar\/v3\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/.exec(path);
  if (!match) return [404, { error: { message: "Not Found" } }];
  const calendar = decodeURIComponent(match[1]), eventId = match[2] ? decodeURIComponent(match[2]) : "";
  const events = owner.events.get(calendar);
  if (!events) return [404, { error: { message: "Not Found" } }];
  if (eventId === "watch" && method === "POST") {
    if (fake.failWatch.has(calendar)) return [503, { error: { code: 503, message: "Backend Error" } }];
    const payload = JSON.parse(body);
    fake.watches.set(payload.id, { calendar, token: payload.token, address: payload.address });
    return [200, { id: payload.id, resourceId: "recurso-" + payload.id, expiration: String(Date.now() + 7 * 86_400_000) }];
  }
  if (!eventId && method === "GET") {
    if (fake.failPull.has(calendar)) return [503, { error: { code: 503, message: "Backend Error" } }];
    const syncToken = url.searchParams.get("syncToken");
    if (syncToken && !fake.syncTokens.has(syncToken)) return [410, { error: { code: 410, message: "Sync token is no longer valid, a full sync is required." } }];
    const since = syncToken ? Number(syncToken.split("-")[1]) : -1;
    const nextSyncToken = "sync-" + fake.seq + "-" + (++fake.tokenCounter);
    fake.syncTokens.add(nextSyncToken);
    return [200, { items: [...events.values()].filter(e => e.seq > since && (syncToken || e.status !== "cancelled")).map(publicEvent), nextSyncToken }];
  }
  if (!eventId && method === "POST") {
    const writable = owner.calendars.find(c => c.id === calendar)?.accessRole === "owner";
    if (!writable) return [403, { error: { message: "Forbidden" } }];
    return [200, publicEvent(putEvent(owner, calendar, "creado-" + (fake.seq + 1), JSON.parse(body)))];
  }
  const current = events.get(eventId);
  if (!current) return [404, { error: { message: "Not Found" } }];
  if (method === "GET" && fake.failEventGet > 0) { fake.failEventGet -= 1; return [503, { error: { code: 503, message: "Backend Error" } }]; }
  if (method === "GET") return [200, publicEvent(current)];
  const ifMatch = headers["if-match"];
  if (ifMatch && ifMatch !== current.etag) return [412, { error: { code: 412, message: "Precondition Failed" } }];
  if (method === "PATCH") return [200, publicEvent(putEvent(owner, calendar, eventId, JSON.parse(body)))];
  if (method === "DELETE") { putEvent(owner, calendar, eventId, { status: "cancelled" }); return [204, ""]; }
  return [405, {}];
}

let server: Server, ctx: AppContext;
const clock = { offsetMs: 0 };
let personal: FakeAccount, work: FakeAccount;

async function raw(handler: api.Handler, options: { method?: string; body?: unknown; cookie?: string; params?: api.Params; headers?: Record<string, string>; path?: string; external?: boolean; context?: AppContext } = {}) {
  const method = options.method ?? (options.body === undefined ? "GET" : "POST");
  const headers: Record<string, string> = { ...options.headers };
  if (options.cookie) headers.cookie = options.cookie;
  if (method !== "GET" && !("origin" in headers) && !options.external) headers.origin = ORIGIN;
  const request = new Request(ORIGIN + (options.path ?? "/api/test"), { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
  return (options.external ? api.dispatchExternal : api.dispatch)(options.context ?? ctx, handler, request, options.params);
}
async function call(handler: api.Handler, options: Parameters<typeof raw>[1] = {}) {
  const response = await raw(handler, options);
  return { status: response.status, body: await response.json() as Record<string, any>, setCookie: response.headers.get("set-cookie") ?? "" };
}
async function signUp(email: string, displayName: string, extra: Record<string, unknown> = {}) {
  const reply = await call(api.register, { body: { email, password: PASSWORD, displayName, ...extra } });
  assert.equal(reply.status, 201, JSON.stringify(reply.body));
  return { cookie: reply.setCookie.split(";")[0], id: reply.body.user.id as string };
}
type Account = Awaited<ReturnType<typeof signUp>>;
// Recorre el flujo completo: inicio, consentimiento en Google y vuelta al callback.
async function connect(user: Account, sub: string) {
  const start = await call(api.googleStart, { cookie: user.cookie, body: {} });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  const { code, state } = consent(start.body.authUrl, sub);
  const stateCookie = start.setCookie.split(";")[0];
  const response = await raw(api.googleCallback, { cookie: user.cookie + "; " + stateCookie, path: "/api/connectors/google/callback?code=" + code + "&state=" + state });
  return { response, start, code, state, stateCookie };
}
const connectors = async (user: Account) => (await call(api.connectorList, { cookie: user.cookie })).body;
const agenda = async (user: Account) => (await call(api.agendaList, { cookie: user.cookie })).body.items as Record<string, any>[];
// Lo importado en una misma lectura comparte created_at: las comparaciones de listas se hacen por fecha de inicio.
const byStart = <T extends Record<string, any>>(items: T[]) => [...items].sort((a, b) => String(a.schedule?.start).localeCompare(String(b.schedule?.start)));
const syncNow = (user: Account, sourceId?: string) => call(api.connectorSync, { cookie: user.cookie, body: sourceId ? { sourceId } : {} });
const sourceNamed = async (user: Account, name: string) => (await connectors(user)).sources.find((s: any) => s.name === name);
const requestsSince = (mark: number) => fake.log.slice(mark);
const storedTokens = async (userId: string) => {
  const rows = await ctx.db.query<{ encrypted_tokens: string }>(`SELECT encrypted_tokens FROM calendar_connections WHERE user_id = $1`, [userId]);
  return { encrypted: rows[0].encrypted_tokens, tokens: JSON.parse(decryptSecret(rows[0].encrypted_tokens)) as { accessToken: string; refreshToken: string; expiresAt: number } };
};
// Ningún secreto de Google puede aparecer en una respuesta de la API ni en un registro de sincronización.
function assertNoSecrets(value: unknown, why: string) {
  const text = JSON.stringify(value);
  for (const secret of ["ya29.", "1//refresco", CLIENT_SECRET, "encrypted", "accessToken", "refreshToken", "codigo-"]) assert.ok(!text.includes(secret), why + ": contiene " + secret);
}

let owner: Account, ana: Account, bea: Account;

before(async () => {
  process.env.TIMETUCK_OWNER_EMAIL = "propietaria@example.test";
  process.env.TIMETUCK_OWNER_SECRET = OWNER_SECRET;
  server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      fake.log.push({ method: req.method ?? "GET", path: url.pathname, query: url.searchParams, headers: req.headers, body });
      const [status, payload] = handleFake(req.method ?? "GET", url, req.headers, body);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(status === 204 ? undefined : JSON.stringify(payload));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  ctx = {
    db: await createPgliteExecutor(), cache: new MemoryCacheStore(), now: () => new Date(Date.now() + clock.offsetMs),
    google: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, publicUrl: PUBLIC_URL, authBaseUrl: base + "/auth", tokenUrl: base + "/token",
      userInfoUrl: base + "/userinfo", calendarApiBaseUrl: base + "/calendar/v3" },
  };
  await ensureSchema(ctx.db);
  owner = await signUp("propietaria@example.test", "Propietaria", { ownerSecret: OWNER_SECRET });
  ana = await signUp("ana@example.test", "Ana");
  bea = await signUp("bea@example.test", "Bea");
  personal = account("sub-ana", "Ana.Google@Example.test", [
    { id: "ana@example.test", summary: "Personal", primary: true, accessRole: "owner" },
    { id: "equipo@group.calendar.example", summary: "Equipo", accessRole: "reader" }]);
  work = account("sub-bea", "bea.google@example.test", [{ id: "bea@example.test", summary: "Bea", primary: true, accessRole: "owner" }]);
  putEvent(personal, "ana@example.test", "ev-dia", allDay("Cumpleaños", 2));
  putEvent(personal, "ana@example.test", "ev-hora", { summary: "Dentista", status: "tentative",
    start: { dateTime: day(3) + "T10:00:00+02:00", timeZone: "Europe/Madrid" }, end: { dateTime: day(3) + "T11:00:00+02:00", timeZone: "Europe/Madrid" },
    attendees: [{ email: "clinica@example.test", responseStatus: "accepted" }] });
  putEvent(personal, "ana@example.test", "ev-viaje", { summary: "Viaje", start: { date: day(5) }, end: { date: day(8) } });
  putEvent(personal, "equipo@group.calendar.example", "ev-equipo", allDay("Retro del equipo", 4));
  putEvent(work, "bea@example.test", "ev-bea", allDay("Solo de Bea", 1));
});
after(async () => {
  await ctx.db.close?.();
  await new Promise(resolve => server.close(resolve));
});

test("1. sin credenciales OAuth el conector se anuncia sin configurar y da la URL de callback", async () => {
  const bare: AppContext = { ...ctx, google: null };
  const state = await call(api.connectorList, { cookie: ana.cookie, context: bare });
  assert.deepEqual(state.body, { googleConfigured: false, redirectUri: ORIGIN + "/api/connectors/google/callback", connections: [], sources: [], recentLogs: [] });
  const start = await call(api.googleStart, { cookie: ana.cookie, body: {}, context: bare });
  assert.deepEqual([start.status, start.body.code, start.body.redirectUri, start.setCookie], [503, "google_not_configured", ORIGIN + "/api/connectors/google/callback", ""]);
  // Con credenciales y APP_PUBLIC_URL, la URL de callback es la pública.
  assert.deepEqual([(await connectors(ana)).googleConfigured, (await connectors(ana)).redirectUri], [true, PUBLIC_URL + "/api/connectors/google/callback"]);
  assert.equal((await call(api.connectorList, {})).status, 401);
  assert.equal((await call(api.googleStart, { body: {} })).status, 401);
});

test("2. OAuth con PKCE y estado de un solo uso: cada intento inválido redirige sin crear nada", async () => {
  const start = await call(api.googleStart, { cookie: ana.cookie, body: {} });
  const auth = new URL(start.body.authUrl);
  assert.equal(auth.pathname, "/auth");
  assert.deepEqual(["client_id", "redirect_uri", "response_type", "access_type", "prompt", "code_challenge_method", "login_hint"].map(k => auth.searchParams.get(k)),
    [CLIENT_ID, PUBLIC_URL + "/api/connectors/google/callback", "code", "offline", "consent", "S256", "ana@example.test"]);
  assert.match(auth.searchParams.get("scope")!, /auth\/calendar/);
  assert.match(auth.searchParams.get("code_challenge")!, /^[\w-]{43}$/);
  const state = auth.searchParams.get("state")!;
  assert.match(start.setCookie, /^timetuck_oauth_state=[\w-]{32}; Path=\/api\/connectors\/google; HttpOnly; SameSite=Lax; Max-Age=600$/);
  assert.equal(start.setCookie.split(";")[0], "timetuck_oauth_state=" + state);
  // El verificador PKCE nunca viaja al navegador ni se guarda bajo el estado en claro.
  assert.ok(!JSON.stringify(start.body).includes("codeVerifier") && !auth.searchParams.has("code_verifier"));
  assert.equal(await ctx.cache.get("timetuck:oauth:google:" + state), null);
  assert.ok(await ctx.cache.get("timetuck:oauth:google:" + hashToken(state)));

  const stateCookie = start.setCookie.split(";")[0];
  const callback = async (cookie: string, query: string) => {
    const response = await raw(api.googleCallback, { cookie, path: "/api/connectors/google/callback?" + query });
    assert.equal(response.status, 302);
    assert.match(response.headers.get("set-cookie") ?? "", /^timetuck_oauth_state=; Path=\/api\/connectors\/google; HttpOnly; SameSite=Lax; Max-Age=0$/);
    return new URL(response.headers.get("location")!);
  };
  const status = async (cookie: string, query: string) => {
    const target = await callback(cookie, query);
    assert.deepEqual([target.origin, target.pathname, target.searchParams.get("connector")], [ORIGIN, "/", "google"]);
    return target.searchParams.get("status");
  };
  const { code } = consent(start.body.authUrl, "sub-ana");
  const good = "code=" + code + "&state=" + state;
  // Sin cookie de estado (CSRF), con otro estado, sin código o sin sesión: nada se intercambia.
  const mark = fake.log.length;
  assert.equal(await status(ana.cookie, good), "oauth_state_invalid");
  assert.equal(await status(ana.cookie + "; timetuck_oauth_state=otro-estado-distinto-000000000000", good), "oauth_state_invalid");
  assert.equal(await status(ana.cookie + "; " + stateCookie, "code=" + code + "&state=otro"), "oauth_state_invalid");
  assert.equal(await status(ana.cookie + "; " + stateCookie, "state=" + state), "oauth_state_invalid");
  assert.equal(await status(stateCookie, good), "unauthenticated");
  assert.equal(await status(ana.cookie + "; " + stateCookie, "error=access_denied&state=" + state), "cancelled");
  // Otra cuenta con la cookie robada: el estado pertenece a quien lo pidió y se quema al usarlo.
  assert.equal(await status(bea.cookie + "; " + stateCookie, good), "oauth_user_mismatch");
  assert.equal(await status(ana.cookie + "; " + stateCookie, good), "oauth_state_expired");
  assert.equal(requestsSince(mark).length, 0, "ningún intento inválido llegó a Google");
  assert.equal((await ctx.db.query(`SELECT 1 FROM calendar_connections`)).length, 0);

  // Un código que no corresponde al code_challenge lo rechaza Google y la aplicación no guarda nada.
  const tampered = await call(api.googleStart, { cookie: ana.cookie, body: {} });
  const grant = consent(tampered.body.authUrl, "sub-ana");
  fake.codes.get(grant.code)!.challenge = "desafio-de-otra-peticion";
  assert.equal(await status(ana.cookie + "; " + tampered.setCookie.split(";")[0], "code=" + grant.code + "&state=" + grant.state), "oauth_code_invalid");
  assert.equal((await ctx.db.query(`SELECT 1 FROM calendar_connections`)).length, 0);
});

test("3. conectar: tokens cifrados, calendarios descubiertos y primera importación del principal", async () => {
  const mark = fake.log.length;
  const { response } = await connect(ana, "sub-ana");
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), ORIGIN + "/?connector=google&status=connected");
  assert.match(response.headers.get("set-cookie") ?? "", /^timetuck_oauth_state=; .*Max-Age=0$/);
  const exchange = new URLSearchParams(requestsSince(mark).find(r => r.path === "/token")!.body);
  assert.deepEqual([exchange.get("grant_type"), exchange.get("redirect_uri")], ["authorization_code", PUBLIC_URL + "/api/connectors/google/callback"]);
  assert.match(exchange.get("code_verifier")!, /^[\w-]{43}$/);

  // En la base de datos el token va cifrado (AES-256-GCM) y no aparece en claro en ninguna columna.
  const { encrypted, tokens } = await storedTokens(ana.id);
  assert.match(encrypted, /^v1\.[\w-]+\.[\w-]+\.[\w-]+$/);
  assert.match(tokens.accessToken, /^ya29\.acceso-/);
  assert.match(tokens.refreshToken, /^1\/\/refresco-/);
  const dump = JSON.stringify([await ctx.db.query(`SELECT * FROM calendar_connections`), await ctx.db.query(`SELECT * FROM calendar_sources`), await ctx.db.query(`SELECT * FROM sync_logs`)]);
  assert.ok(!dump.includes(tokens.accessToken) && !dump.includes(tokens.refreshToken) && !dump.includes(CLIENT_SECRET));

  const state = await connectors(ana);
  assertNoSecrets(state, "listado de conectores");
  assert.deepEqual(state.connections.map((c: any) => [c.provider, c.externalAccountId, c.accountEmail, c.status, c.lastError]), [["google", "sub-ana", "ana.google@example.test", "active", null]]);
  // El principal queda activo y bidireccional. Uno de solo lectura se descubre, pero no se activa ni permite escritura.
  assert.deepEqual(state.sources.map((s: any) => [s.name, s.isPrimary, s.accessRole, s.selected, s.syncMode, s.lastError]),
    [["Personal", true, "owner", true, "bidirectional", null], ["Equipo", false, "reader", false, "readonly", null]]);
  assert.ok(state.sources[0].lastSyncedAt && !state.sources[1].lastSyncedAt);
  assert.deepEqual(state.recentLogs.map((l: any) => [l.sourceName, l.direction, l.status, l.itemsCreated, l.itemsUpdated, l.itemsDeleted, l.conflicts, l.errorSummary]),
    [["Personal", "pull", "ok", 3, 0, 0, 0, null]]);

  const items = byStart(await agenda(ana));
  assert.deepEqual(items.map(i => [i.title, i.kind, i.certainty, i.sourceProvider, i.sourceName, i.syncStatus, i.externalId, i.categoryId, i.schedule]), [
    ["Cumpleaños", "event", "confirmed", "google", "Personal", "synced", "ev-dia", null, { precision: "day", start: day(2), end: null, timeZone: "Europe/Madrid", endExclusive: false }],
    ["Dentista", "event", "forecast", "google", "Personal", "synced", "ev-hora", null,
      { precision: "range", start: new Date(day(3) + "T10:00:00+02:00").toISOString(), end: new Date(day(3) + "T11:00:00+02:00").toISOString(), timeZone: "Europe/Madrid", endExclusive: true }],
    ["Viaje", "event", "confirmed", "google", "Personal", "synced", "ev-viaje", null, { precision: "day", start: day(5), end: day(8), timeZone: "Europe/Madrid", endExclusive: true }]]);
  assert.ok(items.every(i => i.sourceId === state.sources[0].id && i.externalEtag));
  assert.deepEqual(await ctx.db.query(`SELECT attendees_json FROM agenda_items WHERE external_id = 'ev-hora'`), [{ attendees_json: JSON.stringify([{ email: "clinica@example.test", responseStatus: "accepted" }]) }]);
  // El webhook queda registrado contra la URL pública, con un secreto del que solo se guarda la huella.
  const watch = [...fake.watches.values()][0];
  assert.equal(watch.address, PUBLIC_URL + "/api/webhooks/google/calendar");
  const stored = await ctx.db.query<{ watch_channel_id: string; watch_token_hash: string }>(`SELECT watch_channel_id, watch_token_hash FROM calendar_sources WHERE name = 'Personal'`);
  assert.deepEqual([fake.watches.has(stored[0].watch_channel_id), stored[0].watch_token_hash], [true, hashToken(watch.token)]);
});

test("4. pull incremental con syncToken y categorización: reglas, categoría del calendario y bloqueo manual", async () => {
  const categories = (await call(api.categoryList, { cookie: ana.cookie })).body.categories as { id: string; slug: string }[];
  const cat = (slug: string) => categories.find(c => c.slug === slug)!.id;
  const personalSource = await sourceNamed(ana, "Personal");
  await call(api.ruleCreate, { cookie: ana.cookie, body: { categoryId: cat("profesional"), matchField: "title", matchType: "contains", pattern: "reunión" } });
  const configured = await call(api.sourceUpdate, { cookie: ana.cookie, method: "PATCH", params: { id: personalSource.id }, body: { defaultCategoryId: cat("personal") } });
  assert.deepEqual([configured.status, configured.body.source.defaultCategoryId], [200, cat("personal")]);
  // Fijar a mano la categoría de un evento de Google no escribe en Google.
  const before = await agenda(ana);
  const mark = fake.log.length;
  const locked = await call(api.agendaUpdate, { cookie: ana.cookie, method: "PATCH", params: { id: before.find(i => i.title === "Viaje")!.id }, body: { categoryId: cat("tiempo_libre") } });
  assert.deepEqual([locked.status, locked.body.item.categoryId, locked.body.item.categoryLocked, locked.body.item.syncStatus], [200, cat("tiempo_libre"), true, "synced"]);
  assert.equal(requestsSince(mark).length, 0);

  putEvent(personal, "ana@example.test", "ev-dia", { summary: "Cumpleaños de Ana" });
  putEvent(personal, "ana@example.test", "ev-viaje", { summary: "Viaje a Lisboa" });
  putEvent(personal, "ana@example.test", "ev-nuevo", allDay("Reunión de proyecto", 6));
  putEvent(personal, "ana@example.test", "ev-hora", { status: "cancelled" });
  const synced = await syncNow(ana, personalSource.id);
  assert.equal(synced.status, 200, JSON.stringify(synced.body));
  assert.deepEqual([synced.body.synced, synced.body.errors], [1, []]);
  assert.deepEqual(synced.body.logs.map((l: any) => [l.direction, l.status, l.itemsCreated, l.itemsUpdated, l.itemsDeleted]), [["pull", "ok", 1, 2, 1]]);
  const listing = requestsSince(mark).filter(r => r.path.endsWith("/events") && r.method === "GET");
  assert.equal(listing.length, 1);
  assert.match(listing[0].query.get("syncToken")!, /^sync-/);
  assert.ok(!listing[0].query.has("timeMin"), "una lectura incremental no lleva ventana de fechas");
  // La respuesta trae ya la agenda actualizada.
  assert.deepEqual(byStart(synced.body.items).map((i: any) => [i.title, i.categoryId, i.categoryLocked]), [
    ["Cumpleaños de Ana", cat("personal"), false], ["Viaje a Lisboa", cat("tiempo_libre"), true], ["Reunión de proyecto", cat("profesional"), false]]);
  // Sin cambios remotos, una segunda lectura no toca nada.
  const idle = await syncNow(ana);
  assert.deepEqual(idle.body.logs.map((l: any) => [l.itemsCreated, l.itemsUpdated, l.itemsDeleted]), [[0, 0, 0]]);
});

test("5. syncToken caducado (410): relectura completa que también retira lo borrado en Google", async () => {
  const mark = fake.log.length;
  fake.syncTokens.clear();
  personal.events.get("ana@example.test")!.delete("ev-nuevo");
  putEvent(personal, "ana@example.test", "ev-tras-410", allDay("Tras la relectura", 9));
  const synced = await syncNow(ana);
  assert.equal(synced.status, 200, JSON.stringify(synced.body));
  assert.deepEqual(synced.body.logs.map((l: any) => [l.status, l.itemsCreated, l.itemsUpdated, l.itemsDeleted]), [["ok", 1, 0, 1]]);
  const listing = requestsSince(mark).filter(r => r.path.endsWith("/events") && r.method === "GET");
  assert.deepEqual(listing.map(r => [r.query.has("syncToken"), r.query.has("timeMin"), r.query.has("timeMax")]), [[true, false, false], [false, true, true]]);
  assert.deepEqual(byStart(await agenda(ana)).map(i => i.title), ["Cumpleaños de Ana", "Viaje a Lisboa", "Tras la relectura"]);
  // El cursor nuevo queda guardado: la siguiente lectura vuelve a ser incremental.
  const again = fake.log.length;
  await syncNow(ana);
  assert.ok(requestsSince(again).every(r => r.method !== "GET" || !r.path.endsWith("/events") || r.query.has("syncToken")));
});

test("6. el token de acceso se renueva solo; invalid_grant marca la conexión como revocada", async () => {
  const beforeRefresh = await storedTokens(ana.id);
  clock.offsetMs += 2 * 3_600_000;
  const mark = fake.log.length;
  assert.equal((await syncNow(ana)).status, 200);
  const refreshCall = requestsSince(mark).find(r => r.path === "/token")!;
  assert.deepEqual([new URLSearchParams(refreshCall.body).get("grant_type"), new URLSearchParams(refreshCall.body).get("refresh_token")], ["refresh_token", beforeRefresh.tokens.refreshToken]);
  const afterRefresh = await storedTokens(ana.id);
  assert.notEqual(afterRefresh.tokens.accessToken, beforeRefresh.tokens.accessToken);
  // Google no reenvía el refresh token al renovar: se conserva el anterior.
  assert.equal(afterRefresh.tokens.refreshToken, beforeRefresh.tokens.refreshToken);
  assert.ok(afterRefresh.tokens.expiresAt > ctx.now().getTime());
  // Con el token vigente no se vuelve a pedir otro.
  const steady = fake.log.length;
  await syncNow(ana);
  assert.ok(!requestsSince(steady).some(r => r.path === "/token"));

  fake.revokeRefresh = true;
  clock.offsetMs += 2 * 3_600_000;
  const source = await sourceNamed(ana, "Personal");
  const revoked = await syncNow(ana, source.id);
  assert.deepEqual([revoked.status, revoked.body.code], [401, "connector_revoked"]);
  assertNoSecrets(revoked.body, "error de revocación");
  const state = await connectors(ana);
  assert.deepEqual(state.connections.map((c: any) => c.status), ["revoked"]);
  assert.ok(state.connections[0].lastError && state.sources.find((s: any) => s.name === "Personal").lastError);
  assert.deepEqual([state.recentLogs[0].status, state.recentLogs[0].direction], ["error", "pull"]);
  assertNoSecrets(state, "estado tras la revocación");
  // Una conexión revocada no impide usar la agenda: «Sincronizar ahora» sobre todo la omite sin fallar.
  const all = await syncNow(ana);
  assert.deepEqual([all.status, all.body.synced, all.body.errors], [200, 0, []]);
  assert.equal((await agenda(ana)).length, 3);

  // Volver a conectar la misma cuenta reutiliza la conexión y sus calendarios, con su configuración.
  fake.revokeRefresh = false;
  const ids = [state.connections[0].id, ...state.sources.map((s: any) => s.id)];
  assert.equal(new URL((await connect(ana, "sub-ana")).response.headers.get("location")!).searchParams.get("status"), "connected");
  const restored = await connectors(ana);
  assert.deepEqual([restored.connections[0].id, ...restored.sources.map((s: any) => s.id)], ids);
  assert.deepEqual(restored.connections.map((c: any) => [c.status, c.lastError]), [["active", null]]);
  assert.deepEqual(restored.sources.map((s: any) => [s.name, s.selected, s.syncMode, s.defaultCategoryId !== null]), [["Personal", true, "bidirectional", true], ["Equipo", false, "readonly", false]]);
  assert.equal((await agenda(ana)).length, 3);
});

test("7. push bidireccional: crear, editar con If-Match y borrar se reflejan en Google", async () => {
  const source = await sourceNamed(ana, "Personal");
  let mark = fake.log.length;
  const created = await call(api.agendaCreate, { cookie: ana.cookie, body: { title: "Cena con amigos", kind: "event", status: "open", certainty: "forecast", sourceId: source.id,
    schedule: { precision: "day", start: day(10), timeZone: "Europe/Madrid", endExclusive: false } } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const item = created.body.item;
  assert.deepEqual([item.sourceProvider, item.sourceName, item.sourceId, item.syncStatus, item.categoryLocked], ["google", "Personal", source.id, "synced", false]);
  // Sin regla aplicable hereda la categoría por defecto del calendario.
  assert.equal(item.categoryId, source.defaultCategoryId);
  const remote = () => personal.events.get("ana@example.test")!.get(item.externalId)!;
  assert.deepEqual([remote().summary, remote().status, remote().start, remote().end, remote().etag], ["Cena con amigos", "tentative", { date: day(10) }, { date: day(11) }, item.externalEtag]);
  assert.deepEqual(requestsSince(mark).map(r => r.method + " " + r.path), ["POST /calendar/v3/calendars/ana%40example.test/events"]);

  // Editar manda If-Match con el etag conocido y guarda el nuevo.
  mark = fake.log.length;
  const edited = await call(api.agendaUpdate, { cookie: ana.cookie, method: "PATCH", params: { id: item.id }, body: { title: "Cena en casa", certainty: "confirmed" } });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  const patch = requestsSince(mark).find(r => r.method === "PATCH")!;
  assert.equal(patch.headers["if-match"], item.externalEtag);
  assert.deepEqual([remote().summary, remote().status], ["Cena en casa", "confirmed"]);
  assert.deepEqual([edited.body.item.title, edited.body.item.externalEtag, edited.body.item.syncStatus], ["Cena en casa", remote().etag, "synced"]);
  assert.notEqual(edited.body.item.externalEtag, item.externalEtag);
  // La siguiente lectura reconoce el evento como propio: ni lo duplica ni lo cuenta como cambio.
  const pulled = await syncNow(ana);
  assert.deepEqual(pulled.body.logs.map((l: any) => [l.itemsCreated, l.itemsUpdated, l.itemsDeleted]), [[0, 0, 0]]);
  assert.equal((await agenda(ana)).filter(i => i.externalId === item.externalId).length, 1);

  // Lo que Google no puede representar se rechaza antes de escribir en ningún sitio.
  mark = fake.log.length;
  for (const body of [{ title: "Tarea", kind: "task", status: "open", certainty: "confirmed", sourceId: source.id }, { title: "Sin fecha", kind: "event", status: "open", certainty: "confirmed", sourceId: source.id }]) {
    assert.deepEqual([(await call(api.agendaCreate, { cookie: ana.cookie, body })).status], [400]);
  }
  assert.equal((await call(api.agendaCreate, { cookie: ana.cookie, body: { ...created.body.item, sourceId: "no-existe" } })).status, 404);
  assert.equal(requestsSince(mark).length, 0);

  mark = fake.log.length;
  const removed = await call(api.agendaDelete, { cookie: ana.cookie, method: "DELETE", params: { id: item.id } });
  assert.deepEqual([removed.status, remote().status], [200, "cancelled"]);
  assert.equal(requestsSince(mark).find(r => r.method === "DELETE")!.headers["if-match"], edited.body.item.externalEtag);
  assert.equal((await call(api.agendaGet, { cookie: ana.cookie, params: { id: item.id } })).status, 404);
  const logs = (await connectors(ana)).recentLogs.filter((l: any) => l.direction === "push");
  assert.deepEqual(logs.map((l: any) => [l.status, l.itemsCreated, l.itemsUpdated, l.itemsDeleted]), [["ok", 0, 0, 1], ["ok", 0, 1, 0], ["ok", 1, 0, 0]]);
});

test("8. un calendario de solo lectura se importa, pero nunca se escribe en él", async () => {
  const team = await sourceNamed(ana, "Equipo");
  const forced = await call(api.sourceUpdate, { cookie: ana.cookie, method: "PATCH", params: { id: team.id }, body: { syncMode: "bidirectional" } });
  assert.deepEqual([forced.status, forced.body.code], [400, "source_readonly"]);
  for (const body of [{ selected: "sí" }, { syncMode: "todo" }, { defaultCategoryId: 7 }]) {
    assert.equal((await call(api.sourceUpdate, { cookie: ana.cookie, method: "PATCH", params: { id: team.id }, body })).status, 400, JSON.stringify(body));
  }
  // Activarlo lo importa en el momento.
  const enabled = await call(api.sourceUpdate, { cookie: ana.cookie, method: "PATCH", params: { id: team.id }, body: { selected: true } });
  assert.deepEqual([enabled.status, enabled.body.source.selected, enabled.body.source.syncMode, !!enabled.body.source.lastSyncedAt], [200, true, "readonly", true]);
  const retro = (await agenda(ana)).find(i => i.title === "Retro del equipo")!;
  assert.deepEqual([retro.sourceName, retro.sourceId], ["Equipo", team.id]);

  const mark = fake.log.length;
  const edit = await call(api.agendaUpdate, { cookie: ana.cookie, method: "PATCH", params: { id: retro.id }, body: { title: "Retro editada" } });
  assert.deepEqual([edit.status, edit.body.code], [409, "source_readonly"]);
  const remove = await call(api.agendaDelete, { cookie: ana.cookie, method: "DELETE", params: { id: retro.id } });
  assert.deepEqual([remove.status, remove.body.code], [409, "source_readonly"]);
  const create = await call(api.agendaCreate, { cookie: ana.cookie, body: { title: "Intento", kind: "event", status: "open", certainty: "confirmed", sourceId: team.id,
    schedule: { precision: "day", start: day(4), timeZone: "Europe/Madrid", endExclusive: false } } });
  assert.deepEqual([create.status, create.body.code], [409, "source_readonly"]);
  assert.equal(requestsSince(mark).length, 0, "ninguna escritura salió hacia Google");
  assert.deepEqual((await agenda(ana)).filter(i => i.sourceId === team.id).map(i => i.title), ["Retro del equipo"]);
  // Lo que es solo de TimeTuck (la categoría) sí se puede cambiar.
  const categories = (await call(api.categoryList, { cookie: ana.cookie })).body.categories as { id: string; slug: string }[];
  const recategorized = await call(api.agendaUpdate, { cookie: ana.cookie, method: "PATCH", params: { id: retro.id }, body: { categoryId: categories[0].id } });
  assert.deepEqual([recategorized.status, recategorized.body.item.categoryId, recategorized.body.item.title], [200, categories[0].id, "Retro del equipo"]);
  assert.equal(requestsSince(mark).length, 0);
});

test("9. conflicto: 412 de Google → 409 con ambas versiones, y resolución keep_remote / keep_local", async () => {
  const target = (await agenda(ana)).find(i => i.externalId === "ev-dia")!;
  const remote = () => personal.events.get("ana@example.test")!.get("ev-dia")!;
  const patch = (body: unknown) => call(api.agendaUpdate, { cookie: ana.cookie, method: "PATCH", params: { id: target.id }, body });
  const resolve = (resolution: unknown, id = target.id) => call(api.agendaResolveConflict, { cookie: ana.cookie, params: { id }, body: { resolution } });
  assert.deepEqual([(await resolve("keep_remote")).status, (await resolve("keep_remote")).body.code], [409, "no_conflict"]);

  // Alguien edita el evento en Google mientras Ana lo cambia aquí.
  putEvent(personal, "ana@example.test", "ev-dia", { summary: "Cumple (cambiado en Google)", start: { date: day(12) }, end: { date: day(13) } });
  const clash = await patch({ title: "Cumple (cambiado aquí)" });
  assert.deepEqual([clash.status, clash.body.code], [409, "sync_conflict"]);
  assert.deepEqual([clash.body.item.title, clash.body.item.syncStatus, clash.body.item.schedule.start], ["Cumple (cambiado aquí)", "conflict", day(2)]);
  assert.deepEqual([clash.body.remote.title, clash.body.remote.schedule.start, clash.body.remote.externalEtag], ["Cumple (cambiado en Google)", day(12), remote().etag]);
  assert.equal(remote().summary, "Cumple (cambiado en Google)", "Google no se ha sobrescrito");
  const listed = (await agenda(ana)).find(i => i.id === target.id)!;
  assert.deepEqual([listed.title, listed.syncStatus, listed.conflictRemote.title, !!listed.syncError], ["Cumple (cambiado aquí)", "conflict", "Cumple (cambiado en Google)", true]);
  // Una lectura posterior no pisa la versión local en conflicto: solo refresca la remota.
  putEvent(personal, "ana@example.test", "ev-dia", { summary: "Cumple (Google, 2.ª edición)" });
  const pulled = await syncNow(ana);
  assert.deepEqual(pulled.body.logs.filter((l: any) => l.sourceName === "Personal").map((l: any) => [l.status, l.conflicts, l.itemsUpdated]), [["conflict", 1, 0]]);
  const refreshed = (await agenda(ana)).find(i => i.id === target.id)!;
  assert.deepEqual([refreshed.title, refreshed.syncStatus, refreshed.conflictRemote.title], ["Cumple (cambiado aquí)", "conflict", "Cumple (Google, 2.ª edición)"]);

  assert.equal((await resolve("ambas")).status, 400);
  const mark = fake.log.length;
  const keptRemote = await resolve("keep_remote");
  assert.equal(keptRemote.status, 200, JSON.stringify(keptRemote.body));
  assert.deepEqual([keptRemote.body.deleted, keptRemote.body.item.title, keptRemote.body.item.schedule.start, keptRemote.body.item.syncStatus, keptRemote.body.item.conflictRemote, keptRemote.body.item.externalEtag],
    [false, "Cumple (Google, 2.ª edición)", day(12), "synced", null, remote().etag]);
  assert.equal(requestsSince(mark).length, 0, "quedarse con Google no escribe en Google");

  // Segundo choque, resuelto al revés: la versión local se impone sin If-Match.
  putEvent(personal, "ana@example.test", "ev-dia", { summary: "Otra edición remota" });
  assert.equal((await patch({ title: "Mi versión definitiva" })).status, 409);
  const again = fake.log.length;
  const keptLocal = await resolve("keep_local");
  assert.equal(keptLocal.status, 200, JSON.stringify(keptLocal.body));
  const forced = requestsSince(again).find(r => r.method === "PATCH")!;
  assert.equal(forced.headers["if-match"], undefined);
  assert.deepEqual([remote().summary, keptLocal.body.item.title, keptLocal.body.item.syncStatus, keptLocal.body.item.externalEtag], ["Mi versión definitiva", "Mi versión definitiva", "synced", remote().etag]);
  assert.equal((await patch({ title: "Edición normal tras resolver" })).status, 200);

  // Tercer choque: el evento se borra en Google durante el conflicto. Quedarse con Google lo elimina aquí;
  // en otro elemento, quedarse con lo local lo vuelve a crear allí.
  for (const [externalId, resolution] of [["ev-dia", "keep_remote"], ["ev-viaje", "keep_local"]] as const) {
    const local = (await agenda(ana)).find(i => i.externalId === externalId)!;
    putEvent(personal, "ana@example.test", externalId, { summary: "Cambio previo al borrado" });
    assert.equal((await call(api.agendaUpdate, { cookie: ana.cookie, method: "PATCH", params: { id: local.id }, body: { title: "Local " + externalId } })).status, 409);
    putEvent(personal, "ana@example.test", externalId, { status: "cancelled" });
    await syncNow(ana);
    const pending = (await agenda(ana)).find(i => i.id === local.id)!;
    assert.deepEqual([pending.syncStatus, pending.conflictRemote, pending.syncError], ["conflict", null, "Eliminado en Google Calendar"]);
    const outcome = await resolve(resolution, local.id);
    assert.equal(outcome.status, 200, JSON.stringify(outcome.body));
    if (resolution === "keep_remote") {
      assert.deepEqual(outcome.body, { deleted: true, item: null });
      assert.ok(!(await agenda(ana)).some(i => i.id === local.id));
    } else {
      assert.deepEqual([outcome.body.deleted, outcome.body.item.syncStatus, outcome.body.item.title], [false, "synced", "Local ev-viaje"]);
      assert.notEqual(outcome.body.item.externalId, "ev-viaje");
      assert.equal(personal.events.get("ana@example.test")!.get(outcome.body.item.externalId)!.summary, "Local ev-viaje");
    }
  }
  // Borrar un evento que cambió en Google tampoco pisa nada: queda en conflicto.
  const victim = (await agenda(ana)).find(i => i.externalId === "ev-tras-410")!;
  putEvent(personal, "ana@example.test", "ev-tras-410", { summary: "Editado antes de borrar" });
  const blocked = await call(api.agendaDelete, { cookie: ana.cookie, method: "DELETE", params: { id: victim.id } });
  assert.deepEqual([blocked.status, blocked.body.code, blocked.body.item.syncStatus, blocked.body.remote.title], [409, "sync_conflict", "conflict", "Editado antes de borrar"]);
  assert.equal(personal.events.get("ana@example.test")!.get("ev-tras-410")!.status, "confirmed");
  assert.equal((await resolve("keep_remote", victim.id)).body.item.title, "Editado antes de borrar");
});

test("10. webhook de Google: canal y token obligatorios, sync inicial ignorado y exists dispara la lectura", async () => {
  const [channelId, watch] = [...fake.watches.entries()].find(([, w]) => w.calendar === "ana@example.test")!;
  const hook = (headers: Record<string, string>) => call(api.googleWebhook, { method: "POST", external: true, headers });
  assert.deepEqual([(await hook({})).status, (await hook({})).body.code], [400, "invalid_webhook"]);
  // Un canal desconocido responde 200 para que Google deje de reintentar, sin tocar nada.
  assert.deepEqual((await hook({ "x-goog-channel-id": "canal-inventado", "x-goog-channel-token": watch.token, "x-goog-resource-state": "exists" })).body, { ok: true, ignored: true });
  for (const token of ["", "token-incorrecto", watch.token + "x", hashToken(watch.token)]) {
    const denied = await hook({ "x-goog-channel-id": channelId, "x-goog-resource-state": "exists", ...(token ? { "x-goog-channel-token": token } : {}) });
    assert.deepEqual([denied.status, denied.body.code], [401, "invalid_webhook_token"], "token " + JSON.stringify(token));
  }
  const mark = fake.log.length;
  assert.deepEqual((await hook({ "x-goog-channel-id": channelId, "x-goog-channel-token": watch.token, "x-goog-resource-state": "sync" })).body, { ok: true, synced: false });
  assert.equal(requestsSince(mark).length, 0);

  putEvent(personal, "ana@example.test", "ev-webhook", allDay("Llegó por webhook", 14));
  // Google no manda cookie ni Origin propio: la ruta no pasa por assertSameOrigin.
  const fired = await hook({ "x-goog-channel-id": channelId, "x-goog-channel-token": watch.token, "x-goog-resource-state": "exists", origin: "https://www.googleapis.com", "sec-fetch-site": "cross-site" });
  assert.deepEqual([fired.status, fired.body], [200, { ok: true, synced: true }]);
  assert.ok((await agenda(ana)).some(i => i.title === "Llegó por webhook"));
  assert.deepEqual([(await connectors(ana)).recentLogs[0].direction, (await connectors(ana)).recentLogs[0].itemsCreated], ["webhook", 1]);
  // La misma llamada por la entrada normal de la API se rechaza por origen.
  const viaBrowser = await call(api.googleWebhook, { method: "POST", headers: { "x-goog-channel-id": channelId, "x-goog-channel-token": watch.token, origin: "https://atacante.example" } });
  assert.deepEqual([viaBrowser.status, viaBrowser.body.code], [403, "bad_origin"]);
  // Una cuenta desactivada deja de sincronizar aunque el canal siga vivo.
  await ctx.db.query(`UPDATE users SET is_active = FALSE WHERE id = $1`, [ana.id]);
  putEvent(personal, "ana@example.test", "ev-inactiva", allDay("No debe entrar", 15));
  assert.deepEqual((await hook({ "x-goog-channel-id": channelId, "x-goog-channel-token": watch.token, "x-goog-resource-state": "exists" })).body, { ok: true, ignored: true });
  await ctx.db.query(`UPDATE users SET is_active = TRUE WHERE id = $1`, [ana.id]);
  assert.equal((await ctx.db.query(`SELECT 1 FROM agenda_items WHERE external_id = 'ev-inactiva'`)).length, 0);
  personal.events.get("ana@example.test")!.delete("ev-inactiva");
});

test("11. aislamiento entre cuentas: nadie ve ni toca conectores, calendarios o eventos ajenos", async () => {
  const anaState = await connectors(ana);
  const anaItem = (await agenda(ana)).find(i => i.sourceProvider === "google")!;
  assert.deepEqual([(await connectors(bea)).connections, (await connectors(bea)).sources, (await connectors(bea)).recentLogs], [[], [], []]);
  assert.deepEqual(await agenda(bea), []);
  const mark = fake.log.length;
  const attempts: [string, Promise<{ status: number; body: Record<string, any> }>][] = [
    ["editar calendario", call(api.sourceUpdate, { cookie: bea.cookie, method: "PATCH", params: { id: anaState.sources[0].id }, body: { selected: false } })],
    ["sincronizar calendario", syncNow(bea, anaState.sources[0].id)],
    ["desconectar", call(api.connectorDelete, { cookie: bea.cookie, method: "DELETE", params: { id: anaState.connections[0].id }, path: "/api/connectors/x?removeItems=1" })],
    ["resolver conflicto", call(api.agendaResolveConflict, { cookie: bea.cookie, params: { id: anaItem.id }, body: { resolution: "keep_local" } })],
    ["editar evento", call(api.agendaUpdate, { cookie: bea.cookie, method: "PATCH", params: { id: anaItem.id }, body: { title: "Secuestrado" } })],
    ["borrar evento", call(api.agendaDelete, { cookie: bea.cookie, method: "DELETE", params: { id: anaItem.id } })],
    ["crear en calendario ajeno", call(api.agendaCreate, { cookie: bea.cookie, body: { title: "Intruso", kind: "event", status: "open", certainty: "confirmed", sourceId: anaState.sources[0].id,
      schedule: { precision: "day", start: day(1), timeZone: "Europe/Madrid", endExclusive: false } } })],
  ];
  for (const [what, attempt] of attempts) assert.deepEqual([(await attempt).status, (await attempt).body.code], [404, "not_found"], what);
  assert.equal(requestsSince(mark).length, 0, "ningún intento ajeno llegó a Google");
  assert.deepEqual(await connectors(ana), anaState);
  // «Sincronizar ahora» de Bea no recorre los calendarios de Ana.
  assert.deepEqual([(await syncNow(bea)).body.synced, (await syncNow(bea)).body.items], [0, []]);

  // Bea conecta su propia cuenta de Google: cada una ve solo lo suyo.
  assert.equal(new URL((await connect(bea, "sub-bea")).response.headers.get("location")!).searchParams.get("status"), "connected");
  assert.deepEqual((await agenda(bea)).map(i => [i.title, i.sourceName]), [["Solo de Bea", "Bea"]]);
  assert.ok(!(await agenda(ana)).some(i => i.title === "Solo de Bea"));
  assert.deepEqual((await connectors(bea)).connections.map((c: any) => c.accountEmail), ["bea.google@example.test"]);
  assert.ok((await connectors(bea)).recentLogs.every((l: any) => l.sourceName === "Bea"));
  // Sin sesión, ninguna ruta de conectores responde.
  for (const [handler, method] of [[api.connectorList, "GET"], [api.connectorSync, "POST"], [api.sourceUpdate, "PATCH"], [api.connectorDelete, "DELETE"], [api.agendaResolveConflict, "POST"]] as const) {
    assert.equal((await call(handler, { method, params: { id: anaState.sources[0].id }, body: method === "GET" ? undefined : {} })).status, 401);
  }
});

test("12. «Cargar demo» y «Vaciar agenda» solo sustituyen lo local: lo de Google se conserva", async () => {
  const local = await call(api.agendaCreate, { cookie: ana.cookie, body: { title: "Nota local", kind: "task", status: "open", certainty: "confirmed" } });
  assert.deepEqual([local.status, local.body.item.sourceProvider, "sourceId" in local.body.item, "syncStatus" in local.body.item], [201, "local", false, false]);
  const google = (await agenda(ana)).filter(i => i.sourceProvider === "google");
  assert.ok(google.length >= 3);
  const mark = fake.log.length;
  const demo = demoAgenda(TODAY, "Europe/Madrid");
  const loaded = await call(api.agendaReplace, { cookie: ana.cookie, body: { items: demo } });
  assert.equal(loaded.status, 200, JSON.stringify(loaded.body));
  // La respuesta es la agenda completa: lo de Google intacto más la demo, sin la nota local anterior.
  assert.deepEqual(loaded.body.items.filter((i: any) => i.sourceProvider === "google"), google);
  assert.deepEqual(loaded.body.items.filter((i: any) => i.sourceProvider === "local").map((i: any) => i.title).sort(), demo.map(i => i.title).sort());
  assert.deepEqual(loaded.body.items, await agenda(ana));
  // Un cliente no puede colar elementos "de Google" por esta vía.
  const spoofed = await call(api.agendaReplace, { cookie: ana.cookie, body: { items: [{ ...demo[0], sourceProvider: "google", sourceId: google[0].sourceId, externalId: "falso", syncStatus: "conflict" }] } });
  assert.deepEqual(spoofed.body.items.filter((i: any) => i.sourceProvider === "local").map((i: any) => [i.title, i.sourceId, i.externalId, i.syncStatus]), [[demo[0].title, undefined, undefined, undefined]]);
  const emptied = await call(api.agendaReplace, { cookie: ana.cookie, body: { items: [] } });
  assert.deepEqual(emptied.body.items, google);
  assert.equal(requestsSince(mark).length, 0, "vaciar la agenda no borra nada en Google");
  assert.equal(personal.events.get("ana@example.test")!.get("ev-webhook")!.status, "confirmed");
});

test("13. panel dev: contadores de sincronización y registro reciente, sin secretos y solo para developer", async () => {
  assert.equal((await call(api.devOverview, { cookie: ana.cookie })).status, 403);
  const overview = await call(api.devOverview, { cookie: owner.cookie });
  assert.equal(overview.status, 200);
  const db = async (sql: string) => Number((await ctx.db.query<{ n: number }>(sql))[0].n);
  assert.deepEqual([overview.body.counters.connections, overview.body.counters.sources, overview.body.counters.syncedItems, overview.body.counters.conflicts, overview.body.counters.syncErrors24h], [
    2, 3, await db(`SELECT COUNT(*)::int AS n FROM agenda_items WHERE source_id IS NOT NULL`), 0, await db(`SELECT COUNT(*)::int AS n FROM sync_logs WHERE status = 'error'`)]);
  assert.ok(overview.body.counters.syncedItems >= 4 && overview.body.counters.syncErrors24h >= 1 && overview.body.counters.users === 3);
  const logs = overview.body.recentSyncLogs as Record<string, any>[];
  assert.ok(logs.length > 5 && logs.length <= 25);
  assert.deepEqual([...new Set(logs.map(l => l.userEmail))].sort(), ["ana@example.test", "bea@example.test"]);
  assert.ok(logs.every(l => typeof l.userId === "string" && ["pull", "push", "webhook", "watch"].includes(l.direction) && ["ok", "conflict", "error"].includes(l.status) && Number.isInteger(l.durationMs)));
  assert.ok(logs.every((l, index) => index === 0 || logs[index - 1].createdAt >= l.createdAt), "del más reciente al más antiguo");
  assertNoSecrets(overview.body, "panel dev");
  assert.ok(overview.body.flags.some((f: any) => f.key === "google_watch_webhooks" && f.enabledGlobal === true));
});

test("14. una pestaña desfasada no pisa en silencio un cambio de Google ya recibido: 409 sync_stale", async () => {
  const calendar = "ana@example.test";
  putEvent(personal, calendar, "ev-obsoleto", allDay("Revisión", 20));
  await syncNow(ana);
  // Lo que tiene delante una pestaña abierta.
  const seen = (await agenda(ana)).find(i => i.externalId === "ev-obsoleto")!;
  const remote = () => personal.events.get(calendar)!.get("ev-obsoleto")!;
  const patch = (body: unknown) => call(api.agendaUpdate, { cookie: ana.cookie, method: "PATCH", params: { id: seen.id }, body });
  const moveTo = (offset: number) => ({ precision: "day", start: day(offset), timeZone: "Europe/Madrid", endExclusive: false });
  // El evento se mueve en Google y el servidor lo recibe (webhook u otro dispositivo) sin que esa pestaña recargue.
  putEvent(personal, calendar, "ev-obsoleto", { start: { date: day(22) }, end: { date: day(23) } });
  await syncNow(ana);

  let mark = fake.log.length;
  const stale = await patch({ schedule: moveTo(21), baseEtag: seen.externalEtag });
  assert.deepEqual([stale.status, stale.body.code], [409, "sync_stale"], JSON.stringify(stale.body));
  // Devuelve la versión actual, sin marcarla en conflicto, para repintarla y repetir el cambio.
  assert.deepEqual([stale.body.item.schedule.start, stale.body.item.externalEtag, stale.body.item.syncStatus], [day(22), remote().etag, "synced"]);
  assert.equal(requestsSince(mark).length, 0, "nada salió hacia Google");
  assert.deepEqual(remote().start, { date: day(22) });
  assert.equal((await agenda(ana)).find(i => i.id === seen.id)!.schedule.start, day(22));
  // Lo que no viaja a Google (el estado, la categoría) no depende de la versión.
  assert.equal((await patch({ status: "done", baseEtag: seen.externalEtag })).status, 200);
  assert.equal((await patch({ status: "open", baseEtag: seen.externalEtag })).status, 200);
  assert.equal(requestsSince(mark).length, 0);
  // Repetido sobre la versión actual, el cambio entra con If-Match.
  mark = fake.log.length;
  const retried = await patch({ schedule: moveTo(21), baseEtag: stale.body.item.externalEtag });
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.equal(requestsSince(mark).find(r => r.method === "PATCH")!.headers["if-match"], stale.body.item.externalEtag);
  assert.deepEqual([remote().start, retried.body.item.externalEtag], [{ date: day(21) }, remote().etag]);

  // Borrar sobre una versión desfasada tampoco se lleva por delante el cambio remoto.
  putEvent(personal, calendar, "ev-obsoleto", { summary: "Revisión ampliada" });
  await syncNow(ana);
  mark = fake.log.length;
  const remove = (etag?: string) => call(api.agendaDelete, { cookie: ana.cookie, method: "DELETE", params: { id: seen.id },
    path: "/api/agenda/x" + (etag ? "?baseEtag=" + encodeURIComponent(etag) : "") });
  const staleDelete = await remove(retried.body.item.externalEtag);
  assert.deepEqual([staleDelete.status, staleDelete.body.code, staleDelete.body.item.title], [409, "sync_stale", "Revisión ampliada"]);
  assert.deepEqual([requestsSince(mark).length, remote().status], [0, "confirmed"]);
  assert.deepEqual([(await remove(remote().etag)).status, remote().status], [200, "cancelled"]);
});

test("15. si falla la lectura del evento tras un 412, no se toma por borrado en Google", async () => {
  const calendar = "ana@example.test";
  putEvent(personal, calendar, "ev-lectura", allDay("Taller", 24));
  await syncNow(ana);
  const local = (await agenda(ana)).find(i => i.externalId === "ev-lectura")!;
  const patch = () => call(api.agendaUpdate, { cookie: ana.cookie, method: "PATCH", params: { id: local.id }, body: { title: "Taller (aquí)" } });
  putEvent(personal, calendar, "ev-lectura", { summary: "Taller (en Google)" });
  fake.failEventGet = 1;
  const failed = await patch();
  assert.deepEqual([failed.status, failed.body.code], [500, "internal"]);
  // El elemento no queda marcado como conflicto «eliminado en Google»: sigue como estaba.
  const untouched = (await agenda(ana)).find(i => i.id === local.id)!;
  assert.deepEqual([untouched.title, untouched.syncStatus, untouched.conflictRemote], ["Taller", "synced", null]);
  // Al repetir, la lectura funciona y el conflicto trae la versión real de Google.
  const clash = await patch();
  assert.deepEqual([clash.status, clash.body.code, clash.body.remote.title], [409, "sync_conflict", "Taller (en Google)"]);
  const resolved = await call(api.agendaResolveConflict, { cookie: ana.cookie, params: { id: local.id }, body: { resolution: "keep_remote" } });
  assert.deepEqual([resolved.status, resolved.body.item.title], [200, "Taller (en Google)"]);
  assert.equal([...personal.events.get(calendar)!.values()].filter(e => e.summary?.startsWith("Taller")).length, 1, "sin duplicados en Google");
});

test("16. un fallo transitorio al renovar el token no deja la conexión fuera de «Sincronizar ahora»", async () => {
  const selected = (await connectors(ana)).sources.filter((s: any) => s.selected).length;
  assert.ok(selected >= 1);
  clock.offsetMs += 2 * 3_600_000;
  fake.failRefresh = selected;
  const failed = await syncNow(ana);
  assert.deepEqual([failed.status, failed.body.synced, failed.body.errors.length], [200, 0, selected]);
  assertNoSecrets(failed.body, "error transitorio");
  assert.deepEqual((await connectors(ana)).connections.map((c: any) => c.status), ["error"]);
  // El siguiente intento vuelve a probar la renovación y la conexión se recupera sola, sin pasar por Google otra vez.
  const mark = fake.log.length;
  const recovered = await syncNow(ana);
  assert.deepEqual([recovered.status, recovered.body.synced, recovered.body.errors], [200, selected, []]);
  assert.ok(requestsSince(mark).some(r => r.path === "/token"));
  assert.deepEqual((await connectors(ana)).connections.map((c: any) => [c.status, c.lastError]), [["active", null]]);
});

test("17. «Sin definir» sobrevive al eco de su propio envío; un cambio real de Google sí se aplica", async () => {
  const source = await sourceNamed(ana, "Personal");
  const created = await call(api.agendaCreate, { cookie: ana.cookie, body: { title: "Quizá cine", kind: "event", status: "open", certainty: "unknown", sourceId: source.id,
    schedule: { precision: "day", start: day(26), timeZone: "Europe/Madrid", endExclusive: false } } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const item = created.body.item;
  const calendar = "ana@example.test";
  // Google no distingue «sin definir» de «confirmado».
  assert.equal(personal.events.get(calendar)!.get(item.externalId)!.status, "confirmed");
  const echo = await syncNow(ana);
  assert.deepEqual(echo.body.logs.filter((l: any) => l.sourceName === "Personal").map((l: any) => [l.itemsCreated, l.itemsUpdated]), [[0, 0]]);
  assert.equal((await agenda(ana)).find(i => i.id === item.id)!.certainty, "unknown");
  // Marcarlo como provisional en Google sí cambia la certeza aquí.
  putEvent(personal, calendar, item.externalId, { status: "tentative" });
  await syncNow(ana);
  const tentative = (await agenda(ana)).find(i => i.id === item.id)!;
  assert.equal(tentative.certainty, "forecast");
  assert.equal((await call(api.agendaDelete, { cookie: ana.cookie, method: "DELETE", params: { id: item.id }, path: "/api/agenda/x?baseEtag=" + encodeURIComponent(tentative.externalEtag) })).status, 200);
});

test("18. webhook: un calendario desactivado no importa nada y una sincronización en curso pide reintento", async () => {
  const calendar = "ana@example.test";
  const source = await sourceNamed(ana, "Personal");
  const channel = async () => (await ctx.db.query<{ watch_channel_id: string | null }>(`SELECT watch_channel_id FROM calendar_sources WHERE id = $1`, [source.id]))[0].watch_channel_id;
  const channelId = (await channel())!;
  const token = fake.watches.get(channelId)!.token;
  const hook = () => call(api.googleWebhook, { method: "POST", external: true, headers: { "x-goog-channel-id": channelId, "x-goog-channel-token": token, "x-goog-resource-state": "exists" } });

  // Con otra sincronización del mismo calendario en curso, el aviso no se da por entregado: 503 y Google reintenta.
  const lockKey = "timetuck:sync:lock:" + source.id;
  const lock = (await ctx.cache.acquireLock(lockKey, 60))!;
  putEvent(personal, calendar, "ev-reintento", allDay("Llega al reintentar", 27));
  const busy = await hook();
  assert.deepEqual([busy.status, busy.body.code], [503, "sync_in_progress"]);
  assert.ok(!(await agenda(ana)).some(i => i.title === "Llega al reintentar"));
  await ctx.cache.releaseLock(lockKey, lock);
  assert.deepEqual([(await hook()).body, (await agenda(ana)).some(i => i.title === "Llega al reintentar")], [{ ok: true, synced: true }, true]);

  // Un canal que sigue armado sobre un calendario ya desactivado no importa nada.
  await ctx.db.query(`UPDATE calendar_sources SET selected = FALSE WHERE id = $1`, [source.id]);
  putEvent(personal, calendar, "ev-apagado", allDay("No debe entrar", 28));
  let mark = fake.log.length;
  assert.deepEqual((await hook()).body, { ok: true, ignored: true });
  assert.equal(requestsSince(mark).length, 0);
  await ctx.db.query(`UPDATE calendar_sources SET selected = TRUE WHERE id = $1`, [source.id]);

  // Desactivar olvida el canal aunque no se pueda avisar a Google (token caducado y renovación caída).
  clock.offsetMs += 2 * 3_600_000;
  fake.failRefresh = 1;
  mark = fake.log.length;
  const off = await call(api.sourceUpdate, { cookie: ana.cookie, method: "PATCH", params: { id: source.id }, body: { selected: false } });
  assert.deepEqual([off.status, off.body.source.selected], [200, false]);
  assert.ok(!requestsSince(mark).some(r => r.path === "/calendar/v3/channels/stop"), "Google no llegó a recibir el aviso de parada");
  assert.equal(await channel(), null);
  assert.deepEqual((await hook()).body, { ok: true, ignored: true });
  assert.ok(!(await agenda(ana)).some(i => i.title === "No debe entrar"));
  // Al reactivarlo se importa lo pendiente y se arma un canal nuevo.
  const on = await call(api.sourceUpdate, { cookie: ana.cookie, method: "PATCH", params: { id: source.id }, body: { selected: true } });
  assert.deepEqual([on.status, on.body.source.selected], [200, true]);
  assert.ok((await agenda(ana)).some(i => i.title === "No debe entrar"));
  assert.notEqual(await channel(), channelId);
  assert.ok(await channel());
});

test("19. desconectar: conservar los eventos como locales o borrarlos, y parar los canales de Google", async () => {
  const anaState = await connectors(ana);
  const imported = (await agenda(ana)).filter(i => i.sourceProvider === "google").length;
  // Los canales que siguen armados en este momento: todos deben pararse en Google al desconectar.
  const anaChannels = (await ctx.db.query<{ watch_channel_id: string }>(`SELECT watch_channel_id FROM calendar_sources WHERE user_id = $1 AND watch_channel_id IS NOT NULL`, [ana.id])).map(r => r.watch_channel_id);
  assert.ok(anaChannels.length >= 1);
  const kept = await call(api.connectorDelete, { cookie: ana.cookie, method: "DELETE", params: { id: anaState.connections[0].id }, path: "/api/connectors/x" });
  assert.deepEqual([kept.status, kept.body], [200, { ok: true }]);
  assert.deepEqual(anaChannels.filter(id => !fake.stopped.includes(id)), []);
  const after = await agenda(ana);
  // Los eventos siguen en la agenda, ya sin vínculo con Google.
  assert.deepEqual([after.length, after.every(i => i.sourceProvider === "local" && i.sourceName === null && !("sourceId" in i) && !("syncStatus" in i))], [imported, true]);
  assert.deepEqual(await connectors(ana).then(s => [s.connections, s.sources]), [[], []]);
  assert.equal((await ctx.db.query(`SELECT 1 FROM calendar_sources WHERE user_id = $1`, [ana.id])).length, 0);
  // Ya son elementos locales: se editan y se borran sin hablar con Google.
  const mark = fake.log.length;
  assert.equal((await call(api.agendaUpdate, { cookie: ana.cookie, method: "PATCH", params: { id: after[0].id }, body: { title: "Ahora es local" } })).status, 200);
  assert.equal((await call(api.agendaDelete, { cookie: ana.cookie, method: "DELETE", params: { id: after[0].id } })).status, 200);
  assert.equal(requestsSince(mark).length, 0);

  const beaState = await connectors(bea);
  const dropped = await call(api.connectorDelete, { cookie: bea.cookie, method: "DELETE", params: { id: beaState.connections[0].id }, path: "/api/connectors/x?removeItems=1" });
  assert.equal(dropped.status, 200);
  assert.deepEqual(await agenda(bea), []);
  assert.equal((await ctx.db.query(`SELECT 1 FROM calendar_connections`)).length, 0);
  // En Google no se borra nada al desconectar.
  assert.equal(work.events.get("bea@example.test")!.get("ev-bea")!.status, "confirmed");
  assert.equal((await call(api.connectorDelete, { cookie: bea.cookie, method: "DELETE", params: { id: beaState.connections[0].id }, path: "/api/connectors/x" })).status, 404);
});

test("20. reconectar tras conservar: las copias se reenlazan sin duplicarse y no consumen el tope", async () => {
  const calendar = "ana@example.test";
  const kept = await agenda(ana);
  assert.ok(kept.length >= 3 && kept.every(i => i.sourceProvider === "local"));
  const alive = new Set([...personal.events.get(calendar)!.values()].filter(e => e.status !== "cancelled").map(e => e.id));
  const linkable = (await ctx.db.query<{ id: string; external_id: string }>(
    `SELECT id, external_id FROM agenda_items WHERE user_id = $1 AND source_id IS NULL AND external_id IS NOT NULL`, [ana.id])).filter(r => alive.has(r.external_id));
  assert.ok(linkable.length >= 2, "hay copias conservadas de eventos que siguen en Google");
  // Una de ellas recibe una categoría a mano mientras es local: debe sobrevivir al reenlace.
  const categories = (await call(api.categoryList, { cookie: ana.cookie })).body.categories as { id: string }[];
  const pinned = linkable[0];
  assert.equal((await call(api.agendaUpdate, { cookie: ana.cookie, method: "PATCH", params: { id: pinned.id }, body: { categoryId: categories[1].id } })).status, 200);
  // Otra se edita de verdad (el título) mientras es local: al reenlazar no se pisa, queda en conflicto.
  const edited = linkable[1];
  const googleTitle = personal.events.get(calendar)!.get(edited.external_id)!.summary;
  assert.equal((await call(api.agendaUpdate, { cookie: ana.cookie, method: "PATCH", params: { id: edited.id }, body: { title: "Editado sin conexión" } })).status, 200);

  // Las copias conservadas no cuentan para el tope de 500 elementos propios.
  await ctx.db.query(
    `INSERT INTO agenda_items (id, user_id, title, kind, status, certainty, source_provider, external_id, created_at, updated_at)
     SELECT 'relleno-' || n, $1, 'Conservado ' || n, 'event', 'open', 'confirmed', 'local', 'relleno-ext-' || n, now(), now() FROM generate_series(1, 500) AS n`, [ana.id]);
  const own = await call(api.agendaCreate, { cookie: ana.cookie, body: { title: "Tarea propia", kind: "task", status: "open", certainty: "confirmed" } });
  assert.equal(own.status, 201, JSON.stringify(own.body));
  await ctx.db.query(`DELETE FROM agenda_items WHERE user_id = $1 AND id LIKE 'relleno-%'`, [ana.id]);
  assert.equal((await call(api.agendaDelete, { cookie: ana.cookie, method: "DELETE", params: { id: own.body.item.id } })).status, 200);

  const total = (await agenda(ana)).length;
  assert.equal(new URL((await connect(ana, "sub-ana")).response.headers.get("location")!).searchParams.get("status"), "connected");
  const after = await agenda(ana);
  const duplicated = await ctx.db.query(`SELECT external_id FROM agenda_items WHERE user_id = $1 AND external_id IS NOT NULL GROUP BY external_id HAVING COUNT(*) > 1`, [ana.id]);
  assert.deepEqual(duplicated, [], "ningún evento de Google aparece dos veces");
  const source = await sourceNamed(ana, "Personal");
  for (const row of linkable) {
    const item = after.find(i => i.id === row.id)!;
    assert.deepEqual([item.sourceProvider, item.sourceId, item.externalId, item.syncStatus], ["google", source.id, row.external_id, row === edited ? "conflict" : "synced"], row.external_id);
  }
  const clash = after.find(i => i.id === edited.id)!;
  assert.deepEqual([clash.title, clash.conflictRemote.title, personal.events.get(calendar)!.get(edited.external_id)!.summary], ["Editado sin conexión", googleTitle, googleTitle]);
  assert.deepEqual((await connectors(ana)).recentLogs[0].conflicts, 1);
  const mine = await call(api.agendaResolveConflict, { cookie: ana.cookie, params: { id: edited.id }, body: { resolution: "keep_local" } });
  assert.deepEqual([mine.status, mine.body.item.syncStatus, personal.events.get(calendar)!.get(edited.external_id)!.summary], [200, "synced", "Editado sin conexión"]);
  // Solo se añade lo que de verdad es nuevo en Google; nada de lo conservado se repite.
  const fresh = [...alive].filter(id => !linkable.some(r => r.external_id === id)).length;
  assert.equal(after.length, total + fresh);
  const relinked = after.find(i => i.id === pinned.id)!;
  assert.deepEqual([relinked.categoryId, relinked.categoryLocked], [categories[1].id, true]);
  // De nuevo enlazado, editarlo vuelve a escribir en Google.
  const pushed = await call(api.agendaUpdate, { cookie: ana.cookie, method: "PATCH", params: { id: pinned.id }, body: { title: "Reenlazado y editado", baseEtag: relinked.externalEtag } });
  assert.equal(pushed.status, 200, JSON.stringify(pushed.body));
  assert.equal(personal.events.get(calendar)!.get(pinned.external_id)!.summary, "Reenlazado y editado");
});

test("21. un proyecto de Google mal preparado se explica con su causa, no con un error genérico", async () => {
  const status = async () => new URL((await connect(bea, "sub-bea")).response.headers.get("location")!).searchParams.get("status");
  // API de Calendar sin activar: Google deja autorizar, pero rechaza la lista de calendarios.
  fake.calendarApiDisabled = true;
  assert.equal(await status(), "calendar_api_disabled");
  fake.calendarApiDisabled = false;
  // Secreto de cliente mal copiado en el servidor.
  fake.rejectClient = true;
  assert.equal(await status(), "google_client_invalid");
  fake.rejectClient = false;
  // Ningún intento fallido deja una conexión a medias, y el detalle de Google no viaja al navegador.
  assert.deepEqual(await connectors(bea).then(s => [s.connections, s.sources]), [[], []]);
  assert.equal(await status(), "connected");
  assert.equal((await connectors(bea)).connections.length, 1);
});

test("22. el mantenimiento sustituye el canal de un calendario inactivo sin sesión y el nuevo webhook importa", { timeout: 5000 }, async () => {
  const local = await signUp("inactivo@example.test", "Inactivo");
  const calendar = "inactivo@google.example.test";
  const remote = account("sub-inactivo", calendar, [{ id: calendar, summary: "Inactivo", primary: true, accessRole: "owner" }]);
  assert.equal(new URL((await connect(local, remote.sub)).response.headers.get("location")!).searchParams.get("status"), "connected");
  const source = await sourceNamed(local, "Inactivo");
  const [before] = await ctx.db.query<{ watch_channel_id: string }>(
    "SELECT watch_channel_id FROM calendar_sources WHERE id=$1", [source.id]);
  const path = "/calendar/v3/calendars/" + encodeURIComponent(calendar) + "/events";
  const attempts = (mark: number) => requestsSince(mark).filter(entry => entry.path === path + "/watch");
  const mark = fake.log.length;

  const scheduled = Promise.withResolvers<{ run: () => Promise<void>; delay: number }>();
  startGoogleWatchMaintenance(async () => ctx, (run, delay) => scheduled.resolve({ run, delay }));
  const idleTick = await scheduled.promise;
  assert.equal(idleTick.delay, 60_000);
  assert.equal(attempts(mark).length, 0, "el proceso arranca sin sustituir un canal vigente");

  const now = ctx.now().getTime();
  await ctx.db.query("UPDATE calendar_sources SET watch_expiry=$2,last_synced_at=$3 WHERE id=$1", [
    source.id, new Date(now + 3_600_000).toISOString(), new Date(now - 6 * 86_400_000).toISOString(),
  ]);
  await Promise.all([idleTick.run(), maintainGoogleWatches(ctx)]);
  const [after] = await ctx.db.query<{ watch_channel_id: string; watch_expiry: Date | string }>(
    "SELECT watch_channel_id,watch_expiry FROM calendar_sources WHERE id=$1", [source.id]);
  assert.notEqual(after.watch_channel_id, before.watch_channel_id);
  assert.ok(new Date(after.watch_expiry).getTime() > now + 86_400_000);
  assert.equal(attempts(mark).length, 1, "dos pasadas concurrentes comparten el bloqueo de la fuente");
  assert.ok(fake.stopped.includes(before.watch_channel_id), "se retira el canal anterior tras instalar el nuevo");
  const requestOrder = requestsSince(mark);
  const registeredAt = requestOrder.findIndex(entry => entry.path === path + "/watch");
  const pulledAt = requestOrder.findIndex(entry => entry.path === path && entry.method === "GET");
  assert.ok(registeredAt >= 0 && pulledAt > registeredAt, "el nuevo canal se registra antes de recuperar cambios");
  assert.equal(requestOrder[pulledAt].query.has("syncToken"), true);

  const notify = (channelId: string) => call(api.googleWebhook, { method: "POST", external: true, headers: {
    "x-goog-channel-id": channelId, "x-goog-channel-token": fake.watches.get(channelId)!.token, "x-goog-resource-state": "exists",
  } });
  putEvent(remote, calendar, "ev-tras-renovar", allDay("Recibido tras renovar", 2));
  assert.deepEqual((await notify(before.watch_channel_id)).body, { ok: true, ignored: true });
  assert.deepEqual((await notify(after.watch_channel_id)).body, { ok: true, synced: true });
  assert.ok((await agenda(local)).some(item => item.title === "Recibido tras renovar"));
});

test("23. un fallo al renovar conserva el canal, reintenta después y recupera cambios tras vencer", async () => {
  const local = await signUp("recuperar@example.test", "Recuperar");
  const calendar = "recuperar@google.example.test";
  const remote = account("sub-recuperar", calendar, [{ id: calendar, summary: "Recuperar", primary: true, accessRole: "owner" }]);
  await connect(local, remote.sub);
  const source = await sourceNamed(local, "Recuperar");
  const [before] = await ctx.db.query<{ watch_channel_id: string }>(
    "SELECT watch_channel_id FROM calendar_sources WHERE id=$1", [source.id]);
  const path = "/calendar/v3/calendars/" + encodeURIComponent(calendar) + "/events/watch";
  const attempts = (mark: number) => requestsSince(mark).filter(entry => entry.path === path);
  await ctx.db.query("UPDATE calendar_sources SET watch_expiry=$2 WHERE id=$1", [
    source.id, new Date(ctx.now().getTime() + 60_000).toISOString(),
  ]);
  fake.failWatch.add(calendar);
  const mark = fake.log.length;
  await maintainGoogleWatches(ctx);
  assert.equal(attempts(mark).length, 1);
  assert.deepEqual(await ctx.db.query("SELECT watch_channel_id FROM calendar_sources WHERE id=$1", [source.id]), [before]);
  assert.ok(!fake.stopped.includes(before.watch_channel_id));
  await maintainGoogleWatches(ctx);
  assert.equal(attempts(mark).length, 1, "respeta la pausa de reintento");
  fake.failWatch.delete(calendar);

  await ctx.db.query("UPDATE calendar_sources SET watch_expiry=$2 WHERE id=$1", [
    source.id, new Date(ctx.now().getTime() - 60_000).toISOString(),
  ]);
  await ctx.db.query("UPDATE sync_logs SET created_at=$2 WHERE source_id=$1 AND direction='watch' AND status='error'", [
    source.id, new Date(ctx.now().getTime() - 16 * 60_000).toISOString(),
  ]);
  putEvent(remote, calendar, "ev-sin-canal", allDay("Creado durante la caducidad", 2));
  await maintainGoogleWatches(ctx);
  assert.equal(attempts(mark).length, 2);
  assert.ok((await agenda(local)).some(item => item.title === "Creado durante la caducidad"));
  assert.ok(fake.stopped.includes(before.watch_channel_id));

  await call(api.sourceUpdate, { cookie: local.cookie, method: "PATCH", params: { id: source.id }, body: { selected: false } });
  await maintainGoogleWatches(ctx);
  assert.equal(attempts(mark).length, 2, "un calendario desactivado se excluye del mantenimiento");
});

test("24. reintenta una lectura fallida después de instalar el canal sin sustituirlo de nuevo", async () => {
  const local = await signUp("lectura-tras-watch@example.test", "Lectura tras watch");
  const calendar = "lectura-tras-watch@google.example.test";
  const remote = account("sub-lectura-tras-watch", calendar, [{ id: calendar, summary: "Lectura tras watch", primary: true, accessRole: "owner" }]);
  await connect(local, remote.sub);
  const source = await sourceNamed(local, "Lectura tras watch");
  const path = "/calendar/v3/calendars/" + encodeURIComponent(calendar) + "/events";
  const mark = fake.log.length;
  const now = ctx.now().getTime();
  await ctx.db.query("UPDATE calendar_sources SET watch_expiry=$2 WHERE id=$1", [source.id, new Date(now - 60_000).toISOString()]);
  putEvent(remote, calendar, "ev-lectura-pendiente", allDay("Pendiente tras renovar", 2));
  fake.failPull.add(calendar);
  await maintainGoogleWatches(ctx);
  fake.failPull.delete(calendar);
  assert.ok((await sourceNamed(local, "Lectura tras watch")).lastError);
  assert.ok(!(await agenda(local)).some(item => item.title === "Pendiente tras renovar"));
  await maintainGoogleWatches(ctx);
  assert.equal(requestsSince(mark).filter(entry => entry.path === path && entry.method === "GET").length, 1);

  const retryReady = new Date(now - 16 * 60_000).toISOString();
  await ctx.db.query("UPDATE calendar_sources SET updated_at=$2 WHERE id=$1", [source.id, retryReady]);
  await ctx.db.query("UPDATE sync_logs SET created_at=$2 WHERE source_id=$1 AND direction='watch' AND status='error'", [source.id, retryReady]);
  await maintainGoogleWatches(ctx);
  assert.equal(requestsSince(mark).filter(entry => entry.path === path + "/watch").length, 1);
  assert.equal((await sourceNamed(local, "Lectura tras watch")).lastError, null);
  assert.ok((await agenda(local)).some(item => item.title === "Pendiente tras renovar"));
});
