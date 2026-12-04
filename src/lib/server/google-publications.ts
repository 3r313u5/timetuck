import { randomUUID } from "node:crypto";
import { addDays, dayKey } from "../calendar-model.ts";
import type { Schedule } from "../calendar-model.ts";
import { canWriteToAccessRole } from "../connectors.ts";
import type { GooglePublicationEvent, GooglePublicationView, PublishGoogleReservation, ResolveGooglePublication } from "../connectors.ts";
import type { Interval, Reservation } from "../planning-model.ts";
import { withAccountTransaction, withCommandReceipt } from "./account-transaction.ts";
import { isoTime } from "./auth.ts";
import type { AppContext } from "./context.ts";
import type { SqlExecutor } from "./db.ts";
import type { GooglePublicationObservation } from "./google-calendar.ts";
import { HttpError } from "./http.ts";
import type { ApplyRemoteReservation, EnqueueReservation, RemoteReservationChange } from "./planning-ports.ts";

type Version = GooglePublicationEvent | null;
export const INVALID_PUBLICATION_DATA = "Google rechazó los datos de la publicación.";
export const PUBLICATION_PERMISSION_REQUIRED = "Se necesita recuperar el permiso de escritura en Google.";
export interface PublicationLink {
  user_id: string; id: string; reservation_id: string; source_id: string | null;
  external_account_id: string; calendar_id: string; event_id: string; generation: number;
  marker: string; active: boolean; etag: string | null; common_body: Version;
}
export interface PublicationIntent {
  revision: number; operation: "create" | "update" | "delete"; desired_body: Version;
  base_body: Version; base_etag: string | null;
  state: "pending" | "claimed" | "synced" | "conflict" | "error";
  attempts: number; lease_owner: string | null;
  conflict_local: Version; conflict_remote: (GooglePublicationObservation & { id: string }) | null;
  last_error: string | null;
}

export function reservationVersion(reservation: Reservation): Version {
  if (reservation.deletedAt) return null;
  return { title: reservation.title, schedule: {
    precision: "range", start: isoTime(reservation.start), end: isoTime(reservation.end),
    timeZone: reservation.timeZone, endExclusive: true,
  } };
}

function remoteChange(version: Version): RemoteReservationChange {
  if (!version) return null;
  const schedule = version.schedule;
  if (schedule?.precision !== "range" || !schedule.end || Date.parse(schedule.end) <= Date.parse(schedule.start)) {
    throw new HttpError(409, "El horario de Google no se puede aplicar a una reserva.", "unrepresentable_publication");
  }
  return { title: version.title, start: schedule.start, end: schedule.end, timeZone: schedule.timeZone };
}

function startOfCivilDay(day: string, zone: string) {
  const nominal = Date.parse(day);
  let low = nominal - 2 * 86_400_000;
  let high = nominal + 2 * 86_400_000;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (dayKey(middle, zone) < day) low = middle + 1;
    else high = middle;
  }
  return new Date(low).toISOString();
}

function conflictInterval(schedule?: Schedule | null): Interval[] {
  if (!schedule) return [];
  if (schedule.precision === "range" && schedule.end) return [{ start: schedule.start, end: schedule.end }];
  if (schedule.precision !== "day") return [];
  const endDay = schedule.endExclusive && schedule.end ? schedule.end : addDays(schedule.end ?? schedule.start, 1);
  const start = startOfCivilDay(schedule.start, schedule.timeZone);
  const end = startOfCivilDay(endDay, schedule.timeZone);
  return start < end ? [{ start, end }] : [];
}

export function samePublication(left: Version, right: Version) {
  const a = left?.schedule;
  const b = right?.schedule;
  return left?.title === right?.title && a?.precision === b?.precision && a?.start === b?.start
    && a?.end === b?.end && a?.timeZone === b?.timeZone && a?.endExclusive === b?.endExclusive;
}

function jsonVersion(value: Version) { return value === null ? null : JSON.stringify(value); }
export function linkKey(link: PublicationLink) { return [link.user_id, link.id, link.generation] as const; }
const linkFilter = "user_id=$1 AND link_id=$2 AND generation=$3";

async function loadReservation(tx: SqlExecutor, userId: string, reservationId: string): Promise<Reservation> {
  const [row] = await tx.query<{
    id: string; task_id: string | null; category_id: string | null; title: string; time_zone: string;
    starts_at: Date; ends_at: Date; fixed: boolean; revision: number; deleted_at: Date | null;
  }>("SELECT * FROM reservations WHERE user_id=$1 AND id=$2", [userId, reservationId]);
  if (!row) throw new HttpError(404, "La reserva no existe.", "not_found");
  return {
    id: row.id, taskId: row.task_id, categoryId: row.category_id, title: row.title, timeZone: row.time_zone,
    start: isoTime(row.starts_at), end: isoTime(row.ends_at), fixed: row.fixed, revision: row.revision,
    deletedAt: row.deleted_at ? isoTime(row.deleted_at) : null,
  };
}

async function activeLink(tx: SqlExecutor, userId: string, reservationId: string) {
  const [link] = await tx.query<PublicationLink>(
    "SELECT * FROM publication_links WHERE user_id=$1 AND reservation_id=$2 AND provider='google' AND active", [userId, reservationId]);
  return link;
}

async function liveIntents(tx: SqlExecutor, link: PublicationLink) {
  return tx.query<PublicationIntent>(`SELECT * FROM publication_intents WHERE ${linkFilter}
    AND state IN ('pending','claimed','error','conflict') ORDER BY revision`, linkKey(link));
}

async function insertIntent(tx: SqlExecutor, link: PublicationLink, revision: number,
  operation: PublicationIntent["operation"], version: Version, now: Date) {
  await tx.query(`INSERT INTO publication_intents
    (user_id,link_id,generation,revision,operation,desired_body,base_body,base_etag,next_attempt_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [
    ...linkKey(link), revision, operation, jsonVersion(version), jsonVersion(link.common_body), link.etag, now.toISOString(),
  ]);
}

export const enqueueReservation: EnqueueReservation = async (tx, userId, reservation, now) => {
  const link = await activeLink(tx, userId, reservation.id);
  if (!link) return;
  const live = await liveIntents(tx, link);
  if (live.some(intent => intent.state === "conflict")) {
    throw new HttpError(409, "Resuelve el conflicto de Google antes de cambiar esta reserva.", "publication_conflict");
  }
  const desired = reservationVersion(reservation);
  const prior = live.at(-1);
  if (samePublication(desired, prior ? prior.desired_body : link.common_body)) return;
  // Solo un alta que nunca salió puede compactarse con su edición o borrado.
  if (prior?.operation === "create" && prior.state === "pending" && prior.attempts === 0) {
    await tx.query(`UPDATE publication_intents SET state='superseded' WHERE ${linkFilter} AND revision=$4`, [...linkKey(link), prior.revision]);
    if (desired) await insertIntent(tx, link, reservation.revision, "create", desired, now);
    else await setCommon(tx, link, { version: null, etag: null });
    return;
  }
  const failed = live[0];
  if (failed?.state === "error" && failed.last_error === INVALID_PUBLICATION_DATA) {
    await tx.query(`UPDATE publication_intents SET state='superseded'
      WHERE ${linkFilter} AND state IN ('error','pending')`, linkKey(link));
    if (failed.operation === "create") {
      if (desired) await insertIntent(tx, link, reservation.revision, "create", desired, now);
      else await setCommon(tx, link, { version: null, etag: null });
      return;
    }
  }
  await insertIntent(tx, link, reservation.revision, desired ? "update" : "delete", desired, now);
};

async function newGeneration(tx: SqlExecutor, userId: string, reservationId: string, target: {
  source_id: string | null; external_account_id: string; calendar_id: string;
}, generation: number) {
  const [link] = await tx.query<PublicationLink>(`INSERT INTO publication_links
    (user_id,id,reservation_id,source_id,external_account_id,calendar_id,event_id,generation,marker)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`, [
    userId, randomUUID(), reservationId, target.source_id, target.external_account_id, target.calendar_id,
    randomUUID().replaceAll("-", ""), generation, randomUUID(),
  ]);
  return link;
}

export async function listGooglePublications(tx: SqlExecutor, userId: string): Promise<GooglePublicationView[]> {
  const rows = await tx.query<PublicationIntent & PublicationLink & {
    name: string | null; writable: boolean | null; connected: boolean | null;
  }>(`SELECT l.*, i.state, i.last_error, i.base_body, i.conflict_local, i.conflict_remote, s.name,
    c.status='active' AND s.selected AND s.sync_mode='bidirectional' AND s.access_role IN ('owner','writer') AS writable,
    c.status='active' AND s.selected AS connected
    FROM publication_links l
    LEFT JOIN calendar_sources s ON s.id=l.source_id AND s.user_id=l.user_id
    LEFT JOIN calendar_connections c ON c.id=s.connection_id AND c.user_id=l.user_id
    LEFT JOIN LATERAL (
      SELECT * FROM publication_intents i WHERE i.user_id=l.user_id AND i.link_id=l.id AND i.generation=l.generation
        AND i.state IN ('pending','claimed','error','conflict')
      ORDER BY CASE i.state WHEN 'conflict' THEN 0 WHEN 'error' THEN 1 ELSE 2 END, i.revision LIMIT 1
    ) i ON TRUE
    WHERE l.user_id=$1 AND l.provider='google' AND l.active ORDER BY l.reservation_id`, [userId]);
  return rows.map(row => {
    const conflict = row.state === "conflict" && row.conflict_remote ? {
      id: row.conflict_remote.id, base: row.base_body, local: row.conflict_local, remote: row.conflict_remote.version,
    } : null;
    const error = row.last_error ?? (!row.connected ? "El calendario de publicación está desconectado o desactivado."
      : row.state && !row.writable ? "El calendario de publicación no admite escritura." : null);
    return {
      reservationId: row.reservation_id, sourceId: row.source_id, calendarName: row.name ?? row.calendar_id,
      writable: row.writable === true && row.last_error !== PUBLICATION_PERMISSION_REQUIRED, error,
      state: row.state === "conflict" ? "conflict" : error && (!row.writable || row.state === "error") ? "error"
        : row.state ? "pending" : "synced",
      conflict,
      ...(conflict ? { conflictIntervals: [
        ...conflictInterval(conflict.local?.schedule), ...conflictInterval(conflict.remote?.schedule),
      ] } : {}),
    };
  });
}

export function publishReservation(ctx: AppContext, userId: string, input: PublishGoogleReservation) {
  return withAccountTransaction(ctx, userId, tx => withCommandReceipt(tx, userId, "google-publish", input.commandId, input, async () => {
    const reservation = await loadReservation(tx, userId, input.reservationId);
    if (reservation.deletedAt || reservation.revision !== input.revision || await activeLink(tx, userId, reservation.id)) {
      throw new HttpError(409, "La reserva ha cambiado o ya está publicada.", "publication_changed");
    }
    const [target] = await tx.query<{
      source_id: string; calendar_id: string; external_account_id: string; selected: boolean;
      sync_mode: string; access_role: string; status: string;
    }>(`SELECT s.id AS source_id, s.external_id AS calendar_id, c.external_account_id, s.selected, s.sync_mode, s.access_role, c.status
      FROM calendar_sources s JOIN calendar_connections c ON c.id=s.connection_id AND c.user_id=s.user_id
      WHERE s.user_id=$1 AND s.id=$2 AND c.provider='google'`, [userId, input.sourceId]);
    if (!target) throw new HttpError(404, "El calendario no existe.", "not_found");
    if (!target.selected || target.status !== "active" || target.sync_mode !== "bidirectional" || !canWriteToAccessRole(target.access_role)) {
      throw new HttpError(409, "El calendario no admite publicar reservas.", "source_readonly");
    }
    const [{ generation }] = await tx.query<{ generation: number }>(
      "SELECT COALESCE(MAX(generation),0)+1 AS generation FROM publication_links WHERE user_id=$1 AND reservation_id=$2", [userId, reservation.id]);
    const link = await newGeneration(tx, userId, reservation.id, target, generation);
    await insertIntent(tx, link, reservation.revision, "create", reservationVersion(reservation), ctx.now());
    const publication = (await listGooglePublications(tx, userId)).find(view => view.reservationId === reservation.id);
    return { publication: publication! };
  }));
}

async function setCommon(tx: SqlExecutor, link: PublicationLink, remote: GooglePublicationObservation) {
  await tx.query(`UPDATE publication_links SET common_body=$3, etag=$4, active=$5 WHERE user_id=$1 AND id=$2`,
    [link.user_id, link.id, jsonVersion(remote.version), remote.etag, remote.version !== null]);
}

export async function acknowledgePublication(tx: SqlExecutor, link: PublicationLink, intent: PublicationIntent,
  remote: GooglePublicationObservation) {
  await tx.query(`UPDATE publication_intents SET state='synced', lease_owner=NULL, lease_until=NULL, last_error=NULL
    WHERE ${linkFilter} AND revision=$4`, [...linkKey(link), intent.revision]);
  await setCommon(tx, link, remote);
  await tx.query(`UPDATE publication_intents SET base_body=$4, base_etag=$5
    WHERE ${linkFilter} AND revision>$6 AND state IN ('pending','error')`,
    [...linkKey(link), jsonVersion(remote.version), remote.etag, intent.revision]);
}

export async function recordPublicationConflict(tx: SqlExecutor, link: PublicationLink, remote: GooglePublicationObservation,
  now: Date, local: Reservation, intents: PublicationIntent[], base: Version = link.common_body) {
  const latest = intents.at(-1);
  const desired = reservationVersion(local);
  const revision = latest?.revision ?? local.revision;
  const remoteConflict = JSON.stringify({ ...remote, id: randomUUID() });
  await tx.query(`UPDATE publication_intents SET state='superseded', lease_owner=NULL, lease_until=NULL
    WHERE ${linkFilter} AND revision<>$4 AND state IN ('pending','claimed','error','conflict')`, [...linkKey(link), revision]);
  await tx.query(`INSERT INTO publication_intents
    (user_id,link_id,generation,revision,operation,desired_body,base_body,base_etag,state,next_attempt_at,conflict_local,conflict_remote)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'conflict',$9,$6,$10)
    ON CONFLICT (user_id,link_id,generation,revision) DO UPDATE SET state='conflict', conflict_local=EXCLUDED.conflict_local,
      conflict_remote=EXCLUDED.conflict_remote, base_body=EXCLUDED.base_body, lease_owner=NULL, lease_until=NULL, last_error=NULL`,
    [...linkKey(link), revision, desired ? "update" : "delete", jsonVersion(desired), jsonVersion(base), link.etag, now.toISOString(), remoteConflict]);
}

export async function reconcilePublication(tx: SqlExecutor, link: PublicationLink, remote: GooglePublicationObservation,
  now: Date, applyRemote: ApplyRemoteReservation): Promise<"synced" | "conflict" | "ignored"> {
  if (!link.active || (remote.version && remote.marker !== link.marker) || (!remote.version && remote.marker && remote.marker !== link.marker)) return "ignored";
  const local = await loadReservation(tx, link.user_id, link.reservation_id);
  const intents = await liveIntents(tx, link);
  const intent = intents[0];
  if (intent?.state === "conflict") {
    if (!intent.conflict_remote || intent.conflict_remote.etag !== remote.etag || !samePublication(intent.conflict_remote.version, remote.version)) {
      await recordPublicationConflict(tx, link, remote, now, local, intents, intent.base_body);
    }
    return "conflict";
  }
  // El estado común puede converger hasta una revisión posterior si Google
  // ya contiene exactamente ese deseo. Las anteriores dejan de ser válidas.
  const matching = intent && samePublication(intent.desired_body, remote.version) ? intent
    : !samePublication(link.common_body, remote.version) ? intents.findLast(candidate => samePublication(candidate.desired_body, remote.version))
      : undefined;
  if (matching && (intent?.operation !== "create" || remote.version !== null)) {
    await tx.query(`UPDATE publication_intents SET state='superseded', lease_owner=NULL, lease_until=NULL
      WHERE ${linkFilter} AND revision<$4 AND state IN ('pending','claimed','error')`, [...linkKey(link), matching.revision]);
    await acknowledgePublication(tx, link, matching, remote);
    return "synced";
  }
  if (intent?.operation === "create" && remote.version === null) {
    if (remote.marker !== link.marker) return "ignored";
    await recordPublicationConflict(tx, link, remote, now, local, intents);
    return "conflict";
  }
  if (samePublication(link.common_body, remote.version) && (!intent?.conflict_remote || intent.base_etag === remote.etag)) {
    if (link.etag !== remote.etag) {
      await setCommon(tx, link, remote);
      if (intent) {
        await tx.query(`UPDATE publication_intents SET base_etag=$4 WHERE ${linkFilter} AND revision=$5`,
          [...linkKey(link), remote.etag, intent.revision]);
      }
    }
    return "synced";
  }
  if (intent || (remote.version && remote.version.schedule?.precision !== "range")) {
    await recordPublicationConflict(tx, link, remote, now, local, intents);
    return "conflict";
  }
  await applyRemote(tx, link.user_id, link.reservation_id, remoteChange(remote.version), now);
  await setCommon(tx, link, remote);
  return "synced";
}

type ReadObservation = (link: PublicationLink) => Promise<GooglePublicationObservation>;
export async function resolveGooglePublication(ctx: AppContext, userId: string, input: ResolveGooglePublication,
  readObservation: ReadObservation, applyRemote: ApplyRemoteReservation) {
  // Consultar primero el recibo permite repetir también tras retirar el vínculo por un borrado.
  const preflight = await withAccountTransaction(ctx, userId, async tx => {
    const [receipt] = await tx.query("SELECT 1 FROM command_receipts WHERE user_id=$1 AND kind='google-resolve' AND command_id=$2", [userId, input.commandId]);
    if (receipt) return null;
    const link = await activeLink(tx, userId, input.reservationId);
    if (!link) throw new HttpError(404, "La publicación no existe.", "not_found");
    const intents = await liveIntents(tx, link);
    if (!intents.some(intent => intent.state === "conflict" && intent.conflict_remote?.id === input.conflictId)) {
      throw new HttpError(409, "El conflicto ha cambiado.", "publication_changed");
    }
    return link;
  });
  const observed = preflight ? await readObservation(preflight) : null;
  const result = await withAccountTransaction(ctx, userId,
    tx => withCommandReceipt(tx, userId, "google-resolve", input.commandId, input, async () => {
      const link = await activeLink(tx, userId, input.reservationId);
      if (!link || !preflight || !observed || link.id !== preflight.id || link.source_id !== preflight.source_id) {
        throw new HttpError(409, "La publicación ha cambiado.", "publication_changed");
      }
      const intents = await liveIntents(tx, link);
      const conflict = intents.find(intent => intent.state === "conflict");
      const shown = conflict?.conflict_remote;
      if (!conflict || !shown || shown.id !== input.conflictId) {
        throw new HttpError(409, "El conflicto ha cambiado.", "publication_changed");
      }
      if ((observed.version || observed.marker) && observed.marker !== link.marker) {
        throw new HttpError(409, "El evento de Google tiene otra identidad.", "publication_collision");
      }
      const now = ctx.now();
      const local = await loadReservation(tx, userId, link.reservation_id);
      const stale = observed.etag !== shown.etag || !samePublication(observed.version, shown.version);
      if (stale) {
        await recordPublicationConflict(tx, link, observed, now, local, intents, conflict.base_body);
      } else if (input.choice === "google") {
        await applyRemote(tx, userId, link.reservation_id, remoteChange(observed.version), now);
        await acknowledgePublication(tx, link, conflict, observed);
      } else if (!observed.version) {
        await acknowledgePublication(tx, link, conflict, observed);
        const desired = reservationVersion(local);
        if (desired) {
          const next = await newGeneration(tx, userId, local.id, link, link.generation + 1);
          await insertIntent(tx, next, local.revision, "create", desired, now);
        }
      } else {
        if (!observed.etag) throw new HttpError(409, "Google no devolvió una versión verificable.", "publication_changed");
        const desired = reservationVersion(local);
        await setCommon(tx, link, observed);
        await tx.query(`UPDATE publication_intents SET state='pending', operation=$5, desired_body=$6, base_body=$7,
          base_etag=$8, next_attempt_at=$9, attempts=0, last_error=NULL WHERE ${linkFilter} AND revision=$4`,
          [...linkKey(link), conflict.revision, desired ? "update" : "delete", jsonVersion(desired), jsonVersion(observed.version), observed.etag, now.toISOString()]);
      }
      return { stale, publication: (await listGooglePublications(tx, userId)).find(view => view.reservationId === link.reservation_id) ?? null };
    }));
  if (result.stale) throw new HttpError(409, "Google cambió después de mostrar el conflicto.", "publication_changed", { publication: result.publication });
  return { publication: result.publication };
}
