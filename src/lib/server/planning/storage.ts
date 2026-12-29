import { DEFAULT_ZONE, validZone } from "../../calendar-model.ts";
import { defaultPlanningPreferences } from "../../planning-model.ts";
import type { PlanningPreferences, PlanningSnapshot, PublicationView, SourceCoverage } from "../../planning-model.ts";
import { measurementGuards } from "../../planning/reorganize-context.ts";
import type { ReorganizationReceipt, ReorganizationState } from "../../planning/reorganize-model.ts";
import { isoTime } from "../auth.ts";
import type { SqlExecutor } from "../db.ts";
import { HttpError } from "../http.ts";
import { readAgendaItems } from "../repositories.ts";
import { readMeasurements } from "../tracking/store.ts";
import { readDeletedReservations, readReservations } from "./reservation-storage.ts";

export type ReadPublications = (tx: SqlExecutor, userId: string) => Promise<PublicationView[]>;
// Aplicación e inversa comparten espacio de idempotencia y una sola secuencia por cuenta.
export const REORGANIZE_KIND = "planning-reorganize";

export async function readReorganizationState(tx: SqlExecutor, userId: string): Promise<ReorganizationState> {
  const local = await tx.query<{ id: string }>(`SELECT id FROM agenda_items WHERE user_id=$1 AND kind='task'
    AND source_provider='local' AND source_id IS NULL AND external_id IS NULL ORDER BY id`, [userId]);
  const measurements = measurementGuards(await readMeasurements(tx, userId));
  const [row] = await tx.query<{ result: ReorganizationReceipt }>(`SELECT result FROM command_receipts
    WHERE user_id=$1 AND kind=$2 ORDER BY (result->>'sequence')::bigint DESC LIMIT 1`, [userId, REORGANIZE_KIND]);
  const last = row?.result ?? null;
  const ids = last?.action === "apply" ? last.changes.filter(change => change.after.deletedAt).map(change => change.after.id) : [];
  const deleted = await readDeletedReservations(tx, userId, ids);
  return { localItemIds: local.map(item => item.id), measurements, last, deleted };
}

export async function readPreferences(tx: SqlExecutor, userId: string): Promise<PlanningPreferences> {
  const [row] = await tx.query<{ time_zone: string; windows: PlanningPreferences["windows"]; default_zone: string }>(
    `SELECT p.time_zone,p.windows,u.default_zone FROM users u
     LEFT JOIN planning_preferences p ON p.user_id=u.id WHERE u.id=$1`, [userId]);
  if (!row) throw new HttpError(404, "La cuenta no existe.", "not_found");
  if (row.windows && validZone(row.time_zone)) return { timeZone: row.time_zone, windows: row.windows };
  return { ...defaultPlanningPreferences(validZone(row.default_zone) ? row.default_zone : DEFAULT_ZONE),
    ...(row.windows ? { windows: row.windows } : {}) };
}

export async function assertCategory(tx: SqlExecutor, userId: string, categoryId?: string | null) {
  if (categoryId != null && !(await tx.query("SELECT id FROM life_categories WHERE user_id=$1 AND id=$2", [userId, categoryId])).length) {
    throw new HttpError(404, "La categoría no existe.", "not_found");
  }
}

type SourceRow = {
  id: string; name: string; selected: boolean; counts_for_availability: boolean; active: boolean; time_zone: string | null;
  last_synced_at: Date | null; last_error: string | null; coverage_start: Date | null; coverage_end: Date | null; refresh_pending: boolean;
};

async function readSources(tx: SqlExecutor, userId: string): Promise<SourceCoverage[]> {
  // La revocación suspende el transporte. La fuente sigue seleccionada y aporta la última lectura con aviso.
  const rows = await tx.query<SourceRow>(`SELECT s.id,s.name,s.selected,s.counts_for_availability,s.time_zone,s.last_synced_at,
      COALESCE(c.last_error,s.last_error,CASE WHEN c.status='revoked' THEN 'Autorización revocada.' END) AS last_error,
      s.coverage_start,s.coverage_end,s.refresh_pending,
      (s.access_role<>'freeBusyReader' OR s.last_synced_at IS NOT NULL) AS active
    FROM calendar_sources s JOIN calendar_connections c ON c.user_id=s.user_id AND c.id=s.connection_id
    WHERE s.user_id=$1 ORDER BY s.id`, [userId]);
  return rows.map(row => ({
    id: row.id, name: row.name, selected: row.selected, countsForAvailability: row.counts_for_availability,
    active: row.active, timeZone: row.time_zone, lastSyncedAt: row.last_synced_at ? isoTime(row.last_synced_at) : null,
    lastError: row.last_error, refreshPending: row.refresh_pending,
    coverage: row.coverage_start && row.coverage_end ? { start: isoTime(row.coverage_start), end: isoTime(row.coverage_end) } : null,
  }));
}

export async function readPlanningSnapshot(tx: SqlExecutor, userId: string, readPublications: ReadPublications): Promise<PlanningSnapshot> {
  const preferences = await readPreferences(tx, userId);
  const items = await readAgendaItems(tx, userId);
  const reservations = await readReservations(tx, userId);
  const sources = await readSources(tx, userId);
  const publications = await readPublications(tx, userId);

  // La versión común acredita una copia reconciliada. Un evento ajeno que el pull
  // importó tras detectar otra marca puede compartir ID remoto y tener otro ETag.
  const copies = await tx.query<{ id: string }>(`SELECT a.id FROM agenda_items a
    JOIN calendar_sources s ON s.user_id=a.user_id AND s.id=a.source_id
    JOIN calendar_connections c ON c.user_id=s.user_id AND c.id=s.connection_id
    JOIN publication_links l ON l.user_id=a.user_id AND l.provider=c.provider AND l.provider=a.source_provider
      AND l.external_account_id=c.external_account_id AND l.calendar_id=s.external_id AND l.event_id=a.external_id
    WHERE a.user_id=$1 AND l.active AND l.common_body IS NOT NULL AND a.external_etag=l.etag`, [userId]);
  const duplicate = new Set(copies.map(row => row.id));
  return { preferences, items: items.filter(item => !duplicate.has(item.id)), reservations, sources, publications };
}
