// Acceso SQL común. PostgreSQL real con pg, o PGlite opcional para desarrollo, QA local y pruebas.
import pg from "pg";

export type SqlMode = "postgres" | "pglite";
export type SqlParams = readonly unknown[];
export interface SqlExecutor {
  readonly mode: SqlMode;
  query<T = Record<string, unknown>>(sql: string, params?: SqlParams): Promise<T[]>;
  // Dentro de fn usa siempre el ejecutor recibido. Nunca el exterior.
  transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T>;
  close?(): Promise<void>;
}

type PgQueryable = { query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }> };
function bound(mode: SqlMode, target: PgQueryable): SqlExecutor {
  const tx: SqlExecutor = {
    mode,
    query: async <T>(sql: string, params: SqlParams = []) => (await target.query(sql, [...params])).rows as T[],
    transaction: fn => fn(tx),
  };
  return tx;
}

export class PgExecutor implements SqlExecutor {
  readonly mode = "postgres" as const;
  private pool: pg.Pool;
  constructor(pool: pg.Pool) {
    this.pool = pool;
    // Un cliente inactivo que pierde la conexión no debe tumbar el proceso.
    this.pool.on("error", error => console.warn("[timetuck] conexión PostgreSQL inactiva descartada:", error.message));
  }
  async query<T = Record<string, unknown>>(sql: string, params: SqlParams = []) {
    return (await this.pool.query(sql, [...params])).rows as T[];
  }
  async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(bound("postgres", client));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { /* La conexión ya no es utilizable. */ }
      throw error;
    } finally { client.release(); }
  }
  close() { return this.pool.end(); }
}

// Forma mínima de PGlite. Se declara aquí para no depender de sus tipos al compilar.
interface PgliteQueryable { query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }> }
interface PgliteDatabase extends PgliteQueryable {
  transaction<T>(fn: (tx: PgliteQueryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
class PgliteExecutor implements SqlExecutor {
  readonly mode = "pglite" as const;
  private database: PgliteDatabase;
  constructor(database: PgliteDatabase) { this.database = database; }
  async query<T = Record<string, unknown>>(sql: string, params: SqlParams = []) {
    return (await this.database.query(sql, [...params])).rows as T[];
  }
  transaction<T>(fn: (tx: SqlExecutor) => Promise<T>) {
    return this.database.transaction(tx => fn(bound("pglite", tx)));
  }
  close() { return this.database.close(); }
}

// El nombre del paquete no es literal y la importación se excluye del empaquetado:
// PGlite es una devDependency y no debe llegar a .next/standalone.
export async function createPgliteExecutor(dataDir?: string): Promise<SqlExecutor> {
  const moduleName = ["@electric-sql", "pglite"].join("/");
  let loaded: { PGlite: new (dataDir?: string) => PgliteDatabase };
  try { loaded = await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ moduleName); }
  catch { throw new Error("TIMETUCK_PGLITE_DIR necesita el paquete de desarrollo de PGlite. En producción configura DATABASE_URL."); }
  return new PgliteExecutor(new loaded.PGlite(dataDir && dataDir !== "memory" ? dataDir : undefined));
}

function sslOption(): pg.PoolConfig["ssl"] {
  const mode = (process.env.DATABASE_SSL ?? "").trim().toLowerCase();
  if (mode === "require" || mode === "true") return { rejectUnauthorized: true };
  if (mode === "no-verify") return { rejectUnauthorized: false };
  // Sin indicación explícita decide la propia cadena de conexión (sslmode).
  return undefined;
}

export function isBackendConfigured() {
  return !!process.env.DATABASE_URL || !!process.env.TIMETUCK_PGLITE_DIR;
}

type GlobalDb = typeof globalThis & { __timetuckDb?: Promise<SqlExecutor> };
// Único por proceso. Guardarlo en globalThis evita abrir un pool nuevo en cada recarga de desarrollo.
export function getDb(): Promise<SqlExecutor> {
  const store = globalThis as GlobalDb;
  if (!store.__timetuckDb) {
    const url = process.env.DATABASE_URL;
    const pgliteDir = process.env.TIMETUCK_PGLITE_DIR;
    let created: Promise<SqlExecutor>;
    if (url) {
      created = Promise.resolve(new PgExecutor(new pg.Pool({
        connectionString: url, ssl: sslOption(), max: 10, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000,
      })));
    } else if (pgliteDir) created = createPgliteExecutor(pgliteDir);
    else created = Promise.reject(new Error("La base de datos no está configurada."));
    store.__timetuckDb = created;
    created.catch(() => { if (store.__timetuckDb === created) store.__timetuckDb = undefined; });
  }
  return store.__timetuckDb;
}
