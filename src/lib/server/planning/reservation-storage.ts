import type { Reservation } from "../../planning-model.ts";
import { isoTime } from "../auth.ts";
import type { SqlExecutor } from "../db.ts";
import { HttpError } from "../http.ts";

type ReservationRow = {
  id: string; task_id: string | null; title: string; category_id: string | null; starts_at: string | Date;
  ends_at: string | Date; time_zone: string; fixed: boolean; revision: number; deleted_at: string | Date | null;
};
const columns = "id,task_id,title,category_id,starts_at,ends_at,time_zone,fixed,revision,deleted_at";
const mapReservation = (row: ReservationRow): Reservation => ({
  id: row.id, taskId: row.task_id, title: row.title, categoryId: row.category_id,
  start: isoTime(row.starts_at), end: isoTime(row.ends_at), timeZone: row.time_zone, fixed: row.fixed,
  revision: row.revision, deletedAt: row.deleted_at == null ? null : isoTime(row.deleted_at),
});

export const reservationNotFound = () => new HttpError(404, "La reserva no existe.", "not_found");

export async function readReservation(tx: SqlExecutor, userId: string, id: string): Promise<Reservation> {
  const [row] = await tx.query<ReservationRow>(`SELECT ${columns} FROM reservations WHERE user_id=$1 AND id=$2`, [userId, id]);
  if (!row) throw reservationNotFound();
  return mapReservation(row);
}

export async function insertReservation(tx: SqlExecutor, userId: string, reservation: Reservation) {
  const { id, taskId, title, categoryId, start, end, timeZone, fixed } = reservation;
  const [row] = await tx.query<ReservationRow>(`INSERT INTO reservations(user_id,id,task_id,title,category_id,starts_at,ends_at,time_zone,fixed)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${columns}`, [userId, id, taskId, title, categoryId, start, end, timeZone, fixed]);
  return mapReservation(row);
}

export async function writeReservation(tx: SqlExecutor, userId: string, reservation: Reservation) {
  const { id, title, start, end, timeZone, fixed, deletedAt } = reservation;
  const [row] = await tx.query<ReservationRow>(`UPDATE reservations SET title=$3,starts_at=$4,ends_at=$5,time_zone=$6,fixed=$7,deleted_at=$8
    WHERE user_id=$1 AND id=$2 RETURNING ${columns}`, [userId, id, title, start, end, timeZone, fixed, deletedAt]);
  if (!row) throw reservationNotFound();
  return mapReservation(row);
}

export async function readReservations(tx: SqlExecutor, userId: string): Promise<Reservation[]> {
  const rows = await tx.query<ReservationRow>(
    `SELECT ${columns} FROM reservations WHERE user_id=$1 AND deleted_at IS NULL ORDER BY starts_at,id`, [userId]);
  return rows.map(mapReservation);
}

export async function readDeletedReservations(tx: SqlExecutor, userId: string, ids: string[]): Promise<Reservation[]> {
  if (!ids.length) return [];
  const rows = await tx.query<ReservationRow>(
    `SELECT ${columns} FROM reservations WHERE user_id=$1 AND id=ANY($2::text[]) AND deleted_at IS NOT NULL ORDER BY id`,
    [userId, ids]);
  return rows.map(mapReservation);
}
