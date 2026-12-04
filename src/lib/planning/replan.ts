import type { CalendarItem } from "../calendar-model.ts";
import type { PlanProposal, PlanningSnapshot, ProposalRow, ReplanRequest, Reservation } from "../planning-model.ts";
import { positiveMinutes } from "./allocate.ts";
import { createPlanningContext, taskPendingMinutes } from "./availability.ts";
import { MINUTE, civilDayEnds, compareId, dayStart, length, overlaps, toSpan } from "./intervals.ts";
import type { Span } from "./intervals.ts";
import { lateAlternative, proposalRow } from "./proposals.ts";
import { byPriority, componentBudgets, findPlacement, potentialSlots } from "./reallocation.ts";
import type { Board, Job } from "./reallocation.ts";

type ReservationJob = Job & { original: Span; reservation: Reservation; task?: CalendarItem };
type PendingJob = Job & { original: null; task: CalendarItem; pending: number };
type ReplanJob = ReservationJob | PendingJob;

const sameSpan = (a: Span, b: Span) => a.start === b.start && a.end === b.end;

export function replanPlanning(snapshot: PlanningSnapshot, request: ReplanRequest, now: Date): PlanProposal {
  positiveMinutes(request.minimumMinutes);
  const horizon = 15;
  const context = createPlanningContext(snapshot, request, now, horizon);
  const dayEnds = civilDayEnds(request.day, horizon, request.timeZone);
  const day = {
    start: dayStart(request.day, request.timeZone),
    end: dayEnds[0],
  };
  const tasks = new Map(snapshot.items.filter(item => item.kind === "task").map(task => [task.id, task]));
  const publications = new Map(snapshot.publications.map(publication => [publication.reservationId, publication]));
  const fixed = context.commitments.slice();
  const movable: ReservationJob[] = [];
  for (const reservation of context.reservations) {
    const original = toSpan(reservation);
    const publication = publications.get(reservation.id);
    if (reservation.fixed || original.start <= +now || !overlaps(original, context)
      || publication?.state === "conflict" || publication?.writable === false) {
      fixed.push(original);
      continue;
    }
    const task = reservation.taskId == null ? undefined : tasks.get(reservation.taskId);
    movable.push({
      id: reservation.id, original, reservation, task, duration: length(original),
      deadline: task ? context.taskLimit(task) : Infinity,
    });
  }
  movable.sort(byPriority);
  const chosen = new Set(request.taskIds);
  const pending: PendingJob[] = [];
  for (const task of tasks.values()) {
    if (!chosen.has(task.id)) continue;
    const minutes = taskPendingMinutes(snapshot, task);
    if (minutes == null || minutes <= 0) continue;
    pending.push({
      id: task.id, original: null, task, duration: Math.floor(minutes) * MINUTE,
      deadline: context.taskLimit(task), pending: minutes,
    });
  }

  const conflicted = movable.filter((job, i) => overlaps(job.original, day)
    && (job.original.end > job.deadline
      || fixed.some(span => overlaps(span, job.original))
      || movable.slice(0, i).some(other => overlaps(other.original, job.original))));
  const roots: ReplanJob[] = [...conflicted, ...pending].sort(byPriority);
  const positions = new Map<Job, Span>(movable.map(job => [job, job.original]));
  const board: Board = {
    working: context.working, start: context.start, end: context.end, dayEnds, minimum: request.minimumMinutes, fixed, positions,
  };
  const potential = new Map([...movable, ...pending].map(job => [job, potentialSlots(job, board)]));
  const budgets = componentBudgets(potential);
  const placedPending = new Map<PendingJob, Span[]>();
  const placedMoves = new Set<Job>();
  for (const job of roots) {
    // A previous chain may already have moved a conflicted reservation to safety.
    if (job.original && placedMoves.has(job)) continue;
    const placement = findPlacement(job, board, potential, budgets.get(job)!);
    for (const move of placement.moves) {
      positions.set(move.job, move.span);
      placedMoves.add(move.job);
    }
    if (job.original) {
      if (placement.spans.length) {
        positions.set(job, placement.spans[0]);
        placedMoves.add(job);
      }
    } else {
      placedPending.set(job, placement.spans);
      fixed.push(...placement.spans);
    }
  }

  const moved = movable.filter(job => !sameSpan(job.original, positions.get(job)!));
  const rows: ProposalRow[] = [];
  for (const job of [...moved, ...pending].sort(byPriority)) {
    const spans = job.original ? [positions.get(job)!] : placedPending.get(job) ?? [];
    for (const span of spans) {
      const target = job.original
        ? { task: job.task, reservation: job.reservation, publication: publications.get(job.reservation.id) }
        : { task: job.task };
      const row = proposalRow(target, span, "plan", context.warnings(span.start, span.end));
      row.dependsOn = moved.filter(other => other !== job && overlaps(other.original, span))
        .map(other => `move:${other.reservation.id}`).sort(compareId);
      rows.push(row);
    }
  }

  const warnings = context.warnings(context.start, context.end);
  const partialSearch = [...budgets.values()].some(budget => budget.exhausted);
  if (partialSearch) warnings.push("Búsqueda parcial: se agotó el presupuesto de replanificación.");
  const manualAlternatives: ProposalRow[] = [];
  const lateSearches = [];
  let remainingMinutes = 0;
  for (const job of roots) {
    const minutes = job.original
      ? (placedMoves.has(job) ? 0 : job.duration / MINUTE)
      : job.pending - (placedPending.get(job) ?? []).reduce((total, span) => total + length(span) / MINUTE, 0);
    remainingMinutes += minutes;
    if (minutes < 1 || !Number.isFinite(job.deadline)) continue;
    const reservation = job.original ? job.reservation : undefined;
    const target = { task: job.task, reservation, publication: reservation && publications.get(reservation.id) };
    const occupied = context.commitments.concat(context.reservations.filter(r => r.id !== reservation?.id).map(toSpan));
    const late = lateAlternative(target, context, occupied, now, job.deadline,
      reservation ? minutes : Math.floor(minutes), board.minimum);
    lateSearches.push(late.period);
    if (late.row) manualAlternatives.push(late.row);
    if (late.warning) warnings.push(late.warning);
  }
  return { rows, remainingMinutes, partialSearch, warnings, manualAlternatives, lateSearches };
}
