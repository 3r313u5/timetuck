import { dayKey, validDay } from "../calendar-model.ts";
import type { CalendarItem } from "../calendar-model.ts";
import type { Interval, PlanningSnapshot, Reservation } from "../planning-model.ts";
import { taskPendingMinutes } from "./availability.ts";
import { overlaps, toSpan } from "./intervals.ts";
import { byId, reorganizationCalendar, reorganizeOptions, requireState } from "./reorganize-context.ts";
import { canonical } from "./reorganize-input.ts";
import { changedPlan, ReorganizationError } from "./reorganize-model.ts";
import type { ReorganizeCommand, ReorganizationReceipt, ReservationChange, Revision, TaskBalance } from "./reorganize-model.ts";
import { reorganizeToday, sameDestination } from "./reorganize.ts";

const same = (left: unknown, right: unknown) => canonical(left) === canonical(right);
const byChange = (a: ReservationChange, b: ReservationChange) => byId(a.after, b.after);
const taskGuard = ({ id, revision, title, estimateMinutes, categoryId, schedule, deadline, deadlineZone }: CalendarItem) =>
  ({ id, revision, title, estimateMinutes, categoryId: categoryId ?? null, schedule: schedule ?? null,
    deadline: deadline ?? null, deadlineZone: deadlineZone ?? null });

function related(snapshot: PlanningSnapshot, changes: ReservationChange[], balances: TaskBalance[]) {
  const taskIds = new Set(balances.map(balance => balance.task.id));
  const affected = new Set(changes.map(change => change.after.id));
  const otherReservations = snapshot.reservations.filter(row => !row.deletedAt && !!row.taskId && taskIds.has(row.taskId)
    && !affected.has(row.id)).sort(byId).map((row): Revision => [row.id, row.revision]);
  const measurements = requireState(snapshot).measurements.filter(row =>
    (row.taskId && taskIds.has(row.taskId)) || (row.reservationId && affected.has(row.reservationId))).sort(byId);
  return { otherReservations, measurements };
}

function apply(snapshot: PlanningSnapshot, command: Extract<ReorganizeCommand, { action: "apply" }>, now: Date, newId: () => string) {
  const { request, commandId, action } = command;
  const proposal = reorganizeToday(snapshot, request, now);
  if (!same(proposal, command.proposal)) changedPlan();
  if (proposal.problem) throw new ReorganizationError(proposal.problem, 400);
  if (proposal.needsPermission.length) throw new ReorganizationError("Autoriza dejar la reserva sin hora o protégela.", 400);
  if (!proposal.changed) throw new ReorganizationError("La propuesta no contiene cambios.", 400);

  const state = requireState(snapshot);
  const items = new Map(snapshot.items.map(item => [item.id, item]));
  const reservations = new Map(snapshot.reservations.map(row => [row.id, row]));
  const unstarted = new Set(request.tasks.flatMap(choice => choice.origins.filter(origin => origin.unstarted)
    .map(origin => origin.reservationId)));
  const changes: ReservationChange[] = [];
  const balances: TaskBalance[] = [];
  const at = now.toISOString();
  const { day, timeZone } = request;
  function create(interval: Interval, taskId: string | null, title: string, categoryId: string | null) {
    const after: Reservation = { ...interval, id: newId(), taskId, title, categoryId, timeZone,
      fixed: taskId === null, revision: 1, deletedAt: null };
    if (reservations.has(after.id)) changedPlan();
    reservations.set(after.id, after);
    changes.push({ before: null, after, unstarted: false });
  }
  for (const plan of proposal.tasks) {
    const task = items.get(plan.taskId)!;
    const count = changes.length;
    for (const origin of plan.origins) {
      const row = origin.reservationId ? reservations.get(origin.reservationId) : null;
      const [first, ...others] = origin.destinations;
      if (row && (!first || !sameDestination(row, first))) {
        const after = { ...row, ...(first ? { ...first, timeZone } : { deletedAt: at }), revision: row.revision + 1 };
        changes.push({ before: row, after, unstarted: unstarted.has(row.id) });
      }
      for (const destination of row ? others : origin.destinations) {
        create(destination, task.id, row ? row.title : task.title, row ? row.categoryId : task.categoryId ?? null);
      }
    }
    if (count !== changes.length) balances.push({ task: taskGuard(task), before: plan.pending, after: plan.remaining });
  }
  if (!balances.length) changedPlan();
  if (proposal.pause) create(proposal.pause, null, "Pausa", null);
  const eventEnds = request.eventEnds.map(event => ({ ...event, revision: items.get(event.itemId)!.revision ?? 0 }));
  return {
    commandId, action, day, timeZone, at, sequence: (state.last?.sequence ?? 0) + 1, changes: changes.sort(byChange),
    balances, eventEnds, ...related(snapshot, changes, balances),
  };
}

// También se ejecuta después de las escrituras y antes de publicar el recibo.
export function checkReorganizationTime(receipt: ReorganizationReceipt, now: Date, original: PlanningSnapshot, command: ReorganizeCommand) {
  if (command.action === "apply") {
    const { request } = command;
    if (dayKey(now, receipt.timeZone) !== receipt.day || (request.startMode === "time" && Date.parse(request.start) <= +now)) changedPlan();
    // Un bloque de una tarea elegida puede empezar durante la transacción,
    // incluso si se mantuvo en su sitio y no figura en el cambio mínimo.
    const checkedAt = Date.parse(receipt.at);
    const started = (start: string) => {
      const time = Date.parse(start);
      return checkedAt < time && time <= +now;
    };
    const selected = new Set(request.tasks.map(task => task.taskId));
    if (original.reservations.some(row => !row.deletedAt && row.taskId && selected.has(row.taskId) && started(row.start))
      || original.items.some(item => selected.has(item.id) && item.schedule?.end && !validDay(item.schedule.start)
        && started(item.schedule.start))) changedPlan();
  }
  for (const { before, after, unstarted } of receipt.changes) {
    if ((before && !before.deletedAt && Date.parse(before.start) <= +now && !(receipt.action === "apply" && unstarted))
      || (!after.deletedAt && Date.parse(after.start) <= +now && !(receipt.action === "undo" && unstarted))) {
      throw new ReorganizationError(receipt.action === "apply"
        ? "Ya empezó un bloque. Actualiza la propuesta y revisa la hora."
        : "Ya empezó un bloque del plan o de la agenda anterior. Se conserva la reorganización.");
    }
  }
}

export function verifyReorganization(snapshot: PlanningSnapshot, receipt: ReorganizationReceipt, deleted: Reservation[]) {
  const rows = new Map([...snapshot.reservations, ...deleted].map(row => [row.id, row]));
  for (const { after } of receipt.changes) {
    if (!same(rows.get(after.id), after)) {
      throw new ReorganizationError("Ha cambiado una reserva de la reorganización. Se conservan los cambios posteriores.");
    }
  }
  for (const balance of receipt.balances) {
    const task = snapshot.items.find(item => item.id === balance.task.id);
    if (!task || task.kind !== "task" || task.status !== "open" || !same(taskGuard(task), balance.task)
      || taskPendingMinutes(snapshot, task) !== balance.after) {
      throw new ReorganizationError("Una tarea o su saldo han cambiado. Revisa la agenda antes de continuar.");
    }
  }
}

function undo(snapshot: PlanningSnapshot, command: Extract<ReorganizeCommand, { action: "undo" }>, now: Date): ReorganizationReceipt {
  const state = requireState(snapshot);
  const last = state.last;
  if (!last || last.action !== "apply" || last.commandId !== command.operationId) {
    throw new ReorganizationError("Solo se puede deshacer la última reorganización vigente. Actualiza la agenda.");
  }
  if (last.timeZone !== snapshot.preferences.timeZone) throw new ReorganizationError("Ha cambiado la zona de planificación.");
  verifyReorganization(snapshot, last, state.deleted);
  const { measurements, otherReservations } = related(snapshot, last.changes, last.balances);
  if (!same(measurements, last.measurements)) throw new ReorganizationError("Hay mediciones nuevas o modificadas en este plan.");
  if (!same(otherReservations, last.otherReservations)) throw new ReorganizationError("Han cambiado otras reservas de estas tareas.");
  const tasks = reorganizeOptions(snapshot, now).tasks;
  for (const { task } of last.balances) {
    const option = tasks.find(candidate => candidate.task.id === task.id);
    if (!option || option.reason) throw new ReorganizationError("No se puede restaurar «" + task.title + "». " + (option?.reason ?? "Tarea ausente") + ".");
  }
  const touched = new Set(last.changes.map(change => change.after.id));
  if (snapshot.publications.some(link => touched.has(link.reservationId))) {
    throw new ReorganizationError("Una reserva se ha vinculado a Google. Se conserva el plan actual.");
  }
  if (last.eventEnds.some(end => snapshot.items.find(item => item.id === end.itemId)?.revision !== end.revision)) changedPlan();
  const at = now.toISOString();
  const changes = last.changes.map(({ before, after, unstarted }) => ({
    before: after,
    after: { ...(before ?? { ...after, deletedAt: at }), revision: after.revision + 1 },
    unstarted,
  }));
  const result: ReorganizationReceipt = {
    commandId: command.commandId, action: "undo", sequence: last.sequence + 1, day: last.day, timeZone: last.timeZone,
    at, changes, balances: last.balances.map(({ task, before, after }) => ({ task, before: after, after: before })),
    measurements: [], otherReservations: [], eventEnds: [],
  };
  checkReorganizationTime(result, now, snapshot, command);
  const calendar = reorganizationCalendar(snapshot, last.day, last.eventEnds);
  const occupied = calendar.commitments.concat(calendar.reservations.filter(row => !touched.has(row.id)).map(toSpan));
  // Comprobar el plan actual y la inversa por separado permite intercambiar dos
  // reservas sin considerar ocupado su destino por lo que vamos a retirar.
  for (const side of ["before", "after"] as const) {
    const busy = occupied.slice();
    for (const change of changes) {
      const row = change[side];
      if (row.deletedAt) continue;
      const block = toSpan(row);
      const task = tasks.find(candidate => candidate.task.id === row.taskId);
      if ((task && block.end > calendar.taskLimit(task.task))
        || !calendar.days.some(day => day.working.some(span => span.start <= block.start && block.end <= span.end))) {
        throw new ReorganizationError("Revisa las franjas, los plazos y la cobertura antes de deshacer.");
      }
      if (busy.some(span => overlaps(span, block))) {
        throw new ReorganizationError("Hay un choque de horario. Revisa las citas y reservas antes de deshacer.");
      }
      busy.push(block);
    }
  }
  return result;
}

export function prepareReorganization(snapshot: PlanningSnapshot, command: ReorganizeCommand, now: Date,
  newId: () => string): ReorganizationReceipt {
  if (command.action === "undo") return undo(snapshot, command, now);
  const receipt = apply(snapshot, command, now, newId);
  checkReorganizationTime(receipt, now, snapshot, command);
  return receipt;
}
