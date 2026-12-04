// Integración de la Fase 1 contra PostgreSQL real (PGlite en memoria) y MemoryCacheStore.
// Las peticiones pasan por dispatch, el mismo camino que usan las rutas /api.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { diffCalendarItemPatch, moveToDay, wallTimeInstant } from "../calendar-model.ts";
import { demoAgenda } from "../storage.ts";
import * as api from "./api.ts";
import { SESSION_COOKIE, SESSION_USER_HEADER, agendaCacheKey } from "./auth.ts";
import type { AppContext } from "./context.ts";
import { hashToken } from "./crypto.ts";
import { createPgliteExecutor } from "./db.ts";
import { INITIAL_FLAGS, ensureSchema } from "./migrations.ts";
import { MemoryCacheStore } from "./redis.ts";
import type { CacheStore } from "./redis.ts";

const OWNER = "propietaria@example.test";
const OWNER_SECRET = "codigo-de-activacion-0123456789";
const PASSWORD = "clave-segura-123";
const ORIGIN = "http://timetuck.test";
let ctx: AppContext;
// Todas las claves que la aplicación escribe en la caché, para comprobar que ninguna es de sesión.
const writtenKeys = new Set<string>();
type Reply = { status: number; body: Record<string, any>; cookie: string; setCookie: string }; // eslint-disable-line @typescript-eslint/no-explicit-any

async function call(handler: api.Handler, options: { method?: string; body?: unknown; cookie?: string; params?: api.Params; headers?: Record<string, string>; context?: AppContext } = {}): Promise<Reply> {
  const method = options.method ?? (options.body === undefined ? "GET" : "POST");
  const headers: Record<string, string> = { ...options.headers };
  if (options.cookie) headers.cookie = options.cookie;
  if (method !== "GET" && !("origin" in headers)) headers.origin = ORIGIN;
  const request = new Request(ORIGIN + "/api/test", { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
  const response = await api.dispatch(options.context ?? ctx, handler, request, options.params);
  const setCookie = response.headers.get("set-cookie") ?? "";
  return { status: response.status, body: await response.json(), cookie: setCookie.split(";")[0], setCookie };
}
async function signUp(email: string, displayName = "Persona de prueba", extra: Record<string, unknown> = {}) {
  const reply = await call(api.register, { body: { email, password: PASSWORD, displayName, ...extra } });
  assert.equal(reply.status, 201, JSON.stringify(reply.body));
  return { cookie: reply.cookie, id: reply.body.user.id as string, reply };
}
// Cambia variables de entorno solo mientras dura la operación.
async function withEnv<T>(values: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  const apply = (entries: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(entries)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  };
  apply(values);
  try { return await run(); } finally { apply(previous); }
}
const roleInDb = async (id: string) => (await ctx.db.query<{ role: string; ai_quota_tier: string }>(`SELECT role, ai_quota_tier FROM users WHERE id = $1`, [id]))[0];
const asUser = (id: string) => ({ [SESSION_USER_HEADER]: id });
const event = (title: string, extra: Record<string, unknown> = {}) => ({
  title, kind: "event", status: "open", certainty: "confirmed",
  schedule: { precision: "day", start: "2026-03-28", timeZone: "Europe/Madrid", endExclusive: false }, ...extra,
});
const slugId = (categories: { id: string; slug: string }[], slug: string) => categories.find(c => c.slug === slug)!.id;

let owner: Awaited<ReturnType<typeof signUp>>, ana: Awaited<ReturnType<typeof signUp>>, bea: Awaited<ReturnType<typeof signUp>>;

before(async () => {
  process.env.TIMETUCK_OWNER_EMAIL = "  Propietaria@Example.TEST ";
  process.env.TIMETUCK_OWNER_SECRET = OWNER_SECRET;
  const memory = new MemoryCacheStore();
  const cache: CacheStore = {
    mode: memory.mode, get: key => memory.get(key), del: key => memory.del(key), delByPrefix: prefix => memory.delByPrefix(prefix), ping: () => memory.ping(),
    set: (key, value, ttl) => { writtenKeys.add(key); return memory.set(key, value, ttl); },
    incrWithTtl: (key, ttl) => { writtenKeys.add(key); return memory.incrWithTtl(key, ttl); },
    acquireLock: (key, ttl) => memory.acquireLock(key, ttl), releaseLock: (key, token) => memory.releaseLock(key, token),
  };
  ctx = { db: await createPgliteExecutor(), cache, now: () => new Date() };
});
after(async () => { await ctx.db.close?.(); });

test("1. ensureSchema es idempotente y conserva los cambios de flags", async () => {
  await Promise.all([ensureSchema(ctx.db), ensureSchema(ctx.db)]);
  await ctx.db.query(`UPDATE feature_flags SET enabled_global = TRUE WHERE key = 'gemini_live_voice'`);
  await ensureSchema(ctx.db);
  assert.deepEqual(await ctx.db.query(`SELECT id FROM schema_migrations ORDER BY id`), [
    { id: "001_phase1_foundation" }, { id: "002_phase2a_google_calendar" }, { id: "003_planning_tracking" }]);
  const flags = await ctx.db.query<{ key: string; enabled_global: boolean; enabled_for_developers: boolean }>(
    `SELECT key, enabled_global, enabled_for_developers FROM feature_flags ORDER BY key`);
  assert.deepEqual(flags.map(f => f.key), INITIAL_FLAGS.map(f => f.key).sort());
  assert.deepEqual(flags.map(f => [f.key, f.enabled_global, f.enabled_for_developers]), [
    ["assistant_auto_apply_internal", false, false], ["gemini_live_voice", true, true], ["google_watch_webhooks", true, true],
    ["notion_connector_beta", false, true], ["voice_cloned_tts", false, true]]);
  await ctx.db.query(`UPDATE feature_flags SET enabled_global = FALSE WHERE key = 'gemini_live_voice'`);
  const tables = await ctx.db.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`);
  assert.deepEqual(tables.map(t => t.table_name), ["agenda_items", "calendar_connections", "calendar_sources", "category_rules",
    "command_receipts", "feature_flags", "life_categories", "measurements", "planning_preferences", "publication_intents",
    "publication_links", "quota_usage_daily", "reservations", "schema_migrations", "sync_logs", "time_segments", "user_sessions", "users"]);
  assert.deepEqual(await api.systemHealth(ctx), { db: { ok: true, mode: "pglite" }, cache: { ok: true, mode: "memory" } });
});

test("2. registro: propietaria developer, usuario normal limpio, tres categorías base y sesión segura", async () => {
  // El correo del propietario no basta: sin el código de activación exacto no se crea la cuenta.
  const attempt = (extra: Record<string, unknown>) => call(api.register, {
    body: { email: " Propietaria@Example.test ", password: PASSWORD, displayName: "Impostora", ...extra }, headers: { "x-forwarded-for": "203.0.113.50" } });
  const refused = async (reply: Reply, why: string) => {
    assert.deepEqual([reply.status, reply.body.code, reply.body.error, reply.setCookie],
      [403, "owner_secret_required", "Esta dirección requiere el código de activación del propietario.", ""], why);
  };
  await refused(await attempt({}), "sin código");
  for (const ownerSecret of ["", "   ", "codigo-incorrecto-0123456789", OWNER_SECRET.slice(0, -1), OWNER_SECRET + "x", OWNER_SECRET.toUpperCase(), 12345, null, [OWNER_SECRET]]) {
    await refused(await attempt({ ownerSecret }), "código " + JSON.stringify(ownerSecret));
  }
  // Sin TIMETUCK_OWNER_SECRET, o con uno débil, nadie puede activar la cuenta: ni siquiera repitiendo el valor configurado.
  await withEnv({ TIMETUCK_OWNER_SECRET: undefined }, async () => {
    await refused(await attempt({ ownerSecret: OWNER_SECRET }), "variable ausente");
    await refused(await attempt({ ownerSecret: "" }), "variable ausente y código vacío");
  });
  for (const weak of ["", "corto", " ".repeat(16), "a".repeat(32)]) {
    await withEnv({ TIMETUCK_OWNER_SECRET: weak }, async () => refused(await attempt({ ownerSecret: weak }), "variable débil " + JSON.stringify(weak)));
  }
  assert.equal((await ctx.db.query(`SELECT 1 FROM users`)).length, 0);
  assert.equal((await ctx.db.query(`SELECT 1 FROM user_sessions`)).length, 0);
  owner = await signUp(" Propietaria@Example.test ", "Propietaria", { ownerSecret: "  " + OWNER_SECRET + " " });
  assert.equal(owner.reply.body.user.role, "developer");
  assert.equal(owner.reply.body.user.aiQuotaTier, "developer");
  assert.equal(owner.reply.body.user.email, OWNER);
  ana = await signUp("ana@example.test", "Ana");
  // Para cualquier otro correo el código se ignora: no concede nada.
  bea = await signUp("bea@example.test", "Persona de prueba", { ownerSecret: OWNER_SECRET });
  for (const account of [ana, bea]) {
    assert.deepEqual([account.reply.body.user.role, account.reply.body.user.aiQuotaTier, account.reply.body.user.dailyAiLimit, account.reply.body.user.dailyVoiceLimit],
      ["user", "demo", 10, 5]);
    assert.deepEqual((await call(api.agendaList, { cookie: account.cookie })).body.items, []);
    assert.deepEqual((await call(api.ruleList, { cookie: account.cookie })).body.rules, []);
  }
  for (const account of [owner, ana, bea]) {
    const categories = (await call(api.categoryList, { cookie: account.cookie })).body.categories;
    assert.deepEqual(categories.map((c: any) => [c.slug, c.label, c.colorToken, c.icon, c.isDefault, c.sortOrder]), [ // eslint-disable-line @typescript-eslint/no-explicit-any
      ["profesional", "Profesional", "sky", "briefcase", true, 0], ["personal", "Personal", "violet", "user", true, 1],
      ["tiempo_libre", "Tiempo libre", "mint", "sparkles", true, 2]]);
  }
  // La cookie es HttpOnly y Lax. Secure solo cuando la petición llegó por HTTPS.
  assert.match(ana.reply.setCookie, new RegExp("^" + SESSION_COOKIE + "=[\\w-]{43}; Path=/; HttpOnly; SameSite=Lax; Max-Age=\\d+$"));
  const https = await call(api.login, { body: { email: "ANA@example.test", password: PASSWORD }, headers: { "x-forwarded-proto": "https", origin: ORIGIN } });
  assert.equal(https.status, 200);
  assert.match(https.setCookie, /; Secure$/);
  // Ni el hash de la contraseña ni el token en claro salen de la base de datos.
  assert.ok(!JSON.stringify(ana.reply.body).includes("scrypt") && !("passwordHash" in ana.reply.body.user));
  const token = ana.cookie.split("=")[1];
  const sessions = await ctx.db.query<{ token_hash: string }>(`SELECT token_hash FROM user_sessions WHERE user_id = $1`, [ana.id]);
  assert.ok(sessions.some(s => s.token_hash === hashToken(token)) && sessions.every(s => s.token_hash !== token));
  const stored = await ctx.db.query<{ password_hash: string }>(`SELECT password_hash FROM users WHERE id = $1`, [ana.id]);
  assert.match(stored[0].password_hash, /^scrypt\$/);
  assert.equal((await call(api.me, { cookie: ana.cookie })).body.user.displayName, "Ana");
  assert.deepEqual((await call(api.me)).body, { backendConfigured: true, user: null });
  // Validaciones y duplicados.
  assert.equal((await call(api.register, { body: { email: "ana@example.test", password: PASSWORD } })).status, 409);
  assert.equal((await call(api.register, { body: { email: "sin-arroba", password: PASSWORD } })).status, 400);
  assert.equal((await call(api.register, { body: { email: "corta@example.test", password: "1234567" } })).status, 400);
  assert.equal((await call(api.login, { body: { email: "ana@example.test", password: "incorrecta-123" } })).status, 401);
  assert.equal((await call(api.login, { body: { email: "nadie@example.test", password: PASSWORD } })).status, 401);
  assert.equal((await ctx.db.query(`SELECT 1 FROM users`)).length, 3);
});

test("2b. una cuenta registrada sin código nunca asciende aunque su correo pase a ser el del propietario", async () => {
  const early = await signUp("temprana@example.test");
  assert.equal(early.reply.body.user.role, "user");
  await withEnv({ TIMETUCK_OWNER_EMAIL: "Temprana@example.test" }, async () => {
    // Ni al iniciar sesión, ni con la sesión que ya tenía, ni volviendo a registrarse con el código.
    const login = await call(api.login, { body: { email: "temprana@example.test", password: PASSWORD } });
    assert.deepEqual([login.status, login.body.user.role, login.body.user.aiQuotaTier], [200, "user", "demo"]);
    for (const cookie of [login.cookie, early.cookie]) {
      assert.equal((await call(api.me, { cookie })).body.user.role, "user");
      assert.equal((await call(api.devOverview, { cookie })).status, 403);
      assert.equal((await call(api.devUserUpdate, { cookie, method: "PATCH", params: { id: early.id }, body: { role: "developer" } })).status, 403);
    }
    const again = await call(api.register, { body: { email: "temprana@example.test", password: PASSWORD } });
    assert.deepEqual([again.status, again.body.code], [403, "owner_secret_required"]);
    const taken = await call(api.register, { body: { email: "temprana@example.test", password: PASSWORD, ownerSecret: OWNER_SECRET } });
    assert.deepEqual([taken.status, taken.body.code], [409, "email_taken"]);
    assert.deepEqual(await roleInDb(early.id), { role: "user", ai_quota_tier: "demo" });
  });
  assert.deepEqual(await roleInDb(owner.id), { role: "developer", ai_quota_tier: "developer" });
});

test("2c. el rol developer es exclusivo de la propietaria: el panel no asciende a nadie", async () => {
  const patch = (id: string, body: unknown, cookie = owner.cookie) => call(api.devUserUpdate, { cookie, method: "PATCH", params: { id }, body });
  const promoted = await patch(ana.id, { role: "developer" });
  assert.deepEqual([promoted.status, promoted.body.code], [403, "owner_exclusive"]);
  // El rechazo es atómico: los demás cambios de la misma petición tampoco se aplican.
  const mixed = await patch(ana.id, { role: "developer", dailyAiLimit: 3, aiQuotaTier: "unlimited" });
  assert.deepEqual([mixed.status, mixed.body.code], [403, "owner_exclusive"]);
  const anaRow = await ctx.db.query(`SELECT role, ai_quota_tier, daily_ai_limit FROM users WHERE id = $1`, [ana.id]);
  assert.deepEqual(anaRow, [{ role: "user", ai_quota_tier: "demo", daily_ai_limit: 10 }]);
  assert.equal((await call(api.devOverview, { cookie: ana.cookie })).status, 403);
  assert.equal((await patch(ana.id, { role: "admin" })).status, 400);
  assert.equal((await patch("no-existe", { role: "developer" })).status, 404);
  // Para la propietaria pedir su propio rol no cambia nada, y degradarse sigue prohibido.
  const same = await patch(owner.id, { role: "developer" });
  assert.deepEqual([same.status, same.body.user.role, same.body.user.aiQuotaTier], [200, "developer", "developer"]);
  assert.deepEqual([(await patch(owner.id, { role: "user" })).body.code, (await patch(owner.id, { isActive: false })).body.code], ["self_protect", "self_protect"]);
  // El panel sigue gestionando lo suyo: estado, cuotas y voz. Degradar a "user" a quien ya lo es no hace daño.
  const managed = await patch(ana.id, { role: "user", voiceProviderPref: "cloned" });
  assert.deepEqual([managed.status, managed.body.user.role, managed.body.user.voiceProviderPref], [200, "user", "cloned"]);
  assert.equal((await patch(ana.id, { voiceProviderPref: "gemini" })).status, 200);
  // Un rol developer que aparezca en la base de datos sin ser la propietaria se degrada en la siguiente petición.
  const intruder = await signUp("intrusa@example.test");
  await ctx.db.query(`UPDATE users SET role = 'developer', ai_quota_tier = 'developer', daily_ai_limit = 500, daily_voice_limit = 250 WHERE id = $1`, [intruder.id]);
  assert.equal((await call(api.devOverview, { cookie: intruder.cookie })).status, 403);
  assert.deepEqual(await roleInDb(intruder.id), { role: "user", ai_quota_tier: "standard" });
  const seen = (await call(api.me, { cookie: intruder.cookie })).body.user;
  assert.deepEqual([seen.role, seen.aiQuotaTier, seen.dailyAiLimit, seen.dailyVoiceLimit], ["user", "standard", 40, 20]);
});

test("2d. cambiar TIMETUCK_OWNER_EMAIL degrada a la antigua propietaria y no la vuelve a ascender", async () => {
  const email = "segunda@example.test";
  // Mientras la variable apunta a su correo, se registra con el código y es developer.
  const second = await withEnv({ TIMETUCK_OWNER_EMAIL: email }, async () => {
    const account = await signUp(email, "Segunda", { ownerSecret: OWNER_SECRET });
    assert.deepEqual([account.reply.body.user.role, account.reply.body.user.aiQuotaTier], ["developer", "developer"]);
    assert.equal((await call(api.devOverview, { cookie: account.cookie })).status, 200);
    return account;
  });
  // La variable vuelve a apuntar a otra dirección: en PostgreSQL sigue siendo developer hasta su siguiente petición.
  assert.deepEqual(await roleInDb(second.id), { role: "developer", ai_quota_tier: "developer" });
  const blocked = await call(api.devOverview, { cookie: second.cookie });
  assert.deepEqual([blocked.status, blocked.body.code], [403, "forbidden"]);
  assert.deepEqual(await roleInDb(second.id), { role: "user", ai_quota_tier: "standard" });
  const seen = (await call(api.me, { cookie: second.cookie })).body.user;
  assert.deepEqual([seen.role, seen.aiQuotaTier, seen.dailyAiLimit, seen.dailyVoiceLimit], ["user", "standard", 40, 20]);
  for (const handler of [api.devFlagUpdate, api.devUserUpdate]) {
    assert.equal((await call(handler, { cookie: second.cookie, method: "PATCH", params: { id: ana.id, key: "voice_cloned_tts" }, body: { enabledGlobal: true, isActive: false } })).status, 403);
  }
  assert.equal((await call(api.devQuotaCheck, { cookie: second.cookie, body: { userId: ana.id, kind: "ai" } })).status, 403);
  // También se degrada por la vía del inicio de sesión, sin pasar antes por authenticate.
  await ctx.db.query(`UPDATE users SET role = 'developer', ai_quota_tier = 'developer' WHERE id = $1`, [second.id]);
  const login = await call(api.login, { body: { email, password: PASSWORD } });
  assert.deepEqual([login.status, login.body.user.role, login.body.user.aiQuotaTier], [200, "user", "standard"]);
  assert.deepEqual(await roleInDb(second.id), { role: "user", ai_quota_tier: "standard" });
  // Si la variable vuelve a su correo, la degradación no se deshace sola.
  await withEnv({ TIMETUCK_OWNER_EMAIL: email }, async () => {
    const back = await call(api.login, { body: { email, password: PASSWORD } });
    assert.deepEqual([back.body.user.role, (await call(api.devOverview, { cookie: back.cookie })).status], ["user", 403]);
  });
  // La propietaria real no se ha visto afectada en ningún momento.
  assert.equal((await call(api.devOverview, { cookie: owner.cookie })).status, 200);
  assert.deepEqual(await roleInDb(owner.id), { role: "developer", ai_quota_tier: "developer" });
});

test("3. aislamiento estricto: una cuenta no lee, edita ni borra datos de otra", async () => {
  const anaCategories = (await call(api.categoryList, { cookie: ana.cookie })).body.categories;
  const item = (await call(api.agendaCreate, { cookie: ana.cookie, body: event("Cita privada de Ana") })).body.item;
  const category = (await call(api.categoryCreate, { cookie: ana.cookie, body: { label: "Estudios", colorToken: "peach", icon: "book" } })).body.category;
  const rule = (await call(api.ruleCreate, { cookie: ana.cookie, body: { categoryId: category.id, matchField: "title", matchType: "contains", pattern: "examen" } })).body.rule;
  assert.ok(item.id && category.id && rule.id);
  // Bea no ve nada de Ana.
  assert.deepEqual((await call(api.agendaList, { cookie: bea.cookie })).body.items, []);
  assert.equal((await call(api.categoryList, { cookie: bea.cookie })).body.categories.length, 3);
  assert.deepEqual((await call(api.ruleList, { cookie: bea.cookie })).body.rules, []);
  // Tampoco puede editar ni borrar por id directo.
  const attempts: [api.Handler, string, Record<string, string>, unknown][] = [
    [api.agendaUpdate, "PATCH", { id: item.id }, { title: "Secuestrado" }], [api.agendaDelete, "DELETE", { id: item.id }, undefined],
    [api.categoryUpdate, "PATCH", { id: category.id }, { label: "Secuestrada" }], [api.categoryDelete, "DELETE", { id: category.id }, undefined],
    [api.ruleUpdate, "PATCH", { id: rule.id }, { enabled: false }], [api.ruleDelete, "DELETE", { id: rule.id }, undefined],
  ];
  for (const [handler, method, params, body] of attempts) {
    assert.equal((await call(handler, { cookie: bea.cookie, method, params, body })).status, 404, method + " " + JSON.stringify(params));
  }
  // Ni referenciar categorías ajenas desde sus propios elementos o reglas.
  assert.equal((await call(api.agendaCreate, { cookie: bea.cookie, body: event("Intrusa", { categoryId: category.id }) })).status, 404);
  assert.equal((await call(api.ruleCreate, { cookie: bea.cookie, body: { categoryId: anaCategories[0].id, matchField: "title", matchType: "contains", pattern: "x" } })).status, 404);
  const beaItem = (await call(api.agendaCreate, { cookie: bea.cookie, body: event("De Bea") })).body.item;
  assert.equal((await call(api.agendaUpdate, { cookie: bea.cookie, method: "PATCH", params: { id: beaItem.id }, body: { categoryId: category.id } })).status, 404);
  // Los datos de Ana siguen intactos y las rutas exigen sesión.
  assert.deepEqual((await call(api.agendaList, { cookie: ana.cookie })).body.items.map((i: any) => i.title), ["Cita privada de Ana"]); // eslint-disable-line @typescript-eslint/no-explicit-any
  assert.equal((await call(api.categoryList, { cookie: ana.cookie })).body.categories.find((c: any) => c.id === category.id).label, "Estudios"); // eslint-disable-line @typescript-eslint/no-explicit-any
  assert.equal((await call(api.ruleList, { cookie: ana.cookie })).body.rules[0].enabled, true);
  for (const handler of [api.agendaList, api.categoryList, api.ruleList, api.devOverview]) assert.equal((await call(handler)).status, 401);
  assert.equal((await call(api.agendaList, { cookie: SESSION_COOKIE + "=" + "x".repeat(43) })).status, 401);
  // La demo usa ids fijos: el servidor genera los suyos y dos cuentas no chocan.
  const demo = demoAgenda("2026-03-28");
  const first = await call(api.agendaReplace, { cookie: ana.cookie, body: { items: demo } });
  const second = await call(api.agendaReplace, { cookie: bea.cookie, body: { items: demo } });
  assert.deepEqual([first.status, second.status, first.body.items.length, second.body.items.length], [200, 200, demo.length, demo.length]);
  const ids = new Set([...first.body.items, ...second.body.items].map((i: any) => i.id)); // eslint-disable-line @typescript-eslint/no-explicit-any
  assert.equal(ids.size, demo.length * 2);
  assert.ok(demo.every(d => !ids.has(d.id)));
  assert.equal((await call(api.agendaReplace, { cookie: bea.cookie, body: { items: [] } })).body.items.length, 0);
  assert.equal((await call(api.agendaList, { cookie: ana.cookie })).body.items.length, demo.length);
  // Peticiones mutadoras desde otro origen se rechazan antes de tocar datos.
  const foreign = await call(api.agendaReplace, { cookie: ana.cookie, body: { items: [] }, headers: { origin: "https://atacante.example" } });
  assert.deepEqual([foreign.status, foreign.body.code], [403, "bad_origin"]);
  assert.equal((await call(api.agendaList, { cookie: ana.cookie })).body.items.length, demo.length);
});

test("3b. lectura individual por id: devuelve lo propio y responde 404 a lo ajeno o inexistente", async () => {
  const category = (await call(api.categoryCreate, { cookie: ana.cookie, body: { label: "Idiomas", colorToken: "lime", icon: "music" } })).body.category;
  const rule = (await call(api.ruleCreate, { cookie: ana.cookie, body: { categoryId: category.id, matchField: "title", matchType: "prefix", pattern: "clase de", priority: 250 } })).body.rule;
  const item = (await call(api.agendaCreate, { cookie: ana.cookie, body: event("Clase de alemán") })).body.item;
  assert.deepEqual([item.categoryId, item.categoryLocked], [category.id, false]);
  const read = (handler: api.Handler, id: string, cookie?: string) => call(handler, { cookie, params: { id } });
  // La dueña lee cada recurso completo y coincide con lo que devuelven la creación y el listado.
  const [gotItem, gotCategory, gotRule] = [await read(api.agendaGet, item.id, ana.cookie), await read(api.categoryGet, category.id, ana.cookie), await read(api.ruleGet, rule.id, ana.cookie)];
  assert.deepEqual([gotItem.status, gotCategory.status, gotRule.status], [200, 200, 200]);
  assert.deepEqual(gotItem.body, { item });
  assert.deepEqual(gotCategory.body, { category });
  assert.deepEqual(gotRule.body, { rule });
  assert.deepEqual(gotItem.body.item, (await call(api.agendaList, { cookie: ana.cookie })).body.items.find((i: any) => i.id === item.id)); // eslint-disable-line @typescript-eslint/no-explicit-any
  assert.deepEqual([gotCategory.body.category.label, gotRule.body.rule.priority, gotRule.body.rule.pattern], ["Idiomas", 250, "clase de"]);
  // Otra cuenta, sin sesión o con un id inventado: nunca se filtra si el recurso existe.
  const resources: [api.Handler, string][] = [[api.agendaGet, item.id], [api.categoryGet, category.id], [api.ruleGet, rule.id]];
  for (const [handler, id] of resources) {
    const foreign = await read(handler, id, bea.cookie);
    const missing = await read(handler, "no-existe", ana.cookie);
    assert.deepEqual([foreign.status, foreign.body.code], [404, "not_found"], id);
    assert.deepEqual(foreign.body, missing.body, "ajeno e inexistente deben ser indistinguibles");
    assert.equal(missing.status, 404);
    assert.equal((await read(handler, id)).status, 401);
    assert.equal((await call(handler, { cookie: ana.cookie, params: {} })).status, 404);
    assert.ok(!JSON.stringify(foreign.body).includes("Clase") && !JSON.stringify(foreign.body).includes("Idiomas"));
  }
  // La lectura individual no pasa por la caché de agenda: refleja un cambio hecho por otra vía al momento.
  await ctx.db.query(`UPDATE agenda_items SET title = 'Clase de alemán B2' WHERE id = $1`, [item.id]);
  assert.equal((await read(api.agendaGet, item.id, ana.cookie)).body.item.title, "Clase de alemán B2");
  assert.equal((await read(api.agendaGet, item.id, bea.cookie)).status, 404);
  // El cambio por SQL directo no invalidó la caché de agenda: se limpia para no arrastrarlo a las pruebas siguientes.
  await ctx.cache.del(agendaCacheKey(ana.id));
});

test("4. desactivar una cuenta revoca al instante sus sesiones, sin caché de sesión", async () => {
  // Solo developer entra al panel y nadie se desactiva o degrada a sí mismo.
  assert.equal((await call(api.devOverview, { cookie: ana.cookie })).status, 403);
  assert.equal((await call(api.devUserUpdate, { cookie: ana.cookie, method: "PATCH", params: { id: bea.id }, body: { isActive: false } })).status, 403);
  for (const body of [{ isActive: false }, { role: "user" }]) {
    assert.equal((await call(api.devUserUpdate, { cookie: owner.cookie, method: "PATCH", params: { id: owner.id }, body })).status, 400);
  }
  const second = await call(api.login, { body: { email: "bea@example.test", password: PASSWORD } });
  await call(api.agendaCreate, { cookie: bea.cookie, body: event("Pendiente de Bea") });
  for (const cookie of [bea.cookie, second.cookie]) assert.equal((await call(api.agendaList, { cookie })).status, 200);
  // La agenda sí se guarda en caché. Las sesiones, nunca: ninguna clave escrita hasta ahora es de sesión.
  assert.ok(await ctx.cache.get(agendaCacheKey(bea.id)));
  assert.ok([...writtenKeys].some(key => key.startsWith("timetuck:agenda:")) && [...writtenKeys].some(key => key.startsWith("timetuck:rate:")));
  assert.deepEqual([...writtenKeys].filter(key => key.includes("session")), []);

  const off = await call(api.devUserUpdate, { cookie: owner.cookie, method: "PATCH", params: { id: bea.id }, body: { isActive: false } });
  assert.deepEqual([off.status, off.body.user.isActive], [200, false]);
  assert.ok(!("passwordHash" in off.body.user) && !JSON.stringify(off.body).includes("scrypt"));
  assert.equal(await ctx.cache.get(agendaCacheKey(bea.id)), null);
  assert.equal((await ctx.db.query(`SELECT 1 FROM user_sessions WHERE user_id = $1`, [bea.id])).length, 0);
  for (const cookie of [bea.cookie, second.cookie]) {
    assert.equal((await call(api.agendaList, { cookie })).status, 401);
    assert.equal((await call(api.agendaCreate, { cookie, body: event("No debería") })).status, 401);
    assert.equal((await call(api.me, { cookie })).body.user, null);
  }
  const blocked = await call(api.login, { body: { email: "bea@example.test", password: PASSWORD } });
  assert.deepEqual([blocked.status, blocked.body.code, blocked.setCookie], [403, "inactive", ""]);
  // Al reactivarla debe iniciar sesión de nuevo. Las cookies antiguas no reviven.
  assert.equal((await call(api.devUserUpdate, { cookie: owner.cookie, method: "PATCH", params: { id: bea.id }, body: { isActive: true } })).status, 200);
  assert.equal((await call(api.agendaList, { cookie: bea.cookie })).status, 401);
  bea.cookie = (await call(api.login, { body: { email: "bea@example.test", password: PASSWORD } })).cookie;
  assert.deepEqual((await call(api.agendaList, { cookie: bea.cookie })).body.items.map((i: any) => i.title), ["Pendiente de Bea"]); // eslint-disable-line @typescript-eslint/no-explicit-any
  // Cerrar sesión invalida la cookie en la base de datos.
  assert.equal((await call(api.logout, { cookie: second.cookie, method: "POST" })).status, 200);
  const logout = await call(api.logout, { cookie: bea.cookie, method: "POST" });
  assert.match(logout.setCookie, /Max-Age=0/);
  assert.equal((await call(api.agendaList, { cookie: bea.cookie })).status, 401);
  bea.cookie = (await call(api.login, { body: { email: "bea@example.test", password: PASSWORD } })).cookie;
  // El panel lista usuarios sin datos sensibles.
  const overview = await call(api.devOverview, { cookie: owner.cookie });
  assert.equal(overview.status, 200);
  assert.ok(overview.body.users.length >= 3 && overview.body.flags.length === 5 && overview.body.counters.users >= 3);
  assert.ok(!/password|scrypt|token_hash/i.test(JSON.stringify(overview.body)));
  const flag = await call(api.devFlagUpdate, { cookie: owner.cookie, method: "PATCH", params: { key: "voice_cloned_tts" }, body: { enabledGlobal: true } });
  assert.deepEqual([flag.status, flag.body.flag.enabledGlobal, flag.body.flag.enabledForDevelopers], [200, true, true]);
  assert.equal((await call(api.devFlagUpdate, { cookie: owner.cookie, method: "PATCH", params: { key: "inexistente" }, body: { enabledGlobal: true } })).status, 404);
  assert.equal((await call(api.devFlagUpdate, { cookie: ana.cookie, method: "PATCH", params: { key: "voice_cloned_tts" }, body: { enabledGlobal: false } })).status, 403);
  assert.deepEqual([...writtenKeys].filter(key => key.includes("session")), []);
});

test("4b. cada petición se valida contra PostgreSQL: revocar surte efecto al instante, sin invalidar ninguna caché", async () => {
  const carla = await signUp("carla@example.test", "Carla");
  const tokenHash = hashToken(carla.cookie.split("=")[1]);
  const alive = async (cookie = carla.cookie) => [(await call(api.agendaList, { cookie })).status, (await call(api.me, { cookie })).body.user?.id ?? null];
  // Varias peticiones seguidas calentarían cualquier caché de sesión que existiera.
  for (let i = 0; i < 3; i++) assert.deepEqual(await alive(), [200, carla.id]);
  // Otra réplica (aquí, SQL directo) desactiva la cuenta: nadie avisa a este proceso y aun así la siguiente petición falla.
  await ctx.db.query(`UPDATE users SET is_active = FALSE WHERE id = $1`, [carla.id]);
  assert.deepEqual(await alive(), [401, null]);
  assert.equal((await call(api.agendaCreate, { cookie: carla.cookie, body: event("No debería") })).status, 401);
  await ctx.db.query(`UPDATE users SET is_active = TRUE WHERE id = $1`, [carla.id]);
  assert.deepEqual(await alive(), [200, carla.id]);
  // La sesión caduca: deja de valer en el mismo instante, sin esperar a ningún TTL.
  await ctx.db.query(`UPDATE user_sessions SET expires_at = $2 WHERE token_hash = $1`, [tokenHash, new Date(Date.now() - 1000).toISOString()]);
  assert.deepEqual(await alive(), [401, null]);
  await ctx.db.query(`UPDATE user_sessions SET expires_at = $2 WHERE token_hash = $1`, [tokenHash, new Date(Date.now() + 3_600_000).toISOString()]);
  assert.deepEqual(await alive(), [200, carla.id]);
  // Un cambio de límites hecho por otra vía se ve en la petición siguiente.
  await ctx.db.query(`UPDATE users SET daily_ai_limit = 7 WHERE id = $1`, [carla.id]);
  assert.equal((await call(api.me, { cookie: carla.cookie })).body.user.dailyAiLimit, 7);
  // Una caché manipulada o desfasada que afirme que la sesión vive no la resucita, y una caché rota no la tumba.
  const forged = JSON.stringify({ user: { id: carla.id, email: "carla@example.test", role: "developer", isActive: true }, expiresAt: "2999-01-01T00:00:00.000Z" });
  const lying: AppContext = { ...ctx, cache: { ...ctx.cache, get: async () => forged } };
  const broken: AppContext = { ...ctx, cache: { ...ctx.cache, get: async () => null, set: async () => undefined, del: async () => undefined } };
  assert.equal((await call(api.me, { cookie: carla.cookie, context: lying })).body.user.role, "user");
  assert.equal((await call(api.devOverview, { cookie: carla.cookie, context: lying })).status, 403);
  assert.equal((await call(api.agendaList, { cookie: carla.cookie, context: broken })).status, 200);
  // La sesión se revoca borrando su fila: efecto inmediato con cualquiera de las cachés.
  await ctx.db.query(`DELETE FROM user_sessions WHERE token_hash = $1`, [tokenHash]);
  for (const context of [ctx, lying, broken]) {
    assert.equal((await call(api.me, { cookie: carla.cookie, context })).body.user, null);
    assert.equal((await call(api.categoryList, { cookie: carla.cookie, context })).status, 401);
  }
  // last_seen_at es informativo y no se reescribe en cada petición: solo cuando lleva más de cinco minutos sin moverse.
  const fresh = await call(api.login, { body: { email: "carla@example.test", password: PASSWORD } });
  const freshHash = hashToken(fresh.cookie.split("=")[1]);
  const lastSeen = async () => new Date((await ctx.db.query<{ last_seen_at: string }>(`SELECT last_seen_at FROM user_sessions WHERE token_hash = $1`, [freshHash]))[0].last_seen_at).getTime();
  const created = await lastSeen();
  for (let i = 0; i < 2; i++) assert.deepEqual(await alive(fresh.cookie), [200, carla.id]);
  assert.equal(await lastSeen(), created);
  const stale = Date.now() - 10 * 60_000;
  await ctx.db.query(`UPDATE user_sessions SET last_seen_at = $2 WHERE token_hash = $1`, [freshHash, new Date(stale).toISOString()]);
  assert.deepEqual(await alive(fresh.cookie), [200, carla.id]);
  assert.ok(await lastSeen() > stale + 9 * 60_000);
  assert.deepEqual([...writtenKeys].filter(key => key.includes("session")), []);
});

test("4c. la cabecera X-TimeTuck-User corta las escrituras de una pestaña que opera para otra cuenta", async () => {
  const mismatch = async (reply: Reply, what: string) => assert.deepEqual([reply.status, reply.body.code, reply.body.error],
    [409, "session_mismatch", "La sesión activa cambió en otra pestaña. Recargando tu cuenta."], what);
  const anaItems = async () => (await call(api.agendaList, { cookie: ana.cookie })).body.items as { id: string; title: string }[];
  const before = await anaItems();
  const categoriesBefore = (await call(api.categoryList, { cookie: ana.cookie })).body.categories;
  const rulesBefore = (await call(api.ruleList, { cookie: ana.cookie })).body.rules;
  assert.ok(before.length > 0 && rulesBefore.length > 0);
  const target = before[0], category = categoriesBefore.find((c: any) => !c.isDefault), rule = rulesBefore[0]; // eslint-disable-line @typescript-eslint/no-explicit-any
  // La pestaña cree operar como Bea, pero la cookie del navegador ya es de Ana: ninguna escritura toca la cuenta de Ana.
  const stale = { cookie: ana.cookie, headers: asUser(bea.id) };
  const writes: [string, api.Handler, string, api.Params, unknown][] = [
    ["crear elemento", api.agendaCreate, "POST", {}, event("Escrito en la cuenta equivocada")],
    ["editar elemento", api.agendaUpdate, "PATCH", { id: target.id }, { title: "Pisado" }],
    ["borrar elemento", api.agendaDelete, "DELETE", { id: target.id }, undefined],
    ["vaciar agenda", api.agendaReplace, "POST", {}, { items: [] }],
    ["crear categoría", api.categoryCreate, "POST", {}, { label: "Colada", colorToken: "rose" }],
    ["editar categoría", api.categoryUpdate, "PATCH", { id: category.id }, { label: "Pisada" }],
    ["borrar categoría", api.categoryDelete, "DELETE", { id: category.id }, undefined],
    ["crear regla", api.ruleCreate, "POST", {}, { categoryId: category.id, matchField: "title", matchType: "contains", pattern: "colada" }],
    ["editar regla", api.ruleUpdate, "PATCH", { id: rule.id }, { enabled: false }],
    ["borrar regla", api.ruleDelete, "DELETE", { id: rule.id }, undefined],
    ["aplicar reglas", api.ruleApply, "POST", {}, undefined],
  ];
  for (const [what, handler, method, params, body] of writes) await mismatch(await call(handler, { ...stale, method, params, body }), what);
  await mismatch(await call(api.logout, { ...stale, method: "POST" }), "cerrar sesión");
  await mismatch(await call(api.devUserUpdate, { cookie: owner.cookie, headers: asUser(ana.id), method: "PATCH", params: { id: ana.id }, body: { dailyAiLimit: 1 } }), "panel dev");
  await mismatch(await call(api.devFlagUpdate, { cookie: owner.cookie, headers: asUser(ana.id), method: "PATCH", params: { key: "voice_cloned_tts" }, body: { enabledGlobal: false } }), "flags");
  // Nada cambió en ninguna de las dos cuentas y la sesión de Ana sigue viva.
  assert.deepEqual(await anaItems(), before);
  assert.deepEqual((await call(api.categoryList, { cookie: ana.cookie })).body.categories, categoriesBefore);
  assert.deepEqual((await call(api.ruleList, { cookie: ana.cookie })).body.rules, rulesBefore);
  assert.ok((await call(api.agendaList, { cookie: bea.cookie })).body.items.every((i: any) => i.title !== "Escrito en la cuenta equivocada")); // eslint-disable-line @typescript-eslint/no-explicit-any
  assert.equal((await ctx.db.query(`SELECT daily_ai_limit FROM users WHERE id = $1`, [ana.id]))[0].daily_ai_limit, 10);
  assert.equal((await call(api.me, { cookie: ana.cookie })).body.user.id, ana.id);
  // Con la cabecera correcta, sin distinguir mayúsculas en su nombre, o sin cabecera, todo funciona como antes.
  const ok = await call(api.agendaCreate, { cookie: ana.cookie, headers: { "X-TimeTuck-User": ana.id }, body: event("Escrito en la cuenta correcta") });
  assert.deepEqual([ok.status, ok.body.item.title], [201, "Escrito en la cuenta correcta"]);
  assert.equal((await call(api.agendaDelete, { cookie: ana.cookie, headers: asUser(" " + ana.id + " "), method: "DELETE", params: { id: ok.body.item.id } })).status, 200);
  assert.equal((await call(api.agendaUpdate, { cookie: ana.cookie, method: "PATCH", params: { id: target.id }, body: { title: target.title } })).status, 200);
  assert.deepEqual(await anaItems(), before);
  // La cabecera no autentica a nadie: sin cookie válida la respuesta sigue siendo 401.
  assert.equal((await call(api.agendaCreate, { headers: asUser(ana.id), body: event("Sin sesión") })).status, 401);
  assert.equal((await call(api.agendaCreate, { cookie: SESSION_COOKIE + "=" + "x".repeat(43), headers: asUser(ana.id), body: event("Sin sesión") })).status, 401);
  // Cerrar sesión con la cuenta correcta funciona y la cookie deja de valer.
  const extra = await call(api.login, { body: { email: "ana@example.test", password: PASSWORD } });
  assert.equal((await call(api.logout, { cookie: extra.cookie, headers: asUser(ana.id), method: "POST" })).status, 200);
  assert.equal((await call(api.me, { cookie: extra.cookie })).body.user, null);
});

test("5. las reglas clasifican los elementos nuevos y aplicar reglas respeta categoryLocked", async () => {
  const user = await signUp("reglas@example.test");
  const categories = (await call(api.categoryList, { cookie: user.cookie })).body.categories;
  const [work, personal, leisure] = ["profesional", "personal", "tiempo_libre"].map(slug => slugId(categories, slug));
  const before = (await call(api.agendaCreate, { cookie: user.cookie, body: event("Gym antes de la regla") })).body.item;
  assert.deepEqual([before.categoryId, before.categoryLocked], [null, false]);
  const gym = await call(api.ruleCreate, { cookie: user.cookie, body: { categoryId: leisure, matchField: "title", matchType: "contains", pattern: "gym" } });
  assert.deepEqual([gym.status, gym.body.rule.priority, gym.body.rule.enabled], [201, 100, true]);
  // Alta automática: coincide sin distinguir tildes ni mayúsculas y no bloquea.
  const auto = (await call(api.agendaCreate, { cookie: user.cookie, body: event("Sesión de GÝM") })).body.item;
  assert.deepEqual([auto.categoryId, auto.categoryLocked], [leisure, false]);
  // Elegida a mano en el formulario: queda bloqueada aunque una regla coincida.
  const manual = (await call(api.agendaCreate, { cookie: user.cookie, body: event("Gym con clientes", { categoryId: work }) })).body.item;
  assert.deepEqual([manual.categoryId, manual.categoryLocked], [work, true]);
  const none = (await call(api.agendaCreate, { cookie: user.cookie, body: event("Dentista") })).body.item;
  assert.equal(none.categoryId, null);
  // Editar la categoría a mano también bloquea.
  const edited = (await call(api.agendaUpdate, { cookie: user.cookie, method: "PATCH", params: { id: none.id }, body: { categoryId: personal } })).body.item;
  assert.deepEqual([edited.categoryId, edited.categoryLocked], [personal, true]);
  // Una regla más prioritaria gana al reaplicar, pero solo sobre los elementos sin bloqueo.
  await call(api.ruleCreate, { cookie: user.cookie, body: { categoryId: personal, matchField: "title", matchType: "prefix", pattern: "sesion", priority: 500 } });
  await call(api.ruleCreate, { cookie: user.cookie, body: { categoryId: work, matchField: "title", matchType: "contains", pattern: "dentista", priority: 900 } });
  const applied = await call(api.ruleApply, { cookie: user.cookie, method: "POST" });
  assert.deepEqual([applied.status, applied.body.examined, applied.body.updated], [200, 2, 2]);
  const byTitle = Object.fromEntries(applied.body.items.map((i: any) => [i.title, [i.categoryId, i.categoryLocked]])); // eslint-disable-line @typescript-eslint/no-explicit-any
  assert.deepEqual(byTitle, {
    "Gym antes de la regla": [leisure, false], "Sesión de GÝM": [personal, false],
    "Gym con clientes": [work, true], "Dentista": [personal, true],
  });
  assert.equal((await call(api.ruleApply, { cookie: user.cookie, method: "POST" })).body.updated, 0);
  // Una regla desactivada deja de aplicarse. Volver a "automática" libera el elemento.
  const rules = (await call(api.ruleList, { cookie: user.cookie })).body.rules;
  assert.deepEqual(rules.map((r: any) => r.priority), [900, 500, 100]); // eslint-disable-line @typescript-eslint/no-explicit-any
  await call(api.ruleUpdate, { cookie: user.cookie, method: "PATCH", params: { id: rules[1].id }, body: { enabled: false } });
  const released = (await call(api.agendaUpdate, { cookie: user.cookie, method: "PATCH", params: { id: manual.id }, body: { categoryId: null } })).body.item;
  assert.deepEqual([released.categoryId, released.categoryLocked], [null, false]);
  const again = await call(api.ruleApply, { cookie: user.cookie, method: "POST" });
  const after = Object.fromEntries(again.body.items.map((i: any) => [i.title, i.categoryId])); // eslint-disable-line @typescript-eslint/no-explicit-any
  assert.deepEqual([again.body.updated, after["Gym con clientes"], after["Sesión de GÝM"], after["Dentista"]], [2, leisure, leisure, personal]);
  // Borrar una categoría propia libera sus elementos. Las base no se pueden borrar.
  const custom = (await call(api.categoryCreate, { cookie: user.cookie, body: { label: "Salud", colorToken: "rose" } })).body.category;
  await call(api.agendaUpdate, { cookie: user.cookie, method: "PATCH", params: { id: none.id }, body: { categoryId: custom.id } });
  assert.equal((await call(api.categoryCreate, { cookie: user.cookie, body: { label: "SALUD", colorToken: "sky" } })).status, 409);
  assert.equal((await call(api.categoryCreate, { cookie: user.cookie, body: { label: "Otra", colorToken: "fucsia" } })).status, 400);
  assert.equal((await call(api.categoryDelete, { cookie: user.cookie, method: "DELETE", params: { id: custom.id } })).status, 200);
  assert.equal((await call(api.categoryDelete, { cookie: user.cookie, method: "DELETE", params: { id: work } })).status, 409);
  const freed = (await call(api.agendaList, { cookie: user.cookie })).body.items.find((i: any) => i.id === none.id); // eslint-disable-line @typescript-eslint/no-explicit-any
  assert.deepEqual([freed.categoryId, freed.categoryLocked], [null, false]);
  // Editar conserva el resto del elemento y valida el resultado.
  const moved = await call(api.agendaUpdate, { cookie: user.cookie, method: "PATCH", params: { id: auto.id }, body: { status: "done", schedule: { ...auto.schedule, start: "2026-04-02" } } });
  assert.deepEqual([moved.body.item.status, moved.body.item.schedule.start, moved.body.item.title, moved.body.item.categoryId], ["done", "2026-04-02", "Sesión de GÝM", leisure]);
  assert.equal((await call(api.agendaUpdate, { cookie: user.cookie, method: "PATCH", params: { id: auto.id }, body: { schedule: { precision: "day", start: "2026-02-30", timeZone: "Europe/Madrid", endExclusive: false } } })).status, 400);
  assert.equal((await call(api.agendaCreate, { cookie: user.cookie, body: event("   ") })).status, 400);
  assert.equal((await call(api.agendaDelete, { cookie: user.cookie, method: "DELETE", params: { id: auto.id } })).status, 200);
  assert.equal((await call(api.agendaDelete, { cookie: user.cookie, method: "DELETE", params: { id: auto.id } })).status, 404);
});

test("5b. reglas: la prioridad 0 se respeta, el origen clasifica y el campo attendee se rechaza", async () => {
  const user = await signUp("origen@example.test");
  const categories = (await call(api.categoryList, { cookie: user.cookie })).body.categories;
  const [work, personal, leisure] = ["profesional", "personal", "tiempo_libre"].map(slug => slugId(categories, slug));
  const create = (body: Record<string, unknown>) => call(api.ruleCreate, { cookie: user.cookie, body });
  // Prioridad 0 explícita: se guarda 0, no la prioridad por defecto. Sin prioridad, 100.
  const zero = await create({ categoryId: leisure, matchField: "title", matchType: "contains", pattern: "paseo", priority: 0 });
  assert.deepEqual([zero.status, zero.body.rule.priority], [201, 0]);
  assert.equal((await call(api.ruleGet, { cookie: user.cookie, params: { id: zero.body.rule.id } })).body.rule.priority, 0);
  assert.deepEqual(await ctx.db.query(`SELECT priority FROM category_rules WHERE id = $1`, [zero.body.rule.id]), [{ priority: 0 }]);
  const byDefault = await create({ categoryId: personal, matchField: "title", matchType: "contains", pattern: "paseo con" });
  assert.equal(byDefault.body.rule.priority, 100);
  // La regla de prioridad 0 funciona y pierde frente a la de 100 cuando ambas coinciden.
  assert.equal((await call(api.agendaCreate, { cookie: user.cookie, body: event("Paseo solo") })).body.item.categoryId, leisure);
  assert.equal((await call(api.agendaCreate, { cookie: user.cookie, body: event("Paseo con el perro") })).body.item.categoryId, personal);
  // Bajar una regla a 0 con PATCH también se guarda como 0. Entonces la otra, subida a 1, pasa a ganar.
  const lowered = await call(api.ruleUpdate, { cookie: user.cookie, method: "PATCH", params: { id: byDefault.body.rule.id }, body: { priority: 0 } });
  assert.deepEqual([lowered.status, lowered.body.rule.priority], [200, 0]);
  await call(api.ruleUpdate, { cookie: user.cookie, method: "PATCH", params: { id: zero.body.rule.id }, body: { priority: 1 } });
  assert.equal((await call(api.agendaCreate, { cookie: user.cookie, body: event("Paseo con la bici") })).body.item.categoryId, leisure);
  assert.deepEqual((await call(api.ruleList, { cookie: user.cookie })).body.rules.map((r: any) => r.priority), [1, 0]); // eslint-disable-line @typescript-eslint/no-explicit-any
  for (const priority of ["0", null, 0.5, 10_001]) assert.equal((await create({ categoryId: work, matchField: "title", matchType: "contains", pattern: "x", priority })).status, 400, JSON.stringify(priority));
  // "attendee" no es un campo de la Fase 1: se rechaza al crear y al editar, y no llega a la base de datos.
  for (const matchField of ["attendee", "asistente", "", null]) {
    const rejected = await create({ categoryId: work, matchField, matchType: "contains", pattern: "@empresa.test" });
    assert.deepEqual([rejected.status, rejected.body.code], [400, "invalid"], JSON.stringify(matchField));
  }
  const edited = await call(api.ruleUpdate, { cookie: user.cookie, method: "PATCH", params: { id: zero.body.rule.id }, body: { matchField: "attendee" } });
  assert.equal(edited.status, 400);
  assert.equal((await ctx.db.query(`SELECT 1 FROM category_rules WHERE match_field NOT IN ('title', 'source')`)).length, 0);
  // Regla por origen sobre el proveedor: los elementos creados aquí son de origen "local".
  const local = await create({ categoryId: personal, matchField: "source", matchType: "exact", pattern: "LOCAL", priority: 50 });
  assert.deepEqual([local.status, local.body.rule.matchField], [201, "source"]);
  const fromLocal = (await call(api.agendaCreate, { cookie: user.cookie, body: event("Dentista") })).body.item;
  assert.deepEqual([fromLocal.categoryId, fromLocal.categoryLocked, fromLocal.sourceProvider, fromLocal.sourceName], [personal, false, "local", null]);
  // Regla por origen sobre el nombre del calendario: un elemento sincronizado (simulado por SQL, como hará un conector)
  // se clasifica por source_name aunque su título no coincida con nada.
  await create({ categoryId: work, matchField: "source", matchType: "contains", pattern: "trabajo", priority: 500 });
  const now = new Date().toISOString();
  for (const [id, title, name, locked] of [["sync-1", "Comida de equipo", "Calendario Trabajo", false], ["sync-2", "Cumpleaños", "Familia", false], ["sync-3", "Revisión anual", "Calendario TRABAJO", true]] as const) {
    await ctx.db.query(
      `INSERT INTO agenda_items (id, user_id, title, kind, status, certainty, category_id, category_locked, source_provider, source_name, schedule_precision, schedule_start, schedule_zone, schedule_end_exclusive, created_at, updated_at)
       VALUES ($1, $2, $3, 'event', 'open', 'confirmed', $4, $5, 'google', $6, 'day', '2026-03-28', 'Europe/Madrid', FALSE, $7, $7)`,
      [id + "-" + user.id, user.id, title, locked ? leisure : null, locked, name, now]);
  }
  const applied = await call(api.ruleApply, { cookie: user.cookie, method: "POST" });
  const byTitle = Object.fromEntries(applied.body.items.map((i: any) => [i.title, [i.categoryId, i.sourceProvider, i.sourceName]])); // eslint-disable-line @typescript-eslint/no-explicit-any
  assert.deepEqual([applied.status, byTitle["Comida de equipo"], byTitle["Cumpleaños"], byTitle["Revisión anual"], byTitle["Dentista"]], [200,
    [work, "google", "Calendario Trabajo"], [null, "google", "Familia"], [leisure, "google", "Calendario TRABAJO"], [personal, "local", null]]);
  // El cliente no puede falsear el origen para colarse en una regla: lo decide siempre el servidor.
  const spoofed = (await call(api.agendaCreate, { cookie: user.cookie, body: event("Cena", { sourceProvider: "google", sourceName: "Calendario Trabajo" }) })).body.item;
  assert.deepEqual([spoofed.categoryId, spoofed.sourceProvider, spoofed.sourceName], [personal, "local", null]);
});

test("6. las cuotas diarias se consumen en PostgreSQL, se reflejan en caché y bloquean con 429", async () => {
  const day = ctx.now().toISOString().slice(0, 10);
  const check = (kind: string, userId = ana.id, cookie = owner.cookie) => call(api.devQuotaCheck, { cookie, body: { userId, kind } });
  assert.equal((await check("ai", ana.id, ana.cookie)).status, 403);
  assert.equal((await check("video")).status, 400);
  assert.equal((await check("ai", "no-existe")).status, 404);
  const limited = await call(api.devUserUpdate, { cookie: owner.cookie, method: "PATCH", params: { id: ana.id }, body: { dailyAiLimit: 2, dailyVoiceLimit: 1 } });
  assert.deepEqual([limited.status, limited.body.user.dailyAiLimit, limited.body.user.dailyVoiceLimit], [200, 2, 1]);
  const first = await check("ai");
  assert.deepEqual([first.status, first.body.quota], [200, { allowed: true, remaining: 1, limit: 2, used: 1, resetDay: first.body.quota.resetDay }]);
  assert.ok(first.body.quota.resetDay > day);
  assert.deepEqual((await check("ai")).body.quota.remaining, 0);
  // Tercera petición: tope alcanzado. El contador no avanza.
  for (let attempt = 0; attempt < 2; attempt++) {
    const denied = await check("ai");
    assert.deepEqual([denied.status, denied.body.code, denied.body.quota.allowed, denied.body.quota.used, denied.body.quota.remaining], [429, "quota_exceeded", false, 2, 0]);
  }
  // La voz se cuenta aparte.
  assert.equal((await check("voice")).status, 200);
  assert.equal((await check("voice")).status, 429);
  assert.deepEqual(await ctx.db.query(`SELECT ai_requests, voice_requests FROM quota_usage_daily WHERE user_id = $1 AND usage_day = $2`, [ana.id, day]),
    [{ ai_requests: 2, voice_requests: 1 }]);
  assert.equal(await ctx.cache.get("timetuck:quota:" + ana.id + ":" + day + ":ai"), "2");
  assert.equal(await ctx.cache.get("timetuck:quota:" + ana.id + ":" + day + ":voice"), "1");
  // Peticiones simultáneas no superan el límite.
  await call(api.devUserUpdate, { cookie: owner.cookie, method: "PATCH", params: { id: ana.id }, body: { dailyAiLimit: 5 } });
  const burst = await Promise.all(Array.from({ length: 8 }, () => check("ai")));
  assert.deepEqual([burst.filter(r => r.status === 200).length, burst.filter(r => r.status === 429).length], [3, 5]);
  // Cambiar de tier aplica sus límites. unlimited no bloquea nunca.
  const standard = await call(api.devUserUpdate, { cookie: owner.cookie, method: "PATCH", params: { id: ana.id }, body: { aiQuotaTier: "standard" } });
  assert.deepEqual([standard.body.user.dailyAiLimit, standard.body.user.dailyVoiceLimit], [40, 20]);
  const unlimited = await call(api.devUserUpdate, { cookie: owner.cookie, method: "PATCH", params: { id: ana.id }, body: { aiQuotaTier: "unlimited", voiceProviderPref: "cloned" } });
  assert.deepEqual([unlimited.body.user.aiQuotaTier, unlimited.body.user.voiceProviderPref], ["unlimited", "cloned"]);
  for (let i = 0; i < 3; i++) {
    const free = await check("ai");
    assert.deepEqual([free.status, free.body.quota.limit, free.body.quota.remaining, free.body.quota.used], [200, null, null, 6 + i]);
  }
  // Un límite cero bloquea desde la primera petición y otro usuario no se ve afectado.
  await call(api.devUserUpdate, { cookie: owner.cookie, method: "PATCH", params: { id: bea.id }, body: { dailyVoiceLimit: 0 } });
  assert.equal((await check("voice", bea.id)).status, 429);
  assert.equal((await check("ai", bea.id)).body.quota.used, 1);
  assert.equal((await call(api.devUserUpdate, { cookie: owner.cookie, method: "PATCH", params: { id: ana.id }, body: { dailyAiLimit: -1 } })).status, 400);
  assert.equal((await call(api.devUserUpdate, { cookie: owner.cookie, method: "PATCH", params: { id: ana.id }, body: { aiQuotaTier: "premium" } })).status, 400);
  const usage = (await call(api.devOverview, { cookie: owner.cookie })).body.users.find((u: any) => u.id === ana.id).usage; // eslint-disable-line @typescript-eslint/no-explicit-any
  assert.deepEqual(usage, { aiRequests: 8, voiceRequests: 1 });
  // El cambio de límites llega a la sesión de Ana sin esperar a que caduque su caché.
  assert.equal((await call(api.me, { cookie: ana.cookie })).body.user.aiQuotaTier, "unlimited");
});

test("7. dos pestañas de la misma cuenta no se pisan campos distintos al editar en paralelo", async () => {
  const createdTask = await call(api.agendaCreate, {
    cookie: ana.cookie,
    body: { title: "Entregar propuesta", kind: "task", status: "open", certainty: "confirmed", deadline: "2026-12-01" },
  });
  assert.equal(createdTask.status, 201);
  const copyA = structuredClone(createdTask.body.item);
  const copyB = structuredClone(createdTask.body.item);
  assert.deepEqual(diffCalendarItemPatch(copyA, copyB), {});

  // Pestaña A marca la tarea como hecha.
  const patchA = diffCalendarItemPatch(copyA, { ...copyA, status: "done" });
  assert.deepEqual(patchA, { status: "done" });
  const resA = await call(api.agendaUpdate, { cookie: ana.cookie, method: "PATCH", params: { id: copyA.id }, body: patchA });
  assert.equal(resA.status, 200);

  // Pestaña B (sin recargar todavía el estado de A) mueve la tarea al día siguiente.
  const movedB = moveToDay(copyB, "2026-12-02", "Europe/Madrid");
  const patchB = diffCalendarItemPatch(copyB, movedB);
  assert.deepEqual(patchB, { deadline: "2026-12-02" });
  const resB = await call(api.agendaUpdate, { cookie: ana.cookie, method: "PATCH", params: { id: copyB.id }, body: patchB });
  assert.equal(resB.status, 200);

  const finalTask = await call(api.agendaGet, { cookie: ana.cookie, params: { id: copyA.id } });
  assert.deepEqual([finalTask.status, finalTask.body.item.status, finalTask.body.item.deadline], [200, "done", "2026-12-02"]);

  // Igual con un evento con tramo horario: cambiar certeza en A y reprogramar día en B conservan ambos cambios.
  const createdEvent = await call(api.agendaCreate, {
    cookie: ana.cookie,
    body: {
      title: "Sesión técnica",
      kind: "event",
      status: "open",
      certainty: "confirmed",
      schedule: {
        precision: "range",
        start: wallTimeInstant("2026-12-01", "10:00", "Europe/Madrid"),
        end: wallTimeInstant("2026-12-01", "11:00", "Europe/Madrid"),
        timeZone: "Europe/Madrid",
        endExclusive: true,
      },
    },
  });
  const evA = structuredClone(createdEvent.body.item);
  const evB = structuredClone(createdEvent.body.item);
  await call(api.agendaUpdate, {
    cookie: ana.cookie,
    method: "PATCH",
    params: { id: evA.id },
    body: diffCalendarItemPatch(evA, { ...evA, certainty: "forecast" }),
  });
  await call(api.agendaUpdate, {
    cookie: ana.cookie,
    method: "PATCH",
    params: { id: evB.id },
    body: diffCalendarItemPatch(evB, moveToDay(evB, "2026-12-03", "Europe/Madrid")),
  });
  const finalEv = await call(api.agendaGet, { cookie: ana.cookie, params: { id: evA.id } });
  assert.equal(finalEv.status, 200);
  assert.equal(finalEv.body.item.certainty, "forecast");
  assert.equal(finalEv.body.item.schedule.start, wallTimeInstant("2026-12-03", "10:00", "Europe/Madrid"));
});
