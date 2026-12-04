import { dayKey } from "../calendar-model.ts";
import type { CalendarItem } from "../calendar-model.ts";
import { replanPlanning, searchPlanning, taskDeadline, taskPendingMinutes } from "../planning/index.ts";
import { createPlanningContext } from "../planning/availability.ts";
import { compareId, length, overlaps, toSpan } from "../planning/intervals.ts";
import type {
  ConfirmRequest, ConfirmResult, ConfirmRow, Interval, PlanProposal, PlanningSnapshot, ProposalRow,
  ReplanRequest, SearchRequest,
} from "../planning-model.ts";
import { canonical, DemoError } from "./database.ts";
import type { DemoState, DemoTransaction } from "./database.ts";

type PlanRequest = SearchRequest | ReplanRequest;
type LatePeriod = NonNullable<PlanProposal["lateSearches"]>[number];
type Status = ConfirmRow["status"];
type PlanningContext = ReturnType<typeof createPlanningContext>;

const start = (interval: Interval) => Date.parse(interval.start);
const end = (interval: Interval) => Date.parse(interval.end);
const contains = (outer: Interval, inner: Interval) => start(outer) <= start(inner) && end(inner) <= end(outer);
const sameInterval = (a: Interval, b: Interval) => start(a) === start(b) && end(a) === end(b);
const issuedKey = (request: PlanRequest, proposal: PlanProposal) => ["proposal", canonical([request, proposal])];
const periodKey = (timeZone: string, period: Pick<LatePeriod, "taskId" | "reservationId" | "until">) =>
  ["late", canonical([timeZone, period.taskId, period.reservationId, period.until])];

export function project(state: DemoState): PlanningSnapshot {
  return {
    items: state.items,
    reservations: state.reservations.filter(row => row.deletedAt === null),
    preferences: state.preferences, sources: [], publications: [],
  };
}

function findTask(state: DemoState, taskId: string | null): CalendarItem | undefined {
  return state.items.find(item => item.id === taskId && item.kind === "task");
}

function invalidSelection() {
  return new DemoError("La selección no corresponde a una vista previa de la demo. Vuelve a buscar.");
}

export async function preview(state: DemoState, tx: DemoTransaction, request: PlanRequest, now: Date): Promise<PlanProposal> {
  if ("lateFrom" in request && request.lateFrom != null && !await tx.get("previews", periodKey(request.timeZone, {
    taskId: request.taskId ?? null, reservationId: request.reservationId ?? null, until: request.lateFrom,
  }))) throw invalidSelection();
  const proposal = "taskIds" in request
    ? replanPlanning(project(state), request, now)
    : searchPlanning(project(state), request, now);
  if (proposal.rows.length || proposal.manualAlternatives.length) {
    await tx.put("previews", issuedKey(request, proposal), true);
  }
  for (const period of proposal.lateSearches ?? []) {
    await tx.put("previews", periodKey(request.timeZone, period), true);
  }
  return proposal;
}

function groupsOf(rows: ProposalRow[]) {
  const linked = new Map(rows.map(row => [row.id, new Set<string>()]));
  for (const row of rows) {
    for (const id of row.dependsOn) {
      if (!linked.has(id)) continue;
      linked.get(row.id)!.add(id);
      linked.get(id)!.add(row.id);
    }
  }
  const groupById = new Map<string, Set<string>>();
  for (const row of rows) {
    if (groupById.has(row.id)) continue;
    const component = new Set([row.id]);
    for (const id of component) {
      groupById.set(id, component);
      for (const neighbor of linked.get(id)!) component.add(neighbor);
    }
  }
  const groups = new Map<Set<string>, ProposalRow[]>();
  for (const row of rows) {
    const component = groupById.get(row.id)!;
    const group = groups.get(component) ?? [];
    group.push(row);
    groups.set(component, group);
  }
  return groups.values();
}

function latePeriodFor(request: ConfirmRequest, row: ProposalRow): LatePeriod | undefined {
  return request.proposal.lateSearches?.find(period => period.taskId === row.taskId
    && period.reservationId === row.reservationId && contains({ start: period.from, end: period.until }, row.after));
}

function deadlineFor(state: DemoState, task?: CalendarItem): string | null {
  return task ? taskDeadline(task, state.preferences.timeZone) : null;
}

function validateRow(state: DemoState, command: ConfirmRequest, row: ProposalRow, context: PlanningContext,
  capacity: number, now: Date): Status {
  const task = findTask(state, row.taskId);
  const reservation = state.reservations.find(r => r.id === row.reservationId && r.deletedAt === null);
  if (row.taskId && (!task || (task.revision ?? 1) !== row.taskRevision || (!reservation && task.status !== "open"))) {
    return "obsoleta";
  }
  if (row.reservationId && (!reservation || reservation.fixed || reservation.revision !== row.reservationRevision
    || reservation.taskId !== row.taskId || !row.before || !sameInterval(reservation, row.before)
    || length(toSpan(reservation)) !== length(toSpan(row.after)) || start(reservation) <= +now)) return "obsoleta";
  if (start(row.after) < +now) return "obsoleta";
  const deadline = deadlineFor(state, task);
  const late = command.proposal.manualAlternatives.some(option => option.id === row.id);
  const period = late ? latePeriodFor(command, row) : undefined;
  if (late && (!deadline || Date.parse(deadline) > start(row.after) || !period)) return "obsoleta";
  if ((late && !command.acceptedLateIds.includes(row.id))
    || (!late && deadline && end(row.after) > Date.parse(deadline))) return "vencida";
  if (!row.dependsOn.every(id => command.selectedIds.includes(id))) return "dependencia";
  if (!late && (start(row.after) < context.start || end(row.after) > context.end)) return "obsoleta";
  const working = period ? context.lateWindows(Date.parse(period.from)).working : context.working;
  const destination = toSpan(row.after);
  if (!working.some(slot => slot.start <= destination.start && destination.end <= slot.end)
    || (!reservation && row.minutes < command.request.minimumMinutes && row.minutes !== capacity)) return "obsoleta";
  return "aplicada";
}

function pending(state: DemoState, taskId: string | null) {
  const task = findTask(state, taskId);
  return task ? taskPendingMinutes(project(state), task) : null;
}

function validateDestinations(state: DemoState, context: PlanningContext, group: ProposalRow[]) {
  const omitted = new Set(group.map(row => row.reservationId));
  const busy = context.commitments.concat(state.reservations
    .filter(row => row.deletedAt === null && !omitted.has(row.id)).map(toSpan));
  const minutesUsed = new Map<string, number>();
  const failures = new Map<string, Status>();
  for (const row of group) {
    const destination = toSpan(row.after);
    if (busy.some(slot => overlaps(slot, destination))) {
      failures.set(row.id, "ocupada");
      continue;
    }
    if (row.taskId && !row.reservationId) {
      const used = (minutesUsed.get(row.taskId) ?? 0) + row.minutes;
      if (used > (pending(state, row.taskId) ?? Infinity)) {
        failures.set(row.id, "obsoleta");
        continue;
      }
      minutesUsed.set(row.taskId, used);
    }
    busy.push(destination);
  }
  return failures;
}

async function freshRows(state: DemoState, tx: DemoTransaction, request: PlanRequest, now: Date) {
  const today = dayKey(now, request.timeZone);
  const day = today > request.day ? today : request.day;
  const refreshed = "taskIds" in request
    ? { ...request, day, taskIds: request.taskIds.filter(id => findTask(state, id)) }
    : { ...request, day };
  let proposal: PlanProposal;
  try { proposal = await preview(state, tx, refreshed, now); }
  catch (error) {
    // Un destino tardío puede haber perdido su vencimiento o su objeto elegible.
    if (error instanceof RangeError) return [];
    throw error;
  }
  return [...proposal.rows, ...proposal.manualAlternatives];
}

export async function confirmPlan(state: DemoState, tx: DemoTransaction, command: ConfirmRequest, now: Date,
  newId: () => string): Promise<ConfirmResult> {
  const { request, proposal, selectedIds, acceptedLateIds } = command;
  if (!Array.isArray(selectedIds) || !Array.isArray(acceptedLateIds)
    || new Set(acceptedLateIds).size !== acceptedLateIds.length
    || !await tx.get("previews", issuedKey(request, proposal))) throw invalidSelection();
  const allRows = [...proposal.rows, ...proposal.manualAlternatives];
  const selected = new Set(selectedIds);
  const priority = (row: ProposalRow) => {
    const deadline = deadlineFor(state, findTask(state, row.taskId));
    return deadline ? Date.parse(deadline) : Infinity;
  };
  const rows = allRows.filter(row => selected.has(row.id)).sort((a, b) => priority(a) - priority(b)
    || start(a.before ?? a.after) - start(b.before ?? b.after)
    || compareId(a.reservationId ?? a.id, b.reservationId ?? b.id));
  const moving = rows.flatMap(row => row.reservationId ? [row.reservationId] : []);
  if (!rows.length || selectedIds.length !== selected.size || rows.length !== selected.size
    || new Set(moving).size !== moving.length || !acceptedLateIds.every(id =>
      selected.has(id) && proposal.manualAlternatives.some(row => row.id === id))) throw invalidSelection();

  const status = new Map<string, Status>();
  const ids = new Map<string, string>();
  const capacity = new Map(rows.map(row => [row.taskId, Math.min(
    "durationMinutes" in request ? request.durationMinutes : Infinity,
    Math.floor(pending(state, row.taskId) ?? Infinity),
  )]));
  const context = createPlanningContext(project(state), request, now, "taskIds" in request ? 15 : 1);
  for (const group of groupsOf(rows)) {
    const checks = new Map<string, Status>();
    for (const row of group) {
      const result = validateRow(state, command, row, context, capacity.get(row.taskId)!, now);
      if (result !== "aplicada") checks.set(row.id, result);
    }
    const failures = checks.size ? checks : validateDestinations(state, context, group);
    for (const row of group) {
      if (failures.size) { status.set(row.id, failures.get(row.id) ?? "dependencia"); continue; }
      const reservation = state.reservations.find(r => r.id === row.reservationId);
      if (reservation) {
        Object.assign(reservation, row.after, { timeZone: request.timeZone, revision: reservation.revision + 1 });
        ids.set(row.id, reservation.id);
      } else {
        const id = newId();
        state.reservations.push({
          ...row.after, id, taskId: row.taskId, title: row.title, categoryId: row.categoryId,
          timeZone: request.timeZone, fixed: false, revision: 1, deletedAt: null,
        });
        ids.set(row.id, id);
      }
      status.set(row.id, "aplicada");
    }
  }

  const result: ConfirmRow[] = [];
  const alternatives = rows.some(row => status.get(row.id) !== "aplicada") ? await freshRows(state, tx, request, now) : [];
  for (const row of rows) {
    const value = status.get(row.id)!;
    const effective = state.reservations.find(r => r.id === row.reservationId && r.deletedAt === null);
    const applied = value === "aplicada";
    const before = applied ? row.before : effective ? { start: effective.start, end: effective.end } : null;
    result.push({
      id: row.id, status: value, reservationId: ids.get(row.id) ?? row.reservationId, before,
      after: applied ? row.after : before, remainingMinutes: pending(state, row.taskId),
      alternatives: applied ? [] : alternatives.filter(option => option.taskId === row.taskId
        && option.reservationId === row.reservationId),
    });
  }
  return { rows: result };
}
