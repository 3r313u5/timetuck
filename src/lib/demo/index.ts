import { dayKey, validDay, validZone } from "../calendar-model.ts";
import type { CalendarItem } from "../calendar-model.ts";
import { DEFAULT_CATEGORIES } from "../categories.ts";
import { planningAvailability, taskDeadline } from "../planning/index.ts";
import { checkReorganizationTime, prepareReorganization, verifyReorganization } from "../planning/reorganize-command.ts";
import { localIdentity, measurementGuards } from "../planning/reorganize-context.ts";
import { parseReorganizeCommand } from "../planning/reorganize-input.ts";
import { changedPlan, ReorganizationError } from "../planning/reorganize-model.ts";
import type { ReorganizeCommand, ReorganizationReceipt } from "../planning/reorganize-model.ts";
import type {
  ConfirmRequest, ConfirmResult, Measurement, PlanningPreferences, PlanningSnapshot, ReplanRequest, Reservation, SearchRequest,
  TrackingCommand,
} from "../planning-model.ts";
import { assertCalendarItems } from "../storage.ts";
import type { CalendarRepository } from "../storage.ts";
import { applyTrackingCommand, parseTrackingCommand, suggestDuration, TrackingError, weeklyReport, withReviewStatus } from "../tracking/index.ts";
import { canonical, DEMO_DATABASE_NAME, DemoDatabase, DemoError } from "./database.ts";
import type { DemoState, DemoTransaction } from "./database.ts";
import { confirmPlan, preview, project } from "./plans.ts";

export { DemoError } from "./database.ts";

type ReservationEdit = Pick<Reservation, "revision"> & Partial<Pick<Reservation, "start" | "end" | "timeZone" |
  "fixed" | "title" | "categoryId">> & { commandId?: string; acceptLate?: boolean };
type Receipt<T> = { signature: string; value: T };
type Options = {
  indexedDB?: IDBFactory;
  name?: string;
  readLegacy?: (key: string) => string | null;
  clock?: () => Date;
};

const categories = new Set(DEFAULT_CATEGORIES.map(category => category.id));
const hasCategory = (id: string | null) => id === null || categories.has(id);
const newId = () => crypto.randomUUID();
const REORGANIZE_KIND = "planning-reorganize";
const validInstant = (value: string) => /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value)
  && validDay(value.slice(0, 10)) && Number.isFinite(Date.parse(value));

function missing() { return new DemoError("El elemento no existe.", 404, "not_found"); }

async function completeSnapshot(state: DemoState, tx: DemoTransaction): Promise<PlanningSnapshot> {
  const snapshot = project(state);
  const lastId = state.lastReorganizationId;
  const last = lastId ? (await tx.get<Receipt<ReorganizationReceipt>>("receipts", [REORGANIZE_KIND, lastId]))?.value : null;
  if (lastId && last?.commandId !== lastId) return snapshot;
  const deletedIds = new Set(last?.action === "apply"
    ? last.changes.filter(change => change.after.deletedAt).map(change => change.after.id) : []);
  snapshot.reorganization = {
    localItemIds: state.items.filter(item => item.kind === "task" && localIdentity(item)).map(item => item.id).sort(),
    measurements: measurementGuards(state.measurements), last: last ?? null,
    deleted: state.reservations.filter(row => row.deletedAt && deletedIds.has(row.id)),
  };
  return snapshot;
}

function replaceItems(state: DemoState, items: CalendarItem[]) {
  assertCalendarItems(items);
  const former = new Map(state.items.map(item => [item.id, item]));
  const taskIds = new Set<string>();
  state.items = items.map(item => {
    const previous = former.get(item.id);
    if (item.kind === "task") taskIds.add(item.id);
    const next = {
      ...item, ...(item.kind === "task" && item.deadline && !item.deadlineZone
        && { deadlineZone: previous?.deadlineZone ?? state.preferences.timeZone }),
    };
    if (previous && canonical({ ...next, revision: previous.revision }) === canonical(previous)) return previous;
    return { ...next, revision: state.nextItemRevision++ };
  });
  for (const reservation of state.reservations) {
    if (reservation.taskId && !taskIds.has(reservation.taskId)) {
      reservation.taskId = null;
      reservation.revision++;
    }
  }
  for (const measurement of state.measurements) {
    if (measurement.taskId && !taskIds.has(measurement.taskId)) {
      measurement.taskId = null;
      measurement.revision++;
    }
  }
  return state.items;
}

function resolveTrackingTarget(state: DemoState, command: TrackingCommand): TrackingCommand {
  if ("measurementId" in command) return command;
  const missingTarget = () => new TrackingError("El objetivo de la medición no existe.", 404, "not_found");
  if (!hasCategory(command.categoryId)) throw missingTarget();
  if (command.reservationId) {
    const reservation = state.reservations.find(row => row.id === command.reservationId && row.deletedAt === null);
    if (!reservation || (command.taskId && command.taskId !== reservation.taskId)) throw missingTarget();
    return { ...command, taskId: reservation.taskId, title: reservation.title, categoryId: reservation.categoryId };
  }
  if (command.taskId) {
    const task = state.items.find(item => item.id === command.taskId && item.kind === "task");
    if (!task) throw missingTarget();
    return { ...command, title: task.title, categoryId: task.categoryId ?? null };
  }
  return command;
}

export class DemoRepository implements CalendarRepository {
  private readonly db: DemoDatabase;
  private readonly clock: () => Date;
  private readonly channelName: string;
  private readonly listeners = new EventTarget();

  constructor(options: Options = {}) {
    this.clock = options.clock ?? (() => new Date());
    const name = options.name ?? DEMO_DATABASE_NAME;
    this.channelName = name + ".commit";
    try {
      this.db = new DemoDatabase(options.indexedDB ?? globalThis.indexedDB, name,
        options.readLegacy ?? (key => window.localStorage.getItem(key)), this.clock);
    } catch (error) {
      throw new DemoError("El navegador ha bloqueado el almacenamiento de la demo.", 503, "storage_unavailable", error);
    }
  }

  private announce() {
    // La notificación es posterior al commit. Volver a primer plano también permite refrescar.
    try {
      const channel = new BroadcastChannel(this.channelName);
      try { channel.postMessage("commit"); }
      finally { channel.close(); }
    } catch { /* IndexedDB sigue siendo la autoridad si el canal no está disponible. */ }
    this.listeners.dispatchEvent(new Event("commit"));
  }

  subscribe(listener: () => void): () => void {
    this.listeners.addEventListener("commit", listener);
    let channel: BroadcastChannel | undefined;
    try {
      channel = new BroadcastChannel(this.channelName);
      channel.onmessage = event => { if (event.data === "commit") listener(); };
    } catch { /* Se relee al volver a primer plano. */ }
    const visible = () => { if (document.visibilityState === "visible") listener(); };
    const restored = (event: PageTransitionEvent) => { if (event.persisted) listener(); };
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("pageshow", restored);
    return () => {
      this.listeners.removeEventListener("commit", listener);
      channel?.close();
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("pageshow", restored);
    };
  }

  close() { this.db.close(); }

  private async write<T>(work: (state: DemoState, tx: DemoTransaction) => T, replacement?: CalendarItem[]): Promise<T> {
    const { value } = await this.db.write(async (state, tx) => ({ value: work(state, tx), changed: true }), replacement);
    this.announce();
    return value;
  }

  private async command<T, Input extends { commandId: string }>(
    kind: string, input: Input, work: (state: DemoState, tx: DemoTransaction) => Promise<T>,
  ) {
    if (typeof input.commandId !== "string" || !input.commandId.trim() || input.commandId.length > 200
      || input.commandId.includes("\0")) throw new DemoError("Identificador de comando no válido.");
    const key = [kind, input.commandId];
    const signature = canonical(input);
    const { value, changed } = await this.db.write(async (state, tx) => {
      const receipt = await tx.get<Receipt<T>>("receipts", key);
      if (receipt) {
        if (receipt.signature !== signature) {
          throw new DemoError("El comando ya tiene otro contenido.", 409, "command_conflict");
        }
        return { value: receipt.value, changed: false };
      }
      const value = await work(state, tx);
      await tx.put("receipts", key, { signature, value });
      return { value, changed: true };
    });
    if (changed) this.announce();
    return value;
  }

  load() { return this.db.read(state => state.items); }
  update(change: (items: CalendarItem[]) => CalendarItem[]) {
    return this.write(state => replaceItems(state, change(structuredClone(state.items))));
  }
  async replace(items: CalendarItem[]) {
    assertCalendarItems(items);
    const replacement = structuredClone(items);
    return this.write(state => replaceItems(state, replacement), replacement);
  }
  snapshot() { return this.db.read(completeSnapshot); }

  async reorganize(command: ReorganizeCommand): Promise<ReorganizationReceipt> {
    try {
      const input = parseReorganizeCommand(structuredClone(command));
      return await this.command(REORGANIZE_KIND, input, async (state, tx) => {
        const snapshot = await completeSnapshot(state, tx);
        const receipt = prepareReorganization(snapshot, input, this.clock(), newId);
        const rows = new Map(state.reservations.map(row => [row.id, row]));
        for (const { before, after } of receipt.changes) {
          if (rows.has(after.id) !== !!before) changedPlan();
          rows.set(after.id, after);
        }
        state.reservations = [...rows.values()];
        state.lastReorganizationId = receipt.commandId;
        tx.verifyState = async stored => {
          const effective = await completeSnapshot(stored, tx);
          if (canonical(effective.reorganization?.last) !== canonical(receipt)) changedPlan();
          verifyReorganization(effective, receipt, stored.reservations.filter(row => !!row.deletedAt));
          checkReorganizationTime(receipt, this.clock(), snapshot, input);
        };
        return receipt;
      });
    } catch (error) {
      if (error instanceof ReorganizationError) {
        throw new DemoError(error.message, error.status, error.status === 409 ? "reorganization_changed" : "invalid_planning");
      }
      throw error;
    }
  }

  async setPreferences(preferences: PlanningPreferences) {
    const next = structuredClone(preferences);
    return this.write(state => {
      if (!validZone(next.timeZone) || !Array.isArray(next.windows)) throw new DemoError("Revisa la zona y las franjas.");
      const now = this.clock();
      planningAvailability(project(state), { day: dayKey(now, next.timeZone), ...next }, now);
      state.preferences = next;
      return next;
    });
  }

  private async plan(request: SearchRequest | ReplanRequest) {
    const input = structuredClone(request);
    const { value } = await this.db.write(async (state, tx) => {
      if ("durationMinutes" in input && !input.taskId && !input.reservationId) {
        if (!hasCategory(input.categoryId ?? null)) throw missing();
        if (input.title !== undefined && (typeof input.title !== "string" || input.title.length > 512 || input.title.includes("\0"))) {
          throw new DemoError("Revisa el título de la reserva.");
        }
      }
      const taskIds = "taskIds" in input ? input.taskIds : input.taskId ? [input.taskId] : [];
      if (taskIds.some(id => !state.items.some(item => item.id === id && item.kind === "task"))
        || ("reservationId" in input && input.reservationId
          && !state.reservations.some(block => block.id === input.reservationId && block.deletedAt === null))) throw missing();
      return { value: await preview(state, tx, input, this.clock()), changed: false };
    });
    return value;
  }
  search(request: SearchRequest) { return this.plan(request); }
  replan(request: ReplanRequest) { return this.plan(request); }
  async confirm(request: ConfirmRequest): Promise<ConfirmResult> {
    const input = structuredClone(request);
    return this.command("confirm", input, (state, tx) => confirmPlan(state, tx, input, this.clock(), newId));
  }

  private reservation(state: DemoState, id: string, revision: number) {
    const row = state.reservations.find(reservation => reservation.id === id && reservation.deletedAt === null);
    if (!row) throw missing();
    if (row.revision !== revision) throw new DemoError("La reserva cambió. Vuelve a cargarla.", 409, "stale_reservation");
    return row;
  }

  async updateReservation(id: string, edit: ReservationEdit) {
    const { revision, start, end, timeZone, fixed, title, categoryId, acceptLate, commandId } = edit;
    const apply = (state: DemoState) => {
      const current = this.reservation(state, id, revision);
      const next = { ...current };
      if (start !== undefined) next.start = start;
      if (end !== undefined) next.end = end;
      if (timeZone !== undefined) next.timeZone = timeZone;
      if (fixed !== undefined) next.fixed = fixed;
      if (title !== undefined) next.title = title.trim();
      if (categoryId !== undefined) {
        if (!hasCategory(categoryId)) throw missing();
        next.categoryId = categoryId;
      }
      if (!validInstant(next.start) || !validInstant(next.end)
        || Date.parse(next.end) <= Date.parse(next.start) || !validZone(next.timeZone) || !next.title
        || next.title.length > 512 || typeof next.fixed !== "boolean") {
        throw new DemoError("Revisa el horario, la zona y el título de la reserva.");
      }
      next.start = new Date(next.start).toISOString();
      next.end = new Date(next.end).toISOString();
      if (next.start !== current.start || next.end !== current.end) {
        const now = this.clock();
        const from = Date.parse(next.start);
        const until = Date.parse(next.end);
        if (Date.parse(current.start) <= +now || from < +now) {
          throw new DemoError("La reserva ya ha comenzado.", 409, "stale_reservation");
        }
        if (until - from !== Date.parse(current.end) - Date.parse(current.start)) {
          throw new DemoError("El movimiento debe conservar la duración de la reserva.");
        }
        const day = dayKey(next.start, next.timeZone);
        const endDay = dayKey(until - 1, next.timeZone);
        const days = (Date.parse(endDay) - Date.parse(day)) / 86_400_000 + 1;
        if (days > 15) throw new DemoError("El destino excede el horizonte de planificación.");
        const task = state.items.find(item => item.id === current.taskId && item.kind === "task");
        const deadline = task && taskDeadline(task, state.preferences.timeZone);
        if (deadline && until > Date.parse(deadline) && !acceptLate) {
          throw new DemoError("El destino supera el vencimiento de la tarea.", 409, "deadline");
        }
        const { slots } = planningAvailability(project(state), { day, timeZone: next.timeZone }, now,
          { days, omitReservationIds: [id] });
        if (!slots.some(slot => Date.parse(slot.start) <= from && until <= Date.parse(slot.end))) {
          throw new DemoError("El destino está ocupado o fuera de las franjas.", 409, "occupied");
        }
      }
      if (canonical(next) === canonical(current)) return current;
      return Object.assign(current, next, { revision: current.revision + 1 });
    };
    return commandId === undefined ? this.write(apply)
      : this.command("reservation-edit", { ...edit, id, commandId }, async state => apply(state));
  }

  deleteReservation(id: string, revision: number, commandId?: string) {
    const apply = (state: DemoState) => {
      const row = this.reservation(state, id, revision);
      row.deletedAt = this.clock().toISOString();
      row.revision++;
      for (const measurement of state.measurements) {
        if (measurement.reservationId !== id) continue;
        measurement.reservationId = null;
        measurement.revision++;
      }
      return row;
    };
    return commandId === undefined ? this.write(apply)
      : this.command("reservation-delete", { id, revision, commandId }, async state => apply(state));
  }

  trackingList() {
    return this.db.read(state => {
      const now = this.clock();
      return { measurements: state.measurements.map(measurement => withReviewStatus(measurement, now)) };
    });
  }
  async trackingCommand(command: TrackingCommand): Promise<Measurement> {
    const input = structuredClone(command);
    const parsed = parseTrackingCommand(input);
    return this.command("tracking", input, async state => {
      const resolved = resolveTrackingTarget(state, parsed);
      const { measurement, changed } = applyTrackingCommand(state.measurements, resolved, { now: this.clock(), newId });
      const values = new Map(state.measurements.map(row => [row.id, row]));
      for (const row of changed) values.set(row.id, row);
      state.measurements = [...values.values()];
      return measurement;
    });
  }
  trackingReport(day?: string | null, timeZone?: string, wholeTrackedMinutes = false) {
    return this.db.read(state => {
      const now = this.clock();
      const zone = timeZone ?? state.preferences.timeZone;
      if (!validZone(zone)) throw new TrackingError("Elige una zona válida.", 400, "invalid");
      return weeklyReport({
        ...project(state), measurements: state.measurements, now, timeZone: zone,
        day: day ?? dayKey(now, zone), wholeTrackedMinutes,
      });
    });
  }
  async trackingSuggestion(title: string, categoryId: string | null) {
    if (title.length > 180 || title.includes("\0")) throw new TrackingError("Revisa el título.", 400, "invalid");
    if (!hasCategory(categoryId)) throw new TrackingError("El ámbito no existe.", 404, "not_found");
    return this.db.read(state => suggestDuration(state.measurements, title, categoryId));
  }
}

let repository: DemoRepository | undefined;
export function getDemoRepository(): DemoRepository {
  return repository ??= new DemoRepository();
}
