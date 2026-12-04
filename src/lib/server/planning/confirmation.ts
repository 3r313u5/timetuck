// Dominio compartido con IndexedDB. El adaptador autentica la vista y persiste el resultado.
import { dayKey } from "../../calendar-model.ts";
import type { CalendarItem } from "../../calendar-model.ts";
import type {
  ConfirmRequest, ConfirmResult, ConfirmRow, Interval, PlanningSnapshot, ProposalRow, PublicationView, Reservation, SearchRequest,
} from "../../planning-model.ts";
import { taskPendingMinutes } from "../../planning/index.ts";
import { createPlanningContext } from "../../planning/availability.ts";
import { MINUTE, compareId, freeSlots, length, overlaps, toSpan } from "../../planning/intervals.ts";
import { lateAlternative, proposalRow } from "../../planning/proposals.ts";
import type { Span } from "../../planning/intervals.ts";

type Status = ConfirmRow["status"];
type PublicationTarget = Pick<PublicationView, "sourceId" | "calendarName" | "writable">;
type MoveContext = ReturnType<typeof createPlanningContext>;
export type SelectedChange = { row: ProposalRow; previous: Reservation | null };
export type ConfirmationValidation = { result: ConfirmResult; changes: SelectedChange[] };
type Choice = SelectedChange & { task?: CalendarItem; deadline: number; manual: boolean; dependencies: string[] };

export class InvalidPlanningSelection extends Error {}

export function reservationInterval(reservation: Reservation | null): Interval | null {
  return reservation && { start: reservation.start, end: reservation.end };
}

export function samePublicationTarget(a?: PublicationTarget | null, b?: PublicationTarget | null) {
  return (a == null && b == null) || (a != null && b != null && a.sourceId === b.sourceId
    && a.calendarName === b.calendarName && a.writable === b.writable);
}

export function requiresCoverageAcceptance(snapshot: PlanningSnapshot, interval: Interval) {
  const { start, end } = toSpan(interval);
  return snapshot.sources.some(source => source.active !== false && source.selected && source.countsForAvailability
    && (!source.lastSyncedAt || source.lastError || source.refreshPending || !source.coverage
      || Date.parse(source.coverage.start) > start || Date.parse(source.coverage.end) < end));
}

export function materializeReservation(change: SelectedChange, timeZone: string, id: string): Reservation {
  const { row, previous } = change;
  return previous
    ? { ...previous, ...row.after, timeZone, revision: previous.revision + 1 }
    : { ...row.after, id, taskId: row.taskId, title: row.title, categoryId: row.categoryId,
        timeZone, fixed: false, revision: 1, deletedAt: null };
}

function selection(command: ConfirmRequest) {
  const ordinary = command.proposal.rows;
  const manual = command.proposal.manualAlternatives;
  const rows = new Map(ordinary.concat(manual).map(row => [row.id, row]));
  const selected = new Set(command.selectedIds);
  const acceptedLate = new Set(command.acceptedLateIds);
  const manualIds = new Set(manual.map(row => row.id));
  if (!selected.size || selected.size !== command.selectedIds.length || acceptedLate.size !== command.acceptedLateIds.length
    || rows.size !== ordinary.length + manual.length || [...selected].some(id => !rows.has(id))
    || [...acceptedLate].some(id => !selected.has(id) || !manualIds.has(id))) {
    throw new InvalidPlanningSelection("La selección no coincide con la propuesta.");
  }
  const choices = [...selected].map(id => rows.get(id)!);
  const moved = choices.flatMap(row => row.reservationId == null ? [] : [row.reservationId]);
  if (new Set(moved).size !== moved.length) {
    throw new InvalidPlanningSelection("Selecciona un solo destino por reserva.");
  }
  return { choices, selected, acceptedLate, manualIds, rows };
}

function dependentGroups(choices: Choice[]): Choice[][] {
  const neighbours = new Map(choices.map(choice => [choice.row.id, new Set<string>()]));
  for (const { row, dependencies } of choices) {
    for (const id of dependencies) {
      if (!neighbours.has(id)) continue;
      neighbours.get(row.id)!.add(id);
      neighbours.get(id)!.add(row.id);
    }
  }
  const unvisited = new Set(neighbours.keys());
  const order = new Map(choices.map((choice, index) => [choice.row.id, index]));
  const groups: Choice[][] = [];
  for (const choice of choices) {
    if (!unvisited.delete(choice.row.id)) continue;
    const ids = [choice.row.id];
    for (const id of ids) {
      for (const neighbour of neighbours.get(id)!) if (unvisited.delete(neighbour)) ids.push(neighbour);
    }
    const indices = ids.map(id => order.get(id)!).sort((a, b) => a - b);
    groups.push(indices.map(index => choices[index]));
  }
  return groups;
}

function currentFailure(choice: Choice, snapshot: PlanningSnapshot, publications: Map<string, PublicationView>,
  command: ConfirmRequest, context: MoveContext, now: Date, acceptedLate: Set<string>, selected: Set<string>,
  balances: Map<string, number>, capacities: Map<string, number>, categoryIds?: ReadonlySet<string>): Status | null {
  const { row, previous, task, deadline, manual } = choice;
  const destination = toSpan(row.after);
  const publication = previous ? publications.get(previous.id) : undefined;
  const request = command.request as SearchRequest;
  if ((row.taskId && (!task || (task.revision ?? 1) !== row.taskRevision || (!previous && task.status !== "open")))
    || (row.reservationId && (!previous || previous.deletedAt || previous.revision !== row.reservationRevision
      || previous.taskId !== row.taskId || previous.fixed || Date.parse(previous.start) <= +now
      || Date.parse(row.before?.start ?? "") !== Date.parse(previous.start)
      || Date.parse(row.before?.end ?? "") !== Date.parse(previous.end)
      || length(destination) !== length(toSpan(previous))))
    || !samePublicationTarget(publication, row.publication) || (publication && (!publication.writable || publication.state === "conflict"))
    || (!previous && !task && row.categoryId && categoryIds && !categoryIds.has(row.categoryId))
    || destination.start < +now) return "obsoleta";
  if (choice.dependencies.some(id => !selected.has(id))) return "dependencia";
  if (destination.end > deadline && (!manual || !acceptedLate.has(row.id))) return "vencida";
  if (manual && !acceptedLate.has(row.id)) return "vencida";
  const late = manual && Number.isFinite(deadline)
    ? context.lateWindows(Math.max(deadline, +now, request.lateFrom ? Date.parse(request.lateFrom) : -Infinity))
    : null;
  if (manual && (!late || destination.start < late.from || destination.end > late.to)) return "obsoleta";
  if (!manual && (destination.start < context.start || destination.end > context.end)) return "obsoleta";
  if (!(late?.working ?? context.working).some(window => window.start <= destination.start && destination.end <= window.end)
    || (!command.acceptIncompleteCoverage && requiresCoverageAcceptance(snapshot, row.after))) return "obsoleta";
  if (!previous) {
    const key = row.taskId ?? "";
    const remaining = balances.get(key) ?? Infinity;
    const capacity = capacities.get(key) ?? Infinity;
    if (row.minutes > remaining
      || (row.minutes < command.request.minimumMinutes && row.minutes !== capacity)) return "obsoleta";
    balances.set(key, remaining - row.minutes);
  }
  return null;
}

function alternativesFor(choice: Choice, snapshot: PlanningSnapshot, command: ConfirmRequest, now: Date): ProposalRow[] {
  const task = snapshot.items.find(item => item.id === choice.row.taskId && item.kind === "task");
  if (choice.row.taskId && (!task || (!choice.previous && task.status !== "open"))) return [];
  const reservation = snapshot.reservations.find(item => item.id === choice.row.reservationId && !item.deletedAt);
  if (choice.row.reservationId && (!reservation || reservation.fixed || Date.parse(reservation.start) <= +now)) return [];
  const publication = snapshot.publications.find(item => item.reservationId === reservation?.id);
  if (publication && (!publication.writable || publication.state === "conflict")) return [];
  const days = "taskIds" in command.request ? 15 : 1;
  const startDay = dayKey(now, command.request.timeZone);
  const day = startDay > command.request.day ? startDay : command.request.day;
  const context = createPlanningContext(snapshot, { ...command.request, day }, now, days);
  const busy = context.commitments.concat(context.reservations.filter(item => item.id !== reservation?.id).map(toSpan));
  const deadline = task ? context.taskLimit(task) : Infinity;
  const target = { task, reservation, publication, title: choice.row.title, categoryId: choice.row.categoryId };
  const pending = task ? taskPendingMinutes(snapshot, task) : null;
  const minutes = reservation ? length(toSpan(reservation)) / MINUTE : Math.floor(Math.min(choice.row.minutes, pending ?? Infinity));
  if (minutes <= 0) return [];
  const minimum = reservation ? minutes : Math.min(command.request.minimumMinutes, minutes);
  const end = Math.min(context.end, deadline);
  const lateFrom = (command.request as SearchRequest).lateFrom;
  const slot = lateFrom ? undefined
    : freeSlots(context.working, busy, context.start, end).find(span => length(span) >= minimum * MINUTE);
  if (slot) {
    const span = { start: slot.start, end: Math.min(slot.end, slot.start + minutes * MINUTE) };
    return [proposalRow(target, span, "plan", context.warnings(span.start, span.end))];
  }
  if (!Number.isFinite(deadline)) return [];
  const startAt = lateFrom ? Math.max(Date.parse(lateFrom), +now) : +now;
  const late = lateAlternative(target, context, busy, startAt, deadline, minutes, command.request.minimumMinutes);
  return late.row ? [late.row] : [];
}

export function validateConfirmation(snapshot: PlanningSnapshot, command: ConfirmRequest, now: Date,
  options?: { reservationId?: (row: ProposalRow) => string; categoryIds?: ReadonlySet<string> }): ConfirmationValidation {
  const { choices: selectedRows, selected, acceptedLate, manualIds, rows: presented } = selection(command);
  const days = "taskIds" in command.request ? 15 : 1;
  const context = createPlanningContext(snapshot, command.request, now, days);
  const original = new Map(snapshot.reservations.map(reservation => [reservation.id, reservation]));
  const tasks = new Map(snapshot.items.filter(item => item.kind === "task").map(item => [item.id, item]));
  const publications = new Map(snapshot.publications.map(publication => [publication.reservationId, publication]));
  const choices = selectedRows.map(row => {
    const task = row.taskId == null ? undefined : tasks.get(row.taskId);
    const target = toSpan(row.after);
    const dependencies = row.dependsOn.filter(id => {
      const ownerId = presented.get(id)?.reservationId;
      const owner = ownerId == null ? undefined : original.get(ownerId);
      return owner && !owner.deletedAt && overlaps(toSpan(owner), target);
    });
    return { row, task, deadline: task ? context.taskLimit(task) : Infinity,
      previous: row.reservationId == null ? null : original.get(row.reservationId) ?? null, manual: manualIds.has(row.id), dependencies };
  }).sort((a, b) => a.deadline - b.deadline
    || Date.parse(a.previous?.start ?? a.row.after.start) - Date.parse(b.previous?.start ?? b.row.after.start)
    || compareId(a.previous?.id ?? a.row.id, b.previous?.id ?? b.row.id));
  const capacities = new Map<string, number>();
  const duration = "durationMinutes" in command.request ? command.request.durationMinutes : Infinity;
  for (const choice of choices) {
    const pending = choice.task ? taskPendingMinutes(snapshot, choice.task) : null;
    capacities.set(choice.row.taskId ?? "", Math.min(duration, pending == null ? Infinity : Math.floor(pending)));
  }
  let balances = new Map(capacities);
  const current = new Map(original);
  const statuses = new Map<string, Status>();
  const ids = new Map<string, string>();
  const changes: SelectedChange[] = [];

  for (const group of dependentGroups(choices)) {
    const removed = new Set(group.flatMap(({ previous }) => previous ? [previous.id] : []));
    const busy: Span[] = context.commitments.concat([...current.values()].filter(r => !r.deletedAt && !removed.has(r.id)).map(toSpan));
    const trial = new Map(balances);
    let failed = false;
    for (const choice of group) {
      const { row } = choice;
      const target = toSpan(row.after);
      const failure = currentFailure(choice, snapshot, publications, command, context, now, acceptedLate, selected, trial, capacities,
        options?.categoryIds)
        ?? (busy.some(span => overlaps(span, target)) ? "ocupada" : null);
      if (failure) {
        statuses.set(row.id, failure);
        failed = true;
      } else {
        busy.push(target);
      }
    }
    if (failed) {
      for (const { row } of group) if (!statuses.has(row.id)) statuses.set(row.id, "dependencia");
      continue;
    }
    balances = trial;
    for (const choice of group) {
      const { row, previous } = choice;
      const id = previous?.id ?? options?.reservationId?.(row) ?? `preview:${row.id}`;
      ids.set(row.id, id);
      current.set(id, materializeReservation(choice, command.request.timeZone, id));
      statuses.set(row.id, "aplicada");
      changes.push(choice);
    }
  }
  const final = { ...snapshot, reservations: [...current.values()] };
  const rows = choices.map(choice => {
    const { row, previous, task } = choice;
    const status = statuses.get(row.id)!;
    const id = ids.get(row.id) ?? row.reservationId;
    return {
      id: row.id, status, reservationId: id, before: reservationInterval(previous && !previous.deletedAt ? previous : null),
      after: reservationInterval(id && !current.get(id)?.deletedAt ? current.get(id) ?? null : null),
      remainingMinutes: task ? taskPendingMinutes(final, task) : null,
      alternatives: status === "aplicada" ? [] : alternativesFor(choice, final, command, now),
    };
  });
  return { result: { rows }, changes };
}
