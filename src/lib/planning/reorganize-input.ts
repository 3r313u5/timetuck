import { validDay, validZone } from "../calendar-model.ts";
import { ReorganizationError } from "./reorganize-model.ts";
import type { ReorganizeCommand, ReorganizeRequest } from "./reorganize-model.ts";

const invalid = (message = "Revisa las opciones de la reorganización.") => {
  throw new ReorganizationError(message, 400);
};
const id = (value: unknown) => typeof value === "string" && value.trim() !== "" && value.length <= 200 && !value.includes("\0");
const number = (value: unknown, min: number) => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= 1_560;
const instant = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value && Date.parse(value) % 60_000 === 0;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const shape = (value: unknown, fields: string[]) => record(value) && Object.keys(value).length === fields.length
  && fields.every(field => Object.hasOwn(value, field));

export function validateRequest(request: ReorganizeRequest) {
  if (!shape(request, ["day", "timeZone", "start", "startMode", "energy", "priorityId", "stepMinutes",
    "minimumMinutes", "todayLimit", "breakMinutes", "tasks", "eventEnds"])
    || !validDay(request.day) || !validZone(request.timeZone) || !instant(request.start)
    || !["now", "time"].includes(request.startMode) || !["low", "medium", "high"].includes(request.energy)
    || !(request.priorityId === null || id(request.priorityId))
    || !number(request.stepMinutes, 1) || !number(request.minimumMinutes, 1)
    || !(request.todayLimit === null || number(request.todayLimit, 0)) || !number(request.breakMinutes, 0)
    || (request.energy !== "low" && request.breakMinutes !== 0)
    || !Array.isArray(request.tasks) || !Array.isArray(request.eventEnds)) invalid();
  const taskIds = new Set<string>();
  const reservationIds = new Set<string>();
  for (const task of request.tasks) {
    if (!shape(task, ["taskId", "includePending", "split", "startToday", "origins"]) || !id(task.taskId)
      || taskIds.has(task.taskId) || typeof task.includePending !== "boolean" || typeof task.split !== "boolean"
      || typeof task.startToday !== "boolean" || !Array.isArray(task.origins)
      || (!task.includePending && !task.origins.length)) invalid();
    taskIds.add(task.taskId);
    for (const origin of task.origins) {
      if (!shape(origin, ["reservationId", "unstarted", "allowUnscheduled"]) || !id(origin.reservationId)
        || reservationIds.has(origin.reservationId) || typeof origin.unstarted !== "boolean"
        || typeof origin.allowUnscheduled !== "boolean") invalid();
      reservationIds.add(origin.reservationId);
    }
  }
  if (request.priorityId !== null && !taskIds.has(request.priorityId)) invalid("Elige como prioridad una tarea incluida.");
  const itemIds = new Set<string>();
  for (const event of request.eventEnds) {
    if (!shape(event, ["itemId", "end"]) || !id(event.itemId) || itemIds.has(event.itemId) || !instant(event.end)) invalid();
    itemIds.add(event.itemId);
  }
}

// La propuesta de entrada es opaca. Nunca se persiste ni se leen sus destinos.
// Se acota antes de calcular la firma y se contrasta íntegra con la reconstruida.
function checkDepth(value: unknown, depth: number) {
  if (!value || typeof value !== "object") return;
  if (depth > 12) invalid();
  for (const child of Object.values(value)) checkDepth(child, depth + 1);
}

export function parseReorganizeCommand(value: unknown): ReorganizeCommand {
  if (!record(value) || !id(value.commandId)) return invalid();
  if (value.action === "apply") {
    if (!shape(value, ["commandId", "action", "request", "proposal"]) || !record(value.proposal)
      || !Array.isArray(value.proposal.tasks) || !record(value.proposal.basis)) return invalid();
    validateRequest(value.request as ReorganizeRequest);
    checkDepth(value.proposal, 0);
  } else if (value.action !== "undo" || !shape(value, ["commandId", "action", "operationId"]) || !id(value.operationId)) {
    return invalid();
  }
  if (new TextEncoder().encode(JSON.stringify(value)).length > 512 * 1024) {
    throw new ReorganizationError("La propuesta es demasiado grande. Incluye menos tareas.", 413);
  }
  return value as ReorganizeCommand;
}

export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) => record(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
    : item);
}
