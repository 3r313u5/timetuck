// Adaptadores de infraestructura sin servicios externos: pool simulado, reloj inyectado
// y el cliente ioredis real hablando con un mini servidor RESP en memoria.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import type { AddressInfo, Server } from "node:net";
import type pg from "pg";
import * as api from "./api.ts";
import type { AppContext } from "./context.ts";
import { PgExecutor } from "./db.ts";
import type { SqlExecutor } from "./db.ts";
import { INCR_WITH_TTL_SCRIPT, MemoryCacheStore, RedisCacheStore } from "./redis.ts";

function fakePool(failOn?: string) {
  const log: string[] = [];
  const client = {
    async query(sql: string) {
      log.push(sql);
      if (failOn && sql.includes(failOn)) throw new Error("fallo simulado");
      return { rows: [{ sql }] };
    },
    release() { log.push("release"); },
  };
  const pool = { on() { return pool; }, async query(sql: string) { log.push("pool:" + sql); return { rows: [] }; }, async connect() { return client; }, async end() { log.push("end"); } };
  return { log, executor: new PgExecutor(pool as unknown as pg.Pool) };
}

test("PgExecutor confirma la transacción en una sola conexión y siempre la libera", async () => {
  const { log, executor } = fakePool();
  const result = await executor.transaction(async tx => {
    await tx.query("A");
    // Una transacción anidada reutiliza la misma conexión.
    return tx.transaction(async inner => (await inner.query<{ sql: string }>("B"))[0].sql);
  });
  assert.equal(result, "B");
  assert.deepEqual(log, ["BEGIN", "A", "B", "COMMIT", "release"]);
  await executor.query("C");
  await executor.close();
  assert.deepEqual(log.slice(5), ["pool:C", "end"]);
  assert.equal(executor.mode, "postgres");
});

test("PgExecutor revierte si algo falla y propaga el error original", async () => {
  const { log, executor } = fakePool("ROTO");
  await assert.rejects(executor.transaction(async tx => { await tx.query("A"); await tx.query("ROTO"); await tx.query("NUNCA"); }), /fallo simulado/);
  assert.deepEqual(log, ["BEGIN", "A", "ROTO", "ROLLBACK", "release"]);
  const commit = fakePool("COMMIT");
  await assert.rejects(commit.executor.transaction(async tx => { await tx.query("A"); }), /fallo simulado/);
  assert.deepEqual(commit.log, ["BEGIN", "A", "COMMIT", "ROLLBACK", "release"]);
});

test("MemoryCacheStore respeta TTL, prefijos y ventana del contador", async () => {
  let now = 1_000_000;
  const cache = new MemoryCacheStore(() => now);
  await cache.set("a:1", "uno", 10);
  await cache.set("a:2", "dos", 60);
  await cache.set("b:1", "tres", 60);
  assert.equal(await cache.get("a:1"), "uno");
  now += 10_000;
  assert.equal(await cache.get("a:1"), null);
  assert.equal(await cache.get("a:2"), "dos");
  await cache.delByPrefix("a:");
  assert.deepEqual([await cache.get("a:2"), await cache.get("b:1")], [null, "tres"]);
  await cache.del("b:1");
  assert.equal(await cache.get("b:1"), null);
  // El TTL del contador se fija en el primer incremento y no se renueva.
  assert.deepEqual([await cache.incrWithTtl("n", 30), await cache.incrWithTtl("n", 30)], [1, 2]);
  now += 29_000;
  assert.equal(await cache.incrWithTtl("n", 30), 3);
  now += 1_000;
  assert.equal(await cache.incrWithTtl("n", 30), 1);
  assert.deepEqual([cache.mode, await cache.ping()], ["memory", true]);
});

// Servidor RESP mínimo: lo justo para comprobar qué comandos envía realmente ioredis.
function fakeRedis() {
  const data = new Map<string, string>();
  const ttl = new Map<string, number>();
  const commands: string[][] = [];
  const state = { down: false };
  const bulk = (value: string | null) => (value === null ? "$-1\r\n" : "$" + Buffer.byteLength(value) + "\r\n" + value + "\r\n");
  function reply(args: string[]): string {
    const [name, key, value] = [args[0].toUpperCase(), args[1], args[2]];
    commands.push([name, ...args.slice(1)]);
    if (state.down) return "-ERR servidor no disponible (simulado)\r\n";
    if (name === "PING") return "+PONG\r\n";
    if (name === "INFO") return bulk("redis_version:9.0.0\r\nloading:0\r\n");
    if (name === "GET") return bulk(data.get(key) ?? null);
    if (name === "SET") { data.set(key, value); if (args[3]?.toUpperCase() === "EX") ttl.set(key, Number(args[4])); return "+OK\r\n"; }
    if (name === "DEL") return ":" + args.slice(1).filter(k => data.delete(k)).length + "\r\n";
    if (name === "INCR") { const next = Number(data.get(key) ?? 0) + 1; data.set(key, String(next)); return ":" + next + "\r\n"; }
    if (name === "EXPIRE") { ttl.set(key, Number(value)); return ":1\r\n"; }
    if (name === "EVAL") {
      // Solo se conoce el script del contador. Se ejecuta de una vez, como haría Redis con Lua:
      // INCR y, si la clave es nueva o no tiene caducidad, EXPIRE.
      if (args[1] !== INCR_WITH_TTL_SCRIPT || args[2] !== "1") return "-ERR script desconocido\r\n";
      const target = args[3], next = Number(data.get(target) ?? 0) + 1;
      data.set(target, String(next));
      if (next === 1 || !ttl.has(target)) ttl.set(target, Number(args[4]));
      return ":" + next + "\r\n";
    }
    if (name === "SCAN") {
      const pattern = args[args.findIndex(a => a.toUpperCase() === "MATCH") + 1];
      const prefix = pattern.replace(/\\(.)/g, "$1").slice(0, -1);
      const keys = [...data.keys()].filter(k => k.startsWith(prefix));
      return "*2\r\n" + bulk("0") + "*" + keys.length + "\r\n" + keys.map(bulk).join("");
    }
    return "-ERR unknown command '" + name + "'\r\n";
  }
  const server: Server = createServer(socket => {
    let pending = Buffer.alloc(0);
    socket.on("error", () => undefined);
    socket.on("data", chunk => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        // Cada comando llega como *N seguido de N cadenas $len.
        let offset = pending.indexOf("\r\n");
        if (pending[0] !== 42 || offset < 0) return;
        const count = Number(pending.subarray(1, offset).toString());
        const args: string[] = [];
        offset += 2;
        for (let i = 0; i < count; i++) {
          const end = pending.indexOf("\r\n", offset);
          if (end < 0) return;
          const length = Number(pending.subarray(offset + 1, end).toString());
          if (pending.length < end + 2 + length + 2) return;
          args.push(pending.subarray(end + 2, end + 2 + length).toString());
          offset = end + 2 + length + 2;
        }
        pending = pending.subarray(offset);
        socket.write(reply(args));
      }
    });
  });
  return { server, data, ttl, commands, state };
}

test("RedisCacheStore envía los comandos esperados con el cliente ioredis real", async () => {
  const fake = fakeRedis();
  await new Promise<void>(resolve => fake.server.listen(0, "127.0.0.1", resolve));
  const cache = new RedisCacheStore("redis://127.0.0.1:" + (fake.server.address() as AddressInfo).port, { purgeOnRecovery: ["timetuck:agenda:"] });
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    assert.deepEqual([cache.mode, await cache.ping()], ["redis", true]);
    assert.equal(await cache.get("timetuck:agenda:u1"), null);
    await cache.set("timetuck:agenda:u1", "[1]", 60);
    await cache.set("timetuck:quota:u1", "2", 300.9);
    await cache.set("otra:app", "intacta", 0);
    assert.equal(await cache.get("timetuck:agenda:u1"), "[1]");
    assert.deepEqual([fake.ttl.get("timetuck:agenda:u1"), fake.ttl.get("timetuck:quota:u1"), fake.ttl.get("otra:app")], [60, 300, 1]);
    // El contador viaja como un único EVAL atómico: nunca como INCR y EXPIRE sueltos.
    assert.deepEqual([await cache.incrWithTtl("timetuck:rate:x", 300), await cache.incrWithTtl("timetuck:rate:x", 300.7)], [1, 2]);
    const evals = fake.commands.filter(c => c[0] === "EVAL");
    assert.deepEqual(evals, [["EVAL", INCR_WITH_TTL_SCRIPT, "1", "timetuck:rate:x", "300"], ["EVAL", INCR_WITH_TTL_SCRIPT, "1", "timetuck:rate:x", "300"]]);
    assert.equal(fake.commands.filter(c => c[0] === "INCR" || c[0] === "EXPIRE").length, 0);
    assert.match(INCR_WITH_TTL_SCRIPT, /redis\.call\('INCR', KEYS\[1\]\)[\s\S]*if c == 1 or ttl < 0 then redis\.call\('EXPIRE', KEYS\[1\], ARGV\[1\]\) end[\s\S]*return c/);
    // La ventana se fija en el primer incremento y no se renueva.
    assert.equal(fake.ttl.get("timetuck:rate:x"), 300);
    await cache.incrWithTtl("timetuck:rate:x", 900);
    assert.deepEqual([fake.data.get("timetuck:rate:x"), fake.ttl.get("timetuck:rate:x")], ["3", 300]);
    // Un contador huérfano sin caducidad (ttl < 0) la recupera en el siguiente incremento en vez de bloquear para siempre.
    fake.data.set("timetuck:rate:huerfano", "7");
    assert.equal(await cache.incrWithTtl("timetuck:rate:huerfano", 120), 8);
    assert.equal(fake.ttl.get("timetuck:rate:huerfano"), 120);
    await cache.del("timetuck:quota:u1");
    assert.equal(await cache.get("timetuck:quota:u1"), null);
    await cache.delByPrefix("timetuck:");
    assert.deepEqual([...fake.data.keys()], ["otra:app"]);
    const scan = fake.commands.find(c => c[0] === "SCAN")!;
    assert.deepEqual(scan.slice(1), ["0", "MATCH", "timetuck:*", "COUNT", "200"]);
    // Los comodines del prefijo se escapan para no borrar claves ajenas.
    await cache.delByPrefix("rara*[clave]?");
    assert.equal(fake.commands.filter(c => c[0] === "SCAN")[1][3], "rara\\*\\[clave\\]\\?*");
    // Si el servidor falla, la caché se salta sin enviar comandos. La comprobación de salud la reabre.
    await cache.set("timetuck:agenda:antigua", "[]", 300);
    await cache.set("timetuck:quota:u2", "3", 300);
    assert.deepEqual([await cache.incrWithTtl("timetuck:rate:login", 300), await cache.incrWithTtl("timetuck:rate:login", 300)], [1, 2]);
    const sent = fake.commands.length;
    fake.state.down = true;
    assert.equal(await cache.get("otra:app"), null);
    assert.equal(await cache.get("otra:app"), null);
    await cache.set("otra:app", "pisada", 10);
    // Esta invalidación se pierde: Redis no la recibe.
    await cache.del("timetuck:agenda:antigua");
    // Con Redis caído el contador no vuelve a cero ni deja de contar: sigue desde donde iba, en memoria.
    assert.deepEqual([await cache.incrWithTtl("timetuck:rate:login", 300), await cache.incrWithTtl("timetuck:rate:login", 300)], [3, 4]);
    assert.equal(fake.commands.length, sent + 1, "con el cortocircuito abierto no se envían comandos");
    assert.ok(fake.data.has("timetuck:agenda:antigua"));
    assert.equal(fake.data.get("timetuck:rate:login"), "2");
    fake.state.down = false;
    assert.equal(await cache.ping(), true);
    // Al recuperarse se purgan los prefijos sensibles antes de volver a leer. El resto se conserva.
    assert.equal(await cache.get("timetuck:agenda:antigua"), null);
    assert.deepEqual([...fake.data.keys()].sort(), ["otra:app", "timetuck:quota:u2", "timetuck:rate:login"]);
    assert.equal(await cache.get("otra:app"), "intacta");
    // Redis solo vio dos intentos antes de la caída, pero el contador no retrocede al recuperarse.
    assert.equal(await cache.incrWithTtl("timetuck:rate:login", 300), 5);
    assert.equal(fake.data.get("timetuck:rate:login"), "3");
  } finally {
    console.warn = warn;
    await cache.close();
    await new Promise(resolve => fake.server.close(resolve));
  }
});

test("con Redis caído, RedisCacheStore degrada sin lanzar errores", async () => {
  // Se reserva un puerto libre y se cierra: nadie escucha en él.
  const probe = createServer();
  await new Promise<void>(resolve => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise(resolve => probe.close(resolve));
  const warn = console.warn;
  const warnings: unknown[][] = [];
  console.warn = (...args: unknown[]) => { warnings.push(args); };
  const cache = new RedisCacheStore("redis://127.0.0.1:" + port);
  try {
    assert.equal(await cache.get("k"), null);
    // Tras el primer fallo el cortocircuito responde al instante, sin esperar a la conexión.
    const started = Date.now();
    await cache.set("k", "v", 10);
    await cache.del("k");
    await cache.delByPrefix("k");
    assert.equal(await cache.get("k"), null);
    // El contador es la excepción a "sin caché": nunca devuelve 0, sigue subiendo en memoria.
    assert.deepEqual([await cache.incrWithTtl("k", 10), await cache.incrWithTtl("k", 10), await cache.incrWithTtl("k", 10)], [1, 2, 3]);
    assert.equal(await cache.incrWithTtl("otra", 10), 1);
    assert.ok(Date.now() - started < 500, "las llamadas con el cortocircuito abierto no deben esperar");
    assert.equal(await cache.ping(), false);
    assert.equal(await cache.incrWithTtl("k", 10), 4);
    // Un solo aviso por ráfaga y sin datos de conexión sensibles.
    assert.equal(warnings.length, 1);
    assert.match(String(warnings[0][0]), /Redis no disponible/);
  } finally {
    console.warn = warn;
    await cache.close();
  }
});

test("con Redis caído el límite de intentos de inicio de sesión se sigue aplicando", async () => {
  const probe = createServer();
  await new Promise<void>(resolve => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise(resolve => probe.close(resolve));
  const warn = console.warn;
  console.warn = () => undefined;
  const cache = new RedisCacheStore("redis://127.0.0.1:" + port);
  // Base de datos mínima: ningún correo existe, así que cada intento acaba en 401 hasta que salta el límite.
  const db: SqlExecutor = { mode: "pglite", query: async () => [], transaction: fn => fn(db) };
  const ctx: AppContext = { db, cache, now: () => new Date() };
  const attempt = (email: string, address = "203.0.113.7") => api.dispatch(ctx, api.login, new Request("http://timetuck.test/api/auth/login", {
    method: "POST", headers: { origin: "http://timetuck.test", "x-forwarded-for": address },
    body: JSON.stringify({ email, password: "clave-incorrecta-123" }),
  }));
  try {
    assert.equal(await cache.ping(), false);
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await attempt("victima@example.test")).status);
    // Diez intentos permitidos por ventana. A partir del undécimo, 429 aunque Redis no responda.
    assert.deepEqual(statuses, [...Array.from({ length: 10 }, () => 401), 429, 429]);
    const blocked = await attempt("victima@example.test");
    assert.deepEqual([blocked.status, (await blocked.json()).code], [429, "rate_limited"]);
    // El freno es por dirección y correo: otro correo u otra dirección conservan su propia ventana.
    assert.equal((await attempt("otra@example.test")).status, 401);
    assert.equal((await attempt("victima@example.test", "198.51.100.9")).status, 401);
  } finally {
    console.warn = warn;
    await cache.close();
  }
});
