import { randomUUID } from "node:crypto";
import { canWriteToAccessRole } from "../connectors.ts";
import { withAccountTransaction } from "./account-transaction.ts";
import type { AppContext } from "./context.ts";
import type { SqlExecutor } from "./db.ts";
import { GoogleApiError } from "./google-calendar.ts";
import type { GooglePublicationObservation } from "./google-calendar.ts";
import {
  INVALID_PUBLICATION_DATA, PUBLICATION_PERMISSION_REQUIRED, linkKey, reconcilePublication, samePublication,
  type PublicationIntent, type PublicationLink,
} from "./google-publications.ts";
import { HttpError } from "./http.ts";
import type { ApplyRemoteReservation } from "./planning-ports.ts";

type Claim = PublicationLink & PublicationIntent & { lease_owner: string; source_id: string };
export interface PublicationTransport {
  access: () => Promise<string>;
  read: () => Promise<GooglePublicationObservation>;
  write: (etag: string | null) => Promise<GooglePublicationObservation>;
}
export type OpenPublicationTransport = (job: Claim) => Promise<PublicationTransport>;

const LEASE_MS = 5 * 60_000;
const BATCH_SIZE = 12;
const COLLISION_ERROR = "El identificador del evento ya pertenece a otro origen.";
const TRANSIENT_ERROR = "Google no confirmó la operación. Se volverá a intentar.";
const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded", "dailyLimitExceeded"]);
const intentKey = "user_id=$1 AND link_id=$2 AND generation=$3 AND revision=$4";
const eligible = `
  FROM publication_intents i JOIN publication_links l
    ON l.user_id=i.user_id AND l.id=i.link_id AND l.generation=i.generation
  JOIN calendar_sources s ON s.user_id=l.user_id AND s.id=l.source_id AND s.external_id=l.calendar_id
  JOIN calendar_connections c ON c.user_id=s.user_id AND c.id=s.connection_id
    AND c.external_account_id=l.external_account_id AND c.provider=l.provider
  JOIN users u ON u.id=l.user_id AND u.is_active
  WHERE l.active AND l.provider='google' AND s.selected AND s.sync_mode='bidirectional'
    AND s.access_role IN ('owner','writer') AND c.status<>'revoked'
    AND i.state IN ('pending','claimed')
    AND NOT EXISTS (SELECT 1 FROM publication_intents b WHERE b.user_id=i.user_id AND b.link_id=i.link_id
      AND b.generation=i.generation AND (b.state='conflict'
        OR (b.revision<i.revision AND b.state IN ('pending','error','claimed'))
        OR (b.revision<>i.revision AND b.state='claimed')))
`;
const dueAt = "CASE WHEN i.state='claimed' THEN i.lease_until ELSE i.next_attempt_at END";

async function claim(ctx: AppContext, userId: string, linkId: string): Promise<Claim | null> {
  return withAccountTransaction(ctx, userId, async tx => {
    const now = ctx.now();
    const [job] = await tx.query<PublicationLink & PublicationIntent>(`SELECT l.*, i.revision, i.operation, i.desired_body,
      i.base_body, i.base_etag, i.state, i.attempts, i.conflict_remote ${eligible}
      AND i.user_id=$1 AND i.link_id=$2 AND (${dueAt}) <= $3 ORDER BY i.revision LIMIT 1`,
      [userId, linkId, now.toISOString()]);
    if (!job?.source_id) return null;
    const owner = randomUUID();
    await tx.query(`UPDATE publication_intents SET state='claimed', attempts=attempts+1, lease_owner=$5, lease_until=$6
      WHERE ${intentKey}`, [...linkKey(job), job.revision, owner, new Date(now.getTime() + LEASE_MS).toISOString()]);
    return { ...job, source_id: job.source_id, attempts: job.attempts + 1, lease_owner: owner };
  });
}

class Collision extends Error {}

function assertIdentity(job: Claim, remote: GooglePublicationObservation) {
  if ((remote.version || remote.marker) && remote.marker !== job.marker) throw new Collision();
}

async function deliver(job: Claim, transport: PublicationTransport): Promise<GooglePublicationObservation> {
  // Incluso la primera salida usa la identidad persistida. Un 404 solo vale si
  // el adaptador ha comprobado el acceso al calendario.
  const access = await transport.access();
  if (!canWriteToAccessRole(access)) throw new GoogleApiError(403, PUBLICATION_PERMISSION_REQUIRED);
  const observed = await transport.read();
  assertIdentity(job, observed);
  if (samePublication(job.desired_body, observed.version)) return observed;

  if (job.operation === "create") {
    if (observed.version || observed.marker) return observed;
  } else {
    if (!observed.version || !samePublication(job.base_body, observed.version)) return observed;
    if (observed.etag !== job.base_etag) return observed;
  }
  try {
    let written = await transport.write(job.operation === "create" ? null : job.base_etag);
    if (written.version && written.marker !== job.marker) written = await transport.read();
    assertIdentity(job, written);
    if (job.operation === "create" && !written.version) {
      throw new GoogleApiError(502, "Google no confirmó que el evento existe.");
    }
    return written;
  } catch (error) {
    if (!(error instanceof GoogleApiError) || ![404, 409, 410, 412].includes(error.status)) throw error;
    const current = await transport.read();
    assertIdentity(job, current);
    if (!current.version && job.operation === "create") throw error;
    if (job.operation !== "create" && samePublication(observed.version, current.version) && observed.etag === current.etag) throw error;
    return current;
  }
}

function retryDelay(error: unknown, now: Date, attempts: number, random: () => number) {
  const retryAfter = error instanceof GoogleApiError ? error.retryAfter?.trim() : undefined;
  const specified = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000
    : retryAfter ? Date.parse(retryAfter) - now.getTime() : 0;
  const delay = Math.min(3_600_000, 2 ** Math.min(attempts, 12) * 1000 * (0.75 + 0.5 * random()));
  return Math.max(delay, Number.isFinite(specified) ? specified : 0);
}

function errorState(error: unknown): { state: "pending" | "error"; message: string } {
  if (error instanceof Collision) return { state: "error", message: COLLISION_ERROR };
  if (error instanceof GoogleApiError) {
    if (error.reason && RATE_LIMIT_REASONS.has(error.reason)) return { state: "pending", message: TRANSIENT_ERROR };
    if ([401, 403, 404].includes(error.status)) return { state: "error", message: PUBLICATION_PERMISSION_REQUIRED };
    if ([400, 422].includes(error.status)) return { state: "error", message: INVALID_PUBLICATION_DATA };
  }
  if (error instanceof HttpError && ["connector_revoked", "source_readonly", "not_found"].includes(error.code)) {
    return { state: "error", message: PUBLICATION_PERMISSION_REQUIRED };
  }
  return { state: "pending", message: TRANSIENT_ERROR };
}

export async function resumeGooglePublications(tx: SqlExecutor, userId: string, sourceId: string | null, now: Date) {
  await tx.query(`UPDATE publication_intents i SET state='pending', next_attempt_at=$3, last_error=NULL
    FROM publication_links l JOIN calendar_sources s ON s.user_id=l.user_id AND s.id=l.source_id
    JOIN calendar_connections c ON c.user_id=s.user_id AND c.id=s.connection_id
    WHERE l.user_id=$1 AND ($2::text IS NULL OR l.source_id=$2) AND l.active AND l.provider='google'
      AND s.selected AND s.sync_mode='bidirectional' AND s.access_role IN ('owner','writer') AND c.status='active'
      AND i.user_id=l.user_id AND i.link_id=l.id AND i.generation=l.generation
      AND i.state='error' AND i.last_error=$4`, [userId, sourceId, now.toISOString(), PUBLICATION_PERMISSION_REQUIRED]);
}

async function settle(ctx: AppContext, job: Claim, outcome: { remote: GooglePublicationObservation } | { error: unknown },
  applyRemote: ApplyRemoteReservation, random: () => number) {
  await withAccountTransaction(ctx, job.user_id, async tx => {
    const key = [...linkKey(job), job.revision];
    const [current] = await tx.query<PublicationLink>(`SELECT l.* FROM publication_links l JOIN publication_intents i
      ON i.user_id=l.user_id AND i.link_id=l.id AND i.generation=l.generation
      WHERE i.user_id=$1 AND i.link_id=$2 AND i.generation=$3 AND i.revision=$4 AND l.active AND i.state='claimed'
        AND i.lease_owner=$5 AND i.lease_until>$6`, [...key, job.lease_owner, ctx.now().toISOString()]);
    if (!current) return;
    if ("remote" in outcome) {
      const state = await reconcilePublication(tx, current, outcome.remote, ctx.now(), applyRemote);
      if (state === "conflict") {
        await logPublicationAttempt(tx, job, "conflict", null, ctx.now());
        return;
      }
      const [row] = await tx.query<{ state: string }>(`SELECT state FROM publication_intents WHERE ${intentKey}`, key);
      if (row?.state !== "claimed") {
        await logPublicationAttempt(tx, job, "ok", null, ctx.now());
        return;
      }
      // Si la respuesta nunca confirmó el deseo, liberar la reclamación y
      // volver a reconciliar desde Google con la misma identidad.
      outcome = { error: new GoogleApiError(502, TRANSIENT_ERROR) };
    }
    const now = ctx.now();
    const failed = errorState(outcome.error);
    await tx.query(`UPDATE publication_intents
      SET state=$5, last_error=$6, next_attempt_at=$7, lease_owner=NULL, lease_until=NULL WHERE ${intentKey}`,
      [...key, failed.state, failed.message, new Date(now.getTime() + retryDelay(outcome.error, now, job.attempts, random)).toISOString()]);
    await logPublicationAttempt(tx, job, "error", failed.message, now);
  });
}

async function logPublicationAttempt(tx: SqlExecutor, job: Claim, state: "ok" | "conflict" | "error", reason: string | null, now: Date) {
  await tx.query(`INSERT INTO sync_logs (id,user_id,source_id,source_name,direction,status,
    items_created,items_updated,items_deleted,conflicts,duration_ms,error_summary,created_at)
    SELECT $1,$2,s.id,s.name,'push',$4,$5,$6,$7,$8,0,$9,$10
    FROM calendar_sources s WHERE s.user_id=$2 AND s.id=$3`, [
    randomUUID(), job.user_id, job.source_id, state,
    Number(state === "ok" && job.operation === "create"),
    Number(state === "ok" && job.operation === "update"),
    Number(state === "ok" && job.operation === "delete"),
    Number(state === "conflict"), reason, now.toISOString(),
  ]);
}

export async function drainPublicationQueue(ctx: AppContext, open: OpenPublicationTransport, applyRemote: ApplyRemoteReservation,
  scope: { userId?: string; sourceId?: string | null } = {}, random = Math.random) {
  const candidates = await ctx.db.query<{ user_id: string; link_id: string }>(`SELECT i.user_id,i.link_id ${eligible}
    AND (${dueAt}) <= $1 AND ($2::text IS NULL OR i.user_id=$2) AND ($3::text IS NULL OR l.source_id=$3)
    ORDER BY (${dueAt}), i.user_id, i.link_id, i.revision LIMIT $4`,
    [ctx.now().toISOString(), scope.userId ?? null, scope.sourceId ?? null, BATCH_SIZE]);
  // Reclamar y enviar de uno en uno evita gastar parte del alquiler del lote
  // mientras otro trabajo está consultando Google.
  let processed = 0;
  for (const candidate of candidates) {
    const job = await claim(ctx, candidate.user_id, candidate.link_id);
    if (!job) continue;
    let outcome: { remote: GooglePublicationObservation } | { error: unknown };
    try { outcome = { remote: await deliver(job, await open(job)) }; }
    catch (error) { outcome = { error }; }
    await settle(ctx, job, outcome, applyRemote, random);
    processed++;
  }
  return processed;
}

export async function nextPublicationDelay(ctx: AppContext, ceiling: number) {
  const [next] = await ctx.db.query<{ due: Date | string | null }>(`SELECT MIN(${dueAt}) AS due ${eligible}`);
  if (!next?.due) return ceiling;
  return Math.min(ceiling, Math.max(50, new Date(next.due).getTime() - ctx.now().getTime()));
}
