"use client";
import { useEffect, useState } from "react";
import { Activity, Database, Flag, Gauge, History, RefreshCw, Server, Users } from "lucide-react";
import type { SyncLogView } from "@/lib/connectors";
import { QUOTA_TIERS, VOICE_PROVIDERS, tierLabels } from "@/lib/quotas";
import type { QuotaDecision, QuotaKind, QuotaTier, Role, VoiceProvider } from "@/lib/quotas";
import { SyncLogList } from "./connectors";
import { Modal, Switch } from "./dialogs";
import { errorText } from "./use-agenda";
import { ApiError, api } from "./use-session";

interface DevUser {
  id: string; email: string; displayName: string; role: Role; isActive: boolean; aiQuotaTier: QuotaTier;
  dailyAiLimit: number; dailyVoiceLimit: number; voiceProviderPref: VoiceProvider;
  usage: { aiRequests: number; voiceRequests: number }; itemCount: number; sessionCount: number;
}
interface DevFlag { key: string; description: string; enabledGlobal: boolean; enabledForDevelopers: boolean }
interface Overview {
  health: { db: { ok: boolean; mode: string }; cache: { ok: boolean; mode: string } };
  counters: { users: number; activeUsers: number; items: number; sessions: number; rules: number;
    connections?: number; sources?: number; syncedItems?: number; conflicts?: number; syncErrors24h?: number };
  usageDay: string; users: DevUser[]; flags: DevFlag[]; recentSyncLogs?: (SyncLogView & { userEmail?: string })[];
}
const modeLabels: Record<string, string> = { postgres: "PostgreSQL", pglite: "PGlite local", redis: "Redis / Valkey", memory: "Memoria del proceso" };

export function DevPanel({ selfId, close }: { selfId: string; close: () => void }) {
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [loading, setLoading] = useState(true);
  // Devuelve el motivo del fallo. Quien llama decide qué mensaje mostrar.
  async function load() {
    try { setData(await api<Overview>("/api/dev/overview")); return ""; }
    catch (reason) { return errorText(reason); }
    finally { setLoading(false); }
  }
  useEffect(() => {
    let active = true;
    api<Overview>("/api/dev/overview").then(next => { if (active) setData(next); }, reason => { if (active) setError(errorText(reason)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);
  async function run(operation: () => Promise<string>) {
    let text = "", failure = "";
    try { text = await operation(); } catch (reason) { failure = errorText(reason); }
    // El panel se recarga siempre para reflejar el estado real, sin tapar el error de la operación.
    const loadFailure = await load();
    setMessage(failure ? "" : text);
    setError(failure || loadFailure);
  }
  const patchUser = (user: DevUser, body: Record<string, unknown>, text: string) =>
    run(async () => { await api("/api/dev/users/" + encodeURIComponent(user.id), { method: "PATCH", body }); return text; });
  const patchFlag = (flag: DevFlag, body: Record<string, boolean>) =>
    run(async () => { await api("/api/dev/flags/" + encodeURIComponent(flag.key), { method: "PATCH", body }); return "Flag " + flag.key + " actualizado."; });
  function testQuota(user: DevUser, kind: QuotaKind) {
    const name = kind === "ai" ? "IA" : "voz";
    return run(async () => {
      try {
        const { quota } = await api<{ quota: QuotaDecision }>("/api/dev/quota-check", { body: { userId: user.id, kind } });
        return "Cuota de " + name + " descontada a " + user.displayName + ": " + quota.used + (quota.limit === null ? " usadas, sin límite." : " de " + quota.limit + ".");
      } catch (reason) {
        if (reason instanceof ApiError && reason.status === 429) throw new Error("Cuota de " + name + " agotada para " + user.displayName + " (HTTP 429).");
        throw reason;
      }
    });
  }
  function limitChange(user: DevUser, field: "dailyAiLimit" | "dailyVoiceLimit", raw: string) {
    const value = Number(raw);
    if (raw.trim() === "" || !Number.isInteger(value) || value < 0 || value === user[field]) return;
    patchUser(user, { [field]: value }, "Límite diario actualizado.");
  }
  return <Modal title="Panel Dev" close={close} wide>
    {loading && !data && <p className="empty-row" aria-busy="true">Cargando estado del sistema…</p>}
    {data && <>
      <section className="manage"><h3><Activity />Estado en vivo</h3>
        <div className="status-grid">
          <div className={"status-card " + (data.health.db.ok ? "ok" : "down")}><Database /><div><strong>PostgreSQL</strong>
            <span>{data.health.db.ok ? "Operativo" : "Sin conexión"} · {modeLabels[data.health.db.mode] ?? data.health.db.mode}</span></div></div>
          <div className={"status-card " + (data.health.cache.ok ? "ok" : "down")}><Server /><div><strong>Redis</strong>
            <span>{data.health.cache.ok ? "Operativo" : "Sin conexión"} · {modeLabels[data.health.cache.mode] ?? data.health.cache.mode}</span></div></div>
        </div>
        <dl className="counters"><div><dt>Usuarios</dt><dd>{data.counters.users}</dd></div><div><dt>Activos</dt><dd>{data.counters.activeUsers}</dd></div>
          <div><dt>Sesiones</dt><dd>{data.counters.sessions}</dd></div><div><dt>Elementos</dt><dd>{data.counters.items}</dd></div><div><dt>Reglas</dt><dd>{data.counters.rules}</dd></div>
          <div><dt>Conexiones</dt><dd>{data.counters.connections ?? 0}</dd></div><div><dt>Calendarios</dt><dd>{data.counters.sources ?? 0}</dd></div>
          <div><dt>Sincronizados</dt><dd>{data.counters.syncedItems ?? 0}</dd></div><div><dt>Conflictos</dt><dd>{data.counters.conflicts ?? 0}</dd></div>
          <div><dt>Errores 24 h</dt><dd>{data.counters.syncErrors24h ?? 0}</dd></div></dl>
      </section>
      <section className="manage"><h3><Users />Usuarios y cuotas</h3>
        <p className="hint">Consumo del día {data.usageDay} (UTC). Los cambios se aplican al instante.</p>
        <div className="user-cards">{data.users.map(user => {
          const self = user.id === selfId, unlimited = user.aiQuotaTier === "unlimited";
          return <article key={user.id + user.dailyAiLimit + user.dailyVoiceLimit} className={"user-card" + (user.isActive ? "" : " off")}>
            <div className="user-head"><div><strong>{user.displayName}</strong><span>{user.email}</span></div>
              {/* Insignia fija: el rol no se edita desde el panel. Developer es exclusivo de la cuenta propietaria. */}
              <span className={"role-chip " + user.role} title={user.role === "developer" ? "Cuenta propietaria del despliegue" : "Cuenta de usuario"}>{user.role === "developer" ? "Propietario" : "Usuario"}</span></div>
            <div className="switch-row"><span>Cuenta activa{self ? " (tú)" : ""}</span>
              <Switch checked={user.isActive} disabled={self} label={"Cuenta activa: " + user.displayName}
                toggle={() => patchUser(user, { isActive: !user.isActive }, user.isActive ? "Cuenta desactivada y sesiones revocadas." : "Cuenta reactivada.")} /></div>
            <div className="user-fields">
              <label>Tier<select value={user.aiQuotaTier} aria-label={"Tier de " + user.displayName}
                onChange={e => patchUser(user, { aiQuotaTier: e.target.value }, "Tier actualizado con sus límites por defecto.")}>
                {QUOTA_TIERS.map(t => <option key={t} value={t}>{tierLabels[t]}</option>)}</select></label>
              <label>Voz<select value={user.voiceProviderPref} aria-label={"Proveedor de voz de " + user.displayName}
                onChange={e => patchUser(user, { voiceProviderPref: e.target.value }, "Proveedor de voz actualizado.")}>
                {VOICE_PROVIDERS.map(v => <option key={v} value={v}>{v === "gemini" ? "Gemini" : "Clonada"}</option>)}</select></label>
              <label>IA / día<input type="number" min={0} max={100000} disabled={unlimited} defaultValue={user.dailyAiLimit} aria-label={"Límite diario de IA de " + user.displayName}
                onBlur={e => limitChange(user, "dailyAiLimit", e.target.value)} onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }} /></label>
              <label>Voz / día<input type="number" min={0} max={100000} disabled={unlimited} defaultValue={user.dailyVoiceLimit} aria-label={"Límite diario de voz de " + user.displayName}
                onBlur={e => limitChange(user, "dailyVoiceLimit", e.target.value)} onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }} /></label>
            </div>
            <p className="usage"><Gauge />Hoy: IA {user.usage.aiRequests}{unlimited ? "" : " / " + user.dailyAiLimit} · Voz {user.usage.voiceRequests}{unlimited ? "" : " / " + user.dailyVoiceLimit}
              <span> · {user.itemCount} elementos · {user.sessionCount} sesiones</span></p>
            <div className="user-actions"><button className="secondary" disabled={!user.isActive} onClick={() => testQuota(user, "ai")}>Probar IA</button>
              <button className="secondary" disabled={!user.isActive} onClick={() => testQuota(user, "voice")}>Probar voz</button></div>
          </article>;
        })}</div>
      </section>
      <section className="manage"><h3><History />Sincronizaciones recientes</h3>
        <SyncLogList logs={data.recentSyncLogs ?? []} empty="Todavía no se ha sincronizado ningún calendario." />
      </section>
      <section className="manage"><h3><Flag />Feature flags</h3>
        <ul className="flag-list">{data.flags.map(flag => <li key={flag.key}>
          <div><code>{flag.key}</code><span>{flag.description}</span></div>
          <div className="switch-row"><span>Global</span><Switch checked={flag.enabledGlobal} label={flag.key + " para todos"} toggle={() => patchFlag(flag, { enabledGlobal: !flag.enabledGlobal })} /></div>
          <div className="switch-row"><span>Developers</span><Switch checked={flag.enabledForDevelopers} label={flag.key + " para developers"} toggle={() => patchFlag(flag, { enabledForDevelopers: !flag.enabledForDevelopers })} /></div>
        </li>)}</ul>
      </section>
    </>}
    <div className="notice" role="status">{message}</div>
    {error && <p className="error" role="alert">{error}</p>}
    <div className="dialog-foot"><button className="secondary" onClick={() => run(async () => "Estado actualizado.")}><RefreshCw />Actualizar</button>
      <button className="primary" onClick={close}>Cerrar</button></div>
  </Modal>;
}
