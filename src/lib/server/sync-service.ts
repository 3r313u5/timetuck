// Orquestación de conectores externos, OAuth cifrado, sincronización incremental, conflictos y webhooks.
import { randomBytes, randomUUID } from "node:crypto";
import { dayKey, validZone } from "../calendar-model.ts";
import type { CalendarItem, RemoteConflictSnapshot } from "../calendar-model.ts";
import {
  canWriteToAccessRole,
  remoteChangeToSnapshot,
  resolveSyncedCategory,
  sanitizeSyncError,
  type CalendarConnectionView,
  type CalendarSourceView,
  type ConnectorStateView,
  type OAuthTokens,
  type ResolveGooglePublication,
  type SyncDirection,
  type SyncLogStatus,
  type SyncLogView,
  type SyncMode,
} from "../connectors.ts";
import { withAccountTransaction } from "./account-transaction.ts";
import { agendaCacheKey, isoTime } from "./auth.ts";
import type { AppUser } from "./auth.ts";
import type { AppContext } from "./context.ts";
import { decryptSecret, encryptSecret, hashToken, newSessionToken, safeEqual } from "./crypto.ts";
import type { SqlExecutor } from "./db.ts";
import {
  GoogleApiError,
  GoogleCalendarConnector,
  GOOGLE_CALENDAR_SCOPES,
  buildGoogleAuthUrl,
  exchangeGoogleCode,
  fetchGoogleUserInfo,
  publicationObservation,
  refreshGoogleToken,
  resolveGoogleConfig,
} from "./google-calendar.ts";
import type { GooglePublicationObservation } from "./google-calendar.ts";
import { drainPublicationQueue, resumeGooglePublications } from "./google-publication-queue.ts";
import type { OpenPublicationTransport } from "./google-publication-queue.ts";
import { listGooglePublications, reconcilePublication, resolveGooglePublication } from "./google-publications.ts";
import type { PublicationLink } from "./google-publications.ts";
import { HttpError, isHttps } from "./http.ts";
import type { ApplyRemoteReservation } from "./planning-ports.ts";
import { listRulesForSync, mapAgendaItemRow, type AgendaRow } from "./repositories.ts";

type Row = Record<string, unknown>;
type Input = Record<string, unknown>;

const applyRemoteReservation: ApplyRemoteReservation = async (...args) => {
  const planning = await import("./planning/remote-reservation.ts");
  return planning.applyRemoteReservation(...args);
};

const OAUTH_STATE_COOKIE = "timetuck_oauth_state";
const OAUTH_CACHE_PREFIX = "timetuck:oauth:google:";
const OAUTH_TTL_SECONDS = 600;
const SYNC_LOCK_SECONDS = 60;
const TOKEN_REFRESH_BUFFER_MS = 120_000;
const WATCH_RENEWAL_MARGIN_MS = 86_400_000;
const WATCH_RETRY_MS = 15 * 60_000;
const WATCH_BATCH_SIZE = 12;

const CONNECTION_COLUMNS = `id, user_id, provider, external_account_id, account_email, encrypted_tokens, scopes, status, last_error, created_at, updated_at`;
const SOURCE_COLUMNS = `id, user_id, connection_id, external_id, name, is_primary, access_role, selected, sync_mode,
  default_category_id, sync_cursor, watch_channel_id, watch_resource_id, watch_token_hash, watch_expiry, last_synced_at,
  last_error, created_at, updated_at, counts_for_availability, time_zone, coverage_start, coverage_end, refresh_pending`;
const LOG_COLUMNS = `id, user_id, source_id, source_name, direction, status, items_created, items_updated, items_deleted, conflicts, duration_ms, error_summary, created_at`;

interface ConnectionRecord extends CalendarConnectionView {
  userId: string;
  encryptedTokens: string;
  scopes: string;
}

interface SourceRecord extends CalendarSourceView {
  userId: string;
  syncCursor: string | null;
  watchChannelId: string | null;
  watchResourceId: string | null;
  watchTokenHash: string | null;
}

function mapConnection(row: Row): ConnectionRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    provider: row.provider as ConnectionRecord["provider"],
    externalAccountId: String(row.external_account_id),
    accountEmail: String(row.account_email),
    encryptedTokens: String(row.encrypted_tokens),
    scopes: String(row.scopes),
    status: row.status as ConnectionRecord["status"],
    lastError: (row.last_error as string | null) ?? null,
    createdAt: isoTime(row.created_at),
    updatedAt: isoTime(row.updated_at),
  };
}

function toConnectionView(record: ConnectionRecord): CalendarConnectionView {
  return {
    id: record.id,
    provider: record.provider,
    externalAccountId: record.externalAccountId,
    accountEmail: record.accountEmail,
    status: record.status,
    lastError: record.lastError,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function mapSource(row: Row, provider: CalendarSourceView["provider"] = "google"): SourceRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    connectionId: String(row.connection_id),
    provider,
    externalId: String(row.external_id),
    name: String(row.name),
    isPrimary: row.is_primary === true,
    accessRole: String(row.access_role),
    selected: row.selected === true,
    syncMode: row.sync_mode as SyncMode,
    defaultCategoryId: (row.default_category_id as string | null) ?? null,
    syncCursor: (row.sync_cursor as string | null) ?? null,
    watchChannelId: (row.watch_channel_id as string | null) ?? null,
    watchResourceId: (row.watch_resource_id as string | null) ?? null,
    watchTokenHash: (row.watch_token_hash as string | null) ?? null,
    lastSyncedAt: row.last_synced_at ? isoTime(row.last_synced_at) : null,
    watchExpiry: row.watch_expiry ? isoTime(row.watch_expiry) : null,
    lastError: (row.last_error as string | null) ?? null,
    countsForAvailability: row.counts_for_availability !== false,
    timeZone: typeof row.time_zone === "string" ? row.time_zone : null,
    coverage: row.coverage_start && row.coverage_end ? { start: isoTime(row.coverage_start), end: isoTime(row.coverage_end) } : null,
    refreshPending: row.refresh_pending === true,
  };
}

function toSourceView(record: SourceRecord): CalendarSourceView {
  return {
    id: record.id,
    connectionId: record.connectionId,
    provider: record.provider,
    externalId: record.externalId,
    name: record.name,
    isPrimary: record.isPrimary,
    accessRole: record.accessRole,
    selected: record.selected,
    syncMode: record.syncMode,
    defaultCategoryId: record.defaultCategoryId,
    lastSyncedAt: record.lastSyncedAt,
    watchExpiry: record.watchExpiry,
    lastError: record.lastError,
    countsForAvailability: record.countsForAvailability,
    timeZone: record.timeZone,
    coverage: record.coverage,
    refreshPending: record.refreshPending,
  };
}

export function mapSyncLog(row: Row, includeUser = false): SyncLogView {
  return {
    id: String(row.id),
    ...(includeUser ? { userId: String(row.user_id) } : {}),
    sourceId: (row.source_id as string | null) ?? null,
    sourceName: (row.source_name as string | null) ?? null,
    direction: row.direction as SyncDirection,
    status: row.status as SyncLogStatus,
    itemsCreated: Number(row.items_created),
    itemsUpdated: Number(row.items_updated),
    itemsDeleted: Number(row.items_deleted),
    conflicts: Number(row.conflicts),
    durationMs: Number(row.duration_ms),
    errorSummary: (row.error_summary as string | null) ?? null,
    createdAt: isoTime(row.created_at),
  };
}

function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0 && part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim() || null;
  }
  return null;
}

function oauthStateCookieHeader(value: string, maxAge: number, request: Request) {
  return `${OAUTH_STATE_COOKIE}=${value}; Path=/api/connectors/google; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isHttps(request) ? "; Secure" : ""}`;
}

function connectorFor(ctx: AppContext, request: Request) {
  const config = resolveGoogleConfig(ctx, request);
  return {
    config,
    client: new GoogleCalendarConnector(ctx.fetchFn ?? fetch, config.calendarApiBaseUrl, ctx.now),
  };
}

function decodeTokens(encrypted: string): OAuthTokens {
  return JSON.parse(decryptSecret(encrypted)) as OAuthTokens;
}

function revokedConnection() {
  return new HttpError(401, "La autorización con Google Calendar ha sido revocada. Vuelve a conectar tu cuenta.", "connector_revoked");
}

async function ensureFreshTokens(
  ctx: AppContext,
  connection: ConnectionRecord,
  request: Request,
  force = false,
): Promise<OAuthTokens> {
  if (connection.status === "revoked") throw revokedConnection();
  const current = decodeTokens(connection.encryptedTokens);
  if (!force && current.expiresAt > ctx.now().getTime() + TOKEN_REFRESH_BUFFER_MS) return current;
  if (!current.refreshToken) return current;

  const config = resolveGoogleConfig(ctx, request);
  if (!config.configured) return current;
  const outcome = await refreshGoogleToken(ctx.fetchFn ?? fetch, config, current.refreshToken, ctx.now()).then(
    next => ({ status: "active", tokens: { ...next, refreshToken: next.refreshToken ?? current.refreshToken }, error: null } as const),
    (error: unknown) => ({
      status: error instanceof GoogleApiError && error.oauthError === "invalid_grant" ? "revoked" : "error",
      tokens: null,
      error: sanitizeSyncError(error),
    } as const),
  );
  await withAccountTransaction(ctx, connection.userId, async tx => {
    const [persisted] = await tx.query<{ status: ConnectionRecord["status"]; encrypted_tokens: string }>(
      `SELECT status, encrypted_tokens FROM calendar_connections WHERE id=$1 AND user_id=$2`,
      [connection.id, connection.userId],
    );
    if (!persisted || persisted.encrypted_tokens !== connection.encryptedTokens) {
      throw new HttpError(503, "La conexión de Google cambió durante la renovación. Reintenta la operación.", "connector_changed");
    }
    if (persisted.status === "revoked") throw revokedConnection();
    await tx.query(
      `UPDATE calendar_connections SET encrypted_tokens=COALESCE($3,encrypted_tokens), status=$4, last_error=$5, updated_at=$6
       WHERE id=$1 AND user_id=$2`,
      [connection.id, connection.userId, outcome.tokens ? encryptSecret(JSON.stringify(outcome.tokens)) : null,
        outcome.status, outcome.error, ctx.now().toISOString()],
    );
  });
  if (outcome.tokens) return outcome.tokens;
  if (outcome.status === "revoked") throw revokedConnection();
  throw new HttpError(502, outcome.error, "connector_auth_failed");
}

async function googleSession(ctx: AppContext, connection: ConnectionRecord, request: Request) {
  let tokens = await ensureFreshTokens(ctx, connection, request);
  let refreshed = tokens.accessToken !== decodeTokens(connection.encryptedTokens).accessToken;
  const { client } = connectorFor(ctx, request);
  const run = async <T>(action: (client: GoogleCalendarConnector, tokens: OAuthTokens) => Promise<T>): Promise<T> => {
    try { return await action(client, tokens); }
    catch (error) {
      if (!(error instanceof GoogleApiError) || error.status !== 401 || refreshed || !tokens.refreshToken) throw error;
      refreshed = true;
      tokens = await ensureFreshTokens(ctx, connection, request, true);
      return action(client, tokens);
    }
  };
  return { run, tokens: () => tokens };
}

async function publicationSource(ctx: AppContext, link: PublicationLink) {
  const [row] = await ctx.db.query<Row>(`SELECT s.*, c.provider AS conn_provider FROM calendar_sources s
    JOIN calendar_connections c ON c.user_id=s.user_id AND c.id=s.connection_id
    JOIN users u ON u.id=s.user_id AND u.is_active
    WHERE s.user_id=$1 AND s.id=$2 AND s.external_id=$3 AND c.external_account_id=$4
      AND c.provider='google' AND c.status<>'revoked' AND s.selected`,
    [link.user_id, link.source_id, link.calendar_id, link.external_account_id]);
  if (!row) throw new HttpError(409, "El calendario de publicación no está conectado.", "source_readonly");
  return mapSource(row, "google");
}

async function sourceConnection(ctx: AppContext, source: SourceRecord) {
  const [row] = await ctx.db.query<Row>(`SELECT ${CONNECTION_COLUMNS} FROM calendar_connections WHERE id=$1 AND user_id=$2`,
    [source.connectionId, source.userId]);
  if (!row) throw new HttpError(404, "La conexión del calendario ya no existe.", "not_found");
  return mapConnection(row);
}

const openPublication = (ctx: AppContext, request: Request): OpenPublicationTransport => async job => {
  const writableSource = async () => {
    const source = await publicationSource(ctx, job);
    if (source.syncMode !== "bidirectional" || !canWriteToAccessRole(source.accessRole)) {
      throw new HttpError(409, "El calendario de publicación no admite escritura.", "source_readonly");
    }
    return source;
  };
  const source = await writableSource();
  const session = await googleSession(ctx, await sourceConnection(ctx, source), request);
  const zone = job.desired_body?.schedule?.timeZone ?? job.base_body?.schedule?.timeZone ?? source.timeZone ?? "Europe/Madrid";
  return {
    access: () => session.run((client, tokens) => client.publicationAccess(tokens, job.calendar_id)),
    read: () => session.run((client, tokens) => client.getPublication(tokens, job.calendar_id, job.event_id, zone)),
    write: async etag => {
      await writableSource();
      return session.run((client, tokens) => client.writePublication(tokens, job.calendar_id, job.event_id,
        job.marker, job.operation, job.desired_body, etag, zone));
    },
  };
};

export function drainGooglePublications(ctx: AppContext, request: Request, scope?: { userId: string; sourceId: string | null }) {
  return drainPublicationQueue(ctx, openPublication(ctx, request), applyRemoteReservation, scope);
}

export function resolvePublication(ctx: AppContext, userId: string, input: ResolveGooglePublication, request: Request) {
  return resolveGooglePublication(ctx, userId, input, async link => {
    const source = await publicationSource(ctx, link);
    const session = await googleSession(ctx, await sourceConnection(ctx, source), request);
    const zone = link.common_body?.schedule?.timeZone ?? source.timeZone ?? "Europe/Madrid";
    try { return await session.run((client, tokens) => client.getPublication(tokens, link.calendar_id, link.event_id, zone)); }
    catch (error) {
      if (error instanceof GoogleApiError && [401, 403, 404].includes(error.status)) {
        throw new HttpError(409, "Recupera el acceso al calendario para resolver el conflicto.", "publication_access");
      }
      throw new HttpError(503, "No se pudo verificar el evento de Google. Vuelve a intentarlo.", "publication_unavailable");
    }
  }, applyRemoteReservation);
}

async function recordSyncLog(
  db: SqlExecutor,
  entry: {
    userId: string;
    sourceId: string | null;
    sourceName: string | null;
    direction: SyncDirection;
    status: SyncLogStatus;
    created?: number;
    updated?: number;
    deleted?: number;
    conflicts?: number;
    durationMs: number;
    errorSummary?: string | null;
    now: Date;
  },
) {
  await db.query(
    `INSERT INTO sync_logs (id, user_id, source_id, source_name, direction, status, items_created, items_updated, items_deleted, conflicts, duration_ms, error_summary, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      randomUUID(), entry.userId, entry.sourceId, entry.sourceName, entry.direction, entry.status,
      entry.created ?? 0, entry.updated ?? 0, entry.deleted ?? 0, entry.conflicts ?? 0,
      Math.max(0, Math.round(entry.durationMs)), entry.errorSummary ?? null, entry.now.toISOString(),
    ],
  );
}

async function isWatchFlagEnabled(ctx: AppContext, userRole: string): Promise<boolean> {
  const rows = await ctx.db.query<Row>(`SELECT enabled_global, enabled_for_developers FROM feature_flags WHERE key = 'google_watch_webhooks'`);
  if (!rows[0]) return false;
  return rows[0].enabled_global === true || (userRole === "developer" && rows[0].enabled_for_developers === true);
}

function isPublicHttpsUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1";
  } catch {
    return false;
  }
}

type SyncUser = Pick<AppUser, "id" | "role" | "defaultZone">;

function watchIsDue(source: SourceRecord, now: Date) {
  return !source.watchChannelId || !source.watchResourceId || !source.watchTokenHash || !source.watchExpiry
    || Date.parse(source.watchExpiry) <= now.getTime() + WATCH_RENEWAL_MARGIN_MS;
}

async function stopWatchChannel(client: GoogleCalendarConnector, tokens: OAuthTokens, channelId: string, resourceId: string) {
  try {
    await client.stopWatch(tokens, channelId, resourceId);
  } catch { /* Si no se puede retirar ahora, Google dejará caducar el canal. */ }
}

async function maybeStartWatch(
  ctx: AppContext,
  user: SyncUser,
  source: SourceRecord,
  tokens: OAuthTokens,
  request: Request,
) {
  const { config, client } = connectorFor(ctx, request);
  if (!source.selected || source.accessRole === "freeBusyReader" ||
    !isPublicHttpsUrl(config.webhookUrl) || !watchIsDue(source, ctx.now()) ||
    !(await isWatchFlagEnabled(ctx, user.role))) return;

  const channelId = randomUUID();
  const tokenSecret = newSessionToken();
  try {
    const reg = await client.registerWatch(tokens, source.externalId, channelId, config.webhookUrl, tokenSecret);
    const updated = await withAccountTransaction(ctx, user.id, tx => tx.query(
      `UPDATE calendar_sources s
       SET watch_channel_id=$3, watch_resource_id=$4, watch_token_hash=$5, watch_expiry=$6, updated_at=$7
       FROM calendar_connections c, users u, feature_flags f
       WHERE s.id=$1 AND s.user_id=$2 AND s.watch_channel_id IS NOT DISTINCT FROM $8 AND s.selected
         AND s.access_role <> 'freeBusyReader' AND c.id=s.connection_id AND c.user_id=s.user_id
         AND c.status <> 'revoked' AND c.provider='google' AND u.id=s.user_id AND u.is_active
         AND f.key='google_watch_webhooks' AND (f.enabled_global OR (u.role='developer' AND f.enabled_for_developers))
       RETURNING s.id`,
      [source.id, user.id, reg.channelId, reg.resourceId, hashToken(tokenSecret), reg.expiresAt,
        ctx.now().toISOString(), source.watchChannelId],
    ));
    if (updated.length === 0) {
      await stopWatchChannel(client, tokens, reg.channelId, reg.resourceId);
      return;
    }
  } catch (error) {
    // Si la base no puede confirmar la escritura, el canal recién registrado podría ser el vigente.
    await recordSyncLog(ctx.db, {
      userId: user.id,
      sourceId: source.id,
      sourceName: source.name,
      direction: "watch",
      status: "error",
      durationMs: 0,
      errorSummary: sanitizeSyncError(error),
      now: ctx.now(),
    });
    return;
  }

  // Instalar primero el sustituto mantiene válido el canal actual si el registro falla.
  if (source.watchChannelId && source.watchResourceId) {
    await stopWatchChannel(client, tokens, source.watchChannelId, source.watchResourceId);
  }
}

async function bestEffortStopWatch(ctx: AppContext, source: SourceRecord, tokens: OAuthTokens, request: Request) {
  if (!source.watchChannelId || !source.watchResourceId) return;
  const { client } = connectorFor(ctx, request);
  await stopWatchChannel(client, tokens, source.watchChannelId, source.watchResourceId);
  await clearWatch(ctx, source);
}

async function clearWatch(ctx: AppContext, source: SourceRecord) {
  await ctx.db.query(
    `UPDATE calendar_sources SET watch_channel_id=NULL, watch_resource_id=NULL, watch_token_hash=NULL, watch_expiry=NULL, updated_at=$2
     WHERE id=$1 AND user_id=$3 AND watch_channel_id=$4`,
    [source.id, ctx.now().toISOString(), source.userId, source.watchChannelId],
  );
}

export async function maintainGoogleWatches(ctx: AppContext) {
  if (!ctx.google?.publicUrl) return;
  const request = new Request("http://localhost");
  const config = resolveGoogleConfig(ctx, request);
  if (!config.configured || !isPublicHttpsUrl(config.webhookUrl)) return;

  const now = ctx.now().getTime();
  const retryBefore = new Date(now - WATCH_RETRY_MS).toISOString();
  const renewalLimit = new Date(now + WATCH_RENEWAL_MARGIN_MS).toISOString();
  const rows = await ctx.db.query<Row>(
    `SELECT s.*, u.role, u.default_zone
     FROM calendar_sources s
     JOIN calendar_connections c ON c.id=s.connection_id AND c.user_id=s.user_id
     JOIN users u ON u.id=s.user_id
     JOIN feature_flags f ON f.key='google_watch_webhooks'
     WHERE s.selected AND s.access_role <> 'freeBusyReader' AND c.provider='google' AND c.status <> 'revoked'
       AND u.is_active AND (f.enabled_global OR (u.role='developer' AND f.enabled_for_developers))
       AND (s.watch_channel_id IS NULL OR s.watch_resource_id IS NULL OR s.watch_token_hash IS NULL OR s.watch_expiry IS NULL
          OR s.watch_expiry <= $1 OR (s.watch_channel_id IS NOT NULL AND s.last_error IS NOT NULL))
       AND (s.last_error IS NULL OR s.updated_at <= $2)
       AND NOT EXISTS (SELECT 1 FROM sync_logs l WHERE l.user_id=s.user_id AND l.source_id=s.id
          AND l.direction='watch' AND l.status='error' AND l.created_at > $2)
     ORDER BY s.watch_expiry NULLS FIRST, s.id LIMIT $3`,
    [renewalLimit, retryBefore, WATCH_BATCH_SIZE],
  );
  for (const row of rows) {
    const source = mapSource(row, "google");
    const user = { id: source.userId, role: row.role as AppUser["role"], defaultZone: String(row.default_zone) };
    try {
      await syncSourceRecord(ctx, user, source, request, "watch", { skipIfLocked: true });
    } catch { /* La fuente conserva el error y puede reintentarse en una pasada posterior. */ }
  }
}

// ---------- Flujo OAuth Google ----------
export async function startGoogleOAuth(ctx: AppContext, user: AppUser, request: Request) {
  const config = resolveGoogleConfig(ctx, request);
  if (!config.configured) {
    throw new HttpError(
      503,
      "Google Calendar todavía no está configurado en el servidor (faltan GOOGLE_CLIENT_ID y GOOGLE_CLIENT_SECRET).",
      "google_not_configured",
      { redirectUri: config.redirectUri },
    );
  }
  const state = randomBytes(24).toString("base64url");
  const codeVerifier = randomBytes(32).toString("base64url");
  await ctx.cache.set(OAUTH_CACHE_PREFIX + hashToken(state), JSON.stringify({ userId: user.id, codeVerifier }), OAUTH_TTL_SECONDS);
  const authUrl = buildGoogleAuthUrl(config, { state, codeVerifier, loginHint: user.email });
  return { authUrl, stateCookie: oauthStateCookieHeader(state, OAUTH_TTL_SECONDS, request) };
}

export async function completeGoogleOAuth(ctx: AppContext, user: AppUser, request: Request) {
  const url = new URL(request.url);
  const clearCookie = oauthStateCookieHeader("", 0, request);
  const errParam = url.searchParams.get("error");
  if (errParam) {
    return { ok: false as const, status: "cancelled", clearCookie };
  }
  const code = url.searchParams.get("code")?.trim() ?? "";
  const state = url.searchParams.get("state")?.trim() ?? "";
  const cookieState = readCookie(request, OAUTH_STATE_COOKIE) ?? "";
  if (!code || !state || !cookieState || !safeEqual(state, cookieState)) {
    throw new HttpError(400, "La autorización OAuth caducó o no es válida. Vuelve a intentarlo.", "oauth_state_invalid");
  }

  const cacheKey = OAUTH_CACHE_PREFIX + hashToken(state);
  const rawCached = await ctx.cache.get(cacheKey);
  await ctx.cache.del(cacheKey);
  if (!rawCached) {
    throw new HttpError(400, "La solicitud de autorización ha caducado. Vuelve a conectar Google Calendar.", "oauth_state_expired");
  }
  let cached: { userId: string; codeVerifier: string };
  try { cached = JSON.parse(rawCached) as { userId: string; codeVerifier: string }; }
  catch { throw new HttpError(400, "Estado OAuth corrupto.", "oauth_state_invalid"); }
  if (cached.userId !== user.id) {
    throw new HttpError(403, "La autorización pertenecía a otra cuenta activa.", "oauth_user_mismatch");
  }

  const { config, client } = connectorFor(ctx, request);
  if (!config.configured) throw new HttpError(503, "Google OAuth no está configurado.", "google_not_configured");
  const fetchFn = ctx.fetchFn ?? fetch;
  const now = ctx.now();
  const tokens = await exchangeGoogleCode(fetchFn, config, code, cached.codeVerifier, now);
  const account = await fetchGoogleUserInfo(fetchFn, config, tokens.accessToken);
  const remoteSources = await client.listSources(tokens);

  const connectionId = await withAccountTransaction(ctx, user.id, async tx => {
    const existing = await tx.query<Row>(
      `SELECT id, encrypted_tokens FROM calendar_connections WHERE user_id = $1 AND provider = 'google' AND external_account_id = $2 FOR UPDATE`,
      [user.id, account.externalAccountId],
    );
    let mergedTokens = tokens;
    if (existing[0] && !tokens.refreshToken) {
      try {
        const prev = decodeTokens(String(existing[0].encrypted_tokens));
        if (prev.refreshToken) mergedTokens = { ...tokens, refreshToken: prev.refreshToken };
      } catch { /* Se conserva el token recién emitido. */ }
    }
    const encrypted = encryptSecret(JSON.stringify(mergedTokens));
    const connId = existing[0] ? String(existing[0].id) : randomUUID();
    if (existing[0]) {
      await tx.query(
        `UPDATE calendar_connections SET account_email = $2, encrypted_tokens = $3, scopes = $4, status = 'active', last_error = NULL, updated_at = $5 WHERE id = $1`,
        [connId, account.email, encrypted, mergedTokens.scope ?? GOOGLE_CALENDAR_SCOPES, now.toISOString()],
      );
    } else {
      await tx.query(
        `INSERT INTO calendar_connections (id, user_id, provider, external_account_id, account_email, encrypted_tokens, scopes, status, last_error, created_at, updated_at)
         VALUES ($1, $2, 'google', $3, $4, $5, $6, 'active', NULL, $7, $7)`,
        [connId, user.id, account.externalAccountId, account.email, encrypted, mergedTokens.scope ?? GOOGLE_CALENDAR_SCOPES, now.toISOString()],
      );
    }

    for (const remote of remoteSources.sort((a, b) => a.externalId.localeCompare(b.externalId))) {
      const existingSrc = await tx.query<Row>(
        `SELECT id, selected, sync_mode FROM calendar_sources WHERE connection_id = $1 AND external_id = $2 FOR UPDATE`,
        [connId, remote.externalId],
      );
      const writable = canWriteToAccessRole(remote.accessRole);
      const sourceId = existingSrc[0] ? String(existingSrc[0].id) : randomUUID();
      const zone = validZone(remote.timeZone) ? remote.timeZone : null;
      if (existingSrc[0]) {
        const nextMode: SyncMode = writable && existingSrc[0].sync_mode === "bidirectional" ? "bidirectional" : "readonly";
        await tx.query(
          `UPDATE calendar_sources SET name=$2, is_primary=$3, access_role=$4, sync_mode=$5, updated_at=$6, time_zone=$7,
             refresh_pending=TRUE WHERE id=$1`,
          [sourceId, remote.name, remote.primary, remote.accessRole, nextMode, now.toISOString(), zone],
        );
      } else {
        await tx.query(
          `INSERT INTO calendar_sources (id, user_id, connection_id, external_id, name, is_primary, access_role,
             selected, sync_mode, created_at, updated_at, time_zone)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10, $11)`,
          [
            sourceId, user.id, connId, remote.externalId, remote.name, remote.primary, remote.accessRole,
            remote.primary, writable ? "bidirectional" : "readonly", now.toISOString(), zone,
          ],
        );
      }
      await tx.query(`UPDATE publication_links SET source_id=$5
        WHERE user_id=$1 AND provider=$2 AND external_account_id=$3 AND calendar_id=$4`,
        [user.id, "google", account.externalAccountId, remote.externalId, sourceId]);
    }
    await tx.query(`UPDATE calendar_sources SET sync_mode='readonly', access_role='freeBusyReader', refresh_pending=TRUE,
       last_error='Google ya no ofrece acceso a este calendario.'
       WHERE user_id=$1 AND connection_id=$2 AND NOT (external_id=ANY($3::text[]))`,
      [user.id, connId, remoteSources.map(source => source.externalId)]);
    await resumeGooglePublications(tx, user.id, null, now);
    return connId;
  });

  // Primera sincronización automática de los calendarios seleccionados (p. ej. el principal).
  const selectedRows = await ctx.db.query<Row>(
    `SELECT ${SOURCE_COLUMNS} FROM calendar_sources WHERE connection_id = $1 AND user_id = $2 AND selected = TRUE`,
    [connectionId, user.id],
  );
  for (const row of selectedRows) {
    try {
      await syncSourceRecord(ctx, user, mapSource(row, "google"), request, "pull", { skipIfLocked: true });
    } catch { /* El error queda registrado en last_error y sync_logs sin abortar el alta. */ }
  }

  return { ok: true as const, status: "connected", connectionId, clearCookie };
}

// ---------- Listado, configuración y desconexión ----------
export async function listConnectorState(ctx: AppContext, userId: string, request: Request): Promise<ConnectorStateView> {
  const config = resolveGoogleConfig(ctx, request);
  const connRows = await ctx.db.query<Row>(
    `SELECT ${CONNECTION_COLUMNS} FROM calendar_connections WHERE user_id = $1 ORDER BY created_at, id`,
    [userId],
  );
  const providerByConn = new Map<string, CalendarConnectionView["provider"]>(
    connRows.map(r => [String(r.id), r.provider as CalendarConnectionView["provider"]]),
  );
  const sourceRows = await ctx.db.query<Row>(
    `SELECT ${SOURCE_COLUMNS} FROM calendar_sources WHERE user_id = $1 ORDER BY is_primary DESC, name, id`,
    [userId],
  );
  const publications = await listGooglePublications(ctx.db, userId);
  const statusByConn = new Map(connRows.map(row => [String(row.id), row.status]));
  const logRows = await ctx.db.query<Row>(
    `SELECT ${LOG_COLUMNS} FROM sync_logs WHERE user_id = $1 ORDER BY created_at DESC LIMIT 15`,
    [userId],
  );
  return {
    googleConfigured: config.configured,
    redirectUri: config.redirectUri,
    connections: connRows.map(r => toConnectionView(mapConnection(r))),
    sources: sourceRows.map(r => {
      const source = toSourceView(mapSource(r, providerByConn.get(String(r.connection_id)) ?? "google"));
      const linked = publications.filter(publication => publication.sourceId === source.id);
      return {
        ...source,
        active: statusByConn.get(source.connectionId) !== "revoked" && source.accessRole !== "freeBusyReader",
        pendingPublications: linked.filter(publication => publication.state === "pending" || publication.state === "error").length,
        publicationConflicts: linked.filter(publication => publication.state === "conflict").length,
      };
    }),
    recentLogs: logRows.map(r => mapSyncLog(r)),
  };
}

export async function updateSourceSettings(ctx: AppContext, user: AppUser, sourceId: string, input: Input, request: Request): Promise<CalendarSourceView> {
  const { current, updated } = await withAccountTransaction(ctx, user.id, async tx => {
    const row = await tx.query<Row>(
      `SELECT s.*, c.provider AS conn_provider FROM calendar_sources s
       JOIN calendar_connections c ON c.id = s.connection_id
       WHERE s.id = $1 AND s.user_id = $2`,
      [sourceId, user.id],
    );
    if (!row[0]) throw new HttpError(404, "El calendario conectado no existe o no pertenece a tu cuenta.", "not_found");
    const current = mapSource(row[0], row[0].conn_provider as CalendarSourceView["provider"]);

    let selected = current.selected;
    let syncMode = current.syncMode;
    let defaultCategoryId = current.defaultCategoryId;
    let counts = current.countsForAvailability ?? true;

    if (Object.hasOwn(input, "countsForAvailability")) {
      if (typeof input.countsForAvailability !== "boolean") throw new HttpError(400, "Valor de disponibilidad no válido.", "invalid");
      counts = input.countsForAvailability;
    }

    if (Object.hasOwn(input, "selected")) {
      if (typeof input.selected !== "boolean") throw new HttpError(400, "Valor de selección no válido.", "invalid");
      selected = input.selected;
    }
    if (Object.hasOwn(input, "syncMode")) {
      if (input.syncMode !== "readonly" && input.syncMode !== "bidirectional") {
        throw new HttpError(400, "Modo de sincronización no válido.", "invalid");
      }
      if (input.syncMode === "bidirectional" && !canWriteToAccessRole(current.accessRole)) {
        throw new HttpError(400, "Este calendario es de solo lectura en Google y no permite escritura bidireccional.", "source_readonly");
      }
      syncMode = input.syncMode;
    }
    if (Object.hasOwn(input, "defaultCategoryId")) {
      if (input.defaultCategoryId === null || input.defaultCategoryId === "") {
        defaultCategoryId = null;
      } else if (typeof input.defaultCategoryId === "string" && input.defaultCategoryId.length <= 80) {
        const cat = await tx.query(`SELECT 1 FROM life_categories WHERE id = $1 AND user_id = $2`, [input.defaultCategoryId, user.id]);
        if (!cat.length) throw new HttpError(404, "La categoría no existe o no pertenece a tu cuenta.", "not_found");
        defaultCategoryId = input.defaultCategoryId;
      } else {
        throw new HttpError(400, "Categoría por defecto no válida.", "invalid");
      }
    }

    const updatedRows = await tx.query<Row>(
      `UPDATE calendar_sources SET selected = $3, sync_mode = $4, default_category_id = $5, updated_at = $6,
         counts_for_availability=$7
       WHERE id = $1 AND user_id = $2 RETURNING ${SOURCE_COLUMNS}`,
      [sourceId, user.id, selected, syncMode, defaultCategoryId, ctx.now().toISOString(), counts],
    );
    const updated = mapSource(updatedRows[0], current.provider);
    if (selected && syncMode === "bidirectional" && (selected !== current.selected || syncMode !== current.syncMode)) {
      await resumeGooglePublications(tx, user.id, sourceId, ctx.now());
    }
    return { current, updated };
  });

  if (!current.selected && updated.selected) {
    try { await syncSourceRecord(ctx, user, updated, request, "pull", { skipIfLocked: true }); }
    catch { /* Queda reflejado en lastError / sync_logs. */ }
  } else if (current.selected && !updated.selected) {
    const connRows = await ctx.db.query<Row>(`SELECT ${CONNECTION_COLUMNS} FROM calendar_connections WHERE id = $1`, [updated.connectionId]);
    if (connRows[0]) {
      try {
        const tokens = await ensureFreshTokens(ctx, mapConnection(connRows[0]), request);
        await bestEffortStopWatch(ctx, updated, tokens, request);
      } catch { /* No bloquea desactivar el calendario. */ }
    }
    // Si no se pudo avisar a Google (token sin refrescar, red), el canal se olvida igualmente aquí:
    // sus avisos dejan de autenticarse y caduca solo en Google.
    await clearWatch(ctx, updated);
  }

  const fresh = await ctx.db.query<Row>(`SELECT ${SOURCE_COLUMNS} FROM calendar_sources WHERE id = $1 AND user_id = $2`, [sourceId, user.id]);
  return toSourceView(mapSource(fresh[0], current.provider));
}

export async function disconnectConnection(
  ctx: AppContext,
  userId: string,
  connectionId: string,
  removeItems: boolean,
  request: Request,
) {
  const connRows = await ctx.db.query<Row>(
    `SELECT ${CONNECTION_COLUMNS} FROM calendar_connections WHERE id = $1 AND user_id = $2`,
    [connectionId, userId],
  );
  if (!connRows[0]) throw new HttpError(404, "La conexión no existe o no pertenece a tu cuenta.", "not_found");
  const connection = mapConnection(connRows[0]);
  const srcRows = await ctx.db.query<Row>(
    `SELECT ${SOURCE_COLUMNS} FROM calendar_sources WHERE connection_id = $1 AND user_id = $2`,
    [connectionId, userId],
  );
  try {
    const tokens = decodeTokens(connection.encryptedTokens);
    for (const r of srcRows) await bestEffortStopWatch(ctx, mapSource(r, connection.provider), tokens, request);
  } catch { /* No bloquea la desconexión si el token ya estaba revocado. */ }

  await withAccountTransaction(ctx, userId, async tx => {
    if (removeItems) {
      await tx.query(
        `DELETE FROM agenda_items WHERE user_id = $1 AND source_id IN (SELECT id FROM calendar_sources WHERE connection_id = $2)`,
        [userId, connectionId],
      );
    } else {
      await tx.query(
        // Al reconectar se vuelve a enlazar desde la misma cuenta y calendario.
        // external_updated_at pasa a guardar el momento de la desconexión, para distinguir después una copia intacta
        // de una editada aquí (updated_at posterior).
        `UPDATE agenda_items a SET source_id = NULL, source_provider = 'local', source_name = NULL,
           external_etag = CASE WHEN $4='google' THEN '["google",' || to_json($5::text)::text || ',' || to_json(s.external_id)::text || ']' END,
           external_updated_at = $3, sync_status = 'synced', sync_error = NULL, conflict_remote_json = NULL
         FROM calendar_sources s WHERE a.user_id=$1 AND s.user_id=$1 AND s.connection_id=$2 AND a.source_id=s.id`,
        [userId, connectionId, ctx.now().toISOString(), connection.provider, connection.externalAccountId],
      );
    }
    await tx.query(`DELETE FROM calendar_connections WHERE id = $1 AND user_id = $2`, [connectionId, userId]);
  });
}

// ---------- Sincronización Pull ----------
const SYNC_ITEM_COLS = `id, title, kind, status, certainty, category_id, category_locked, source_provider, source_name,
  source_id, external_id, external_etag, external_updated_at, sync_status, sync_error, conflict_remote_json,
  schedule_precision, schedule_start, schedule_end, schedule_zone, schedule_end_exclusive, deadline, busy`;

function sameValue(a: unknown, b: unknown) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

// external_etag no representa una versión remota mientras la fila está
// desvinculada. Guarda su origen completo para distinguir calendarios con
// el mismo identificador de evento; las copias anteriores quedan sueltas.
const detachedGoogleOrigin = (accountId: string, calendarId: string) => JSON.stringify(["google", accountId, calendarId]);

async function syncSourceRecord(
  ctx: AppContext,
  user: SyncUser,
  source: SourceRecord,
  request: Request,
  direction: SyncDirection,
  opts: { skipIfLocked?: boolean; applyRemote?: ApplyRemoteReservation } = {},
): Promise<SyncLogView | null> {
  const lockKey = "timetuck:sync:lock:" + source.id;
  const lockToken = await ctx.cache.acquireLock(lockKey, SYNC_LOCK_SECONDS);
  if (!lockToken) {
    if (opts.skipIfLocked) return null;
    throw new HttpError(409, "Ya hay una sincronización en curso para este calendario.", "sync_in_progress");
  }

  const startedAt = Date.now();
  try {
    const [current] = await ctx.db.query<Row>(`SELECT ${SOURCE_COLUMNS} FROM calendar_sources WHERE user_id=$1 AND id=$2`,
      [user.id, source.id]);
    if (!current) throw new HttpError(404, "El calendario ya no existe.", "not_found");
    const incomingChannel = source.watchChannelId;
    source = mapSource(current, source.provider);
    if (direction === "webhook" && (!source.selected || incomingChannel !== source.watchChannelId)) return null;
    if (direction === "watch" && (!source.selected || source.accessRole === "freeBusyReader"
      || (!watchIsDue(source, ctx.now()) && !source.lastError))) return null;
    const connection = await sourceConnection(ctx, source);
    const session = await googleSession(ctx, connection, request);
    // Registrar antes de leer cierra el hueco al recuperar un canal que ya había caducado.
    if (direction === "watch") await maybeStartWatch(ctx, user, source, session.tokens(), request);

    const linkSql = `SELECT * FROM publication_links WHERE user_id=$1 AND provider='google' AND external_account_id=$2 AND calendar_id=$3`;
    const linkParams = [user.id, connection.externalAccountId, source.externalId];
    const beforePull = await ctx.db.query<PublicationLink>(linkSql, linkParams);

    const now = ctx.now();
    const fullWindowMin = new Date(now.getTime() - 30 * 86_400_000).toISOString();
    const fullWindowMax = new Date(now.getTime() + 180 * 86_400_000).toISOString();
    const zone = source.timeZone ?? user.defaultZone ?? "Europe/Madrid";
    const refresh = source.refreshPending || !source.coverage
      || Date.parse(source.coverage.end) < now.getTime() + 30 * 86_400_000;
    const pull = await session.run((client, tokens) => client.pullChanges(tokens, source.externalId, {
      syncCursor: refresh ? null : source.syncCursor,
      defaultZone: zone,
      timeMin: fullWindowMin,
      timeMax: fullWindowMax,
    }));
    const changesById = new Map(pull.changes.map(change => [change.externalId, change]));
    const publicationReads = new Map<string, GooglePublicationObservation>();
    for (const link of beforePull) {
      if (!link.active) continue;
      const listed = changesById.get(link.event_id);
      if (listed && !listed.deleted && (listed.externalEtag || listed.publicationMarker !== link.marker)) continue;
      if (!listed && (!pull.fullSync || !link.common_body)) continue;
      publicationReads.set(link.event_id, await session.run((client, tokens) =>
        client.getPublication(tokens, source.externalId, link.event_id, link.common_body?.schedule?.timeZone ?? zone)));
    }

    const stats = await withAccountTransaction(ctx, user.id, async tx => {
      const [fresh] = await tx.query<Row>(`SELECT s.sync_cursor, s.selected, s.watch_channel_id, c.status FROM calendar_sources s
        JOIN calendar_connections c ON c.user_id=s.user_id AND c.id=s.connection_id
        WHERE s.user_id=$1 AND s.id=$2 AND c.id=$3 AND c.external_account_id=$4`,
        [user.id, source.id, connection.id, connection.externalAccountId]);
      if (!fresh || fresh.status === "revoked" || fresh.sync_cursor !== source.syncCursor || fresh.selected !== source.selected
        || (direction === "webhook" && fresh.watch_channel_id !== source.watchChannelId)) {
        throw new HttpError(503, "El calendario cambió durante la lectura.", "sync_in_progress");
      }
      const currentLinks = await tx.query<PublicationLink>(linkSql, linkParams);
      const beforeByEvent = new Map(beforePull.map(link => [link.event_id, link]));
      const publicationIds = new Set<string>();
      let publicationConflicts = 0;
      for (const link of currentLinks) {
        const change = changesById.get(link.event_id);
        const alreadyRead = publicationReads.get(link.event_id);
        const remote = alreadyRead ?? (change ? publicationObservation(change) : null);
        if (!remote) continue;
        // Una colisión ajena sigue siendo un evento ordinario. La retirada
        // de una generación propia se recuerda para reconocer sus ecos.
        if (remote.version && remote.marker !== link.marker) continue;
        if (!remote.version && remote.marker && remote.marker !== link.marker) continue;
        publicationIds.add(link.event_id);
        const before = beforeByEvent.get(link.event_id);
        if (!link.active || !before || before.etag !== link.etag || before.active !== link.active) continue;
        if (!alreadyRead && change?.deleted && !change.publicationMarker) continue;
        if (await reconcilePublication(tx, link, remote, now, opts.applyRemote ?? applyRemoteReservation) === "conflict") publicationConflicts++;
      }
      const rules = await listRulesForSync(tx, user.id);
      // Además de las filas del calendario se bloquean las copias conservadas al desconectar (sin origen, con id
      // externo) de los eventos que trae esta lectura: se reenlazan en lugar de duplicarse. Todo en una sola
      // sentencia y en el mismo orden que applyRulesToItems, para no cruzar bloqueos con otras transacciones.
      const pulledIds = JSON.stringify(pull.changes.filter(c => !c.deleted).map(c => c.externalId));
      const lockedRows = await tx.query<AgendaRow>(
        `SELECT ${SYNC_ITEM_COLS}, updated_at FROM agenda_items
         WHERE user_id = $1 AND (source_id = $2
           OR (source_id IS NULL AND external_etag=$4 AND external_id IN (SELECT jsonb_array_elements_text($3::jsonb))))
         ORDER BY created_at, id FOR UPDATE`,
        [user.id, source.id, pulledIds, detachedGoogleOrigin(connection.externalAccountId, source.externalId)],
      );
      type Detached = CalendarItem & { rowId: string; editedSinceDetach: boolean };
      const byExternal = new Map<string, CalendarItem & { rowId: string }>();
      const detached = new Map<string, Detached[]>();
      for (const row of lockedRows) {
        const mapped = mapAgendaItemRow(row);
        if (row.source_id) {
          if (mapped.externalId) byExternal.set(mapped.externalId, { ...mapped, rowId: mapped.id });
          continue;
        }
        // Al desconectar, external_updated_at guarda el momento de la desconexión: una edición posterior lo supera.
        const detachedAt = row.external_updated_at ? Date.parse(isoTime(row.external_updated_at)) : NaN;
        const editedSinceDetach = !(Date.parse(isoTime(row.updated_at)) <= detachedAt);
        const externalId = String(row.external_id);
        const list = detached.get(externalId) ?? [];
        list.push({ ...mapped, rowId: mapped.id, editedSinceDetach });
        detached.set(externalId, list);
      }

      let created = 0, updated = 0, deleted = 0, conflicts = publicationConflicts;
      const seenIds = new Set<string>();
      const nowIso = now.toISOString();

      for (const change of pull.changes) {
        seenIds.add(change.externalId);
        if (publicationIds.has(change.externalId)) continue;
        const existing = byExternal.get(change.externalId);

        if (change.deleted) {
          if (!existing) continue;
          if (existing.syncStatus === "conflict") {
            await tx.query(
              `UPDATE agenda_items SET conflict_remote_json = NULL, sync_error = 'Eliminado en Google Calendar', updated_at = $3 WHERE id = $1 AND user_id = $2`,
              [existing.rowId, user.id, nowIso],
            );
            conflicts += 1;
          } else if (existing.syncStatus !== "pending") {
            await tx.query(`DELETE FROM agenda_items WHERE id = $1 AND user_id = $2`, [existing.rowId, user.id]);
            deleted += 1;
          }
          continue;
        }

        if (existing && (existing.syncStatus === "conflict" || existing.syncStatus === "pending")) {
          if (existing.syncStatus === "conflict") {
            const snap = remoteChangeToSnapshot(change);
            await tx.query(
              `UPDATE agenda_items SET conflict_remote_json = $3, updated_at = $4 WHERE id = $1 AND user_id = $2`,
              [existing.rowId, user.id, snap ? JSON.stringify(snap) : null, nowIso],
            );
            conflicts += 1;
          }
          continue;
        }

        // Sin fila enlazada, una copia conservada del mismo evento se adopta: conserva su categoría y su estado.
        const adopted = existing ? undefined : detached.get(change.externalId)?.shift();
        const title = change.title ?? "(Sin título)";
        const kind = change.kind ?? "event";
        const remoteCertainty = change.certainty ?? "confirmed";
        // Google no distingue «sin definir» de «confirmado»: el eco de un envío propio no pisa esa elección local.
        const certainty = (existing ?? adopted)?.certainty === "unknown" && remoteCertainty === "confirmed" ? "unknown" : remoteCertainty;
        const schedule = change.schedule ?? null;
        const busy = change.busy !== false;
        const cat = resolveSyncedCategory(
          existing ?? adopted,
          {
            title, categoryId: (existing ?? adopted)?.categoryId ?? null, categoryLocked: (existing ?? adopted)?.categoryLocked ?? false,
            sourceProvider: "google", sourceName: source.name,
          },
          rules,
          source.defaultCategoryId,
        );
        const attendeesJson = change.attendees?.length ? JSON.stringify(change.attendees) : null;

        // Una copia que se editó aquí mientras estaba desconectada y ya no coincide con Google no se pisa:
        // se reenlaza en conflicto, con la versión de Google al lado, y decide la persona.
        const sameAsRemote = adopted && adopted.title === title && adopted.kind === kind && sameValue(adopted.schedule, schedule)
          && (adopted.certainty === remoteCertainty || (adopted.certainty === "unknown" && remoteCertainty === "confirmed"));
        if (adopted && adopted.editedSinceDetach && !sameAsRemote) {
          const snap = remoteChangeToSnapshot(change);
          await tx.query(
            `UPDATE agenda_items SET source_provider = 'google', source_id = $3, source_name = $4, external_etag = $5,
               external_updated_at = $6, sync_status = 'conflict', sync_error = $7, conflict_remote_json = $8,
               attendees_json = $9, updated_at = $10, busy=$11
             WHERE id = $1 AND user_id = $2`,
            [
              adopted.rowId, user.id, source.id, source.name, change.externalEtag, change.externalUpdatedAt,
              "Conflicto: lo cambiaste aquí mientras el calendario estaba desconectado.",
              snap ? JSON.stringify(snap) : null, attendeesJson, nowIso, busy,
            ],
          );
          conflicts += 1;
          continue;
        }

        const target = existing ?? adopted;
        if (target) {
          const changed = !existing
            || existing.title !== title
            || existing.kind !== kind
            || existing.certainty !== certainty
            || !sameValue(existing.schedule, schedule)
            || existing.externalEtag !== change.externalEtag
            || existing.busy !== busy
            || existing.categoryId !== cat.categoryId
            || existing.sourceName !== source.name;

          await tx.query(
            `UPDATE agenda_items SET title = $3, kind = $4, certainty = $5, category_id = $6, category_locked = $7,
               source_name = $8, external_etag = $9, external_updated_at = $10, sync_status = 'synced', sync_error = NULL,
               conflict_remote_json = NULL, attendees_json = $11, schedule_precision = $12, schedule_start = $13,
               schedule_end = $14, schedule_zone = $15, schedule_end_exclusive = $16, updated_at = $17,
               source_provider = 'google', source_id = $18, busy=$19
             WHERE id = $1 AND user_id = $2`,
            [
              target.rowId, user.id, title, kind, certainty, cat.categoryId, cat.categoryLocked,
              source.name, change.externalEtag, change.externalUpdatedAt, attendeesJson,
              schedule?.precision ?? null, schedule?.start ?? null, schedule?.end ?? null,
              schedule?.timeZone ?? null, schedule ? schedule.endExclusive : null, nowIso, source.id, busy,
            ],
          );
          if (changed) updated += 1;
        } else {
          await tx.query(
            `INSERT INTO agenda_items (id, user_id, title, kind, status, certainty, category_id, category_locked,
               source_provider, source_name, source_id, external_id, external_etag, external_updated_at,
               sync_status, sync_error, conflict_remote_json, attendees_json,
               schedule_precision, schedule_start, schedule_end, schedule_zone, schedule_end_exclusive, deadline, created_at, updated_at, busy)
             VALUES ($1, $2, $3, $4, 'open', $5, $6, $7, 'google', $8, $9, $10, $11, $12, 'synced', NULL, NULL, $13,
               $14, $15, $16, $17, $18, NULL, $19, $19, $20)`,
            [
              randomUUID(), user.id, title, kind, certainty, cat.categoryId, cat.categoryLocked,
              source.name, source.id, change.externalId, change.externalEtag, change.externalUpdatedAt, attendeesJson,
              schedule?.precision ?? null, schedule?.start ?? null, schedule?.end ?? null,
              schedule?.timeZone ?? null, schedule ? schedule.endExclusive : null, nowIso, busy,
            ],
          );
          created += 1;
        }
      }

      if (pull.fullSync) {
        const minDay = fullWindowMin.slice(0, 10);
        const maxDay = fullWindowMax.slice(0, 10);
        for (const [extId, existing] of byExternal) {
          if (seenIds.has(extId) || existing.syncStatus !== "synced") continue;
          const anchor = existing.schedule?.start;
          const inWindow = !anchor
            ? true
            : anchor.length === 10
              ? anchor >= minDay && anchor <= maxDay
              : anchor >= fullWindowMin && anchor <= fullWindowMax;
          if (inWindow) {
            await tx.query(`DELETE FROM agenda_items WHERE id = $1 AND user_id = $2`, [existing.rowId, user.id]);
            deleted += 1;
          }
        }
      }

      await tx.query(
        `UPDATE calendar_sources SET sync_cursor=$3, last_synced_at=$4, last_error=NULL, updated_at=$4,
          coverage_start=COALESCE($5::timestamptz,coverage_start), coverage_end=COALESCE($6::timestamptz,coverage_end),
          refresh_pending=FALSE WHERE id=$1 AND user_id=$2`,
        [source.id, user.id, pull.nextSyncCursor, nowIso, pull.coverage?.start ?? null, pull.coverage?.end ?? null],
      );
      return { created, updated, deleted, conflicts };
    });

    if (direction !== "watch") await maybeStartWatch(ctx, user, source, session.tokens(), request);

    const logStatus: SyncLogStatus = stats.conflicts > 0 ? "conflict" : "ok";
    const logId = randomUUID();
    const durationMs = Date.now() - startedAt;
    await ctx.db.query(
      `INSERT INTO sync_logs (id, user_id, source_id, source_name, direction, status, items_created, items_updated, items_deleted, conflicts, duration_ms, error_summary, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NULL, $12)`,
      [
        logId, user.id, source.id, source.name, direction, logStatus,
        stats.created, stats.updated, stats.deleted, stats.conflicts, Math.max(0, Math.round(durationMs)), now.toISOString(),
      ],
    );
    const createdLog = await ctx.db.query<Row>(`SELECT ${LOG_COLUMNS} FROM sync_logs WHERE id = $1`, [logId]);
    return mapSyncLog(createdLog[0]);
  } catch (error) {
    const summary = sanitizeSyncError(error);
    const now = ctx.now();
    if (error instanceof HttpError && ["sync_in_progress", "connector_changed"].includes(error.code)) throw error;
    await withAccountTransaction(ctx, user.id, tx => tx.query(
      `UPDATE calendar_sources SET last_error=$3, updated_at=$4 WHERE user_id=$1 AND id=$2`, [user.id, source.id, summary, now.toISOString()]));
    await recordSyncLog(ctx.db, {
      userId: user.id,
      sourceId: source.id,
      sourceName: source.name,
      direction,
      status: "error",
      durationMs: Date.now() - startedAt,
      errorSummary: summary,
      now,
    });
    throw error;
  } finally {
    await ctx.cache.releaseLock(lockKey, lockToken);
  }
}

export async function syncUserSources(ctx: AppContext, user: AppUser, sourceId: string | null, request: Request,
  applyRemote?: ApplyRemoteReservation) {
  const rows = sourceId
    ? await ctx.db.query<Row>(
      `SELECT s.*, c.provider AS conn_provider FROM calendar_sources s
       JOIN calendar_connections c ON c.id = s.connection_id
       WHERE s.id = $1 AND s.user_id = $2`,
      [sourceId, user.id],
    )
    : await ctx.db.query<Row>(
      `SELECT s.*, c.provider AS conn_provider FROM calendar_sources s
       JOIN calendar_connections c ON c.id = s.connection_id
       WHERE s.user_id = $1 AND s.selected = TRUE AND c.status <> 'revoked' ORDER BY s.is_primary DESC, s.id`,
      [user.id],
    );

  if (sourceId && !rows[0]) throw new HttpError(404, "El calendario no existe o no pertenece a tu cuenta.", "not_found");

  await withAccountTransaction(ctx, user.id, tx => resumeGooglePublications(tx, user.id, sourceId, ctx.now()));
  await drainGooglePublications(ctx, request, { userId: user.id, sourceId });
  const results: SyncLogView[] = [];
  const errors: Array<{ sourceId: string; message: string }> = [];
  for (const r of rows) {
    const src = mapSource(r, r.conn_provider as CalendarSourceView["provider"]);
    try {
      const log = await syncSourceRecord(ctx, user, src, request, "pull", { skipIfLocked: !sourceId, applyRemote });
      if (log) results.push(log);
    } catch (error) {
      if (sourceId) throw error;
      errors.push({ sourceId: src.id, message: sanitizeSyncError(error) });
    }
  }
  return { synced: results.length, logs: results, errors };
}

// ---------- Escrituras bidireccionales y resolución de conflictos ----------
async function loadWritableSource(ctx: AppContext, userId: string, sourceId: string, request: Request) {
  const rows = await ctx.db.query<Row>(
    `SELECT s.*, c.provider AS conn_provider FROM calendar_sources s
     JOIN calendar_connections c ON c.id = s.connection_id
     WHERE s.id = $1 AND s.user_id = $2`,
    [sourceId, userId],
  );
  if (!rows[0]) throw new HttpError(404, "El calendario conectado no existe o no pertenece a tu cuenta.", "not_found");
  const source = mapSource(rows[0], rows[0].conn_provider as CalendarSourceView["provider"]);
  if (source.syncMode !== "bidirectional" || !canWriteToAccessRole(source.accessRole)) {
    throw new HttpError(409, "Este calendario está en modo solo lectura y no se puede modificar.", "source_readonly");
  }
  const connRows = await ctx.db.query<Row>(`SELECT ${CONNECTION_COLUMNS} FROM calendar_connections WHERE id = $1`, [source.connectionId]);
  if (!connRows[0]) throw new HttpError(404, "La conexión ya no existe.", "not_found");
  const tokens = await ensureFreshTokens(ctx, mapConnection(connRows[0]), request);
  const { client } = connectorFor(ctx, request);
  return { source, tokens, client };
}

export async function prepareExternalCreate(
  ctx: AppContext,
  userId: string,
  sourceId: string,
  draft: CalendarItem,
  request: Request,
) {
  const { source, tokens, client } = await loadWritableSource(ctx, userId, sourceId, request);
  if (!source.selected) throw new HttpError(400, "Activa este calendario antes de crear eventos en él.", "source_not_selected");
  const startedAt = Date.now();
  const res = await client.pushCreate(tokens, source.externalId, draft);
  await recordSyncLog(ctx.db, {
    userId,
    sourceId: source.id,
    sourceName: source.name,
    direction: "push",
    status: "ok",
    created: 1,
    durationMs: Date.now() - startedAt,
    now: ctx.now(),
  });
  return {
    sourceProvider: source.provider,
    sourceName: source.name,
    sourceId: source.id,
    externalId: res.externalId ?? null,
    externalEtag: res.externalEtag ?? null,
    externalUpdatedAt: res.externalUpdatedAt ?? null,
  };
}

// El cliente dice sobre qué versión de Google hizo el cambio. Si el servidor ya tiene otra más nueva (la trajo un
// webhook, otra pestaña u otro dispositivo), enviar el cambio pisaría en silencio lo que cambió en Google: el
// If-Match saldría con el etag nuevo y Google lo aceptaría. Se corta antes y se devuelve la versión actual.
function assertFreshBase(base: CalendarItem, baseEtag: string | null | undefined, action: "editar" | "borrar") {
  if (!baseEtag || !base.externalEtag || baseEtag === base.externalEtag) return;
  throw new HttpError(
    409,
    action === "editar"
      ? "Este evento cambió en Google Calendar después de cargarlo aquí. Ya ves la versión actual: repite el cambio sobre ella."
      : "Este evento cambió en Google Calendar después de cargarlo aquí. Ya ves la versión actual: bórralo de nuevo si sigue sobrando.",
    "sync_stale",
    { item: base },
  );
}

function remoteFieldsChanged(base: CalendarItem, next: CalendarItem) {
  return base.title !== next.title
    || base.certainty !== next.certainty
    || !sameValue(base.schedule, next.schedule);
}

export async function pushExternalUpdate(
  ctx: AppContext,
  userId: string,
  base: CalendarItem,
  next: CalendarItem,
  request: Request,
  baseEtag?: string | null,
): Promise<{
  externalEtag?: string | null;
  externalUpdatedAt?: string | null;
  syncStatus: "synced";
} | null> {
  if (!base.sourceId || !base.externalId || base.sourceProvider === "local") return null;
  if (!remoteFieldsChanged(base, next)) return null;
  assertFreshBase(base, baseEtag, "editar");

  const { source, tokens, client } = await loadWritableSource(ctx, userId, base.sourceId, request);
  const startedAt = Date.now();
  const result = await client.pushUpdate(tokens, source.externalId, base.externalId, next, base.externalEtag);

  if (result.status === "conflict") {
    const nowIso = ctx.now().toISOString();
    const s = next.schedule;
    const rows = await ctx.db.query<AgendaRow>(
      `UPDATE agenda_items SET title = $3, kind = $4, status = $5, certainty = $6, category_id = $7, category_locked = $8,
         schedule_precision = $9, schedule_start = $10, schedule_end = $11, schedule_zone = $12, schedule_end_exclusive = $13,
         deadline = $14, sync_status = 'conflict', sync_error = $15, conflict_remote_json = $16, updated_at = $17
       WHERE id = $1 AND user_id = $2 RETURNING ${SYNC_ITEM_COLS}`,
      [
        base.id, userId, next.title, next.kind, next.status, next.certainty, next.categoryId ?? null, next.categoryLocked === true,
        s?.precision ?? null, s?.start ?? null, s?.end ?? null, s?.timeZone ?? null, s ? s.endExclusive : null,
        next.deadline ?? null, "Conflicto: este evento cambió también en Google Calendar.",
        result.remote ? JSON.stringify(result.remote) : null, nowIso,
      ],
    );
    await recordSyncLog(ctx.db, {
      userId,
      sourceId: source.id,
      sourceName: source.name,
      direction: "push",
      status: "conflict",
      conflicts: 1,
      durationMs: Date.now() - startedAt,
      errorSummary: "Conflicto concurrente detectado por ETag.",
      now: ctx.now(),
    });
    await ctx.cache.del(agendaCacheKey(userId));
    throw new HttpError(409, "Este evento cambió en Google Calendar mientras lo editabas. Elige qué versión conservar.", "sync_conflict", {
      item: rows[0] ? mapAgendaItemRow(rows[0]) : undefined,
      remote: result.remote ?? null,
    });
  }

  await recordSyncLog(ctx.db, {
    userId,
    sourceId: source.id,
    sourceName: source.name,
    direction: "push",
    status: "ok",
    updated: 1,
    durationMs: Date.now() - startedAt,
    now: ctx.now(),
  });
  return {
    externalEtag: result.externalEtag ?? base.externalEtag ?? null,
    externalUpdatedAt: result.externalUpdatedAt ?? ctx.now().toISOString(),
    syncStatus: "synced",
  };
}

export async function pushExternalDelete(ctx: AppContext, userId: string, base: CalendarItem, request: Request, baseEtag?: string | null): Promise<void> {
  if (!base.sourceId || !base.externalId || base.sourceProvider === "local") return;
  assertFreshBase(base, baseEtag, "borrar");
  const { source, tokens, client } = await loadWritableSource(ctx, userId, base.sourceId, request);
  const startedAt = Date.now();
  const result = await client.pushDelete(tokens, source.externalId, base.externalId, base.externalEtag);

  if (result.status === "conflict") {
    const rows = await ctx.db.query<AgendaRow>(
      `UPDATE agenda_items SET sync_status = 'conflict', sync_error = $3, conflict_remote_json = $4, updated_at = $5
       WHERE id = $1 AND user_id = $2 RETURNING ${SYNC_ITEM_COLS}`,
      [
        base.id, userId, "Conflicto al eliminar: el evento cambió en Google Calendar.",
        result.remote ? JSON.stringify(result.remote) : null, ctx.now().toISOString(),
      ],
    );
    await recordSyncLog(ctx.db, {
      userId,
      sourceId: source.id,
      sourceName: source.name,
      direction: "push",
      status: "conflict",
      conflicts: 1,
      durationMs: Date.now() - startedAt,
      errorSummary: "Conflicto concurrente al intentar borrar.",
      now: ctx.now(),
    });
    await ctx.cache.del(agendaCacheKey(userId));
    throw new HttpError(409, "Este evento cambió en Google Calendar antes de borrarlo. Revisa el conflicto.", "sync_conflict", {
      item: rows[0] ? mapAgendaItemRow(rows[0]) : undefined,
      remote: result.remote ?? null,
    });
  }

  await recordSyncLog(ctx.db, {
    userId,
    sourceId: source.id,
    sourceName: source.name,
    direction: "push",
    status: "ok",
    deleted: 1,
    durationMs: Date.now() - startedAt,
    now: ctx.now(),
  });
}

export async function resolveItemConflict(
  ctx: AppContext,
  userId: string,
  itemId: string,
  resolution: unknown,
  request: Request,
): Promise<{ deleted: boolean; item: CalendarItem | null }> {
  if (resolution !== "keep_remote" && resolution !== "keep_local") {
    throw new HttpError(400, "Resolución no válida. Usa keep_remote o keep_local.", "invalid");
  }
  const rows = await ctx.db.query<AgendaRow>(
    `SELECT ${SYNC_ITEM_COLS} FROM agenda_items WHERE id = $1 AND user_id = $2`,
    [itemId, userId],
  );
  if (!rows[0]) throw new HttpError(404, "El elemento no existe o no pertenece a tu cuenta.", "not_found");
  const current = mapAgendaItemRow(rows[0]);
  if (current.syncStatus !== "conflict" || !current.sourceId) {
    throw new HttpError(409, "Este elemento no tiene un conflicto de sincronización pendiente.", "no_conflict");
  }

  const nowIso = ctx.now().toISOString();
  if (resolution === "keep_remote") {
    const remote = (current.conflictRemote ?? null) as RemoteConflictSnapshot | null;
    if (!remote) {
      await ctx.db.query(`DELETE FROM agenda_items WHERE id = $1 AND user_id = $2`, [itemId, userId]);
      await ctx.cache.del(agendaCacheKey(userId));
      return { deleted: true, item: null };
    }
    const s = remote.schedule;
    const updated = await ctx.db.query<AgendaRow>(
      `UPDATE agenda_items SET title = $3, kind = $4, certainty = $5, external_etag = $6, external_updated_at = $7,
         schedule_precision = $8, schedule_start = $9, schedule_end = $10, schedule_zone = $11, schedule_end_exclusive = $12,
         sync_status = 'synced', sync_error = NULL, conflict_remote_json = NULL, updated_at = $13
       WHERE id = $1 AND user_id = $2 RETURNING ${SYNC_ITEM_COLS}`,
      [
        itemId, userId, remote.title, remote.kind, remote.certainty, remote.externalEtag, remote.externalUpdatedAt,
        s?.precision ?? null, s?.start ?? null, s?.end ?? null, s?.timeZone ?? null, s ? s.endExclusive : null, nowIso,
      ],
    );
    await ctx.cache.del(agendaCacheKey(userId));
    return { deleted: false, item: mapAgendaItemRow(updated[0]) };
  }

  // keep_local: sobrescribir Google Calendar sin condición ETag (o recrear si se borró allí).
  const { source, tokens, client } = await loadWritableSource(ctx, userId, current.sourceId, request);
  const startedAt = Date.now();
  const push = current.conflictRemote && current.externalId
    ? await client.pushUpdate(tokens, source.externalId, current.externalId, current)
    : await client.pushCreate(tokens, source.externalId, current);
  const updated = await ctx.db.query<AgendaRow>(
    `UPDATE agenda_items SET external_id = COALESCE($3, external_id), external_etag = $4, external_updated_at = $5,
       sync_status = 'synced', sync_error = NULL, conflict_remote_json = NULL, updated_at = $6
     WHERE id = $1 AND user_id = $2 RETURNING ${SYNC_ITEM_COLS}`,
    [itemId, userId, push.externalId ?? current.externalId ?? null, push.externalEtag ?? null, push.externalUpdatedAt ?? nowIso, nowIso],
  );
  await recordSyncLog(ctx.db, {
    userId,
    sourceId: source.id,
    sourceName: source.name,
    direction: "push",
    status: "ok",
    updated: 1,
    durationMs: Date.now() - startedAt,
    now: ctx.now(),
  });
  await ctx.cache.del(agendaCacheKey(userId));
  return { deleted: false, item: mapAgendaItemRow(updated[0]) };
}

// ---------- Webhook entrante de Google Calendar ----------
export async function handleGoogleWebhook(ctx: AppContext, request: Request) {
  const channelId = request.headers.get("x-goog-channel-id")?.trim() ?? "";
  const resourceState = request.headers.get("x-goog-resource-state")?.trim() ?? "";
  const channelToken = request.headers.get("x-goog-channel-token")?.trim() ?? "";
  if (!channelId) throw new HttpError(400, "Cabecera X-Goog-Channel-ID ausente.", "invalid_webhook");

  const rows = await ctx.db.query<Row>(
    `SELECT s.*, c.provider AS conn_provider, u.id AS u_id, u.email AS u_email, u.display_name AS u_display_name,
       u.role AS u_role, u.is_active AS u_is_active, u.default_zone AS u_default_zone, u.theme AS u_theme,
       u.confirm_external_writes AS u_confirm_external_writes, u.ai_quota_tier AS u_ai_quota_tier,
       u.daily_ai_limit AS u_daily_ai_limit, u.daily_voice_limit AS u_daily_voice_limit,
       u.voice_provider_pref AS u_voice_provider_pref, u.created_at AS u_created_at, u.updated_at AS u_updated_at
     FROM calendar_sources s
     JOIN calendar_connections c ON c.id = s.connection_id
     JOIN users u ON u.id = s.user_id
     WHERE s.watch_channel_id = $1`,
    [channelId],
  );
  if (!rows[0]) return { ok: true, ignored: true };
  const row = rows[0];
  const expectedHash = String(row.watch_token_hash ?? "");
  if (!expectedHash || !channelToken || !safeEqual(hashToken(channelToken), expectedHash)) {
    throw new HttpError(401, "Token de canal webhook no válido.", "invalid_webhook_token");
  }
  if (row.u_is_active !== true) return { ok: true, ignored: true };
  if (resourceState === "sync") return { ok: true, synced: false };

  const source = mapSource(row, row.conn_provider as CalendarSourceView["provider"]);
  // Un calendario desactivado no importa nada aunque su canal siga vivo en Google.
  if (!source.selected) return { ok: true, ignored: true };
  const user: AppUser = {
    id: String(row.u_id),
    email: String(row.u_email),
    displayName: String(row.u_display_name),
    role: row.u_role as AppUser["role"],
    isActive: true,
    defaultZone: String(row.u_default_zone),
    theme: String(row.u_theme),
    confirmExternalWrites: row.u_confirm_external_writes === true,
    aiQuotaTier: row.u_ai_quota_tier as AppUser["aiQuotaTier"],
    dailyAiLimit: Number(row.u_daily_ai_limit),
    dailyVoiceLimit: Number(row.u_daily_voice_limit),
    voiceProviderPref: row.u_voice_provider_pref as AppUser["voiceProviderPref"],
    createdAt: isoTime(row.u_created_at),
    updatedAt: isoTime(row.u_updated_at),
  };

  const log = await syncSourceRecord(ctx, user, source, request, "webhook", { skipIfLocked: true });
  // Con otra sincronización en curso el cambio que avisa Google puede no entrar en ella: un 503 hace
  // que Google reintente el aviso con espera creciente en lugar de darlo por entregado.
  if (!log) throw new HttpError(503, "Sincronización en curso. Reintenta el aviso.", "sync_in_progress");
  return { ok: true, synced: true };
}

// Traduce un fallo de Google durante el alta a un estado con nombre, para que la pantalla diga qué arreglar
// en lugar de un «no se pudo conectar» genérico. Solo viaja el código: el detalle se queda en el registro.
export function googleFailureStatus(error: unknown): string {
  if (!(error instanceof GoogleApiError)) return "error";
  if (error.oauthError === "invalid_client" || error.oauthError === "unauthorized_client") return "google_client_invalid";
  if (error.oauthError === "invalid_grant") return "oauth_code_invalid";
  if (error.status === 403 && /has not been used|is disabled|accessNotConfigured|SERVICE_DISABLED/i.test(error.message)) return "calendar_api_disabled";
  return "google_error";
}

// ---------- Helpers de contexto para Webhook & OAuth ----------
export function buildConnectorRedirect(request: Request, status: string) {
  const host = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() || request.headers.get("host")?.split(",")[0]?.trim();
  const base = host ? (isHttps(request) ? "https://" : "http://") + host : new URL(request.url).origin;
  const target = new URL("/", base);
  target.searchParams.set("connector", "google");
  target.searchParams.set("status", status);
  return target.toString();
}

export function dayInZone(date: Date, zone: string) {
  return dayKey(date, zone);
}
