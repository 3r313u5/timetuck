"use client";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { AlignLeft, CalendarCheck, CalendarDays, CalendarRange, Check, ChevronDown, ChevronLeft, ChevronRight, Clock3, Code2, Database, Globe2, Info, Layers, ListChecks, Plus, RotateCcw, SlidersHorizontal, Sparkles, Trash2 } from "lucide-react";
import { DEFAULT_ZONE, ZONES, addDays, certaintyLabels, dayKey, formatDay, itemsForDay, itemsForWeek, moveToDay, validDay } from "@/lib/calendar-model";
import type { CalendarItem, Certainty, Kind, Status } from "@/lib/calendar-model";
import { demoAgenda } from "@/lib/storage";
import { AuthDialog, type AuthMode } from "./account";
import { AgendaList, TaskProgress, isTimed } from "./agenda-list";
import { CategoriesDialog, CategoryBalance } from "./categories";
import { ConnectorsDialog, ConnectorsPanel, connectorCallbackMessage } from "./connectors";
import { DevPanel } from "./dev-panel";
import { Modal, NewItem } from "./dialogs";
import { Header } from "./header";
import { Hourglass } from "./hourglass";
import { MonthCalendar } from "./month-calendar";
import { WeekCanvas } from "./week-canvas";
import { addItem, changeItem, errorText, removeItem, replaceAgenda, resolveConflict, useAgenda, useClock } from "./use-agenda";
import { signOut, useSession } from "./use-session";

type Dialog = "new" | "demo" | "clear" | "categories" | "connectors" | "dev" | AuthMode | null;
// Resultado con el que vuelve el navegador del consentimiento de Google: /?connector=google&status=…
const noSubscription = () => () => {};
function callbackStatus() {
  const params = new URLSearchParams(window.location.search);
  return params.get("connector") === "google" ? params.get("status") : null;
}
export function Planner() {
  const { items, categories, rules, connectors, ready, error, remote } = useAgenda();
  const session = useSession();
  const now = useClock();
  const [zone, setZone] = useState(DEFAULT_ZONE);
  const today = now === null ? "" : dayKey(now,zone);
  const [picked, setPicked] = useState("");
  const day = picked || today;
  const [weekly, setWeekly] = useState(false);
  const [kind, setKind] = useState<Kind | "all">("all");
  const [status, setStatus] = useState<Status | "all">("all");
  const [certainty, setCertainty] = useState<Certainty | "all">("all");
  const [pickedCategory, setPickedCategory] = useState("all");
  const [filters, setFilters] = useState(false);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [notice, setNotice] = useState("");
  const [actionError, setActionError] = useState("");
  // La cuenta activa puede cambiar desde otra pestaña. Entonces se cierra cualquier diálogo abierto, para que
  // una confirmación pensada para la cuenta anterior (por ejemplo, vaciar la agenda) no se aplique a la nueva.
  const accountId = session.status === "ready" ? session.user?.id ?? null : undefined;
  const [knownAccount, setKnownAccount] = useState(accountId);
  if (accountId !== undefined && accountId !== knownAccount) {
    setKnownAccount(accountId);
    if (knownAccount !== undefined) {
      setDialog(null); setPicked(""); setPickedCategory("all");
      setNotice(accountId ? "La cuenta activa cambió. Ahora ves la agenda de " + (session.user?.displayName ?? "tu cuenta") + "."
        : "Tu sesión ya no está activa en este navegador. Vuelves al modo demo local.");
    }
  }
  const oauthStatus = useSyncExternalStore(noSubscription, callbackStatus, () => null);
  const [handledStatus, setHandledStatus] = useState<string | null>(null);
  if (oauthStatus && oauthStatus !== handledStatus) {
    setHandledStatus(oauthStatus);
    const outcome = connectorCallbackMessage(oauthStatus);
    setDialog(null); setNotice(outcome.ok ? outcome.text : ""); setActionError(outcome.ok ? "" : outcome.text);
  }
  // El resultado ya está en pantalla: se quita de la URL para que recargar no lo repita.
  useEffect(() => {
    if (oauthStatus) window.history.replaceState(null, "", window.location.pathname + window.location.hash);
  }, [oauthStatus]);
  const readOnlySources = new Set((connectors?.sources ?? []).filter(s => s.syncMode === "readonly").map(s => s.id));
  const targets = (connectors?.sources ?? []).filter(s => s.selected && s.syncMode === "bidirectional")
    .map(s => ({ id: s.id, label: "Google · " + s.name }));
  const conflicts = items.filter(i => i.syncStatus === "conflict").length;
  const attention = conflicts + (connectors?.connections ?? []).filter(c => c.status !== "active").length;
  // Al cambiar de cuenta cambian los ids de categoría: un filtro que ya no existe equivale a "todas".
  const category = pickedCategory === "none" || categories.some(c => c.id === pickedCategory) ? pickedCategory : "all";
  const classified = (i: CalendarItem) => categories.some(c => c.id === i.categoryId);
  const days = day ? itemsForWeek(items, day, zone) : [];
  const daily = day ? itemsForDay(items, day, zone) : [];
  const period = weekly ? [...new Map(days.flatMap(d => d.items.map(i => [i.id, i] as const))).values()] : daily;
  const matches = (i: CalendarItem) => (kind === "all" || kind === i.kind) && (status === "all" || status === i.status) && (certainty === "all" || certainty === i.certainty)
    && (category === "all" || (category === "none" ? !classified(i) : i.categoryId === category));
  const visible = daily.filter(matches);
  const weekDays = days.map(d => ({ day: d.day, items: d.items.filter(matches) }));
  const hasFilters = kind !== "all" || status !== "all" || certainty !== "all" || category !== "all";
  const guest = session.status === "ready" && session.backendConfigured && !session.user;
  function resetFilters() { setKind("all"); setStatus("all"); setCertainty("all"); setPickedCategory("all"); }
  function navigate(date: string) { if (validDay(date)) { setPicked(date === today ? "" : date); setNotice(""); } }
  function changeZone(nextZone: string) {
    setZone(nextZone);
    if (now !== null && picked && picked === dayKey(now, nextZone)) setPicked("");
  }
  const closeSecondary = useCallback(() => { setPicked(""); }, []);
  function openDay(date: string) { navigate(date); setWeekly(false); }
  function openDialog(next: Dialog) { setDialog(next); setActionError(""); setNotice(""); }
  async function run(operation: () => Promise<unknown>, message: string) {
    try { await operation(); setNotice(message); setActionError(""); return true; }
    catch (reason) { setActionError(errorText(reason)); return false; }
  }
  const actions = {
    toggle: (id: string) => { run(() => changeItem(id, i => ({ ...i, status: i.status === "done" ? "open" : "done" })), "Estado de la tarea actualizado."); },
    move: (id: string, target: string) => { run(() => changeItem(id, i => moveToDay(i,target,zone)), "Reprogramado al " + formatDay(target,{dateStyle:"long"}) + "."); },
    categorize: (id: string, categoryId: string | null) => { run(() => changeItem(id, i => ({ ...i, categoryId, categoryLocked: categoryId !== null })), "Categoría actualizada."); },
    remove: (id: string) => { run(() => removeItem(id), "Elemento eliminado."); },
    resolve: (id: string, resolution: "keep_remote" | "keep_local") => {
      run(() => resolveConflict(id, resolution), resolution === "keep_remote" ? "Conflicto resuelto con la versión de Google." : "Conflicto resuelto: tu versión se ha enviado a Google.");
    },
    readOnly: (item: CalendarItem) => !!item.sourceId && readOnlySources.has(item.sourceId),
  };
  async function replace() {
    const demo = dialog === "demo";
    if (await run(() => replaceAgenda(demo ? demoAgenda(today,zone) : []), demo ? "Agenda demo cargada." : "Agenda vacía.")) {
      setPicked(""); resetFilters(); setDialog(null);
    }
  }
  function sessionChanged(message: string) { setDialog(null); setPicked(""); resetFilters(); setActionError(""); setNotice(message); }
  const eventCount = period.filter(isTimed).length;
  const blocks = period.filter(i => i.kind === "event" && !isTimed(i)).length;
  const tasks = period.filter(i => i.kind === "task").length;
  const rowProps = { categories, remote, today, zone, ...actions };
  return <><a href="#agenda" className="skip">Ir a la agenda</a>
    <Header session={session} auth={openDialog} dev={() => openDialog("dev")} connectors={() => openDialog("connectors")} attention={attention}
      logout={async () => { if (await run(signOut, "")) sessionChanged("Sesión cerrada. Vuelves al modo demo local."); }} />
    <main id="agenda" className="shell">
      <section className="hero"><div className="hero-grid"/><Hourglass /><div className="hero-copy">
        <div className="hero-kicker"><span className="signal"><i/><i/><i/></span>Planificador personal</div>
        <h1>Agenda {weekly ? "de la " : day === today ? "de " : "del "}<em>{weekly ? "semana" : day === today ? "hoy" : "día"}</em><span>.</span></h1>
        <p className="hero-date"><CalendarDays />{!day ? "Cargando fecha…" : weekly ? formatDay(days[0].day,{day:"numeric",month:"short"}) + " — " + formatDay(days[6].day,{day:"numeric",month:"long",year:"numeric"}) : formatDay(day,{weekday:"long",day:"numeric",month:"long",year:"numeric"})}</p>
        <div className="hero-stats"><span><Clock3 />{eventCount} {eventCount===1?"evento":"eventos"}</span><b>/</b>
          <span><Layers />{blocks} {blocks===1?"bloque":"bloques"}</span><b>/</b><span><ListChecks />{tasks} {tasks===1?"tarea":"tareas"}</span></div>
      </div></section>
      <div className="toolbar">
        <div className="seg" role="group" aria-label="Vista de la agenda"><button aria-pressed={!weekly} onClick={() => setWeekly(false)}><AlignLeft />Hoy</button>
          <button aria-pressed={weekly} onClick={() => setWeekly(true)}><CalendarRange />Semana</button></div>
        <div className="toolbar-right"><label className="zone-select"><Globe2 /><select aria-label="Zona horaria de visualización" value={zone} onChange={e => changeZone(e.target.value)}>
          {ZONES.map(z => <option key={z}>{z}</option>)}</select><ChevronDown /></label>
          <button className="primary" disabled={!ready || !!error} onClick={() => openDialog("new")}><Plus />Nuevo elemento</button></div>
      </div>
      {guest && <p className="account-hint"><Info /><span>Modo demo local: esta agenda vive solo en este navegador.</span>
        <button className="text-btn" onClick={() => openDialog("register")}>Crear cuenta limpia</button>
        <button className="text-btn" onClick={() => openDialog("login")}>Iniciar sesión</button></p>}
      {error && <p className="error" role="alert">{error}</p>}
      {actionError && !dialog && <p className="error" role="alert">{actionError}</p>}
      <div className="notice" role="status">{notice && <><Check />{notice}<button onClick={() => setNotice("")} aria-label="Cerrar aviso">×</button></>}</div>
      <div className="workspace"><div className="agenda-main">
        <div className="agenda-heading"><h2>{weekly ? "Vista semanal" : "Mi agenda"}</h2><div className="day-nav">
          <button disabled={!day} aria-label={weekly ? "Semana anterior" : "Día anterior"} title={weekly?"Semana anterior":"Ayer / día anterior"} onClick={() => navigate(addDays(day,weekly?-7:-1))}><ChevronLeft /></button>
          <button onClick={() => navigate(today)}>Hoy</button>
          <button disabled={!day} aria-label={weekly ? "Semana siguiente" : "Día siguiente"} title={weekly?"Semana siguiente":"Mañana / día siguiente"} onClick={() => navigate(addDays(day,weekly?7:1))}><ChevronRight /></button>
          <label className="jump" title="Ir a fecha exacta"><CalendarDays /><input aria-label="Ir a fecha exacta" type="date" value={day} onClick={e => { try { e.currentTarget.showPicker(); } catch { /* Selector nativo. */ } }} onChange={e => navigate(e.target.value)} /></label>
        </div></div>
        <div className="filter-bar"><div className="pills" role="group" aria-label="Tipo de elemento visible">{([["all","Todo"],["event","Eventos"],["task","Tareas"]] as const).map(([v,l]) =>
          <button key={v} aria-pressed={kind===v} onClick={() => setKind(v)}>{l}</button>)}</div>
          <button className="filter-btn" aria-expanded={filters} onClick={() => setFilters(!filters)}><SlidersHorizontal />Filtros{(status!=="all" || certainty!=="all" || category!=="all") && <i />}</button></div>
        {filters && <div className="filters"><label>Estado<select aria-label="Estado" value={status} onChange={e => setStatus(e.target.value as typeof status)}><option value="all">Todos</option><option value="open">Pendientes</option><option value="done">Hechos</option></select></label>
          <label>Certeza<select aria-label="Certeza" value={certainty} onChange={e => setCertainty(e.target.value as typeof certainty)}><option value="all">Todas</option>{Object.entries(certaintyLabels).map(([v,l]) => <option key={v} value={v}>{l}</option>)}</select></label>
          <label>Categoría<select aria-label="Categoría" value={category} onChange={e => setPickedCategory(e.target.value)}><option value="all">Todas</option>{categories.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}<option value="none">Sin clasificar</option></select></label>
          {hasFilters && <button className="text-btn" onClick={resetFilters}>Restablecer</button>}</div>}
        {!day || !ready ? <p className="empty-row" aria-busy="true">Cargando agenda…</p> : weekly ? <WeekCanvas
          days={weekDays} day={day} hasFilters={hasFilters} dialogOpen={dialog !== null}
          onSelectDay={navigate} onCloseSecondary={closeSecondary} onOpenDay={openDay} onResetFilters={resetFilters}
          {...rowProps} /> : (visible.length ? <AgendaList {...{items:visible,day,...rowProps}} /> :
          <div className="empty"><CalendarCheck/><h3>{hasFilters ? "Sin coincidencias" : "Tienes el día libre"}</h3>
            <p>{hasFilters ? "Prueba con otros filtros para ver más elementos." : "Añade un evento o una tarea para este día."}</p>
            <button className="secondary" disabled={!!error} onClick={() => hasFilters ? resetFilters() : openDialog("new")}>{hasFilters ? "Restablecer filtros" : "Nuevo elemento"}</button></div>)}
      </div><aside>
        {day && <MonthCalendar key={day} {...{day,today,zone,items,select:navigate}} />}
        <TaskProgress items={period} weekly={weekly}/>
        <CategoryBalance items={period} categories={categories} weekly={weekly} manage={() => openDialog("categories")} />
        {remote && ready && <ConnectorsPanel state={connectors} conflicts={conflicts} manage={() => openDialog("connectors")}
          notify={(message, failed) => { setNotice(failed ? "" : message); setActionError(failed ? message : ""); }} />}
        <details className="panel data-panel"><summary><Database />Datos de la agenda<ChevronDown /></summary>
          <p>{remote ? "Guardados en tu cuenta, aislados del resto de usuarios." : "Guardados en este navegador."}
            {(connectors?.connections.length ?? 0) > 0 && " Cargar la demo o vaciar la agenda no toca los eventos de tus calendarios conectados."}</p>
          <button className="secondary" disabled={!ready} onClick={() => openDialog("demo")}><RotateCcw />Cargar agenda demo</button>
          <button className="secondary" disabled={!ready} onClick={() => openDialog("clear")}><Trash2 />Vaciar agenda</button></details>
      </aside></div>
      <details className="tech"><summary><Code2 />Cómo está construida<ChevronDown /></summary><div>
        <p><strong>Hora civil y DST.</strong> Cada hora se resuelve en su zona IANA. El formulario detecta las horas inexistentes y ambiguas y pide elegir otra.</p>
        <p><strong>Intervalos.</strong> Las fechas de día completo conservan su día civil. Con <code>endExclusive</code>, el instante o la fecha de fin queda fuera del bloque.</p>
        <p><strong>Persistencia.</strong> Sin cuenta, la agenda se guarda en este navegador. Con cuenta, cada usuario tiene su espacio aislado en PostgreSQL con caché en Redis.</p>
      </div></details>
    </main><footer><span><span className="tiny-mark"/>TimeTuck</span><a className="made-by" href="https://portfolio.51.170.62.89.sslip.io" target="_blank" rel="noreferrer" aria-label="Made by DM · Landing page"><span>Made by</span><span className="made-by-mark" aria-hidden="true"><Sparkles /></span><strong>DM</strong></a></footer>
    {dialog === "new" && <NewItem day={day} zone={zone} categories={categories} remote={remote} targets={targets} close={() => setDialog(null)} save={async (item, sourceId) => {
      await addItem(item, sourceId);
      setNotice("Elemento añadido."); setActionError("");
      if (item.schedule) setPicked(dayKey(item.schedule.start,zone) === today ? "" : dayKey(item.schedule.start,zone));
      resetFilters();
    }} />}
    {(dialog==="demo" || dialog==="clear") && <Modal title={dialog==="demo"?"Cargar agenda demo":"Vaciar agenda"} close={() => setDialog(null)}>
      <p>{dialog==="demo"?"Se sustituirá la agenda actual por ejemplos a partir de hoy.":"Se quitarán todos los eventos y tareas de " + (remote ? "tu cuenta." : "este navegador.")}
        {(connectors?.connections.length ?? 0) > 0 && " Los eventos sincronizados con Google Calendar se conservan."}</p>
      {actionError && <p className="error" role="alert">{actionError}</p>}<div className="dialog-foot"><button className="secondary" onClick={() => setDialog(null)}>Cancelar</button>
        <button className="primary" onClick={replace}>{dialog==="demo"?"Cargar demo":"Vaciar agenda"}</button></div></Modal>}
    {(dialog === "login" || dialog === "register") && <AuthDialog initialMode={dialog} close={() => setDialog(null)} done={sessionChanged} />}
    {dialog === "categories" && <CategoriesDialog categories={categories} rules={rules} remote={remote} canSignUp={guest}
      signUp={() => openDialog("register")} close={() => setDialog(null)} />}
    {dialog === "connectors" && session.user && <ConnectorsDialog state={connectors} categories={categories} close={() => setDialog(null)} />}
    {dialog === "dev" && session.user?.role === "developer" && <DevPanel selfId={session.user.id} close={() => setDialog(null)} />}
  </>;
}
