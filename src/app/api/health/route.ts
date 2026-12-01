import { systemHealth } from "@/lib/server/api";
import { getAppContext } from "@/lib/server/context";
import { isBackendConfigured } from "@/lib/server/db";
import { json } from "@/lib/server/http";
import { getCache } from "@/lib/server/redis";

export const dynamic = "force-dynamic";
// Solo estados y modos. Nunca credenciales, correos ni cadenas de conexión.
export async function GET() {
  const backendConfigured = isBackendConfigured();
  if (!backendConfigured) {
    const cache = getCache();
    return json({ ok: true, backendConfigured, db: { ok: false, mode: "none" }, cache: { ok: await cache.ping(), mode: cache.mode } });
  }
  try {
    const ctx = await getAppContext();
    const health = await systemHealth(ctx!);
    const ok = health.db.ok && health.cache.ok;
    return json({ ok, backendConfigured, ...health }, ok ? 200 : 503);
  } catch (error) {
    console.error("[timetuck] comprobación de salud fallida:", error instanceof Error ? error.message : error);
    const cache = getCache();
    return json({ ok: false, backendConfigured, db: { ok: false, mode: "unavailable" }, cache: { ok: await cache.ping(), mode: cache.mode } }, 503);
  }
}
