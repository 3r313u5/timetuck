import { DEFAULT_ZONE, dayKey } from "../calendar-model.ts";
import type { CalendarItem } from "../calendar-model.ts";
import { defaultPlanningPreferences } from "../planning-model.ts";
import type { Measurement, PlanningPreferences, Reservation } from "../planning-model.ts";
import { assertCalendarItems, decodeLegacyAgenda, demoAgenda, STORAGE_KEY } from "../storage.ts";
export { canonical } from "../planning/reorganize-input.ts";

export const DEMO_DATABASE_NAME = "timetuck.demo";
const VERSION = 1;
const AGENDA = "agenda";
const STORES = ["state", "receipts", "previews"] as const;
type StoreName = typeof STORES[number];

export interface DemoState {
  version: 1;
  items: CalendarItem[];
  reservations: Reservation[];
  preferences: PlanningPreferences;
  measurements: Measurement[];
  nextItemRevision: number;
  lastReorganizationId?: string;
}

export class DemoError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(message: string, status = 400, code = "invalid", cause?: unknown) {
    super(message, { cause });
    this.status = status;
    this.code = code;
  }
}

function storageError(cause: unknown) {
  const reason = cause instanceof DOMException ? cause.name : "";
  if (reason === "QuotaExceededError") {
    return new DemoError("No hay espacio para guardar el cambio. La última versión guardada sigue disponible.",
      507, "storage_quota", cause);
  }
  if (reason === "VersionError") {
    return new DemoError("La agenda demo se guardó con una versión más reciente. Abre esa versión de TimeTuck para recuperarla.",
      409, "storage_version", cause);
  }
  return new DemoError("No se pudo acceder al almacenamiento de la demo. Revisa los permisos y el espacio del navegador.",
    503, "storage_unavailable", cause);
}

function request<T>(operation: () => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    try {
      const req = operation();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(storageError(req.error));
    } catch (error) { reject(storageError(error)); }
  });
}

export class DemoTransaction {
  private readonly tx: IDBTransaction;
  verifyState?: (stored: DemoState) => Promise<void>;

  constructor(tx: IDBTransaction) { this.tx = tx; }

  get<T>(name: StoreName, key: IDBValidKey): Promise<T | undefined> {
    return request(() => this.tx.objectStore(name).get(key));
  }

  put(name: StoreName, key: IDBValidKey, value: unknown): Promise<IDBValidKey> {
    return request(() => this.tx.objectStore(name).put(value, key));
  }
}

function open(factory: IDBFactory, name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let req: IDBOpenDBRequest;
    try { req = factory.open(name, VERSION); }
    catch (error) { reject(storageError(error)); return; }
    let blocked = false;
    req.onupgradeneeded = () => {
      for (const store of STORES) req.result.createObjectStore(store);
    };
    req.onblocked = () => {
      blocked = true;
      reject(new DemoError("Otra pestaña está bloqueando la apertura de la agenda demo. Ciérrala y vuelve a intentarlo.",
        503, "storage_blocked"));
    };
    req.onerror = () => reject(storageError(req.error));
    req.onsuccess = () => {
      if (blocked) req.result.close();
      else resolve(req.result);
    };
  });
}

function newState(items: CalendarItem[]): DemoState {
  let nextItemRevision = 1;
  const migrated = items.map(item => {
    const revision = item.revision ?? 1;
    nextItemRevision = Math.max(nextItemRevision, revision + 1);
    return {
      ...item, revision,
      ...(item.kind === "task" && item.deadline && !item.deadlineZone ? { deadlineZone: DEFAULT_ZONE } : {}),
    };
  });
  return {
    version: VERSION, items: migrated, nextItemRevision, reservations: [], measurements: [],
    preferences: defaultPlanningPreferences(DEFAULT_ZONE),
  };
}

function storedState(state: DemoState): DemoState {
  try {
    if (state.version !== VERSION || !Array.isArray(state.reservations) || !Array.isArray(state.measurements)
      || !Array.isArray(state.preferences?.windows) || typeof state.preferences.timeZone !== "string"
      || !Number.isSafeInteger(state.nextItemRevision)) throw new Error();
    assertCalendarItems(state.items);
    return state;
  } catch (error) {
    throw new DemoError("No se pudo leer la agenda demo guardada. Los datos guardados se conservan para su recuperación.",
      409, "storage_invalid", error);
  }
}

export class DemoDatabase {
  private connection?: Promise<IDBDatabase>;
  private readonly factory: IDBFactory;
  private readonly name: string;
  private readonly readLegacy: (key: string) => string | null;
  private readonly clock: () => Date;

  constructor(factory: IDBFactory, name: string, readLegacy: (key: string) => string | null, clock: () => Date) {
    this.factory = factory;
    this.name = name;
    this.readLegacy = readLegacy;
    this.clock = clock;
  }

  private database(): Promise<IDBDatabase> {
    return this.connection ??= open(this.factory, this.name).then(db => {
      db.onversionchange = db.onclose = () => {
        db.close();
        this.connection = undefined;
      };
      return db;
    }, error => {
      this.connection = undefined;
      throw error;
    });
  }

  close() {
    const connection = this.connection;
    this.connection = undefined;
    void connection?.then(db => db.close(), () => {});
  }

  private async run<T>(mode: IDBTransactionMode, work: (tx: DemoTransaction) => Promise<T>): Promise<T> {
    const database = await this.database();
    let tx: IDBTransaction;
    try { tx = database.transaction([...STORES], mode); }
    catch (error) { throw storageError(error); }
    const commit = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(storageError(tx.error));
    });
    // Escuchar abortos durante la operación sin publicar antes de oncomplete.
    void commit.catch(() => {});
    try {
      const result = await work(new DemoTransaction(tx));
      await commit;
      return result;
    } catch (error) {
      try { tx.abort(); } catch { /* La transacción ya terminó. */ }
      await commit.catch(() => {});
      throw error;
    }
  }

  private legacyItems(): CalendarItem[] {
    let raw: string | null;
    try { raw = this.readLegacy(STORAGE_KEY); }
    catch (error) { throw storageError(error); }
    if (raw === null) return demoAgenda(dayKey(this.clock(), DEFAULT_ZONE));
    try { return decodeLegacyAgenda(raw); }
    catch (error) {
      throw new DemoError("No se pudo leer la agenda anterior. Puedes cargar la demo o vaciar la agenda para continuar. El original sigue disponible.",
        409, "legacy_invalid", error);
    }
  }

  private async initialize(tx: DemoTransaction, replacement?: CalendarItem[]): Promise<DemoState> {
    const existing = await tx.get<DemoState>("state", AGENDA);
    if (existing !== undefined) return storedState(existing);
    // La presencia del registro marca la importación, también si la agenda era vacía.
    let items: CalendarItem[];
    try { items = this.legacyItems(); }
    catch (error) {
      if (replacement === undefined || !(error instanceof DemoError) || error.code !== "legacy_invalid") throw error;
      items = replacement;
    }
    const state = newState(items);
    await tx.put("state", AGENDA, state);
    return state;
  }

  async read<T>(work: (state: DemoState, tx: DemoTransaction) => T | Promise<T>): Promise<T> {
    // El puntero y el recibo de una reorganización deben pertenecer al mismo commit.
    const result = await this.run("readonly", async tx => {
      const state = await tx.get<DemoState>("state", AGENDA);
      return state === undefined ? null : { value: await work(storedState(state), tx) };
    });
    if (result) return result.value;
    return this.run("readwrite", async tx => work(await this.initialize(tx), tx));
  }

  write<T>(work: (state: DemoState, tx: DemoTransaction) => Promise<{ value: T; changed: boolean }>,
    replacement?: CalendarItem[]) {
    return this.run("readwrite", async tx => {
      const state = await this.initialize(tx, replacement);
      const result = await work(state, tx);
      if (result.changed) {
        await tx.put("state", AGENDA, state);
        // Aún es posible abortar las dos escrituras (estado y recibo).
        if (tx.verifyState) {
          const stored = await tx.get<DemoState>("state", AGENDA);
          if (!stored) throw storageError(undefined);
          await tx.verifyState(storedState(stored));
        }
      }
      return result;
    });
  }
}
