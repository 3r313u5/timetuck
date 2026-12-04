import type { Measurement, Reservation, TimeSegment, TrackingCommand } from "../../planning-model.ts";
import { isoTime } from "../auth.ts";
import type { SqlExecutor } from "../db.ts";
import { HttpError } from "../http.ts";

type MeasurementRow = {
  id: string;
  task_id: string | null;
  reservation_id: string | null;
  title: string;
  category_id: string | null;
  time_zone: string;
  revision: number;
  state: Measurement["state"];
  needs_review: boolean;
  accepted_minutes: number | null;
  day: string | null;
  segments: TimeSegment[];
};
type Scope = "all" | "active" | "target" | "block" | "suggestion";
const measurementFilters: Record<Scope, string> = {
  all: "",
  active: "AND m.state = 'running'",
  target: "AND (m.id = $2 OR m.state = 'running')",
  block: "AND (m.reservation_id = $2 OR m.state = 'running')",
  suggestion: "AND m.state = 'finalized' AND m.accepted_minutes > 0 AND m.category_id IS NOT DISTINCT FROM $2",
};

export async function readMeasurements(db: SqlExecutor, userId: string, scope: Scope = "all", key?: string | null): Promise<Measurement[]> {
  const rows = await db.query<MeasurementRow>(`SELECT m.*, to_char(m.attribution_day,'YYYY-MM-DD') AS day,
    COALESCE(jsonb_agg(jsonb_build_object('id',s.id,'start',s.starts_at,'end',s.ends_at)
      ORDER BY s.starts_at,s.ends_at NULLS LAST,s.id) FILTER (WHERE s.id IS NOT NULL), '[]'::jsonb) AS segments
    FROM measurements m LEFT JOIN time_segments s ON s.user_id=m.user_id AND s.measurement_id=m.id
    WHERE m.user_id=$1 ${measurementFilters[scope]} GROUP BY m.user_id,m.id ORDER BY m.id`, key === undefined ? [userId] : [userId, key]);
  return rows.map(row => ({
    id: row.id, taskId: row.task_id, reservationId: row.reservation_id, title: row.title, categoryId: row.category_id,
    timeZone: row.time_zone, revision: row.revision, state: row.state, needsReview: row.needs_review,
    acceptedMinutes: row.accepted_minutes, attributionDay: row.day,
    segments: row.segments.map(segment => ({ id: segment.id, start: isoTime(segment.start), end: segment.end === null ? null : isoTime(segment.end) })),
  }));
}

export async function writeMeasurement(db: SqlExecutor, userId: string, value: Measurement, previous?: Measurement) {
  const key = [userId, value.id];
  const status = [value.revision, value.state, value.needsReview, value.acceptedMinutes, value.attributionDay];
  if (previous) {
    await db.query(`UPDATE measurements SET revision=$3,state=$4,needs_review=$5,accepted_minutes=$6,attribution_day=$7
      WHERE user_id=$1 AND id=$2`, [...key, ...status]);
  } else {
    await db.query(`INSERT INTO measurements(user_id,id,revision,state,needs_review,accepted_minutes,attribution_day,
      reservation_id,task_id,title,category_id,time_zone) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [...key, ...status, value.reservationId, value.taskId, value.title, value.categoryId, value.timeZone]);
  }
  const oldSegments = new Map(previous?.segments.map(segment => [segment.id, segment]));
  for (const segment of value.segments) {
    const old = oldSegments.get(segment.id);
    if (!old) {
      await db.query("INSERT INTO time_segments(user_id,measurement_id,id,starts_at,ends_at) VALUES ($1,$2,$3,$4,$5)",
        [...key, segment.id, segment.start, segment.end]);
    } else if (old.end !== segment.end) {
      await db.query("UPDATE time_segments SET ends_at=$4 WHERE user_id=$1 AND measurement_id=$2 AND id=$3",
        [...key, segment.id, segment.end]);
    }
  }
}

function missingTarget() {
  return new HttpError(404, "El objetivo de la medición no existe.", "not_found");
}

export async function resolveTarget(db: SqlExecutor, userId: string, command: TrackingCommand): Promise<TrackingCommand> {
  if ("measurementId" in command) return command;
  const { taskId, reservationId, categoryId } = command;
  // Validar también las referencias proporcionadas que luego se sustituyen por la copia del objetivo.
  await assertTrackingCategory(db, userId, categoryId);
  if (reservationId) {
    const [block] = await db.query<{ task_id: string | null; title: string; category_id: string | null }>(
      "SELECT task_id,title,category_id FROM reservations WHERE user_id=$1 AND id=$2 AND deleted_at IS NULL", [userId, reservationId]);
    if (!block || (taskId && taskId !== block.task_id)) throw missingTarget();
    return { ...command, taskId: block.task_id, title: block.title, categoryId: block.category_id };
  }
  if (taskId) {
    const [task] = await db.query<{ title: string; category_id: string | null }>(
      "SELECT title,category_id FROM agenda_items WHERE user_id=$1 AND id=$2 AND kind='task'", [userId, taskId]);
    if (!task) throw missingTarget();
    return { ...command, title: task.title, categoryId: task.category_id };
  }
  return command;
}

export async function assertTrackingCategory(db: SqlExecutor, userId: string, categoryId: string | null) {
  if (categoryId !== null && !(await db.query("SELECT id FROM life_categories WHERE user_id=$1 AND id=$2", [userId, categoryId])).length) {
    throw missingTarget();
  }
}

type ReservationRow = {
  id: string;
  task_id: string | null;
  title: string;
  category_id: string | null;
  time_zone: string;
  fixed: boolean;
  revision: number;
  starts_at: string | Date;
  ends_at: string | Date;
};

export async function readLiveReservations(db: SqlExecutor, userId: string): Promise<Reservation[]> {
  const rows = await db.query<ReservationRow>("SELECT * FROM reservations WHERE user_id=$1 AND deleted_at IS NULL ORDER BY id", [userId]);
  return rows.map(row => ({
    id: row.id, taskId: row.task_id, title: row.title, categoryId: row.category_id, timeZone: row.time_zone,
    fixed: row.fixed, revision: row.revision, start: isoTime(row.starts_at), end: isoTime(row.ends_at), deletedAt: null,
  }));
}
