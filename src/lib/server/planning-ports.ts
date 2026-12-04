import type { SqlExecutor } from "./db.ts";
import type { Interval, Reservation } from "../planning-model.ts";

// Ambos puertos reciben el ejecutor ya bloqueado por withAccountTransaction.
export type EnqueueReservation = (
  tx: SqlExecutor, userId: string, reservation: Reservation, now: Date
) => Promise<void>;
export type RemoteReservationChange = (Interval & { title: string; timeZone: string }) | null;
export type ApplyRemoteReservation = (
  tx: SqlExecutor, userId: string, reservationId: string, change: RemoteReservationChange, now: Date
) => Promise<Reservation>;
