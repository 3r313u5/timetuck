"use client";
import { useState } from "react";
import { CalendarSync, Copy, Link2, RefreshCw, Settings2, TriangleAlert, Unplug } from "lucide-react";
import type { LifeCategory } from "@/lib/categories";
import { canWriteToAccessRole } from "@/lib/connectors";
import type { CalendarConnectionView, CalendarSourceView, ConnectorStateView, SyncLogView } from "@/lib/connectors";
import { Modal, Switch } from "./dialogs";
import { connectGoogle, disconnectConnector, errorText, refreshConnectors, syncNow, updateSource, type SourceSettings } from "./use-agenda";

const directionLabels: Record<SyncLogView["direction"], string> = { pull: "Lectura", push: "Escritura", webhook: "Aviso de Google", watch: "Canal de avisos" };
const statusLabels: Record<SyncLogView["status"], string> = { ok: "Correcto", conflict: "Conflicto", error: "Error" };
const connectionLabels: Record<CalendarConnectionView["status"], string> = { active: "Conectada", revoked: "Acceso revocado", error: "Con errores" };
const when = (iso: string | null) => iso ? new Intl.DateTimeFormat("es-ES", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(iso)) : "nunca";

// Mensaje para el aviso con el que vuelve el navegador tras el consentimiento de Google (?connector=google&status=…).
export function connectorCallbackMessage(status: string): { ok: boolean; text: string } {
  if (status === "connected") return { ok: true, text: "Google Calendar conectado. Ya se han importado los eventos de tu calendario principal." };
  const reasons: Record<string, string> = {
    cancelled: "Has cancelado la autorización con Google. No se ha conectado nada.",
    unauthenticated: "Tu sesión de TimeTuck había caducado. Inicia sesión y vuelve a conectar Google Calendar.",
    oauth_state_invalid: "La autorización con Google caducó o no es válida. Vuelve a intentarlo.",
    oauth_state_expired: "La autorización con Google caducó. Vuelve a intentarlo.",
    oauth_user_mismatch: "La autorización se inició con otra cuenta de TimeTuck. Vuelve a intentarlo con esta.",
    google_not_configured: "Google Calendar todavía no está configurado en el servidor.",
    calendar_api_disabled: "La API de Google Calendar no está activada en el proyecto de Google Cloud. Actívala allí y vuelve a conectar.",
    google_client_invalid: "Google ha rechazado las credenciales del servidor. Revisa GOOGLE_CLIENT_ID y GOOGLE_CLIENT_SECRET.",
    oauth_code_invalid: "Google no aceptó la autorización: caducó o la URL pública del servidor no coincide con la registrada. Vuelve a intentarlo.",
    google_error: "Google respondió con un error al conectar. Vuelve a intentarlo en unos minutos.",
  };
  return { ok: false, text: reasons[status] ?? "No se pudo conectar con Google Calendar. Inténtalo de nuevo." };
}

function summarize(log: SyncLogView) {
  const parts = [log.itemsCreated && log.itemsCreated + " nuevos", log.itemsUpdated && log.itemsUpdated + " actualizados", log.itemsDeleted && log.itemsDeleted + " eliminados",
    log.conflicts && log.conflicts + (log.conflicts === 1 ? " conflicto" : " conflictos")].filter(Boolean);
  return parts.length ? parts.join(" · ") : "Sin cambios";
}
export function SyncLogList({ logs, empty }: { logs: (SyncLogView & { userEmail?: string })[]; empty: string }) {
  if (!logs.length) return <p className="hint">{empty}</p>;
  return <ul className="sync-log">{logs.map(log => <li key={log.id} className={log.status}>
    <span className={"sync-state " + log.status}>{statusLabels[log.status]}</span>
    <div><strong>{directionLabels[log.direction]} · {log.sourceName ?? "Calendario eliminado"}</strong>
      <span>{log.errorSummary ?? summarize(log)}</span>
      <small>{when(log.createdAt)} · {log.durationMs} ms{log.userEmail ? " · " + log.userEmail : ""}</small></div>
  </li>)}</ul>;
}

// Resumen en la columna lateral. La gestión completa vive en el diálogo.
export function ConnectorsPanel({ state, conflicts, manage, notify }: {
  state: ConnectorStateView | null; conflicts: number; manage: () => void; notify: (message: string, failed?: boolean) => void;
}) {
  const [busy, setBusy] = useState(false);
  const connections = state?.connections ?? [];
  const active = (state?.sources ?? []).filter(s => s.selected && s.active !== false);
  const broken = connections.some(c => c.status !== "active") || active.some(s => s.lastError);
  const last = active.map(s => s.lastSyncedAt).filter((v): v is string => !!v).sort().at(-1) ?? null;
  async function sync() {
    setBusy(true);
    try {
      const result = await syncNow();
      if (result.errors.length) notify(result.errors[0].message, true);
      else notify(result.synced ? "Calendarios sincronizados." : "No hay calendarios activos que sincronizar.");
    } catch (reason) { notify(errorText(reason), true); }
    setBusy(false);
  }
  return <section className="panel connectors-panel" aria-label="Calendarios conectados"><div className="panel-cap"><CalendarSync />Calendarios conectados</div>
    {connections.length ? <>
      <p className="connector-line"><strong>Google Calendar</strong><span>{connections.map(c => c.accountEmail).join(", ")}</span></p>
      <p className="hint">{active.length} {active.length === 1 ? "calendario activo" : "calendarios activos"} · última lectura: {when(last)}</p>
      {conflicts > 0 && <p className="connector-alert"><TriangleAlert />{conflicts} {conflicts === 1 ? "evento con conflicto: resuélvelo en su fila." : "eventos con conflicto: resuélvelos en su fila."}</p>}
      {broken && <p className="connector-alert"><TriangleAlert />Hay un problema con la sincronización. Revisa los detalles.</p>}
      <button className="secondary" disabled={busy || !active.length} onClick={sync}><RefreshCw />{busy ? "Sincronizando…" : "Sincronizar ahora"}</button>
      <button className="secondary" onClick={manage}><Settings2 />Gestionar calendarios</button>
    </> : state ? <>
      <p className="hint">Trae tus eventos de Google Calendar y edítalos desde aquí.</p>
      <button className="secondary" onClick={manage}><Link2 />Conectar Google Calendar</button>
    </> : <><p className="error" role="alert">No se pudo consultar el estado de los calendarios.</p>
      <button className="secondary" onClick={manage}>Revisar calendarios</button></>}
  </section>;
}

function SourceRow({ source, categories, change }: { source: CalendarSourceView; categories: LifeCategory[]; change: (source: CalendarSourceView, settings: SourceSettings, message: string) => void }) {
  const writable = canWriteToAccessRole(source.accessRole);
  const counts = source.countsForAvailability !== false;
  return <li className={"source-row" + (source.selected ? "" : " off")}>
    <div className="source-head"><div><strong>{source.name}</strong>
      <span>{source.isPrimary ? "Principal · " : ""}{writable ? "Puedes editarlo" : "Solo lectura en Google"}{source.selected ? " · última lectura: " + when(source.lastSyncedAt) : ""}</span></div>
      <Switch checked={source.selected} label={"Sincronizar " + source.name}
        toggle={() => change(source, { selected: !source.selected }, source.selected ? "Calendario desactivado. Sus eventos siguen en tu agenda." : "Calendario activado e importado.")} /></div>
    {source.selected && <div className="source-fields">
      <label>Modo<select value={source.syncMode} disabled={!writable} aria-label={"Modo de sincronización de " + source.name}
        onChange={e => change(source, { syncMode: e.target.value as CalendarSourceView["syncMode"] }, "Modo de sincronización actualizado.")}>
        <option value="bidirectional">Bidireccional</option><option value="readonly">Solo lectura</option></select></label>
      <label>Categoría por defecto<select value={source.defaultCategoryId ?? ""} aria-label={"Categoría por defecto de " + source.name}
        onChange={e => change(source, { defaultCategoryId: e.target.value || null }, "Categoría por defecto actualizada. Se aplica en la siguiente lectura.")}>
        <option value="">Sin categoría</option>{categories.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}</select></label>
    </div>}
    {source.selected && <>
      <label className="planning-check source-counts"><input type="checkbox" checked={counts}
        onChange={event => change(source, { countsForAvailability: event.target.checked }, event.target.checked
          ? "El calendario cuenta para buscar huecos." : "El calendario se mantiene visible y se excluye al buscar huecos.")} />Cuenta para buscar huecos</label>
      <p className="hint">{source.active === false ? "Sincronización suspendida. " : ""}
        {source.coverage ? "Cobertura del " + when(source.coverage.start) + " al " + when(source.coverage.end) : "Cobertura desconocida"}
        {source.refreshPending && " · Actualización pendiente"}</p>
    </>}
    <p className="hint">{source.pendingPublications ?? 0} publicaciones pendientes · {source.publicationConflicts ?? 0} conflictos</p>
    {source.lastError && <p className="error" role="alert">{source.lastError}</p>}
  </li>;
}

export function ConnectorsDialog({ state, categories, close }: { state: ConnectorStateView | null; categories: LifeCategory[]; close: () => void }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [leaving, setLeaving] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  async function run(operation: () => Promise<string>) {
    if (busy) return;
    setBusy(true); setMessage(""); setError("");
    try { setMessage(await operation()); } catch (reason) { setError(errorText(reason)); }
    setBusy(false);
  }
  const connect = () => run(async () => { await connectGoogle(); return "Abriendo Google…"; });
  const change = (source: CalendarSourceView, settings: SourceSettings, text: string) => run(async () => { await updateSource(source.id, settings); return text; });
  const sync = () => run(async () => {
    const result = await syncNow();
    if (result.errors.length) throw new Error(result.errors[0].message);
    return result.synced ? "Calendarios sincronizados." : "No hay calendarios activos que sincronizar.";
  });
  const disconnect = (connection: CalendarConnectionView, removeItems: boolean) => run(async () => {
    await disconnectConnector(connection.id, removeItems);
    setLeaving(null);
    return removeItems ? "Cuenta desconectada y eventos importados eliminados de TimeTuck." : "Cuenta desconectada. Sus eventos se conservan como elementos locales.";
  });
  async function copy(text: string) {
    try { await navigator.clipboard.writeText(text); setCopied(true); } catch { /* Se puede copiar a mano. */ }
  }
  return <Modal title="Calendarios conectados" close={close} wide>
    {!state ? <>
      <p className="error" role="alert">No se pudo leer el estado de los conectores.</p>
      <div className="dialog-foot"><button className="secondary" disabled={busy} onClick={() => run(async () => { await refreshConnectors(); return ""; })}><RefreshCw />Reintentar</button></div>
    </> : <>
      {!state.googleConfigured && <section className="manage setup-guide"><h3><TriangleAlert />Falta configurar Google en el servidor</h3>
        <ol><li>En Google Cloud Console crea un cliente OAuth de tipo «Aplicación web» y activa la API de Google Calendar.</li>
          <li>Añade esta URI de redirección autorizada:
            <span className="copy-line"><code>{state.redirectUri}</code>
              <button className="secondary" onClick={() => copy(state.redirectUri)}><Copy />{copied ? "Copiada" : "Copiar"}</button></span></li>
          <li>Define <code>GOOGLE_CLIENT_ID</code> y <code>GOOGLE_CLIENT_SECRET</code> en el servidor (y <code>APP_PUBLIC_URL</code> si usas dominio propio) y reinícialo.</li></ol>
      </section>}
      <section className="manage"><h3><CalendarSync />Google Calendar</h3>
        {!state.connections.length && <p className="hint">Al conectar se importa tu calendario principal. Después eliges qué otros calendarios sincronizar y si TimeTuck puede escribir en ellos.</p>}
        {state.connections.map(connection => <article key={connection.id} className="connection-card">
          <div className="user-head"><div><strong>{connection.accountEmail}</strong><span>Google Calendar</span></div>
            <span className={"sync-state " + (connection.status === "active" ? "ok" : "error")}>{connectionLabels[connection.status]}</span></div>
          {connection.lastError && <p className="error" role="alert">{connection.lastError}</p>}
          <ul className="manage-list">{state.sources.filter(s => s.connectionId === connection.id).map(source =>
            <SourceRow key={source.id} source={source} categories={categories} change={change} />)}</ul>
          {leaving === connection.id ? <div className="leave-box"><p>¿Qué hacemos con los eventos importados de esta cuenta? En Google no se borra nada.</p>
            <div className="connector-actions"><button className="secondary" disabled={busy} onClick={() => disconnect(connection, false)}>Conservarlos aquí</button>
              <button className="secondary" disabled={busy} onClick={() => disconnect(connection, true)}>Quitarlos de TimeTuck</button>
              <button className="secondary" disabled={busy} onClick={() => setLeaving(null)}>Cancelar</button></div></div>
            : <div className="connector-actions">
              {connection.status !== "active" && <button className="secondary" disabled={busy || !state.googleConfigured} onClick={connect}><Link2 />Volver a conectar</button>}
              <button className="secondary" disabled={busy} onClick={() => setLeaving(connection.id)}><Unplug />Desconectar</button></div>}
        </article>)}
        <div className="connector-actions">
          <button className={state.connections.length ? "secondary" : "primary"} disabled={busy || !state.googleConfigured} onClick={connect}><Link2 />{state.connections.length ? "Conectar otra cuenta" : "Conectar Google Calendar"}</button>
          {state.connections.length > 0 && <button className="primary" disabled={busy} onClick={sync}><RefreshCw />{busy ? "Trabajando…" : "Sincronizar ahora"}</button>}
        </div>
      </section>
      {state.connections.length > 0 && <section className="manage"><h3><RefreshCw />Últimas sincronizaciones</h3>
        <SyncLogList logs={state.recentLogs} empty="Todavía no hay sincronizaciones registradas." /></section>}
      <div className="notice" role="status">{message}</div>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="dialog-foot"><button className="primary" onClick={close}>Cerrar</button></div>
    </>}
  </Modal>;
}
