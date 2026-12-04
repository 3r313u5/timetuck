import type { CalendarItem } from "../calendar-model.ts";
import type { PlanProposal, ProposalRow, PublicationView, Reservation } from "../planning-model.ts";
import type { createPlanningContext } from "./availability.ts";
import { MINUTE, freeSlots, iso, length, toInterval, toSpan } from "./intervals.ts";
import type { Span } from "./intervals.ts";

type Target = {
  task?: CalendarItem;
  reservation?: Reservation;
  publication?: PublicationView;
  title?: string;
  categoryId?: string | null;
};

export function proposalRow(
  target: Target, span: Span, prefix: "search" | "plan" | "late", warnings: string[], lateByMinutes = 0,
): ProposalRow {
  const { task, reservation, publication } = target;
  const id = reservation && prefix !== "late"
    ? `move:${reservation.id}`
    : `${prefix}:${JSON.stringify([reservation?.id ?? null, task?.id ?? null, span.start, span.end])}`;
  return {
    id,
    reservationId: reservation?.id ?? null,
    taskId: reservation ? reservation.taskId : task?.id ?? null,
    title: reservation?.title ?? task?.title ?? (target.title || "Reserva independiente"),
    categoryId: reservation ? reservation.categoryId : (task ? task.categoryId : target.categoryId) ?? null,
    reservationRevision: reservation?.revision ?? null,
    taskRevision: task ? task.revision ?? 1 : null,
    before: reservation ? toInterval(toSpan(reservation)) : null,
    after: toInterval(span),
    minutes: length(span) / MINUTE,
    dependsOn: [],
    publication: publication ?? null,
    warnings,
    lateByMinutes,
  };
}

export function lateAlternative(
  target: Target, context: ReturnType<typeof createPlanningContext>, occupied: Span[],
  startAt: number | Date, deadline: number, minutes: number, minimum: number,
): { period: NonNullable<PlanProposal["lateSearches"]>[number]; row?: ProposalRow; warning?: string } {
  const { from, to, working } = context.lateWindows(Math.max(deadline, +startAt));
  const period = {
    taskId: target.reservation?.taskId ?? target.task?.id ?? null,
    reservationId: target.reservation?.id ?? null,
    from: iso(from),
    until: iso(to),
  };
  const duration = target.reservation ? length(toSpan(target.reservation)) : minutes * MINUTE;
  const needed = target.reservation ? duration : Math.min(duration, minimum * MINUTE);
  const slot = freeSlots(working, occupied, from, to).find(span => length(span) >= needed);
  if (!slot) {
    return {
      period,
      warning: `${target.reservation?.title ?? target.task?.title}: sin hueco en el periodo consultado.`,
    };
  }
  const span = { start: slot.start, end: Math.min(slot.end, slot.start + duration) };
  return {
    period,
    row: proposalRow(target, span, "late", context.warnings(from, to), Math.ceil((span.end - deadline) / MINUTE)),
  };
}
