"use client";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AlignLeft, CalendarCheck, CalendarDays, CalendarRange, Check, ChevronDown, ChevronLeft, ChevronRight, Clock3, Code2, Database, Globe2, Info, Layers, ListChecks, Plus, RotateCcw, Shuffle, SlidersHorizontal, Sparkles, Trash2 } from "lucide-react";
import { DEFAULT_ZONE, ZONES, addDays, certaintyLabels, dayKey, formatDay, itemsForDay, itemsForWeek, moveToDay, validDay } from "@/lib/calendar-model";
import type { CalendarItem, Certainty, Kind, Status } from "@/lib/calendar-model";
import { demoAgenda } from "@/lib/storage";
import { createPlanningContext } from "@/lib/planning/availability";
import { toSpan } from "@/lib/planning/intervals";
import { hasReorganizationState, reorganizationClashes } from "@/lib/planning/reorganize-context";
import { AuthDialog, type AuthMode } from "./account";
import { AgendaList, TaskProgress, isTimed } from "./agenda-list";
import { CategoriesDialog, CategoryBalance } from "./categories";
import { ConnectorsDialog, ConnectorsPanel, connectorCallbackMessage } from "./connectors";
import { DevPanel } from "./dev-panel";
import { Modal, NewItem } from "./dialogs";
import { Header } from "./header";
import { Hourglass } from "./hourglass";
import { MonthCalendar } from "./month-calendar";
import { PlanningDialog } from "./planning-dialog";
import { canvasReservation, overlaps, reservationKey } from "./planning-format";
import { PreferencesDialog } from "./planning-preferences";
import { ReorganizeDialog } from "./reorganize-dialog";
import { PublicationConflictDialog, ReservationCard, ReservationDialog, taskTrackingTarget } from "./reservation-card";
import { TaskEstimateDialog, TaskInbox } from "./task-inbox";
import { ReportDialog, TrackingDialog, TrackingPanel, type TimeSelection } from "./tracking-panel";
import { WeekCanvas } from "./week-canvas";
import { addItem, changeItem, errorText, refreshAgenda, removeItem, replaceAgenda, resolveConflict, useAgenda, useClock } from "./use-agenda";
import { planningClient, usePlanning } from "./use-planning";
import { refreshSession, signOut, useSession, type Session } from "./use-session";

type Dialog = "new" | "demo" | "clear" | "categories" | "connectors" | "dev" | AuthMode | null;
type PlanningDialogState =
  | { kind: "search" | "replan"; taskId?: string }
  | { kind: "reorganize"; result?: boolean }
  | { kind: "preferences" | "report" }
  | { kind: "reservation" | "conflict"; id: string }
  | { kind: "estimate"; task: CalendarItem }
  | { kind: "tracking"; selection: TimeSelection };
// Resultado con el que vuelve el navegador del consentimiento de Google: /?connector=google&status=…
const noSubscription = () => () => {};
function callbackStatus() {
  const params = new URLSearchParams(window.location.search);
  return params.get("connector") === "google" ? params.get("status") : null;
}
export function Planner() {
  const session = useSession();
  return <PlannerView session={session} key={session.generation} />;
}
function PlannerView({ session }: { session: Session }) {
  const { items: agendaItems, categories, rules, connectors, ready, error, remote } = useAgenda();
  const client = useMemo(() => planningClient(session.generation, Boolean(session.user)), [session.generation, session.user]);
  const planning = usePlanning(client, session.generation, Boolean(session.user), session.status === "ready", agendaItems, connectors);
  const snapshot = planning.agenda.value;
  const canReorganize = snapshot && hasReorganizationState(snapshot);
  const lastPlan = canReorganize && snapshot.reorganization.last;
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
  const [plannerDialog, setPlannerDialog] = useState<PlanningDialogState | null>(null);
  const [inlinePlan, setInlinePlan] = useState(false);
  const planTrigger = useRef<HTMLElement | null>(null);
  const [notice, setNotice] = useState("");
  const [actionError, setActionError] = useState("");
  const oauthStatus = useSyncExternalStore(noSubscription, callbackStatus, () => null);
  const [handledStatus, setHandledStatus] = useState<string | null>(null);
  if (session.status === "ready" && oauthStatus && oauthStatus !== handledStatus) {
    setHandledStatus(oauthStatus);
    const outcome = connectorCallbackMessage(oauthStatus);
    setDialog(null); setNotice(outcome.ok ? outcome.text : ""); setActionError(outcome.ok ? "" : outcome.text);
  }
  // El resultado ya está en pantalla: se quita de la URL para que recargar no lo repita.
  useEffect(() => {
    if (session.status === "ready" && oauthStatus) window.history.replaceState(null, "", window.location.pathname + window.location.hash);
  }, [oauthStatus, session.status]);
  const readOnlySources = new Set((connectors?.sources ?? []).filter(s => s.syncMode === "readonly" || s.active === false).map(s => s.id));
  const targets = (connectors?.sources ?? []).filter(s => s.selected && s.active !== false && s.syncMode === "bidirectional")
    .map(s => ({ id: s.id, label: "Google · " + s.name }));
  const reservations = useMemo(() => snapshot?.reservations.filter(row => row.deletedAt == null) ?? [], [snapshot]);
  const publications = planning.publications.value ?? [];
  const sourceHealth = new Map((snapshot?.sources ?? []).map(source => [source.id, source]));
  const connectorStatus = connectors && { ...connectors, sources: connectors.sources.map(source => {
    const health = sourceHealth.get(source.id);
    const linked = publications.filter(row => row.sourceId === source.id);
    return { ...source, ...health, ...(planning.publications.value && !planning.publications.error ? {
      pendingPublications: linked.filter(row => row.state === "pending" || row.state === "error").length,
      publicationConflicts: linked.filter(row => row.state === "conflict").length,
    } : {}) };
  }) };
  const byReservation = new Map((snapshot?.publications ?? []).map(row => [row.reservationId, row]));
  for (const row of publications) byReservation.set(row.reservationId, row);
  const ordinaryConflicts = agendaItems.filter(i => i.syncStatus === "conflict").length;
  const attention = ordinaryConflicts + [...byReservation.values()].filter(row => row.state === "conflict" || row.state === "error").length
    + (connectors?.connections ?? []).filter(c => c.status !== "active").length;
  const byCanvasId = new Map(reservations.map(row => [reservationKey(row.id), row]));
  const clashes = useMemo(() => {
    if (!snapshot || !day) return new Set<string>();
    const commitments = createPlanningContext({ ...snapshot, publications: [] },
      { day, timeZone: zone, windows: [] }, new Date(0), 1).commitments;
    const newClashes = reorganizationClashes(snapshot);
    return new Set(reservations.filter(row => {
      const span = toSpan(row);
      return newClashes.has(row.id) || commitments.some(busy => busy.start < span.end && span.start < busy.end)
        || reservations.some(other => other.id !== row.id && overlaps(row, other))
        || snapshot.publications.some(publication => publication.reservationId !== row.id && publication.state === "conflict"
          && publication.conflictIntervals?.some(interval => overlaps(row, interval)));
    }).map(row => row.id));
  }, [day, zone, snapshot, reservations]);
  const items = [...(snapshot?.items ?? agendaItems), ...reservations.map(row =>
    canvasReservation(row, clashes.has(row.id) || byReservation.get(row.id)?.state === "conflict"))];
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
  const demo = session.status === "ready" && !session.user;
  const planningReady = ready && !!snapshot && !planning.agenda.error && !error;
  function resetFilters() { setKind("all"); setStatus("all"); setCertainty("all"); setPickedCategory("all"); }
  function navigate(date: string) { if (validDay(date)) { setPicked(date === today ? "" : date); setNotice(""); } }
  function changeZone(nextZone: string) {
    setZone(nextZone);
    if (now !== null && picked && picked === dayKey(now, nextZone)) setPicked("");
  }
  const closeSecondary = useCallback(() => { setPicked(""); }, []);
  function openDay(date: string) { navigate(date); setWeekly(false); }
  function openDialog(next: Dialog) { setDialog(next); setActionError(""); setNotice(""); }
  function openPlanner(view: PlanningDialogState) {
    planTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setInlinePlan(false);
    setPlannerDialog(view);
  }
  function closePlanner() {
    setPlannerDialog(null); setInlinePlan(false);
    if (inlinePlan) {
      const trigger = planTrigger.current;
      window.requestAnimationFrame(() => { if (trigger?.isConnected) trigger.focus(); });
    }
  }
  function showPlanDay(instant: string, timeZone: string) {
    changeZone(timeZone);
    const target = dayKey(instant, timeZone);
    setPicked(now !== null && target === dayKey(now, timeZone) ? "" : target);
    setWeekly(true);
  }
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
  const isReservation = (item: CalendarItem) => byCanvasId.has(item.id);
  const eventCount = period.filter(item => !isReservation(item) && isTimed(item)).length;
  const blocks = period.filter(i => isReservation(i) || (i.kind === "event" && !isTimed(i))).length;
  const tasks = period.filter(i => i.kind === "task").length;
  const rowProps = {
    categories, remote, today, zone, ...actions, isReservation,
    renderItem: (item: CalendarItem) => {
      const reservation = byCanvasId.get(item.id);
      return reservation ? <ReservationCard {...{ reservation, zone, categories }} publication={byReservation.get(reservation.id)}
        clash={clashes.has(reservation.id)} open={() => openPlanner({ kind: "reservation", id: reservation.id })}
        track={() => openPlanner({ kind: "tracking", selection: { target: { reservationId: reservation.id, taskId: reservation.taskId, title: reservation.title, categoryId: reservation.categoryId, timeZone: reservation.timeZone } } })} /> : null;
    },
    extraActions: (item: CalendarItem) => item.kind === "task" ? <>
      <button onClick={() => openPlanner({ kind: "estimate", task: item })}>Estimación y vencimiento</button>
      <button onClick={() => openPlanner({ kind: "tracking", selection: { target: taskTrackingTarget(item, zone) } })}>Tiempo</button>
    </> : !item.sourceId ? <button onClick={() => void run(() => changeItem(item.id, current => ({ ...current, busy: current.busy === false })),
      "Disponibilidad del evento actualizada.")}>{item.busy === false ? "Marcar ocupado" : "Marcar libre"}</button> : null,
  };
  const selectedReservation = plannerDialog?.kind === "reservation" ? reservations.find(row => row.id === plannerDialog.id) : undefined;
  const conflict = plannerDialog?.kind === "conflict" ? publications.find(row => row.reservationId === plannerDialog.id) : undefined;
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
          {[...new Set([...ZONES, zone])].map(z => <option key={z}>{z}</option>)}</select><ChevronDown /></label>
          <button className="primary" disabled={!ready || !!error} onClick={() => openDialog("new")}><Plus />Nuevo elemento</button></div>
      </div>
      {demo && <p className="account-hint"><Info /><span>{session.message ?? "Modo demo local. Los datos se guardan en este navegador."}</span>
        {guest && <><button className="text-btn" onClick={() => openDialog("register")}>Crear cuenta limpia</button>
          <button className="text-btn" onClick={() => openDialog("login")}>Iniciar sesión</button></>}</p>}
      {session.status === "error" && <p className="error" role="alert">{session.message} <button className="text-btn" onClick={refreshSession}>Reintentar</button></p>}
      {error && <p className="error" role="alert">{error} <button className="text-btn" onClick={refreshAgenda}>Reintentar</button></p>}
      {actionError && !dialog && <p className="error" role="alert">{actionError}</p>}
      <div className="notice" role="status">{notice && <><Check />{notice}<button onClick={() => setNotice("")} aria-label="Cerrar aviso">×</button></>}</div>
      <div className="workspace"><div className="agenda-main">
        <div className="agenda-heading"><h2>{weekly ? "Vista semanal" : "Mi agenda"}</h2><div className="day-nav">
          <button disabled={!day} aria-label="Día anterior" title="Día anterior" onClick={() => navigate(addDays(day,-1))}><ChevronLeft /></button>
          <button onClick={() => navigate(today)}>Hoy</button>
          <button disabled={!day} aria-label="Día siguiente" title="Día siguiente" onClick={() => navigate(addDays(day,1))}><ChevronRight /></button>
          <label className="jump" title="Ir a fecha exacta"><CalendarDays /><input aria-label="Ir a fecha exacta" type="date" value={day} onClick={e => { try { e.currentTarget.showPicker(); } catch { /* Selector nativo. */ } }} onChange={e => navigate(e.target.value)} /></label>
        </div></div>
        {session.status === "ready" && <div className="planning-toolbar" data-week-keep-open>
          <button className="secondary" disabled={!day || !planningReady} onClick={() => openPlanner({ kind: "search" })}>Buscar hueco</button>
          <button className="secondary" disabled={!day || !planningReady} onClick={() => openPlanner({ kind: "replan" })}>Replanificar</button>
          <button className="secondary reorganize-trigger" disabled={!planningReady || !canReorganize || now === null}
            onClick={() => openPlanner({ kind: "reorganize" })}><Shuffle />Reorganizar hoy</button>
          <button className="secondary" disabled={!planningReady} onClick={() => openPlanner({ kind: "preferences" })}>Franja habitual</button>
          <button className="secondary" disabled={!day} onClick={() => openPlanner({ kind: "report" })}>Radiografía semanal</button>
        </div>}
        {planningReady && !canReorganize && <p className="planning-warning" role="status">
          Faltan datos para reorganizar hoy. <button className="text-btn" onClick={planning.refresh}>Actualizar la agenda</button></p>}
        {planningReady && lastPlan && <div className="reorganize-last" data-week-keep-open>
          <span>{lastPlan.action === "apply" ? "Última reorganización" : "Reorganización deshecha"} · {formatDay(dayKey(lastPlan.at, lastPlan.timeZone), { day: "numeric", month: "short" })}</span>
          <button className="text-btn" onClick={() => openPlanner({ kind: "reorganize", result: true })}>
            {lastPlan.action === "apply" ? "Ver cambios y deshacer" : "Ver resultado"}</button>
        </div>}
        {planning.agenda.error && <p className="error" role="alert">{planning.agenda.error} <button className="text-btn" onClick={planning.refresh}>Recargar planificación</button></p>}
        {planning.publications.error && <p className="error" role="alert">{planning.publications.error} <button className="text-btn" onClick={planning.refresh}>Recargar publicaciones</button></p>}
        <div className="filter-bar"><div className="pills" role="group" aria-label="Tipo de elemento visible">{([["all","Todo"],["event","Eventos"],["task","Tareas"]] as const).map(([v,l]) =>
          <button key={v} aria-pressed={kind===v} onClick={() => setKind(v)}>{l}</button>)}</div>
          <button className="filter-btn" aria-expanded={filters} onClick={() => setFilters(!filters)}><SlidersHorizontal />Filtros{(status!=="all" || certainty!=="all" || category!=="all") && <i />}</button></div>
        {filters && <div className="filters"><label>Estado<select aria-label="Estado" value={status} onChange={e => setStatus(e.target.value as typeof status)}><option value="all">Todos</option><option value="open">Pendientes</option><option value="done">Hechos</option></select></label>
          <label>Certeza<select aria-label="Certeza" value={certainty} onChange={e => setCertainty(e.target.value as typeof certainty)}><option value="all">Todas</option>{Object.entries(certaintyLabels).map(([v,l]) => <option key={v} value={v}>{l}</option>)}</select></label>
          <label>Categoría<select aria-label="Categoría" value={category} onChange={e => setPickedCategory(e.target.value)}><option value="all">Todas</option>{categories.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}<option value="none">Sin clasificar</option></select></label>
          {hasFilters && <button className="text-btn" onClick={resetFilters}>Restablecer</button>}</div>}
        {snapshot && (plannerDialog?.kind === "search" || plannerDialog?.kind === "replan") &&
          <PlanningDialog key={plannerDialog.kind + "/" + (plannerDialog.taskId ?? "")} mode={plannerDialog.kind} initialTaskId={plannerDialog.taskId} {...{ day, snapshot, categories, client }}
            inline={inlinePlan} refresh={planning.refresh} close={closePlanner} locate={(instant, timeZone) => {
              showPlanDay(instant, timeZone); closePlanner();
            }} compare={(instant, timeZone) => { showPlanDay(instant, timeZone); setInlinePlan(true); }} />}
        {session.status === "error" ? null : !day || !ready ? <p className="empty-row" aria-busy="true">Cargando agenda…</p> : weekly ? <WeekCanvas
          days={weekDays} day={day} hasFilters={hasFilters} dialogOpen={dialog !== null || (plannerDialog !== null && !inlinePlan)}
          onSelectDay={navigate} onCloseSecondary={closeSecondary} onOpenDay={openDay} onResetFilters={resetFilters}
          {...rowProps} /> : (visible.length ? <AgendaList {...{items:visible,day,...rowProps}} /> :
          <div className="empty"><CalendarCheck/><h3>{hasFilters ? "Sin coincidencias" : "Tienes el día libre"}</h3>
            <p>{hasFilters ? "Prueba con otros filtros para ver más elementos." : "Añade un evento o una tarea para este día."}</p>
            <button className="secondary" disabled={!!error} onClick={() => hasFilters ? resetFilters() : openDialog("new")}>{hasFilters ? "Restablecer filtros" : "Nuevo elemento"}</button></div>)}
      </div><aside>
        {day && <MonthCalendar key={day} {...{day,today,zone,items,select:navigate}} />}
        <TaskProgress items={period} weekly={weekly}/>
        <CategoryBalance items={period} categories={categories} weekly={weekly} manage={() => openDialog("categories")} />
        {planningReady && snapshot && <TaskInbox snapshot={snapshot} zone={zone}
          edit={task => openPlanner({ kind: "estimate", task })} search={taskId => openPlanner({ kind: "search", taskId })}
          track={task => openPlanner({ kind: "tracking", selection: { target: taskTrackingTarget(task, zone) } })} />}
        {session.status === "ready" && <TrackingPanel measurements={planning.tracking.value} error={planning.tracking.error}
          open={measurementId => openPlanner({ kind: "tracking", selection: { measurementId } })} retry={planning.refresh} />}
        {remote && ready && <ConnectorsPanel state={connectorStatus} conflicts={ordinaryConflicts} manage={() => openDialog("connectors")}
          notify={(message, failed) => { setNotice(failed ? "" : message); setActionError(failed ? message : ""); void planning.refresh(); }} />}
        {publications.some(row => row.conflict || row.error) && <section className="panel" data-week-keep-open aria-label="Publicaciones por revisar">
          <div className="panel-cap">Publicaciones por revisar</div>
          <ul className="inbox-list">{publications.filter(row => row.conflict || row.error).map(row => <li key={row.reservationId}>
            <strong>{row.conflict?.local?.title ?? row.conflict?.remote?.title ?? reservations.find(item => item.id === row.reservationId)?.title ?? "Reserva"} · {row.calendarName}</strong>
            {row.error && <p className="planning-warning">{row.error}</p>}
            {row.conflict && <button className="text-btn" onClick={() => openPlanner({ kind: "conflict", id: row.reservationId })}>Resolver conflicto</button>}
            {!row.conflict && <button className="text-btn" onClick={() => openDialog("connectors")}>Revisar calendario</button>}
          </li>)}</ul>
        </section>}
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
    {dialog === "connectors" && session.user && <ConnectorsDialog state={connectorStatus} categories={categories} close={() => setDialog(null)} />}
    {dialog === "dev" && session.user?.role === "developer" && <DevPanel selfId={session.user.id} close={() => setDialog(null)} />}
    {snapshot && plannerDialog?.kind === "preferences" && <PreferencesDialog preferences={snapshot.preferences} close={closePlanner}
      save={async value => { await client.preferences(value); await planning.refresh(); }} />}
    {snapshot && now !== null && plannerDialog?.kind === "reorganize" && <ReorganizeDialog
      {...{ snapshot, client, now, clashes }} initialResult={!!plannerDialog.result} close={closePlanner}
      reload={planning.reload} readError={planning.agenda.error} estimate={task => setPlannerDialog({ kind: "estimate", task })}
      locate={(instant, timeZone) => { resetFilters(); showPlanDay(instant, timeZone); closePlanner(); }} />}
    {plannerDialog?.kind === "estimate" && <TaskEstimateDialog task={plannerDialog.task} zone={zone} close={closePlanner} />}
    {plannerDialog?.kind === "tracking" && <TrackingDialog selection={plannerDialog.selection} measurements={planning.tracking.value}
      client={client} refresh={planning.refresh} close={closePlanner} />}
    {plannerDialog?.kind === "report" && <ReportDialog {...{ client, day, zone, categories }} close={closePlanner} />}
    {snapshot && selectedReservation && <ReservationDialog reservation={selectedReservation}
      publication={byReservation.get(selectedReservation.id)} details={publications.find(row => row.reservationId === selectedReservation.id)}
      {...{ snapshot, client }} connectors={connectorStatus} refresh={planning.refresh} close={closePlanner}
      resolve={() => openPlanner({ kind: "conflict", id: selectedReservation.id })} />}
    {conflict && <PublicationConflictDialog publication={conflict} {...{ client, zone }} refresh={planning.refresh} close={closePlanner} />}
    {((plannerDialog?.kind === "reservation" && !selectedReservation) || (plannerDialog?.kind === "conflict" && !conflict)) &&
      <Modal title="La reserva cambió" close={closePlanner}><p>La reserva o el conflicto ya no está disponible. Vuelve al lienzo para consultar el estado actual.</p>
        <div className="dialog-foot"><button className="primary" onClick={closePlanner}>Volver al lienzo</button></div>
      </Modal>}
  </>;
}
