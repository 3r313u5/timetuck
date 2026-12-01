// Caché clave-valor con TTL. Redis o Valkey cuando hay REDIS_URL y memoria del proceso en caso contrario.
import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";

export interface CacheStore {
  readonly mode: "redis" | "memory";
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSec: number): Promise<void>;
  del(key: string): Promise<void>;
  delByPrefix(prefix: string): Promise<void>;
  // Incrementa un contador. El TTL se fija al crearlo y delimita la ventana.
  incrWithTtl(key: string, ttlSec: number): Promise<number>;
  // Adquiere un bloqueo exclusivo temporal y devuelve el token para liberarlo, o null si ya está ocupado.
  acquireLock(key: string, ttlSec: number): Promise<string | null>;
  releaseLock(key: string, token: string): Promise<void>;
  ping(): Promise<boolean>;
  close?(): Promise<void>;
}

export class MemoryCacheStore implements CacheStore {
  readonly mode = "memory" as const;
  private entries = new Map<string, { value: string; expiresAt: number }>();
  private clock: () => number;
  constructor(clock: () => number = () => Date.now()) { this.clock = clock; }
  private live(key: string) {
    const entry = this.entries.get(key);
    if (entry && entry.expiresAt <= this.clock()) { this.entries.delete(key); return undefined; }
    return entry;
  }
  // Barrido de entradas caducadas para que el mapa no crezca sin límite.
  private prune() {
    if (this.entries.size > 5_000) for (const key of [...this.entries.keys()]) this.live(key);
  }
  async get(key: string) { return this.live(key)?.value ?? null; }
  async set(key: string, value: string, ttlSec: number) {
    this.prune();
    this.entries.set(key, { value, expiresAt: this.clock() + Math.max(1, ttlSec) * 1000 });
  }
  async del(key: string) { this.entries.delete(key); }
  async delByPrefix(prefix: string) {
    for (const key of [...this.entries.keys()]) if (key.startsWith(prefix)) this.entries.delete(key);
  }
  async incrWithTtl(key: string, ttlSec: number) {
    this.prune();
    const entry = this.live(key);
    const next = (entry ? Number(entry.value) || 0 : 0) + 1;
    this.entries.set(key, { value: String(next), expiresAt: entry?.expiresAt ?? this.clock() + Math.max(1, ttlSec) * 1000 });
    return next;
  }
  async acquireLock(key: string, ttlSec: number) {
    this.prune();
    if (this.live(key)) return null;
    const token = randomUUID();
    this.entries.set(key, { value: token, expiresAt: this.clock() + Math.max(1, ttlSec) * 1000 });
    return token;
  }
  async releaseLock(key: string, token: string) {
    const entry = this.live(key);
    if (entry?.value === token) this.entries.delete(key);
  }
  async ping() { return true; }
}

// INCR y EXPIRE en una sola operación atómica. Si el proceso muriera entre dos comandos sueltos, el contador
// quedaría sin caducidad y bloquearía para siempre. La condición ttl < 0 repara además una clave huérfana.
export const INCR_WITH_TTL_SCRIPT = `local c = redis.call('INCR', KEYS[1])
local ttl = redis.call('TTL', KEYS[1])
if c == 1 or ttl < 0 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return c`;

export const RELEASE_LOCK_SCRIPT = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end`;

// Un fallo transitorio de Redis degrada a "sin caché": las lecturas devuelven null y las escrituras se omiten.
// Tras un fallo, la caché se salta durante unos segundos para que las peticiones no esperen a un Redis caído.
// Los contadores son la excepción: siguen contando en memoria para no abrir la puerta a la fuerza bruta.
const BREAKER_COOLDOWN_MS = 10_000;
export class RedisCacheStore implements CacheStore {
  readonly mode = "redis" as const;
  private client: Redis;
  private lastWarning = 0;
  private skipUntil = 0;
  private purgePrefixes: readonly string[];
  private stale = false;
  // Copia local de los contadores. Cuenta siempre, con Redis en pie o caído.
  private rateFallback = new MemoryCacheStore();
  // purgeOnRecovery: prefijos que se vacían al volver de un fallo. Una invalidación perdida
  // durante la caída no puede dejar datos antiguos, por ejemplo una agenda ya modificada.
  constructor(url: string, options: { purgeOnRecovery?: readonly string[] } = {}) {
    this.purgePrefixes = options.purgeOnRecovery ?? [];
    this.client = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 2_000, commandTimeout: 2_000 });
    this.client.on("error", error => this.warn(error));
  }
  private warn(error: unknown) {
    if (Date.now() - this.lastWarning < 30_000) return;
    this.lastWarning = Date.now();
    console.warn("[timetuck] Redis no disponible:", error instanceof Error ? error.message : "error desconocido");
  }
  private async safe<T>(fallback: T, run: () => Promise<T>, probe = false) {
    if (!probe && Date.now() < this.skipUntil) return fallback;
    try {
      if (this.stale) {
        for (const prefix of this.purgePrefixes) await this.scanDelete(prefix);
        this.stale = false;
      }
      const result = await run();
      this.skipUntil = 0;
      return result;
    } catch (error) {
      this.skipUntil = Date.now() + BREAKER_COOLDOWN_MS;
      this.stale = this.purgePrefixes.length > 0;
      this.warn(error);
      return fallback;
    }
  }
  get(key: string) { return this.safe<string | null>(null, () => this.client.get(key)); }
  set(key: string, value: string, ttlSec: number) {
    return this.safe<void>(undefined, async () => { await this.client.set(key, value, "EX", Math.max(1, Math.floor(ttlSec))); });
  }
  del(key: string) { return this.safe<void>(undefined, async () => { await this.client.del(key); }); }
  private async scanDelete(prefix: string) {
    const pattern = prefix.replace(/[\\*?[\]]/g, "\\$&") + "*";
    let cursor = "0";
    do {
      const [next, keys] = await this.client.scan(cursor, "MATCH", pattern, "COUNT", 200);
      if (keys.length) await this.client.del(...keys);
      cursor = next;
    } while (cursor !== "0");
  }
  delByPrefix(prefix: string) { return this.safe<void>(undefined, () => this.scanDelete(prefix)); }
  // Redis suma los intentos de todas las réplicas y la copia local los de este proceso. Se devuelve el mayor:
  // con Redis caído o en enfriamiento el contador sigue subiendo, y al recuperarse no vuelve a empezar.
  async incrWithTtl(key: string, ttlSec: number) {
    const ttl = Math.max(1, Math.floor(ttlSec));
    const local = await this.rateFallback.incrWithTtl(key, ttl);
    const shared = await this.safe<number | null>(null, async () => Number(await this.client.eval(INCR_WITH_TTL_SCRIPT, 1, key, ttl)));
    return shared === null || !Number.isFinite(shared) ? local : Math.max(shared, local);
  }
  async acquireLock(key: string, ttlSec: number) {
    const ttl = Math.max(1, Math.floor(ttlSec));
    const token = randomUUID();
    const status = await this.safe<"ok" | "busy" | "down">("down", async () => {
      const res = await this.client.set(key, token, "EX", ttl, "NX");
      return res === "OK" ? "ok" : "busy";
    });
    if (status === "ok") return token;
    if (status === "busy") return null;
    return this.rateFallback.acquireLock("lock:" + key, ttl);
  }
  async releaseLock(key: string, token: string) {
    await this.rateFallback.releaseLock("lock:" + key, token);
    await this.safe<void>(undefined, async () => { await this.client.eval(RELEASE_LOCK_SCRIPT, 1, key, token); });
  }
  // La comprobación de salud siempre consulta de verdad. Si responde, la caché vuelve a usarse.
  ping() { return this.safe(false, async () => (await this.client.ping()) === "PONG", true); }
  async close() { this.client.disconnect(); }
}

type GlobalCache = typeof globalThis & { __timetuckCache?: CacheStore };
export function getCache(): CacheStore {
  const store = globalThis as GlobalCache;
  if (!store.__timetuckCache) {
    const url = process.env.REDIS_URL;
    store.__timetuckCache = url
      ? new RedisCacheStore(url, { purgeOnRecovery: ["timetuck:agenda:"] })
      : new MemoryCacheStore();
  }
  return store.__timetuckCache;
}
