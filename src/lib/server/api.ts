// Manejadores de la API. Reciben el contexto ya resuelto, así que se prueban sin servidor HTTP.
import { isQuotaKind } from "../quotas.ts";
import { authenticate, clearSessionCookie, loginUser, logoutSession, normalizeEmail, registerUser, requireDeveloper, requireUser, sessionCookie } from "./auth.ts";
import type { AppUser } from "./auth.ts";
import type { AppContext } from "./context.ts";
import { fingerprint } from "./crypto.ts";
import { HttpError, assertSameOrigin, clientAddress, errorResponse, json, readJson } from "./http.ts";
import * as repo from "./repositories.ts";
import * as sync from "./sync-service.ts";

export type Params = Record<string, string | string[] | undefined>;
export type Handler = (ctx: AppContext, request: Request, params: Params) => Promise<Response>;

// Punto de entrada común: comprueba el origen y convierte los errores en respuestas JSON.
export async function dispatch(ctx: AppContext, handler: Handler, request: Request, params: Params = {}): Promise<Response> {
  try {
    assertSameOrigin(request);
    return await handler(ctx, request, params);
  } catch (error) { return errorResponse(error); }
}
// Entrada para llamadas de servidor a servidor (webhooks). No llevan cookie ni Origin de navegador:
// cada manejador autentica la petición con su propio secreto de canal.
export async function dispatchExternal(ctx: AppContext, handler: Handler, request: Request, params: Params = {}): Promise<Response> {
  try { return await handler(ctx, request, params); }
  catch (error) { return errorResponse(error); }
}

function param(params: Params, name: string) {
  const value = params[name];
  if (typeof value !== "string" || !value || value.length > 120) throw new HttpError(404, "Recurso no encontrado.", "not_found");
  return value;
}
// Lo que el propio usuario puede saber de su cuenta.
export function publicUser(user: AppUser) {
  return { id: user.id, email: user.email, displayName: user.displayName, role: user.role, defaultZone: user.defaultZone, theme: user.theme,
    aiQuotaTier: user.aiQuotaTier, dailyAiLimit: user.dailyAiLimit, dailyVoiceLimit: user.dailyVoiceLimit, voiceProviderPref: user.voiceProviderPref };
}
// Freno de intentos por ventana. La clave se guarda como huella para no dejar correos ni IP en la caché.
async function rateLimit(ctx: AppContext, scope: string, subject: string, max: number, windowSec: number) {
  const count = await ctx.cache.incrWithTtl("timetuck:rate:" + scope + ":" + fingerprint(subject), windowSec);
  if (count > max) throw new HttpError(429, "Demasiados intentos. Espera unos minutos y vuelve a probar.", "rate_limited");
}

// ---------- Sesión ----------
// requireUser y requireDeveloper comparan además la cabecera X-TimeTuck-User con la cuenta de la cookie:
// si una pestaña desfasada opera para otra cuenta, la petición acaba en 409 session_mismatch sin tocar datos.
export const register: Handler = async (ctx, request) => {
  await rateLimit(ctx, "register", clientAddress(request), 20, 3600);
  const { user, session } = await registerUser(ctx, await readJson(request));
  return json({ user: publicUser(user) }, 201, { "set-cookie": sessionCookie(session, request, ctx.now()) });
};
export const login: Handler = async (ctx, request) => {
  const body = await readJson(request);
  await rateLimit(ctx, "login", clientAddress(request) + "|" + normalizeEmail(body.email), 10, 300);
  const { user, session } = await loginUser(ctx, body);
  return json({ user: publicUser(user) }, 200, { "set-cookie": sessionCookie(session, request, ctx.now()) });
};
export const logout: Handler = async (ctx, request) => {
  await logoutSession(ctx, request);
  return json({ ok: true }, 200, { "set-cookie": clearSessionCookie(request) });
};
export const me: Handler = async (ctx, request) => {
  const user = await authenticate(ctx, request);
  return json({ backendConfigured: true, user: user ? publicUser(user) : null });
};

// ---------- Agenda ----------
export const agendaList: Handler = async (ctx, request) => {
  const user = await requireUser(ctx, request);
  return json({ items: await repo.listItems(ctx, user.id) });
};
export const agendaCreate: Handler = async (ctx, request) => {
  const user = await requireUser(ctx, request);
  return json({ item: await repo.createItem(ctx, user.id, await readJson(request), request) }, 201);
};
export const agendaGet: Handler = async (ctx, request, params) => {
  const user = await requireUser(ctx, request);
  return json({ item: await repo.getItem(ctx, user.id, param(params, "id")) });
};
export const agendaUpdate: Handler = async (ctx, request, params) => {
  const user = await requireUser(ctx, request);
  return json({ item: await repo.updateItem(ctx, user.id, param(params, "id"), await readJson(request), request) });
};
export const agendaDelete: Handler = async (ctx, request, params) => {
  const user = await requireUser(ctx, request);
  await repo.deleteItem(ctx, user.id, param(params, "id"), request, new URL(request.url).searchParams.get("baseEtag"));
  return json({ ok: true });
};
export const agendaReplace: Handler = async (ctx, request) => {
  const user = await requireUser(ctx, request);
  return json({ items: await repo.replaceItems(ctx, user.id, (await readJson(request)).items) });
};

export const agendaResolveConflict: Handler = async (ctx, request, params) => {
  const user = await requireUser(ctx, request);
  const result = await sync.resolveItemConflict(ctx, user.id, param(params, "id"), (await readJson(request)).resolution, request);
  return json(result);
};

// ---------- Conectores de calendario ----------
export const connectorList: Handler = async (ctx, request) => {
  const user = await requireUser(ctx, request);
  return json(await sync.listConnectorState(ctx, user.id, request));
};
// ?removeItems=1 borra además los eventos importados. Sin él se conservan como elementos locales.
export const connectorDelete: Handler = async (ctx, request, params) => {
  const user = await requireUser(ctx, request);
  const flag = new URL(request.url).searchParams.get("removeItems");
  await sync.disconnectConnection(ctx, user.id, param(params, "id"), flag === "1" || flag === "true", request);
  return json({ ok: true });
};
export const googleStart: Handler = async (ctx, request) => {
  const user = await requireUser(ctx, request);
  await rateLimit(ctx, "oauth-start", user.id, 20, 600);
  const { authUrl, stateCookie } = await sync.startGoogleOAuth(ctx, user, request);
  return json({ authUrl }, 200, { "set-cookie": stateCookie });
};
// Google devuelve aquí al navegador. Siempre se responde con una redirección a la aplicación y se limpia la
// cookie de estado. El motivo de un fallo viaja como código corto, nunca con detalles del proveedor.
export const googleCallback: Handler = async (ctx, request) => {
  const expired = "timetuck_oauth_state=; Path=/api/connectors/google; HttpOnly; SameSite=Lax; Max-Age=0";
  const redirect = (status: string, cookie: string) => new Response(null, {
    status: 302,
    headers: { location: sync.buildConnectorRedirect(request, status), "set-cookie": cookie, "cache-control": "no-store" },
  });
  try {
    const user = await authenticate(ctx, request);
    if (!user) return redirect("unauthenticated", expired);
    const result = await sync.completeGoogleOAuth(ctx, user, request);
    return redirect(result.status, result.clearCookie);
  } catch (error) {
    if (!(error instanceof HttpError)) console.error("[timetuck] fallo en el callback de Google:", error instanceof Error ? error.message : error);
    return redirect(error instanceof HttpError ? error.code : sync.googleFailureStatus(error), expired);
  }
};
export const sourceUpdate: Handler = async (ctx, request, params) => {
  const user = await requireUser(ctx, request);
  return json({ source: await sync.updateSourceSettings(ctx, user, param(params, "id"), await readJson(request), request) });
};
export const connectorSync: Handler = async (ctx, request) => {
  const user = await requireUser(ctx, request);
  await rateLimit(ctx, "sync", user.id, 60, 300);
  const body = await readJson(request);
  if (body.sourceId != null && (typeof body.sourceId !== "string" || !body.sourceId || body.sourceId.length > 120)) {
    throw new HttpError(400, "Calendario no válido.", "invalid");
  }
  const result = await sync.syncUserSources(ctx, user, (body.sourceId as string | undefined) ?? null, request);
  return json({ ...result, items: await repo.listItems(ctx, user.id) });
};
// Notificación push de Google. Sin sesión ni comprobación de origen: se autentica con X-Goog-Channel-ID
// y X-Goog-Channel-Token, que solo conocen Google y este servidor.
export const googleWebhook: Handler = async (ctx, request) => json(await sync.handleGoogleWebhook(ctx, request));

// ---------- Categorías ----------
export const categoryList: Handler = async (ctx, request) => {
  const user = await requireUser(ctx, request);
  return json({ categories: await repo.listCategories(ctx, user.id) });
};
export const categoryCreate: Handler = async (ctx, request) => {
  const user = await requireUser(ctx, request);
  return json({ category: await repo.createCategory(ctx, user.id, await readJson(request)) }, 201);
};
export const categoryGet: Handler = async (ctx, request, params) => {
  const user = await requireUser(ctx, request);
  return json({ category: await repo.getCategory(ctx, user.id, param(params, "id")) });
};
export const categoryUpdate: Handler = async (ctx, request, params) => {
  const user = await requireUser(ctx, request);
  return json({ category: await repo.updateCategory(ctx, user.id, param(params, "id"), await readJson(request)) });
};
export const categoryDelete: Handler = async (ctx, request, params) => {
  const user = await requireUser(ctx, request);
  await repo.deleteCategory(ctx, user.id, param(params, "id"));
  return json({ ok: true });
};

// ---------- Reglas ----------
export const ruleList: Handler = async (ctx, request) => {
  const user = await requireUser(ctx, request);
  return json({ rules: await repo.listRules(ctx, user.id) });
};
export const ruleCreate: Handler = async (ctx, request) => {
  const user = await requireUser(ctx, request);
  return json({ rule: await repo.createRule(ctx, user.id, await readJson(request)) }, 201);
};
export const ruleGet: Handler = async (ctx, request, params) => {
  const user = await requireUser(ctx, request);
  return json({ rule: await repo.getRule(ctx, user.id, param(params, "id")) });
};
export const ruleUpdate: Handler = async (ctx, request, params) => {
  const user = await requireUser(ctx, request);
  return json({ rule: await repo.updateRule(ctx, user.id, param(params, "id"), await readJson(request)) });
};
export const ruleDelete: Handler = async (ctx, request, params) => {
  const user = await requireUser(ctx, request);
  await repo.deleteRule(ctx, user.id, param(params, "id"));
  return json({ ok: true });
};
export const ruleApply: Handler = async (ctx, request) => {
  const user = await requireUser(ctx, request);
  const result = await repo.applyRulesToItems(ctx, user.id);
  return json({ ...result, items: await repo.listItems(ctx, user.id) });
};

// ---------- Salud y panel de desarrollador ----------
export async function systemHealth(ctx: AppContext) {
  let dbOk = false;
  try { dbOk = (await ctx.db.query(`SELECT 1 AS ok`)).length === 1; } catch { /* Se informa como caída. */ }
  return { db: { ok: dbOk, mode: ctx.db.mode }, cache: { ok: await ctx.cache.ping(), mode: ctx.cache.mode } };
}
export const devOverview: Handler = async (ctx, request) => {
  await requireDeveloper(ctx, request);
  const [health, counters, listing, flags, recentSyncLogs] = [await systemHealth(ctx), await repo.systemCounters(ctx), await repo.listUsersWithUsage(ctx),
    await repo.listFlags(ctx), await repo.recentSyncLogs(ctx)];
  return json({ health, counters, usageDay: listing.usageDay, users: listing.users, flags, recentSyncLogs });
};
export const devUserUpdate: Handler = async (ctx, request, params) => {
  const actor = await requireDeveloper(ctx, request);
  return json({ user: await repo.updateUserAsDeveloper(ctx, actor, param(params, "id"), await readJson(request)) });
};
export const devFlagUpdate: Handler = async (ctx, request, params) => {
  await requireDeveloper(ctx, request);
  return json({ flag: await repo.updateFlag(ctx, param(params, "key"), await readJson(request)) });
};
export const devQuotaCheck: Handler = async (ctx, request) => {
  await requireDeveloper(ctx, request);
  const body = await readJson(request);
  if (typeof body.userId !== "string" || !body.userId || !isQuotaKind(body.kind)) {
    throw new HttpError(400, "Indica userId y kind (ai o voice).", "invalid");
  }
  const quota = await repo.consumeQuota(ctx, body.userId, body.kind);
  if (!quota.allowed) return json({ error: "Cuota diaria agotada para este usuario.", code: "quota_exceeded", quota }, 429);
  return json({ quota });
};
