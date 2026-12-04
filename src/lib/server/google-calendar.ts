// Adaptador OAuth 2.0 y cliente HTTP para Google Calendar API v3 sobre el contrato CalendarConnector.
import { createHash } from "node:crypto";
import type { CalendarItem } from "../calendar-model.ts";
import {
  calendarItemToGoogleEvent,
  googleEventToRemoteChange,
  remoteChangeToSnapshot,
  GOOGLE_PUBLICATION_MARKER,
  type AccessRole,
  type CalendarConnector,
  type GoogleCalendarEventPayload,
  type GooglePublicationEvent,
  type OAuthTokens,
  type PullChangesResult,
  type PushWriteResult,
  type RemoteCalendarSource,
  type RemoteEventChange,
  type WatchChannelRegistration,
} from "../connectors.ts";
import type { AppContext, GoogleRuntimeConfig } from "./context.ts";
import { HttpError, isHttps } from "./http.ts";

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v3/userinfo";
const GOOGLE_CALENDAR_API_URL = "https://www.googleapis.com/calendar/v3";
export const GOOGLE_CALENDAR_SCOPES = "openid email https://www.googleapis.com/auth/calendar";

const VALID_ROLES = new Set<AccessRole>(["owner", "writer", "reader", "freeBusyReader"]);
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_PAGES = 20;

export interface ResolvedGoogleConfig extends GoogleRuntimeConfig {
  configured: boolean;
  redirectUri: string;
  webhookUrl: string;
  authBaseUrl: string;
  tokenUrl: string;
  userInfoUrl: string;
  calendarApiBaseUrl: string;
}

export class GoogleApiError extends Error {
  status: number;
  oauthError?: string;
  reason?: string;
  retryAfter?: string;
  constructor(status: number, message: string, oauthError?: string) {
    super(message);
    this.status = status;
    this.oauthError = oauthError;
  }
}

function requestOrigin(request: Request): string {
  const forwardedHost = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  const host = forwardedHost || request.headers.get("host")?.split(",")[0]?.trim();
  if (host) return (isHttps(request) ? "https://" : "http://") + host;
  try {
    const parsed = new URL(request.url);
    return parsed.origin;
  } catch {
    return "http://localhost:3000";
  }
}

export function resolveGoogleConfig(ctx: AppContext, request: Request): ResolvedGoogleConfig {
  const raw = ctx.google;
  const origin = raw?.publicUrl ? raw.publicUrl.replace(/\/+$/, "") : requestOrigin(request);
  return {
    configured: !!(raw?.clientId && raw?.clientSecret),
    clientId: raw?.clientId ?? "",
    clientSecret: raw?.clientSecret ?? "",
    publicUrl: raw?.publicUrl,
    redirectUri: origin + "/api/connectors/google/callback",
    webhookUrl: origin + "/api/webhooks/google/calendar",
    authBaseUrl: (raw?.authBaseUrl ?? GOOGLE_AUTH_URL).replace(/\/+$/, ""),
    tokenUrl: raw?.tokenUrl ?? GOOGLE_TOKEN_URL,
    userInfoUrl: raw?.userInfoUrl ?? GOOGLE_USERINFO_URL,
    calendarApiBaseUrl: (raw?.calendarApiBaseUrl ?? GOOGLE_CALENDAR_API_URL).replace(/\/+$/, ""),
  };
}

export function buildGoogleAuthUrl(
  config: ResolvedGoogleConfig,
  opts: { state: string; codeVerifier: string; loginHint?: string },
): string {
  const challenge = createHash("sha256").update(opts.codeVerifier).digest("base64url");
  const url = new URL(config.authBaseUrl);
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", GOOGLE_CALENDAR_SCOPES);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("include_granted_scopes", "true");
  url.searchParams.set("state", opts.state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (opts.loginHint) url.searchParams.set("login_hint", opts.loginHint);
  return url.toString();
}

async function fetchJson<T>(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit = {},
): Promise<{ status: number; data: T; retryAfter?: string }> {
  const response = await fetchFn(url, {
    ...init,
    signal: init.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  let parsed: unknown = {};
  if (text) {
    try { parsed = JSON.parse(text); } catch { parsed = { message: text.slice(0, 200) }; }
  }
  return { status: response.status, data: parsed as T, retryAfter: response.headers.get("retry-after") ?? undefined };
}

function googleErrorFromPayload(status: number, data: unknown, fallback: string): GoogleApiError {
  if (data && typeof data === "object") {
    const obj = data as { error?: string | { message?: string; errors?: { reason?: string }[] }; error_description?: string; message?: string };
    const oauthError = typeof obj.error === "string" ? obj.error : undefined;
    const message = (typeof obj.error === "object" && obj.error?.message)
      || obj.error_description
      || obj.message
      || oauthError
      || fallback;
    const error = new GoogleApiError(status, message, oauthError);
    if (typeof obj.error === "object") error.reason = obj.error.errors?.[0]?.reason;
    return error;
  }
  return new GoogleApiError(status, fallback);
}

interface TokenEndpointResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
  scope?: string;
  error?: string;
  error_description?: string;
}

export async function exchangeGoogleCode(
  fetchFn: typeof fetch,
  config: ResolvedGoogleConfig,
  code: string,
  codeVerifier: string,
  now: Date,
): Promise<OAuthTokens> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: config.clientId,
    client_secret: config.clientSecret,
    redirect_uri: config.redirectUri,
    code,
    code_verifier: codeVerifier,
  });
  const { status, data } = await fetchJson<TokenEndpointResponse>(fetchFn, config.tokenUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: body.toString(),
  });
  if (status < 200 || status >= 300 || !data.access_token) {
    throw googleErrorFromPayload(status, data, "No se pudo completar el intercambio OAuth con Google.");
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? null,
    expiresAt: now.getTime() + Math.max(60, Number(data.expires_in ?? 3600)) * 1000,
    tokenType: data.token_type ?? "Bearer",
    scope: data.scope ?? GOOGLE_CALENDAR_SCOPES,
  };
}

export async function refreshGoogleToken(
  fetchFn: typeof fetch,
  config: ResolvedGoogleConfig,
  refreshToken: string,
  now: Date,
): Promise<OAuthTokens> {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: config.clientId,
    client_secret: config.clientSecret,
    refresh_token: refreshToken,
  });
  const { status, data } = await fetchJson<TokenEndpointResponse>(fetchFn, config.tokenUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: body.toString(),
  });
  if (status < 200 || status >= 300 || !data.access_token) {
    throw googleErrorFromPayload(status, data, "No se pudo renovar el acceso con Google Calendar.");
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? refreshToken,
    expiresAt: now.getTime() + Math.max(60, Number(data.expires_in ?? 3600)) * 1000,
    tokenType: data.token_type ?? "Bearer",
    scope: data.scope,
  };
}

export async function fetchGoogleUserInfo(
  fetchFn: typeof fetch,
  config: ResolvedGoogleConfig,
  accessToken: string,
): Promise<{ externalAccountId: string; email: string }> {
  const { status, data } = await fetchJson<{ sub?: string; email?: string }>(fetchFn, config.userInfoUrl, {
    headers: { authorization: "Bearer " + accessToken, accept: "application/json" },
  });
  if (status < 200 || status >= 300 || !data.sub || !data.email) {
    throw googleErrorFromPayload(status, data, "No se pudo identificar la cuenta de Google.");
  }
  return { externalAccountId: String(data.sub), email: String(data.email).trim().toLowerCase() };
}

interface CalendarListResponse {
  items?: Array<{
    id?: string;
    summary?: string;
    summaryOverride?: string;
    primary?: boolean;
    accessRole?: string;
    timeZone?: string;
    backgroundColor?: string;
    deleted?: boolean;
  }>;
  nextPageToken?: string;
}

interface EventsListResponse {
  items?: GoogleCalendarEventPayload[];
  nextPageToken?: string;
  nextSyncToken?: string;
}

export interface GooglePublicationObservation {
  version: GooglePublicationEvent | null;
  etag: string | null;
  marker?: string;
}

export function publicationObservation(change: RemoteEventChange): GooglePublicationObservation {
  return {
    version: change.deleted ? null : change.publicationVersion ?? { title: change.title ?? "(Sin título)", schedule: change.schedule ?? null },
    etag: change.externalEtag,
    marker: change.publicationMarker,
  };
}

export class GoogleCalendarConnector implements CalendarConnector {
  readonly provider = "google" as const;
  private fetchFn: typeof fetch;
  private apiBase: string;
  private nowFn: () => Date;

  constructor(fetchFn: typeof fetch = fetch, apiBase = GOOGLE_CALENDAR_API_URL, nowFn: () => Date = () => new Date()) {
    this.fetchFn = fetchFn;
    this.apiBase = apiBase.replace(/\/+$/, "");
    this.nowFn = nowFn;
  }

  private async request<T>(tokens: OAuthTokens, path: string, init: RequestInit = {}) {
    return fetchJson<T>(this.fetchFn, this.apiBase + path, {
      ...init,
      headers: {
        authorization: "Bearer " + tokens.accessToken,
        accept: "application/json",
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
    });
  }

  async listSources(tokens: OAuthTokens): Promise<RemoteCalendarSource[]> {
    const sources: RemoteCalendarSource[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const params = new URLSearchParams({ minAccessRole: "freeBusyReader", maxResults: "250" });
      if (pageToken) params.set("pageToken", pageToken);
      const { status, data } = await this.request<CalendarListResponse>(tokens, "/users/me/calendarList?" + params.toString());
      if (status < 200 || status >= 300) {
        throw googleErrorFromPayload(status, data, "No se pudieron listar tus calendarios de Google.");
      }
      for (const item of data.items ?? []) {
        if (item.deleted || !item.id) continue;
        const accessRole: AccessRole = VALID_ROLES.has(item.accessRole as AccessRole)
          ? (item.accessRole as AccessRole)
          : "reader";
        sources.push({
          externalId: item.id,
          name: (item.summaryOverride || item.summary || item.id).trim().slice(0, 120),
          primary: item.primary === true,
          accessRole,
          timeZone: item.timeZone ?? null,
          colorHex: item.backgroundColor ?? null,
        });
      }
      if (!data.nextPageToken) return sources;
      pageToken = data.nextPageToken;
    }
    throw new GoogleApiError(502, "La lista de calendarios de Google está incompleta.");
  }

  async pullChanges(
    tokens: OAuthTokens,
    sourceExternalId: string,
    opts: { syncCursor?: string | null; defaultZone: string; timeMin?: string; timeMax?: string },
  ): Promise<PullChangesResult> {
    if (opts.syncCursor) {
      try {
        return await this.pullPaginated(tokens, sourceExternalId, {
          defaultZone: opts.defaultZone,
          syncToken: opts.syncCursor,
        });
      } catch (error) {
        if (error instanceof GoogleApiError && error.status === 410) {
          // Token de sincronización caducado: se reinicia con una lectura completa acotada.
        } else {
          throw error;
        }
      }
    }
    const nowMs = this.nowFn().getTime();
    const timeMin = opts.timeMin ?? new Date(nowMs - 30 * 86_400_000).toISOString();
    const timeMax = opts.timeMax ?? new Date(nowMs + 180 * 86_400_000).toISOString();
    return this.pullPaginated(tokens, sourceExternalId, { defaultZone: opts.defaultZone, timeMin, timeMax });
  }

  private async pullPaginated(
    tokens: OAuthTokens,
    sourceExternalId: string,
    opts: { defaultZone: string; syncToken?: string; timeMin?: string; timeMax?: string },
  ): Promise<PullChangesResult> {
    const byExternalId = new Map<string, RemoteEventChange>();
    let pageToken: string | undefined;
    const calId = encodeURIComponent(sourceExternalId);

    for (let page = 0; page < MAX_PAGES; page++) {
      const params = new URLSearchParams({ singleEvents: "true", showDeleted: "true", maxResults: "250" });
      if (opts.syncToken) {
        params.set("syncToken", opts.syncToken);
      } else {
        if (opts.timeMin) params.set("timeMin", opts.timeMin);
        if (opts.timeMax) params.set("timeMax", opts.timeMax);
      }
      if (pageToken) params.set("pageToken", pageToken);

      const { status, data, retryAfter } = await this.request<EventsListResponse>(tokens, `/calendars/${calId}/events?` + params.toString());
      if (status < 200 || status >= 300) {
        const error = googleErrorFromPayload(status, data, "No se pudieron sincronizar los eventos de Google Calendar.");
        error.retryAfter = retryAfter;
        throw error;
      }
      for (const rawEvent of data.items ?? []) {
        const parsed = googleEventToRemoteChange(rawEvent, opts.defaultZone);
        if (parsed) byExternalId.set(parsed.externalId, parsed);
      }
      if (!data.nextPageToken && data.nextSyncToken) {
        return {
          changes: [...byExternalId.values()],
          nextSyncCursor: data.nextSyncToken,
          fullSync: !opts.syncToken,
          ...(opts.timeMin && opts.timeMax ? { coverage: { start: opts.timeMin, end: opts.timeMax } } : {}),
        };
      }
      if (!data.nextPageToken) break;
      pageToken = data.nextPageToken;
    }

    throw new GoogleApiError(502, "La lectura de eventos de Google está incompleta.");
  }

  private publicationPath(calendarId: string, eventId?: string) {
    return `/calendars/${encodeURIComponent(calendarId)}/events${eventId ? "/" + encodeURIComponent(eventId) : ""}`;
  }

  private checkedObservation(event: GoogleCalendarEventPayload, eventId: string, defaultZone: string): GooglePublicationObservation {
    if (event.id !== eventId) throw new GoogleApiError(502, "La respuesta de Google no identifica el evento esperado.");
    if (event.status !== "cancelled" && !event.etag?.trim()) {
      throw new GoogleApiError(502, "Google no devolvió la versión del evento.");
    }
    const parsed = googleEventToRemoteChange(event, defaultZone);
    if (parsed) return publicationObservation(parsed);
    return {
      version: { title: event.summary ?? "(Sin título)", schedule: null },
      marker: event.extendedProperties?.private?.[GOOGLE_PUBLICATION_MARKER],
      etag: event.etag ?? null,
    };
  }

  async publicationAccess(tokens: OAuthTokens, calendarId: string): Promise<AccessRole> {
    const { status, data, retryAfter } = await this.request<{ id?: string; accessRole?: AccessRole }>(tokens,
      "/users/me/calendarList/" + encodeURIComponent(calendarId));
    if (status !== 200 || data.id !== calendarId || !data.accessRole || !VALID_ROLES.has(data.accessRole)) {
      const error = googleErrorFromPayload(status === 200 ? 403 : status, data, "El calendario de publicación no está accesible.");
      error.retryAfter = retryAfter;
      throw error;
    }
    return data.accessRole;
  }

  async getPublication(tokens: OAuthTokens, calendarId: string, eventId: string, zone: string): Promise<GooglePublicationObservation> {
    const { status, data, retryAfter } = await this.request<GoogleCalendarEventPayload>(tokens, this.publicationPath(calendarId, eventId));
    if (status === 404 || status === 410) {
      const access = await this.publicationAccess(tokens, calendarId);
      if (access === "freeBusyReader") throw new GoogleApiError(403, "Sin acceso a los eventos del calendario.");
      return { version: null, etag: null };
    }
    if (status !== 200) {
      const error = googleErrorFromPayload(status, data, "No se pudo leer la publicación de Google.");
      error.retryAfter = retryAfter;
      throw error;
    }
    return this.checkedObservation(data, eventId, zone);
  }

  async writePublication(
    tokens: OAuthTokens, calendarId: string, eventId: string, marker: string,
    operation: "create" | "update" | "delete", desired: GooglePublicationEvent | null, etag: string | null, zone: string,
  ): Promise<GooglePublicationObservation> {
    if (operation !== "create" && !etag) throw new GoogleApiError(502, "Google no devolvió la versión necesaria para escribir.");
    const schedule = desired?.schedule;
    const body = operation === "delete" ? undefined : JSON.stringify({
      ...(operation === "create" ? { id: eventId } : {}),
      summary: desired?.title,
      start: { dateTime: schedule?.start, timeZone: schedule?.timeZone },
      end: { dateTime: schedule?.end, timeZone: schedule?.timeZone },
      extendedProperties: { private: { [GOOGLE_PUBLICATION_MARKER]: marker } },
    });
    const { status, data, retryAfter } = await this.request<GoogleCalendarEventPayload>(tokens,
      this.publicationPath(calendarId, operation === "create" ? undefined : eventId), {
        method: operation === "create" ? "POST" : operation === "update" ? "PATCH" : "DELETE",
        headers: etag ? { "if-match": etag } : undefined,
        body,
      });
    if (status < 200 || status >= 300) {
      const error = googleErrorFromPayload(status, data, "No se pudo enviar la publicación a Google.");
      error.retryAfter = retryAfter;
      throw error;
    }
    return operation === "delete" ? { version: null, etag: null } : this.checkedObservation(data, eventId, zone);
  }

  private async fetchRemoteSnapshot(tokens: OAuthTokens, sourceExternalId: string, externalId: string, defaultZone = "Europe/Madrid") {
    const path = `/calendars/${encodeURIComponent(sourceExternalId)}/events/${encodeURIComponent(externalId)}`;
    const { status, data } = await this.request<GoogleCalendarEventPayload>(tokens, path);
    if (status === 404 || status === 410 || data?.status === "cancelled") return null;
    // null significa «borrado en Google». Un fallo de lectura (cuota, 5xx) no puede confundirse con eso.
    if (status < 200 || status >= 300) throw googleErrorFromPayload(status, data, "No se pudo leer el evento en Google Calendar.");
    const parsed = googleEventToRemoteChange(data, defaultZone);
    return parsed ? remoteChangeToSnapshot(parsed) : null;
  }

  async pushCreate(tokens: OAuthTokens, sourceExternalId: string, item: CalendarItem): Promise<PushWriteResult> {
    let body: ReturnType<typeof calendarItemToGoogleEvent>;
    try {
      body = calendarItemToGoogleEvent(item);
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : "Evento no válido para Google Calendar.", "invalid");
    }
    const path = `/calendars/${encodeURIComponent(sourceExternalId)}/events`;
    const { status, data } = await this.request<GoogleCalendarEventPayload>(tokens, path, {
      method: "POST",
      body: JSON.stringify(body),
    });
    if (status < 200 || status >= 300 || !data.id) {
      throw googleErrorFromPayload(status, data, "No se pudo crear el evento en Google Calendar.");
    }
    return {
      status: "ok",
      externalId: data.id,
      externalEtag: data.etag ?? null,
      externalUpdatedAt: data.updated ?? null,
    };
  }

  async pushUpdate(
    tokens: OAuthTokens,
    sourceExternalId: string,
    externalId: string,
    item: CalendarItem,
    expectedEtag?: string | null,
  ): Promise<PushWriteResult> {
    let body: ReturnType<typeof calendarItemToGoogleEvent>;
    try {
      body = calendarItemToGoogleEvent(item);
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : "Evento no válido para Google Calendar.", "invalid");
    }
    const headers: Record<string, string> = {};
    if (expectedEtag) headers["if-match"] = expectedEtag;
    const path = `/calendars/${encodeURIComponent(sourceExternalId)}/events/${encodeURIComponent(externalId)}`;
    const { status, data } = await this.request<GoogleCalendarEventPayload>(tokens, path, {
      method: "PATCH",
      headers,
      body: JSON.stringify(body),
    });
    if (status === 412 || status === 409) {
      const remote = await this.fetchRemoteSnapshot(tokens, sourceExternalId, externalId, item.schedule?.timeZone);
      return { status: "conflict", remote };
    }
    if (status < 200 || status >= 300) {
      throw googleErrorFromPayload(status, data, "No se pudo actualizar el evento en Google Calendar.");
    }
    return {
      status: "ok",
      externalId: data.id ?? externalId,
      externalEtag: data.etag ?? null,
      externalUpdatedAt: data.updated ?? null,
    };
  }

  async pushDelete(
    tokens: OAuthTokens,
    sourceExternalId: string,
    externalId: string,
    expectedEtag?: string | null,
  ): Promise<PushWriteResult> {
    const headers: Record<string, string> = {};
    if (expectedEtag) headers["if-match"] = expectedEtag;
    const path = `/calendars/${encodeURIComponent(sourceExternalId)}/events/${encodeURIComponent(externalId)}`;
    const { status, data } = await this.request<unknown>(tokens, path, { method: "DELETE", headers });
    if (status === 404 || status === 410) return { status: "ok" };
    if (status === 412 || status === 409) {
      const remote = await this.fetchRemoteSnapshot(tokens, sourceExternalId, externalId);
      return { status: "conflict", remote };
    }
    if (status < 200 || status >= 300) {
      throw googleErrorFromPayload(status, data, "No se pudo eliminar el evento en Google Calendar.");
    }
    return { status: "ok" };
  }

  async registerWatch(
    tokens: OAuthTokens,
    sourceExternalId: string,
    channelId: string,
    webhookUrl: string,
    tokenSecret: string,
  ): Promise<WatchChannelRegistration> {
    const path = `/calendars/${encodeURIComponent(sourceExternalId)}/events/watch`;
    const { status, data } = await this.request<{ id?: string; resourceId?: string; expiration?: string }>(tokens, path, {
      method: "POST",
      body: JSON.stringify({ id: channelId, type: "web_hook", address: webhookUrl, token: tokenSecret }),
    });
    if (status < 200 || status >= 300 || !data.resourceId) {
      throw googleErrorFromPayload(status, data, "No se pudo activar el webhook de Google Calendar.");
    }
    const expMs = Number(data.expiration);
    const expiresAt = Number.isFinite(expMs) && expMs > 0
      ? new Date(expMs).toISOString()
      : new Date(this.nowFn().getTime() + 6 * 86_400_000).toISOString();
    return { channelId: data.id || channelId, resourceId: data.resourceId, expiresAt };
  }

  async stopWatch(tokens: OAuthTokens, channelId: string, resourceId: string): Promise<void> {
    await this.request<unknown>(tokens, "/channels/stop", {
      method: "POST",
      body: JSON.stringify({ id: channelId, resourceId }),
    });
  }
}
