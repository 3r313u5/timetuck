import { validZone } from "../../calendar-model.ts";
import { HttpError } from "../http.ts";
import type { ApplyRemoteReservation } from "../planning-ports.ts";
import { readReservation, writeReservation } from "./reservation-storage.ts";

// El receptor de Google ya posee el bloqueo de la cuenta y resuelve ETag, ecos y conflictos.
export const applyRemoteReservation: ApplyRemoteReservation = async (tx, userId, reservationId, change, now) => {
  const current = await readReservation(tx, userId, reservationId);
  if (!change) {
    return current.deletedAt ? current : writeReservation(tx, userId, { ...current, deletedAt: now.toISOString() });
  }
  const start = Date.parse(change.start);
  const end = Date.parse(change.end);
  if (!Number.isFinite(start) || !(end > start) || !change.title.trim() || !validZone(change.timeZone)) {
    throw new HttpError(409, "El horario recibido no se puede aplicar a la reserva.", "unrepresentable_publication");
  }
  if (!current.deletedAt && start === Date.parse(current.start) && end === Date.parse(current.end)
    && change.title === current.title && change.timeZone === current.timeZone) return current;
  return writeReservation(tx, userId, { ...current, ...change, deletedAt: null });
};
