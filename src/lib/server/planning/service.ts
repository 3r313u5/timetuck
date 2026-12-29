import { randomUUID } from "node:crypto";
import { dayKey } from "../../calendar-model.ts";
import type { ConfirmRequest, PlanningPreferences, PlanningSnapshot, ReplanRequest, SearchRequest } from "../../planning-model.ts";
import { replanPlanning, searchPlanning, taskPendingMinutes } from "../../planning/index.ts";
import { createPlanningContext } from "../../planning/availability.ts";
import { length, overlaps, toSpan } from "../../planning/intervals.ts";
import { checkReorganizationTime, prepareReorganization, verifyReorganization } from "../../planning/reorganize-command.ts";
import { parseReorganizeCommand } from "../../planning/reorganize-input.ts";
import { ReorganizationError } from "../../planning/reorganize-model.ts";
import { withAccountTransaction, withCommandReceipt } from "../account-transaction.ts";
import type { AppContext } from "../context.ts";
import type { SqlExecutor } from "../db.ts";
import { HttpError } from "../http.ts";
import type { EnqueueReservation } from "../planning-ports.ts";
import {
  InvalidPlanningSelection, materializeReservation, requiresCoverageAcceptance, samePublicationTarget, validateConfirmation,
} from "./confirmation.ts";
import { invalidPlanning } from "./input.ts";
import type { EditReservation } from "./input.ts";
import { assertPreview, signPreview } from "./preview-proof.ts";
import { insertReservation, readDeletedReservations, readReservation, reservationNotFound, writeReservation } from "./reservation-storage.ts";
import { assertCategory, readPlanningSnapshot, readPreferences, readReorganizationState, REORGANIZE_KIND } from "./storage.ts";
import type { ReadPublications } from "./storage.ts";

type Dependencies = { readPublications: ReadPublications; enqueueReservation: EnqueueReservation };
const obsolete = () => new HttpError(409, "La reserva ha cambiado. Vuelve a abrirla antes de confirmar.", "reservation_stale");
const taskNotFound = () => new HttpError(404, "La tarea no existe.", "not_found");

function withPlanningRead<T>(ctx: AppContext, userId: string, work: (tx: SqlExecutor) => Promise<T>) {
  return ctx.db.transaction(async tx => {
    // La vista combina varias tablas. El bloqueo compartido evita mezclar dos commits de la misma cuenta.
    const account = await tx.query("SELECT id FROM users WHERE id=$1 FOR SHARE", [userId]);
    if (!account.length) throw new HttpError(404, "La cuenta no existe.", "not_found");
    return work(tx);
  });
}

export function createPlanningService({ readPublications, enqueueReservation }: Dependencies) {
  const snapshot = (tx: SqlExecutor, userId: string) => readPlanningSnapshot(tx, userId, readPublications);
  async function completeSnapshot(tx: SqlExecutor, userId: string) {
    const state = await snapshot(tx, userId);
    return { ...state, reorganization: await readReorganizationState(tx, userId) };
  }

  async function reorganize(ctx: AppContext, userId: string, value: unknown) {
    try {
      const command = parseReorganizeCommand(value);
      return await withAccountTransaction(ctx, userId, async tx => {
        let original: PlanningSnapshot | undefined;
        const result = await withCommandReceipt(tx, userId, REORGANIZE_KIND, command.commandId, command, async () => {
          original = await completeSnapshot(tx, userId);
          const receipt = prepareReorganization(original, command, ctx.now(), randomUUID);
          const deletedIds: string[] = [];
          for (const { before, after } of receipt.changes) {
            if (before) await writeReservation(tx, userId, after);
            else await insertReservation(tx, userId, after);
            if (after.deletedAt) deletedIds.push(after.id);
          }
          const stored = await snapshot(tx, userId);
          verifyReorganization(stored, receipt, await readDeletedReservations(tx, userId, deletedIds));
          return receipt;
        });
        // Solo una operación nueva debe pasar el reloj después de insertar el recibo.
        if (original) checkReorganizationTime(result, ctx.now(), original, command);
        return result;
      });
    } catch (error) {
      if (error instanceof ReorganizationError) {
        throw new HttpError(error.status, error.message, error.status === 409 ? "reorganization_changed" : "invalid_planning");
      }
      throw error;
    }
  }

  function preview(ctx: AppContext, userId: string, request: SearchRequest | ReplanRequest) {
    return withPlanningRead(ctx, userId, async tx => {
      const state = await snapshot(tx, userId);
      const taskIds = "taskIds" in request ? request.taskIds : request.taskId ? [request.taskId] : [];
      if (taskIds.some(id => !state.items.some(item => item.id === id && item.kind === "task"))) throw taskNotFound();
      if ("durationMinutes" in request) {
        if (request.reservationId && !state.reservations.some(r => r.id === request.reservationId)) throw reservationNotFound();
        if (!request.taskId && !request.reservationId) await assertCategory(tx, userId, request.categoryId);
      }
      const now = ctx.now();
      try {
        const proposal = "taskIds" in request ? replanPlanning(state, request, now) : searchPlanning(state, request, now);
        return signPreview(userId, request, proposal);
      } catch (error) {
        if (error instanceof RangeError) throw invalidPlanning(error.message);
        throw error;
      }
    });
  }

  function confirm(ctx: AppContext, userId: string, command: ConfirmRequest) {
    return withAccountTransaction(ctx, userId, tx => withCommandReceipt(tx, userId, "planning-confirm", command.commandId, command, async () => {
      assertPreview(userId, command);
      const state = await snapshot(tx, userId);
      const categories = await tx.query<{ id: string }>("SELECT id FROM life_categories WHERE user_id=$1", [userId]);
      const now = ctx.now();
      const validated = (() => {
        try {
          return validateConfirmation(state, command, now, {
            reservationId: () => randomUUID(), categoryIds: new Set(categories.map(category => category.id)),
          });
        } catch (error) {
          if (error instanceof InvalidPlanningSelection) throw invalidPlanning(error.message);
          throw error;
        }
      })();
      const ids = new Map(validated.result.rows.map(row => [row.id, row.reservationId]));
      const desired = validated.changes.map(change => ({
        next: materializeReservation(change, command.request.timeZone, ids.get(change.row.id)!),
        existing: change.previous !== null,
      })).sort((a, b) => a.next.id < b.next.id ? -1 : a.next.id > b.next.id ? 1 : 0);
      for (const change of desired) {
        const persisted = change.existing
          ? await writeReservation(tx, userId, change.next)
          : await insertReservation(tx, userId, change.next);
        if (change.existing) await enqueueReservation(tx, userId, persisted, now);
      }
      return validated.result;
    }));
  }

  function mutateReservation(ctx: AppContext, userId: string, id: string, input: EditReservation, deleting = false) {
    const kind = deleting ? "planning-delete" : "planning-edit";
    return withAccountTransaction(ctx, userId, tx => withCommandReceipt(tx, userId, kind, input.commandId, { id, ...input }, async () => {
      const current = await readReservation(tx, userId, id);
      if (current.deletedAt) throw reservationNotFound();
      if (current.revision !== input.revision) throw obsolete();
      const state = await snapshot(tx, userId);
      const now = ctx.now();
      const next = {
        ...current, ...input.interval, title: input.title ?? current.title, fixed: input.fixed ?? current.fixed,
        timeZone: input.timeZone ?? current.timeZone, deletedAt: deleting ? now.toISOString() : null,
      };
      const timingChanged = Date.parse(next.start) !== Date.parse(current.start) || Date.parse(next.end) !== Date.parse(current.end);
      const remoteChange = deleting || timingChanged || next.timeZone !== current.timeZone || next.title !== current.title;
      if (remoteChange) {
        const publication = state.publications.find(link => link.reservationId === id);
        if (!samePublicationTarget(publication, input.publication) || (publication && (!publication.writable || publication.state === "conflict"))) {
          throw new HttpError(409, "Revisa el estado y el destino de la publicación antes de confirmar.", "publication_changed");
        }
      }
      const task = state.items.find(item => item.id === current.taskId && item.kind === "task");
      if (timingChanged) {
        const destination = toSpan(next);
        if (Date.parse(current.start) <= +now || destination.start < +now) throw obsolete();
        if (length(destination) !== length(toSpan(current))) throw invalidPlanning("El movimiento debe conservar la duración de la reserva.");
        const day = dayKey(next.start, next.timeZone);
        const endDay = dayKey(destination.end - 1, next.timeZone);
        const days = (Date.parse(endDay) - Date.parse(day)) / 86_400_000 + 1;
        const context = createPlanningContext(state, { day, timeZone: next.timeZone }, now, days);
        if (task && destination.end > context.taskLimit(task) && !input.acceptLate) {
          throw new HttpError(409, "El destino supera el vencimiento de la tarea.", "deadline");
        }
        if (!context.working.some(span => span.start <= destination.start && destination.end <= span.end)) {
          throw new HttpError(409, "El destino está fuera de las franjas de planificación.", "outside_windows");
        }
        if (!input.acceptIncompleteCoverage && requiresCoverageAcceptance(state, next)) {
          throw new HttpError(409, "Confirma el uso de los datos disponibles de los calendarios.", "incomplete_coverage");
        }
        if (context.commitments.some(span => overlaps(span, destination))
          || context.reservations.some(r => r.id !== id && overlaps(toSpan(r), destination))) {
          throw new HttpError(409, "El destino está ocupado.", "occupied");
        }
      }
      const changed = remoteChange || next.fixed !== current.fixed;
      const reservation = changed ? await writeReservation(tx, userId, next) : current;
      if (remoteChange) await enqueueReservation(tx, userId, reservation, now);
      const updated = { ...state, reservations: state.reservations.map(r => r.id === id ? reservation : r) };
      return { reservation, remainingMinutes: task ? taskPendingMinutes(updated, task) : null };
    }));
  }

  return {
    snapshot: (ctx: AppContext, userId: string) => withPlanningRead(ctx, userId, tx => completeSnapshot(tx, userId)),
    reorganize,
    preferences: (ctx: AppContext, userId: string) => readPreferences(ctx.db, userId),
    setPreferences: (ctx: AppContext, userId: string, preferences: PlanningPreferences) =>
      withAccountTransaction(ctx, userId, async tx => {
        await tx.query(`INSERT INTO planning_preferences(user_id,time_zone,windows) VALUES($1,$2,$3::jsonb)
          ON CONFLICT(user_id) DO UPDATE SET time_zone=EXCLUDED.time_zone,windows=EXCLUDED.windows`,
        [userId, preferences.timeZone, JSON.stringify(preferences.windows)]);
        return preferences;
      }),
    search: (ctx: AppContext, userId: string, request: SearchRequest) => preview(ctx, userId, request),
    replan: (ctx: AppContext, userId: string, request: ReplanRequest) => preview(ctx, userId, request),
    confirm,
    editReservation: (ctx: AppContext, userId: string, id: string, input: EditReservation) => mutateReservation(ctx, userId, id, input),
    deleteReservation: (ctx: AppContext, userId: string, id: string, input: Pick<EditReservation, "commandId" | "revision" | "publication">) =>
      mutateReservation(ctx, userId, id, input, true),
  };
}
