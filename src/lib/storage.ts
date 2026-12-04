import { DEFAULT_ZONE, addDays, dayKey, isCalendarItem, wallTimeInstant } from "./calendar-model.ts";
import type { CalendarItem, Certainty } from "./calendar-model.ts";

export const STORAGE_KEY = "timetuck.v1";
type Store = Pick<Storage, "getItem" | "setItem">;
type RepositoryResult = CalendarItem[] | Promise<CalendarItem[]>;
export interface CalendarRepository {
  load(): RepositoryResult;
  update(change: (items: CalendarItem[]) => CalendarItem[]): RepositoryResult;
  replace(items: CalendarItem[]): RepositoryResult;
}

export function demoAgenda(today: string, zone = DEFAULT_ZONE): CalendarItem[] {
  // categoryId usa el slug del catálogo base. Con sesión, el cliente lo traduce a la categoría del usuario.
  function meeting(id: string, title: string, day: string, from: string, to: string, certainty: Certainty, categoryId = "profesional"): CalendarItem {
    return { id, title, kind: "event", status: "open", certainty, categoryId, schedule: {
      precision: "range", start: wallTimeInstant(day, from, zone), end: wallTimeInstant(day, to, zone),
      timeZone: zone, endExclusive: true,
    } };
  }
  function task(id: string, title: string, day: string, certainty: Certainty, categoryId = "profesional"): CalendarItem {
    return { id, title, kind: "task", status: "open", certainty, categoryId, deadline: day };
  }
  return [
    meeting("focus", "Sesión de trabajo profundo", today, "09:00", "10:30", "confirmed"),
    meeting("review", "Revisión de diseño", today, "11:00", "11:45", "confirmed"),
    meeting("planning", "Planificación del proyecto", today, "15:30", "16:15", "forecast"),
    { id: "sprint", title: "Sprint de producto", kind: "event", status: "open", certainty: "confirmed", categoryId: "profesional",
      schedule: { precision: "range", start: today, end: addDays(today, 3), timeZone: zone, endExclusive: true } },
    task("brief", "Preparar el brief creativo", today, "confirmed"),
    task("notes", "Organizar las notas de investigación", today, "unknown", "personal"),
    meeting("sync", "Encuentro de equipo", addDays(today, 1), "10:00", "10:30", "confirmed", "tiempo_libre"),
    task("prototype", "Compartir el prototipo", addDays(today, 2), "forecast"),
    meeting("retro", "Retrospectiva semanal", addDays(today, 3), "12:00", "12:45", "forecast"),
  ];
}

export function assertCalendarItems(items: unknown): asserts items is CalendarItem[] {
  if (!Array.isArray(items) || !items.every(isCalendarItem) || new Set(items.map(i => i.id)).size !== items.length) {
    throw new Error("La agenda contiene elementos no válidos.");
  }
}
export function decodeLegacyAgenda(raw: string): CalendarItem[] {
  try {
    const data = JSON.parse(raw);
    if (data.version !== 1) throw new Error();
    assertCalendarItems(data.items);
    return data.items;
  } catch {
    throw new Error("No se pudo leer la agenda guardada. El original sigue intacto. Puedes cargar la demo o vaciar la agenda para guardar una copia y continuar.");
  }
}

/** Compatibilidad con los consumidores de v1. La demo usa getDemoRepository de lib/demo. */
export class BrowserCalendarRepository implements CalendarRepository {
  private store: Store;
  private clock: () => Date;
  constructor(store: Store, clock = () => new Date()) {
    this.store = store;
    this.clock = clock;
  }
  private read() {
    try { return this.store.getItem(STORAGE_KEY); }
    catch { throw new Error("El navegador ha bloqueado la lectura del almacenamiento local."); }
  }
  private write(items: CalendarItem[]) {
    assertCalendarItems(items);
    try { this.store.setItem(STORAGE_KEY, JSON.stringify({ version: 1, items })); }
    catch { throw new Error("No se ha podido guardar el cambio. Comprueba el espacio y los permisos del navegador."); }
    return items;
  }
  load() {
    const raw = this.read();
    return raw === null ? this.write(demoAgenda(dayKey(this.clock()))) : decodeLegacyAgenda(raw);
  }
  update(change: (items: CalendarItem[]) => CalendarItem[]) {
    return this.write(change(this.load()));
  }
  replace(items: CalendarItem[]) {
    assertCalendarItems(items);
    const raw = this.read();
    if (raw !== null) {
      try { decodeLegacyAgenda(raw); }
      catch {
        const key = STORAGE_KEY + ".recovery." + crypto.randomUUID();
        try {
          this.store.setItem(key, raw);
          if (this.store.getItem(key) !== raw) throw new Error();
        } catch { throw new Error("No se pudo guardar la copia de recuperación. La agenda original sigue intacta."); }
      }
    }
    return this.write(items);
  }
}
