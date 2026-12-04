// Contrato común de conectores externos (Google Calendar en 2A y Notion en 2B) y mapeadores puros.
// Sin dependencias de Node ni de red para poder reutilizar y probar esta lógica en aislamiento.
import { DEFAULT_ZONE, addDays, validDay, validZone } from "./calendar-model.ts";
import type { CalendarItem, Certainty, Kind, RemoteConflictSnapshot, Schedule, SyncStatus } from "./calendar-model.ts";
import { evaluateCategoryRules } from "./categories.ts";
import type { CategoryRule, RuleSubject } from "./categories.ts";
import type { Interval, PublicationView, SourceCoverage } from "./planning-model.ts";

export type ConnectorProvider = "google" | "notion";
export type SyncMode = "readonly" | "bidirectional";
export type SyncDirection = "pull" | "push" | "webhook" | "watch";
export type SyncLogStatus = "ok" | "conflict" | "error";
export type AccessRole = "owner" | "writer" | "reader" | "freeBusyReader";

export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string | null;
  expiresAt: number;
  tokenType?: string;
  scope?: string;
}

export interface RemoteCalendarSource {
  externalId: string;
  name: string;
  primary: boolean;
  accessRole: AccessRole;
  timeZone: string | null;
  colorHex: string | null;
}

export interface RemoteAttendee {
  email?: string;
  displayName?: string;
  responseStatus?: string;
}

export interface RemoteEventChange {
  externalId: string;
  externalEtag: string | null;
  externalUpdatedAt: string | null;
  deleted: boolean;
  title?: string;
  kind?: Kind;
  certainty?: Certainty;
  schedule?: Schedule | null;
  attendees?: RemoteAttendee[];
  busy?: boolean;
  publicationMarker?: string;
  publicationVersion?: GooglePublicationEvent;
}

// null representa un borrado acreditado. Un evento vivo puede tener un
// horario que no se pueda aplicar a una reserva (día completo, sin fin).
export interface GooglePublicationEvent { title: string; schedule: Schedule | null }
export interface GooglePublicationConflict {
  id: string;
  base: GooglePublicationEvent | null;
  local: GooglePublicationEvent | null;
  remote: GooglePublicationEvent | null;
}
export interface GooglePublicationView extends PublicationView {
  error: string | null;
  conflict: GooglePublicationConflict | null;
}
export interface PublishGoogleReservation {
  commandId: string; reservationId: string; revision: number; sourceId: string;
}
export interface ResolveGooglePublication {
  commandId: string; reservationId: string; conflictId: string; choice: "google" | "timetuck";
}

export interface PullChangesResult {
  changes: RemoteEventChange[];
  nextSyncCursor: string | null;
  fullSync: boolean;
  coverage?: Interval;
}

export interface PushWriteResult {
  status: "ok" | "conflict";
  externalId?: string;
  externalEtag?: string | null;
  externalUpdatedAt?: string | null;
  remote?: RemoteConflictSnapshot | null;
}

export interface WatchChannelRegistration {
  channelId: string;
  resourceId: string;
  expiresAt: string;
}

export interface CalendarConnector {
  readonly provider: ConnectorProvider;
  listSources(tokens: OAuthTokens): Promise<RemoteCalendarSource[]>;
  pullChanges(
    tokens: OAuthTokens,
    sourceExternalId: string,
    opts: { syncCursor?: string | null; defaultZone: string; timeMin?: string; timeMax?: string },
  ): Promise<PullChangesResult>;
  pushCreate(tokens: OAuthTokens, sourceExternalId: string, item: CalendarItem): Promise<PushWriteResult>;
  pushUpdate(
    tokens: OAuthTokens,
    sourceExternalId: string,
    externalId: string,
    item: CalendarItem,
    expectedEtag?: string | null,
  ): Promise<PushWriteResult>;
  pushDelete(
    tokens: OAuthTokens,
    sourceExternalId: string,
    externalId: string,
    expectedEtag?: string | null,
  ): Promise<PushWriteResult>;
  registerWatch?(
    tokens: OAuthTokens,
    sourceExternalId: string,
    channelId: string,
    webhookUrl: string,
    tokenSecret: string,
  ): Promise<WatchChannelRegistration>;
  stopWatch?(tokens: OAuthTokens, channelId: string, resourceId: string): Promise<void>;
}

export interface CalendarConnectionView {
  id: string;
  provider: ConnectorProvider;
  externalAccountId: string;
  accountEmail: string;
  status: "active" | "revoked" | "error";
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CalendarSourceView {
  id: string;
  connectionId: string;
  provider: ConnectorProvider;
  externalId: string;
  name: string;
  isPrimary: boolean;
  accessRole: string;
  selected: boolean;
  active?: SourceCoverage["active"];
  syncMode: SyncMode;
  defaultCategoryId: string | null;
  lastSyncedAt: string | null;
  watchExpiry: string | null;
  lastError: string | null;
  countsForAvailability?: SourceCoverage["countsForAvailability"];
  timeZone?: SourceCoverage["timeZone"];
  coverage?: SourceCoverage["coverage"];
  refreshPending?: SourceCoverage["refreshPending"];
  pendingPublications?: number;
  publicationConflicts?: number;
}

export interface SyncLogView {
  id: string;
  userId?: string;
  sourceId: string | null;
  sourceName?: string | null;
  direction: SyncDirection;
  status: SyncLogStatus;
  itemsCreated: number;
  itemsUpdated: number;
  itemsDeleted: number;
  conflicts: number;
  durationMs: number;
  errorSummary: string | null;
  createdAt: string;
}

export interface ConnectorStateView {
  googleConfigured: boolean;
  redirectUri: string;
  connections: CalendarConnectionView[];
  sources: CalendarSourceView[];
  recentLogs: SyncLogView[];
}

export interface GoogleEventDate {
  date?: string;
  dateTime?: string;
  timeZone?: string;
}

export interface GoogleCalendarEventPayload {
  id?: string;
  etag?: string;
  status?: string;
  summary?: string;
  updated?: string;
  start?: GoogleEventDate;
  end?: GoogleEventDate;
  attendees?: Array<{ email?: string; displayName?: string; responseStatus?: string }>;
  transparency?: "opaque" | "transparent";
  extendedProperties?: { private?: Record<string, string> };
}

export const GOOGLE_PUBLICATION_MARKER = "timetuckPublication";

export function canWriteToAccessRole(accessRole: string | null | undefined): boolean {
  return accessRole === "owner" || accessRole === "writer";
}

function isoTimestamp(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function googleEventToRemoteChange(raw: GoogleCalendarEventPayload, defaultZone = DEFAULT_ZONE): RemoteEventChange | null {
  const externalId = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!externalId) return null;
  const externalEtag = typeof raw.etag === "string" && raw.etag.trim() ? raw.etag.trim() : null;
  const externalUpdatedAt = isoTimestamp(raw.updated);
  const marker = raw.extendedProperties?.private?.[GOOGLE_PUBLICATION_MARKER];
  const identity = typeof marker === "string" && marker.length <= 128 ? { publicationMarker: marker } : {};

  if (raw.status === "cancelled") {
    return { externalId, externalEtag, externalUpdatedAt, deleted: true, ...identity };
  }

  const fallbackZone = validZone(defaultZone) ? defaultZone : DEFAULT_ZONE;
  const zone = raw.start?.date ? fallbackZone : validZone(raw.start?.timeZone)
    ? raw.start!.timeZone!
    : validZone(raw.end?.timeZone)
      ? raw.end!.timeZone!
      : fallbackZone;

  let schedule: Schedule | null = null;
  if (raw.start?.date && validDay(raw.start.date)) {
    const start = raw.start.date;
    const rawEnd = raw.end?.date;
    const singleDayEnd = addDays(start, 1);
    if (!rawEnd || !validDay(rawEnd) || rawEnd <= singleDayEnd) {
      schedule = { precision: "day", start, end: null, timeZone: zone, endExclusive: false };
    } else {
      schedule = { precision: "day", start, end: rawEnd, timeZone: zone, endExclusive: true };
    }
  } else if (raw.start?.dateTime) {
    const startMs = Date.parse(raw.start.dateTime);
    if (Number.isFinite(startMs)) {
      const start = new Date(startMs).toISOString();
      const endMs = raw.end?.dateTime ? Date.parse(raw.end.dateTime) : NaN;
      if (Number.isFinite(endMs) && endMs > startMs) {
        schedule = { precision: "range", start, end: new Date(endMs).toISOString(), timeZone: zone, endExclusive: true };
      } else {
        schedule = { precision: "instant", start, end: null, timeZone: zone, endExclusive: false };
      }
    }
  }
  if (!schedule && !identity.publicationMarker) return null;

  const rawTitle = typeof raw.summary === "string" ? raw.summary.replace(/\s+/g, " ").trim() : "";
  const title = rawTitle ? rawTitle.slice(0, 180) : "(Sin título)";
  const certainty: Certainty = raw.status === "tentative" ? "forecast" : "confirmed";
  const attendees: RemoteAttendee[] = Array.isArray(raw.attendees)
    ? raw.attendees
      .filter(a => a && typeof a === "object" && (typeof a.email === "string" || typeof a.displayName === "string"))
      .slice(0, 50)
      .map(a => ({
        ...(typeof a.email === "string" && a.email.trim() ? { email: a.email.trim() } : {}),
        ...(typeof a.displayName === "string" && a.displayName.trim() ? { displayName: a.displayName.trim() } : {}),
        ...(typeof a.responseStatus === "string" && a.responseStatus.trim() ? { responseStatus: a.responseStatus.trim() } : {}),
      }))
    : [];

  return {
    externalId,
    externalEtag,
    externalUpdatedAt,
    deleted: false,
    title,
    kind: "event",
    certainty,
    schedule,
    attendees,
    busy: raw.transparency !== "transparent",
    ...identity,
    ...(identity.publicationMarker ? { publicationVersion: {
      title: typeof raw.summary === "string" && raw.summary.trim() ? raw.summary.slice(0, 180) : "(Sin título)",
      schedule,
    } } : {}),
  };
}

export function remoteChangeToSnapshot(change: RemoteEventChange): RemoteConflictSnapshot | null {
  if (change.deleted) return null;
  return {
    title: change.title ?? "(Sin título)",
    kind: change.kind ?? "event",
    certainty: change.certainty ?? "confirmed",
    schedule: change.schedule ?? null,
    externalEtag: change.externalEtag,
    externalUpdatedAt: change.externalUpdatedAt,
  };
}

export function calendarItemToGoogleEvent(item: CalendarItem): {
  summary: string;
  status: "confirmed" | "tentative";
  start: GoogleEventDate;
  end: GoogleEventDate;
} {
  const s = item.schedule;
  if (!s) {
    if (item.deadline && validDay(item.deadline)) {
      return {
        summary: item.title,
        status: item.certainty === "forecast" ? "tentative" : "confirmed",
        start: { date: item.deadline },
        end: { date: addDays(item.deadline, 1) },
      };
    }
    if (item.deadline && Number.isFinite(Date.parse(item.deadline))) {
      const startIso = new Date(Date.parse(item.deadline)).toISOString();
      const endIso = new Date(Date.parse(item.deadline) + 30 * 60_000).toISOString();
      return {
        summary: item.title,
        status: item.certainty === "forecast" ? "tentative" : "confirmed",
        start: { dateTime: startIso, timeZone: DEFAULT_ZONE },
        end: { dateTime: endIso, timeZone: DEFAULT_ZONE },
      };
    }
    throw new Error("Los eventos de Google Calendar necesitan una fecha u hora.");
  }

  const status: "confirmed" | "tentative" = item.certainty === "forecast" ? "tentative" : "confirmed";
  if (s.precision === "day") {
    const endDate = s.end ? (s.endExclusive ? s.end : addDays(s.end, 1)) : addDays(s.start, 1);
    return { summary: item.title, status, start: { date: s.start }, end: { date: endDate } };
  }
  if (s.precision === "range" && s.end) {
    return {
      summary: item.title,
      status,
      start: { dateTime: s.start, timeZone: s.timeZone },
      end: { dateTime: s.end, timeZone: s.timeZone },
    };
  }
  const endIso = new Date(Date.parse(s.start) + 30 * 60_000).toISOString();
  return {
    summary: item.title,
    status,
    start: { dateTime: s.start, timeZone: s.timeZone },
    end: { dateTime: endIso, timeZone: s.timeZone },
  };
}

// Categorización en 3 niveles para sincronización:
// 1) Bloqueo manual del usuario -> 2) Reglas deterministas -> 3) Categoría por defecto del calendario.
export function resolveSyncedCategory(
  existing: { categoryId?: string | null; categoryLocked?: boolean | null } | null | undefined,
  subject: RuleSubject,
  rules: readonly CategoryRule[],
  sourceDefaultCategoryId: string | null,
): { categoryId: string | null; categoryLocked: boolean } {
  if (existing?.categoryLocked === true && existing.categoryId) {
    return { categoryId: existing.categoryId, categoryLocked: true };
  }
  const matched = evaluateCategoryRules(subject, rules);
  if (matched) return { categoryId: matched, categoryLocked: false };
  return { categoryId: sourceDefaultCategoryId ?? existing?.categoryId ?? null, categoryLocked: false };
}

export function sanitizeSyncError(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "Error de sincronización.";
  const cleaned = raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [oculto]")
    .replace(/\bya29\.[A-Za-z0-9._-]+\b/g, "[token]")
    .replace(/\b(access_token|refresh_token|client_secret|code_verifier)=([^\s&]+)/gi, "$1=[oculto]")
    .replace(/\s+/g, " ")
    .trim();
  return (cleaned || "Error de sincronización.").slice(0, 240);
}

export type { SyncStatus };
