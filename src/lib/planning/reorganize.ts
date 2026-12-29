import { dayKey, localTime, validDay } from "../calendar-model.ts";
import type { Interval, PlanningSnapshot, Reservation } from "../planning-model.ts";
import { compareId, freeSlots, MINUTE, overlaps, toInterval, toSpan } from "./intervals.ts";
import type { Span } from "./intervals.ts";
import { byId, minutes, nextMinute, reorganizationCalendar, reorganizeOptions, requireState, wallInstant } from "./reorganize-context.ts";
import type { ReorganizeOptions } from "./reorganize-context.ts";
import { validateRequest } from "./reorganize-input.ts";
import { changedPlan, ReorganizationError } from "./reorganize-model.ts";
import type { OriginPlan, ReorganizationProposal, ReorganizeRequest, Revision, TaskChoice, TaskPlan } from "./reorganize-model.ts";

type Candidate = ReorganizeOptions["tasks"][number];
type Calendar = ReturnType<typeof reorganizationCalendar>;
type Day = Calendar["days"][number] & { slots: Span[]; capacity: number; occupied: number; assigned: number };
type Job = { choice: TaskChoice; plan: TaskPlan; origin: OriginPlan; original: number; deadline: number };

export function chooseTask(candidate: Candidate): TaskChoice {
  return {
    taskId: candidate.task.id, includePending: !!candidate.pending, split: false, startToday: true,
    origins: candidate.blocks.filter(block => !block.protection && !block.past).map(({ row }) =>
      ({ reservationId: row.id, unstarted: false, allowUnscheduled: false })),
  };
}

export function initialReorganization(options: ReorganizeOptions, now: Date): ReorganizeRequest {
  const tasks = options.tasks.filter(item => item.forToday && !item.reason).map(chooseTask)
    .filter(choice => choice.includePending || choice.origins.length);
  return {
    day: options.day, timeZone: options.timeZone, start: nextMinute(now), startMode: "now",
    energy: "medium", priorityId: null, stepMinutes: 10, minimumMinutes: 10, todayLimit: null, breakMinutes: 0,
    tasks, eventEnds: [],
  };
}

function collectJobs(options: ReorganizeOptions, request: ReorganizeRequest) {
  const released = new Map<string, Reservation>();
  const jobs: Job[] = [];
  const candidates = new Map(options.tasks.map(option => [option.task.id, option]));
  for (const choice of request.tasks) {
    const candidate = candidates.get(choice.taskId);
    if (!candidate || candidate.reason || candidate.pending === null || (choice.includePending && !candidate.pending)) changedPlan();
    const { task, pending, reserved, deadline, blocks } = candidate;
    const plan: TaskPlan = {
      taskId: task.id, title: task.title, revision: task.revision!, deadline,
      pending, released: 0, protectedMinutes: reserved, today: 0, later: 0, remaining: 0, origins: [],
    };
    const add = (amount: number, row: Reservation | null) => {
      const origin: OriginPlan = {
        reservationId: row?.id ?? null, before: row && { start: row.start, end: row.end }, minutes: amount,
        destinations: [], remaining: amount, reason: null,
      };
      const start = row?.start ?? task.schedule?.start;
      jobs.push({ choice, plan, origin, original: start && !validDay(start) ? Date.parse(start) : Infinity,
        deadline: deadline ? Date.parse(deadline) : Infinity });
    };
    for (const { reservationId, unstarted } of choice.origins) {
      const block = blocks.find(block => block.row.id === reservationId);
      if (!block || block.protection || block.past !== unstarted) changedPlan();
      const duration = minutes(toSpan(block.row));
      plan.released += duration;
      plan.protectedMinutes -= duration;
      released.set(reservationId, block.row);
      add(duration, block.row);
    }
    if (pending) add(pending, null);
    if (task.estimateMinutes !== plan.protectedMinutes + pending + plan.released) changedPlan();
  }
  const priority = (job: Job) => Number(job.choice.taskId === request.priorityId);
  jobs.sort((a, b) => a.deadline - b.deadline || priority(b) - priority(a) || a.original - b.original
    || compareId(a.choice.taskId, b.choice.taskId) || compareId(a.origin.reservationId ?? "", b.origin.reservationId ?? ""));
  return { jobs, released };
}

const sumMinutes = (spans: Span[]) => spans.reduce((total, span) => total + minutes(span), 0);
function board(calendar: Calendar, released: Map<string, Reservation>, start: number): Day[] {
  const busy = calendar.commitments.concat(calendar.reservations.filter(row => !released.has(row.id)).map(toSpan));
  return calendar.days.map(day => {
    const capacity = sumMinutes(day.working);
    const occupied = capacity - sumMinutes(freeSlots(day.working, busy, day.start, day.end));
    const slots = freeSlots(day.working, busy, Math.max(day.start, start), day.end);
    return { ...day, slots, capacity, occupied, assigned: 0 };
  });
}

// Cada colocación consume el principio de un hueco. Los tramos posteriores ven
// ya ocupados todos los destinos anteriores, incluso los de la misma tarea.
type Placement = { day: Day; slot: Span; amount: number; load: number };
function findPlacement(job: Job, days: Day[], request: ReorganizeRequest, step: boolean, split: boolean) {
  const { remaining, minutes: original } = job.origin;
  const minimum = request.minimumMinutes;
  const target = step && job.choice.split ? Math.min(request.stepMinutes, remaining) : remaining;
  let best: Placement | null = null;
  for (const day of days) {
    const allowance = day.day === request.day && request.todayLimit !== null ? request.todayLimit - day.assigned : Infinity;
    if (allowance <= 0 || day.start >= job.deadline) continue;
    for (const slot of day.slots) {
      const available = Math.min(allowance, Math.floor((Math.min(job.deadline, slot.end) - slot.start) / MINUTE));
      let amount = Math.min(target, available);
      if (amount <= 0 || (!split && amount < target) || (amount < minimum && amount !== original)) continue;
      // Evita crear una cola menor que el mínimo si se puede respetar en ambos tramos.
      if (amount < remaining && remaining - amount < minimum && remaining >= 2 * minimum) amount = remaining - minimum;
      const load = (day.occupied + day.assigned + amount) / day.capacity;
      if (!best || load < best.load || (load === best.load && slot.start < best.slot.start)) {
        best = { day, slot, amount, load };
      }
      break;
    }
  }
  return best;
}

function allocate(job: Job, days: Day[], request: ReorganizeRequest, step = false) {
  const { origin, plan, choice } = job;
  while (origin.remaining > 0) {
    const placement = findPlacement(job, days, request, step, false)
      ?? (choice.split && findPlacement(job, days, request, step, true));
    if (!placement) return false;
    const { slot, day, amount } = placement;
    const start = slot.start;
    slot.start += amount * MINUTE;
    origin.destinations.push(toInterval({ start, end: slot.start }));
    day.assigned += amount;
    origin.remaining -= amount;
    if (day.day === request.day) plan.today += amount;
    else plan.later += amount;
    if (step) return true;
  }
  return true;
}

function reason(job: Job, calendar: Calendar, request: ReorganizeRequest, today: Day) {
  if (!job.origin.reservationId && !job.choice.includePending) return "Saldo protegido por ti.";
  if (job.deadline <= calendar.end) return "No se encontró hueco suficiente antes del vencimiento. Revisa el plazo.";
  if (job.origin.remaining < request.minimumMinutes && job.origin.destinations.length) return "El resto no alcanza el mínimo elegido.";
  if (calendar.coverageLimited) return "No se encontró hueco suficiente con cobertura verificada.";
  if (!calendar.working.length) return "No hay franjas abiertas hasta el domingo.";
  if (request.todayLimit !== null && today.assigned + job.origin.remaining > request.todayLimit) {
    return "Límite de hoy y sin hueco suficiente el resto de la semana.";
  }
  if (request.energy === "low") return "Tras el arranque no se encontró hueco desde mañana hasta el domingo.";
  return job.choice.split ? "No se encontró un hueco que respete el mínimo." : "No se encontró un hueco para el bloque entero.";
}

function planBasis(snapshot: PlanningSnapshot, calendar: Calendar, tasks: TaskPlan[]): ReorganizationProposal["basis"] {
  const state = requireState(snapshot);
  const selected = new Set(tasks.map(task => task.taskId));
  const relevant = calendar.reservations.filter(row => (row.taskId && selected.has(row.taskId)) || overlaps(toSpan(row), calendar));
  const reservationIds = new Set(relevant.map(row => row.id));
  const { windows, timeZone } = snapshot.preferences;
  return {
    lastId: state.last?.commandId ?? null,
    preferences: { timeZone, windows: windows.slice().sort((a, b) => a.weekday - b.weekday
      || compareId(a.start, b.start) || compareId(a.end, b.end)) },
    sources: snapshot.sources.slice().sort(byId),
    items: calendar.revisions,
    reservations: relevant.sort(byId).map((row): Revision => [row.id, row.revision]),
    measurements: state.measurements.filter(row => (row.taskId && selected.has(row.taskId))
      || (row.reservationId && reservationIds.has(row.reservationId))).sort(byId),
    publications: snapshot.publications.filter(link => reservationIds.has(link.reservationId) || link.state === "conflict")
      .map(link => link.conflictIntervals ? { ...link, conflictIntervals: link.conflictIntervals.slice()
        .sort((a, b) => compareId(a.start, b.start) || compareId(a.end, b.end)) } : link)
      .sort((a, b) => compareId(a.reservationId, b.reservationId)),
  };
}

export function sameDestination(before: Interval, after: Interval) {
  return Date.parse(before.start) === Date.parse(after.start) && Date.parse(before.end) === Date.parse(after.end);
}

export function reorganizeToday(snapshot: PlanningSnapshot, request: ReorganizeRequest, now: Date): ReorganizationProposal {
  validateRequest(request);
  const { day, timeZone, energy, priorityId, breakMinutes } = request;
  if (timeZone !== snapshot.preferences.timeZone || dayKey(now, timeZone) !== day) changedPlan();
  const options = reorganizeOptions(snapshot, now);
  const calendar = reorganizationCalendar(snapshot, day, request.eventEnds);
  const anchor = Date.parse(request.start);
  if (anchor < calendar.start || anchor > calendar.days[0].end) changedPlan();
  if (request.startMode === "time") {
    if (wallInstant(day, localTime(request.start, timeZone), timeZone) !== request.start) changedPlan();
    if (anchor <= +now) throw new ReorganizationError("La hora elegida ya pasó. Elige Ahora o una hora posterior.");
  }
  const { jobs, released } = collectJobs(options, request);
  const days = board(calendar, released, Math.max(anchor, Date.parse(nextMinute(now))));
  const today = days[0];
  const later = days.slice(1);
  const tasks = [...new Set(jobs.map(job => job.plan))];
  const notices = new Set(calendar.notices);
  const needsPermission: string[] = [];
  const preferred = jobs.find(job => job.choice.taskId === priorityId);
  if (preferred && jobs[0].deadline < preferred.deadline) {
    notices.add("Se atiende antes a «" + jobs[0].plan.title + "» porque vence antes que tu prioridad.");
  }
  if (energy === "low" && request.stepMinutes < request.minimumMinutes
    && request.tasks.some(task => task.split && task.startToday)) {
    notices.add("El paso corto es menor que el mínimo al dividir. Ajusta uno de los dos para poder partir el trabajo de hoy.");
  }
  let changed = false;
  let latest = 0;
  for (const job of jobs) {
    const { choice, origin, plan } = job;
    plan.origins.push(origin);
    if (origin.reservationId || choice.includePending) {
      if (energy === "low") {
        if (choice.startToday && !plan.today) allocate(job, [today], request, true);
        allocate(job, later, request);
      } else if (energy === "high") {
        allocate(job, [today], request);
        allocate(job, later, request);
      } else allocate(job, days, request);
    }
    origin.destinations.sort((a, b) => compareId(a.start, b.start));
    for (const destination of origin.destinations) {
      const end = Date.parse(destination.end);
      if (end <= today.end) latest = Math.max(latest, end);
    }
    if (origin.remaining) {
      plan.remaining += origin.remaining;
      origin.reason = reason(job, calendar, request, today);
      if (job.deadline <= calendar.end) notices.add("Plazo en riesgo · " + plan.title);
    }
    if (origin.reservationId && !origin.destinations.length
      && !choice.origins.find(o => o.reservationId === origin.reservationId)?.allowUnscheduled) {
      needsPermission.push(origin.reservationId);
    }
    if (origin.before ? origin.destinations.length !== 1 || !sameDestination(origin.before, origin.destinations[0])
      : origin.destinations.length > 0) changed = true;
  }
  for (const task of tasks) {
    if (task.pending + task.released !== task.today + task.later + task.remaining) changedPlan();
  }

  let pause: Interval | null = null;
  let problem: string | null = null;
  if (breakMinutes && latest) {
    const end = latest + breakMinutes * MINUTE;
    if (today.slots.some(slot => slot.start <= latest && slot.end >= end)) pause = toInterval({ start: latest, end });
    else problem = "La pausa no cabe justo después del arranque. Acórtala, cambia la hora o quítala.";
  } else if (breakMinutes) notices.add("Sin arranque hoy, no se añade la pausa.");
  return {
    basis: planBasis(snapshot, calendar, tasks), tasks, days: days.map(day => ({ day: day.day, minutes: day.assigned })),
    pause, warnings: [...notices], needsPermission, problem, changed,
  };
}
