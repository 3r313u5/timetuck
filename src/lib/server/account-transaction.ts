import { createHash } from "node:crypto";
import { agendaCacheKey } from "./auth.ts";
import type { AppContext } from "./context.ts";
import type { SqlExecutor } from "./db.ts";
import { HttpError } from "./http.ts";

export async function withAccountTransaction<T>(ctx: AppContext, userId: string, work: (tx: SqlExecutor) => Promise<T>): Promise<T> {
  const result = await ctx.db.transaction(async tx => {
    const rows = await tx.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [userId]);
    if (!rows.length) throw new HttpError(404, "La cuenta no existe.", "not_found");
    return work(tx);
  });
  await ctx.cache.del(agendaCacheKey(userId));
  return result;
}

// El contenido y el resultado son DTO JSON. Ordenar las claves conserva la firma al deserializar.
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([k, v]) => [k, canonical(v)]));
}

export async function withCommandReceipt<T>(tx: SqlExecutor, userId: string, kind: string, commandId: string,
  content: unknown, work: () => Promise<T>): Promise<T> {
  if (typeof commandId !== "string" || !commandId.trim() || commandId.length > 200) {
    throw new HttpError(400, "Identificador de comando no válido.", "invalid");
  }
  const signature = createHash("sha256").update(JSON.stringify(canonical(content))).digest("hex");
  const key = [userId, kind, commandId];
  const [receipt] = await tx.query<{ signature: string; result: T }>(
    "SELECT signature, result FROM command_receipts WHERE user_id=$1 AND kind=$2 AND command_id=$3", key);
  if (receipt) {
    if (receipt.signature !== signature) throw new HttpError(409, "El comando ya tiene otro contenido.", "command_conflict");
    return receipt.result;
  }
  const result = await work();
  await tx.query("INSERT INTO command_receipts(user_id,kind,command_id,signature,result) VALUES ($1,$2,$3,$4,$5::jsonb)",
    [...key, signature, JSON.stringify(result)]);
  return result;
}
