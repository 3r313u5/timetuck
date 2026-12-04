import { validDay } from "../calendar-model.ts";
import type { PlanProposal, PlanningSnapshot, SearchRequest } from "../planning-model.ts";
import { allocate, positiveMinutes } from "./allocate.ts";
import { createPlanningContext, taskPendingMinutes } from "./availability.ts";
import { MINUTE, freeSlots, length, toSpan } from "./intervals.ts";
import { lateAlternative, proposalRow } from "./proposals.ts";

export { planningAvailability, taskDeadline, taskPendingMinutes } from "./availability.ts";
export { replanPlanning } from "./replan.ts";

export function searchPlanning(
  snapshot: PlanningSnapshot,
  request: SearchRequest,
  now: Date,
): PlanProposal {
  positiveMinutes(request.durationMinutes);
  positiveMinutes(request.minimumMinutes);
  const context = createPlanningContext(snapshot, request, now, 1);
  if (request.lateFrom != null) return continueLateSearch(snapshot, request, context, now);
  if (request.reservationId != null) throw new RangeError("Indica desde cuándo continuar la búsqueda manual.");
  const task = request.taskId == null ? undefined : snapshot.items.find(item => item.id === request.taskId
    && item.kind === "task" && item.status === "open");
  if (request.taskId != null && !task) throw new RangeError("La tarea no está disponible para planificar.");
  const deadline = task ? context.taskLimit(task) : Infinity;
  const limit = Math.min(context.end, deadline);
  const pending = task ? taskPendingMinutes(snapshot, task) : null;
  const requested = Math.min(request.durationMinutes, Math.floor(pending ?? Infinity));
  const busy = context.commitments.concat(context.reservations.map(toSpan));
  const spans = allocate(freeSlots(context.working, busy, context.start, limit), requested, request.minimumMinutes);
  const remainingMinutes = requested - spans.reduce((total, span) => total + length(span) / MINUTE, 0);
  const warnings = context.warnings(context.start, limit);
  const target = { task, title: request.title?.trim(), categoryId: request.categoryId };
  const rows = spans.map(span => proposalRow(target, span, "search", warnings.slice()));
  const manualAlternatives = [];
  const lateSearches = [];
  if (task && remainingMinutes > 0 && deadline <= context.end) {
    const late = lateAlternative({ task }, context, busy, now, deadline,
      remainingMinutes, request.minimumMinutes);
    lateSearches.push(late.period);
    if (late.row) manualAlternatives.push(late.row);
    if (late.warning) warnings.push(late.warning);
  }
  return { rows, remainingMinutes, partialSearch: false, warnings, manualAlternatives, lateSearches };
}

function continueLateSearch(
  snapshot: PlanningSnapshot, request: SearchRequest, context: ReturnType<typeof createPlanningContext>, now: Date,
): PlanProposal {
  const value = request.lateFrom!;
  const start = Date.parse(value);
  if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value)
    || !validDay(value.slice(0, 10)) || !Number.isFinite(start)) {
    throw new RangeError("Indica un instante válido para continuar la búsqueda manual.");
  }
  const reservation = context.reservations.find(r => r.id === request.reservationId);
  const publication = snapshot.publications.find(p => p.reservationId === reservation?.id);
  if (request.reservationId != null && (!reservation || reservation.fixed || Date.parse(reservation.start) <= +now
    || publication?.state === "conflict" || publication?.writable === false
    || (request.taskId != null && request.taskId !== reservation.taskId))) {
    throw new RangeError("La reserva no está disponible para recolocar.");
  }
  const taskId = reservation ? reservation.taskId : request.taskId;
  const task = snapshot.items.find(item => item.id === taskId && item.kind === "task"
    && (reservation || item.status === "open"));
  const deadline = task ? context.taskLimit(task) : Infinity;
  if (!task || !Number.isFinite(deadline) || start < deadline) {
    throw new RangeError("La búsqueda manual debe comenzar tras el vencimiento de la tarea.");
  }
  const pending = taskPendingMinutes(snapshot, task);
  const requested = reservation ? length(toSpan(reservation)) / MINUTE
    : Math.min(request.durationMinutes, Math.floor(pending ?? Infinity));
  const result: PlanProposal = { rows: [], remainingMinutes: requested, partialSearch: false, warnings: [], manualAlternatives: [], lateSearches: [] };
  if (requested === 0) return result;
  const busy = context.commitments.concat(context.reservations.filter(r => r.id !== reservation?.id).map(toSpan));
  const late = lateAlternative({ task, reservation, publication }, context, busy, Math.max(start, +now), deadline,
    requested, request.minimumMinutes);
  return {
    ...result,
    warnings: late.warning ? [late.warning] : late.row?.warnings ?? [],
    manualAlternatives: late.row ? [late.row] : [],
    lateSearches: [late.period],
  };
}
