// Dependencias de una petición: base de datos, caché y reloj. Las pruebas construyen el suyo propio.
import { resolveAuthSecret } from "./crypto.ts";
import { getDb, isBackendConfigured } from "./db.ts";
import type { SqlExecutor } from "./db.ts";
import { ensureSchema } from "./migrations.ts";
import { getCache } from "./redis.ts";
import type { CacheStore } from "./redis.ts";

export interface GoogleRuntimeConfig {
  clientId: string;
  clientSecret: string;
  publicUrl?: string;
  authBaseUrl?: string;
  tokenUrl?: string;
  userInfoUrl?: string;
  calendarApiBaseUrl?: string;
}

export interface AppContext {
  db: SqlExecutor;
  cache: CacheStore;
  now: () => Date;
  fetchFn?: typeof fetch;
  google?: GoogleRuntimeConfig | null;
}

function readGoogleConfig(): GoogleRuntimeConfig | null {
  const clientId = (process.env.GOOGLE_CLIENT_ID ?? "").trim();
  const clientSecret = (process.env.GOOGLE_CLIENT_SECRET ?? "").trim();
  if (!clientId || !clientSecret) return null;
  const publicUrl = (process.env.APP_PUBLIC_URL ?? "").trim() || undefined;
  return { clientId, clientSecret, publicUrl };
}

type GlobalContext = typeof globalThis & { __timetuckContext?: Promise<AppContext> };
// Devuelve null cuando el despliegue no tiene backend: la aplicación sigue en modo demo local.
export async function getAppContext(): Promise<AppContext | null> {
  if (!isBackendConfigured()) return null;
  const store = globalThis as GlobalContext;
  if (!store.__timetuckContext) {
    const created = (async () => {
      // Falla pronto y con un mensaje claro si falta el secreto en producción.
      resolveAuthSecret();
      const db = await getDb();
      await ensureSchema(db);
      return { db, cache: getCache(), now: () => new Date(), google: readGoogleConfig() };
    })();
    store.__timetuckContext = created;
    created.catch(() => { if (store.__timetuckContext === created) store.__timetuckContext = undefined; });
  }
  return store.__timetuckContext;
}
