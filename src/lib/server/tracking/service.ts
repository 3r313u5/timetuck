import { randomUUID } from "node:crypto";
import { dayKey, validDay, validZone } from "../../calendar-model.ts";
import type { TrackingCommand } from "../../planning-model.ts";
import { applyTrackingCommand, parseTrackingCommand, suggestDuration, TrackingError, weeklyReport, withReviewStatus } from "../../tracking/index.ts";
import { withAccountTransaction, withCommandReceipt } from "../account-transaction.ts";
import type { AppContext } from "../context.ts";
import { HttpError } from "../http.ts";
import { ITEM_COLUMNS, mapAgendaItemRow } from "../repositories.ts";
import { assertTrackingCategory, readLiveReservations, readMeasurements, resolveTarget, writeMeasurement } from "./store.ts";

export async function trackingCommand(ctx: AppContext, userId: string, raw: Record<string, unknown>) {
  try {
    const input = parseTrackingCommand(raw);
    return await withAccountTransaction(ctx, userId, tx => withCommandReceipt(tx, userId, "tracking", input.commandId, raw, async () => {
      const command: TrackingCommand = await resolveTarget(tx, userId, input);
      const measurements = await ("measurementId" in command
        ? readMeasurements(tx, userId, "target", command.measurementId)
        : command.reservationId
          ? readMeasurements(tx, userId, "block", command.reservationId)
          : readMeasurements(tx, userId, "active"));
      // Leer el reloj dentro del bloqueo, después de esperar al comando del otro dispositivo.
      const { measurement, changed } = applyTrackingCommand(measurements, command, { now: ctx.now(), newId: randomUUID });
      for (const value of changed) await writeMeasurement(tx, userId, value, measurements.find(previous => previous.id === value.id));
      return measurement;
    }));
  } catch (error) {
    if (error instanceof TrackingError) throw new HttpError(error.status, error.message, error.code);
    throw error;
  }
}

export async function trackingList(ctx: AppContext, userId: string) {
  const measurements = await readMeasurements(ctx.db, userId);
  const now = ctx.now();
  return { measurements: measurements.map(measurement => withReviewStatus(measurement, now)) };
}

export async function trackingReport(ctx: AppContext, userId: string, day: string | null, timeZone: string, wholeTrackedMinutes = false) {
  if (!validZone(timeZone) || (day !== null && !validDay(day))) throw new HttpError(400, "Elige una fecha y una zona válidas.", "invalid");
  try {
    return await ctx.db.transaction(async tx => {
      // Mantener la misma vista de agenda, reservas y mediciones durante las tres lecturas.
      await tx.query("SELECT id FROM users WHERE id=$1 FOR SHARE", [userId]);
      const now = ctx.now();
      const items = (await tx.query(`SELECT ${ITEM_COLUMNS} FROM agenda_items WHERE user_id=$1 AND kind='task' ORDER BY id`, [userId])).map(mapAgendaItemRow);
      const reservations = await readLiveReservations(tx, userId);
      const measurements = await readMeasurements(tx, userId);
      return weeklyReport({ measurements, reservations, items, day: day ?? dayKey(now, timeZone), timeZone, now, wholeTrackedMinutes });
    });
  } catch (error) {
    if (error instanceof TrackingError) throw new HttpError(error.status, error.message, error.code);
    throw error;
  }
}

export async function trackingSuggestion(ctx: AppContext, userId: string, title: string, categoryId: string | null) {
  if (title.length > 180 || categoryId?.includes("\0")) throw new HttpError(400, "Revisa el título y el ámbito.", "invalid");
  await assertTrackingCategory(ctx.db, userId, categoryId);
  return suggestDuration(await readMeasurements(ctx.db, userId, "suggestion", categoryId), title, categoryId);
}
