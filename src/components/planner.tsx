"use client";
import { useState } from "react";
import { AlignLeft, CalendarCheck, CalendarDays, CalendarRange, Check, ChevronDown, ChevronLeft, ChevronRight, Clock3, Code2, Database, Globe2, Layers, ListChecks, Plus, RotateCcw, SlidersHorizontal, Sparkles, Trash2 } from "lucide-react";
import { DEFAULT_ZONE, ZONES, addDays, certaintyLabels, dayKey, formatDay, itemsForDay, itemsForWeek, moveToDay, validDay } from "@/lib/calendar-model";
import type { CalendarItem, Certainty, Kind, Status } from "@/lib/calendar-model";
import { demoAgenda } from "@/lib/storage";
import { AgendaList, AgendaRow, TaskProgress, WeekHeading, isTimed } from "./agenda-list";
import { Modal, NewItem } from "./dialogs";
import { Header } from "./header";
import { Hourglass } from "./hourglass";
import { MonthCalendar } from "./month-calendar";
import { errorText, saveAgenda, useAgenda, useClock } from "./use-agenda";

type Dialog = "new" | "demo" | "clear" | null;
export function Planner() {
  const { items, ready, error } = useAgenda();
  const now = useClock();
  const [zone, setZone] = useState(DEFAULT_ZONE);
  const today = now === null ? "" : dayKey(now,zone);
  const [picked, setPicked] = useState("");
  const day = picked || today;
  const [weekly, setWeekly] = useState(false);
  const [kind, setKind] = useState<Kind | "all">("all");
  const [status, setStatus] = useState<Status | "all">("all");
  const [certainty, setCertainty] = useState<Certainty | "all">("all");
  const [filters, setFilters] = useState(false);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [notice, setNotice] = useState("");
  const [actionError, setActionError] = useState("");
  const days = day ? itemsForWeek(items, day, zone) : [];
  const daily = day ? itemsForDay(items, day, zone) : [];
  const period = weekly ? [...new Map(days.flatMap(d => d.items.map(i => [i.id, i] as const))).values()] : daily;
  const matches = (i: CalendarItem) => (kind === "all" || kind === i.kind) && (status === "all" || status === i.status) && (certainty === "all" || certainty === i.certainty);
  const visible = daily.filter(matches);
  const hasFilters = kind !== "all" || status !== "all" || certainty !== "all";
  function resetFilters() { setKind("all"); setStatus("all"); setCertainty("all"); }
  function navigate(date: string) { if (validDay(date)) { setPicked(date === today ? "" : date); setNotice(""); } }
  function openDialog(next: Dialog) { setDialog(next); setActionError(""); setNotice(""); }
  async function save(change: CalendarItem[] | ((current: CalendarItem[]) => CalendarItem[]), message: string) {
    await saveAgenda(change); setNotice(message); setActionError("");
  }
  async function updateOne(id: string, transform: (item: CalendarItem) => CalendarItem, message: string) {
    try { await save(current => {
      if (!current.some(i => i.id === id)) throw new Error("Este elemento ya no está en la agenda.");
      return current.map(i => i.id === id ? transform(i) : i);
    }, message); } catch (reason) { setActionError(errorText(reason)); }
  }
  const actions = {
    toggle: (id: string) => updateOne(id, i => ({ ...i, status: i.status === "done" ? "open" : "done" }), "Estado de la tarea actualizado."),
    move: (id: string, target: string) => updateOne(id, i => moveToDay(i,target,zone), "Reprogramado al " + formatDay(target,{dateStyle:"long"}) + "."),
  };
  async function replace() {
    try {
      const demo = dialog === "demo";
      await save(demo ? demoAgenda(today,zone) : [], demo ? "Agenda demo cargada." : "Agenda vacía.");
      setPicked(""); resetFilters(); setDialog(null);
    } catch (reason) { setActionError(errorText(reason)); }
  }
  const eventCount = period.filter(isTimed).length;
  const blocks = period.filter(i => i.kind === "event" && !isTimed(i)).length;
  const tasks = period.filter(i => i.kind === "task").length;
  return <><a href="#agenda" className="skip">Ir a la agenda</a><Header />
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
        <div className="toolbar-right"><label className="zone-select"><Globe2 /><select aria-label="Zona horaria de visualización" value={zone} onChange={e => setZone(e.target.value)}>
          {ZONES.map(z => <option key={z}>{z}</option>)}</select><ChevronDown /></label>
          <button className="primary" disabled={!ready || !!error} onClick={() => openDialog("new")}><Plus />Nuevo elemento</button></div>
      </div>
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
          <button className="filter-btn" aria-expanded={filters} onClick={() => setFilters(!filters)}><SlidersHorizontal />Filtros{(status!=="all" || certainty!=="all") && <i />}</button></div>
        {filters && <div className="filters"><label>Estado<select aria-label="Estado" value={status} onChange={e => setStatus(e.target.value as typeof status)}><option value="all">Todos</option><option value="open">Pendientes</option><option value="done">Hechos</option></select></label>
          <label>Certeza<select aria-label="Certeza" value={certainty} onChange={e => setCertainty(e.target.value as typeof certainty)}><option value="all">Todas</option>{Object.entries(certaintyLabels).map(([v,l]) => <option key={v} value={v}>{l}</option>)}</select></label>
          {hasFilters && <button className="text-btn" onClick={resetFilters}>Restablecer</button>}</div>}
        {!day || !ready ? <p className="empty-row" aria-busy="true">Cargando agenda…</p> : weekly ? <div className="week-list">{days.map(d => {
          const list = d.items.filter(matches);
          return <section key={d.day}><WeekHeading day={d.day} count={list.length} open={() => { navigate(d.day); setWeekly(false); }}/>
            {list.length ? <div className="rows">{list.map((item,index) => <AgendaRow key={item.id} {...{item,index,day:d.day,today,zone,...actions}} />)}</div>
              : <p className="week-empty">{hasFilters ? "Sin coincidencias." : "Sin elementos."}</p>}</section>;
        })}</div> : (visible.length ? <AgendaList {...{items:visible,day,today,zone,...actions}} /> :
          <div className="empty"><CalendarCheck/><h3>{hasFilters ? "Sin coincidencias" : "Tienes el día libre"}</h3>
            <p>{hasFilters ? "Prueba con otros filtros para ver más elementos." : "Añade un evento o una tarea para este día."}</p>
            <button className="secondary" disabled={!!error} onClick={() => hasFilters ? resetFilters() : openDialog("new")}>{hasFilters ? "Restablecer filtros" : "Nuevo elemento"}</button></div>)}
      </div><aside>
        {day && <MonthCalendar key={day} {...{day,today,zone,items,select:navigate}} />}
        <TaskProgress items={period} weekly={weekly}/>
        <details className="panel data-panel"><summary><Database />Datos de la agenda<ChevronDown /></summary>
          <p>Guardados en este navegador.</p><button className="secondary" onClick={() => openDialog("demo")}><RotateCcw />Cargar agenda demo</button>
          <button className="secondary" onClick={() => openDialog("clear")}><Trash2 />Vaciar agenda</button></details>
      </aside></div>
      <details className="tech"><summary><Code2 />Cómo está construida<ChevronDown /></summary><div>
        <p><strong>Hora civil y DST.</strong> Cada hora se resuelve en su zona IANA. El formulario detecta las horas inexistentes y ambiguas y pide elegir otra.</p>
        <p><strong>Intervalos.</strong> Las fechas de día completo conservan su día civil. Con <code>endExclusive</code>, el instante o la fecha de fin queda fuera del bloque.</p>
        <p><strong>Persistencia.</strong> CalendarRepository aísla el modelo del almacenamiento local. Una evolución con Auth podría guardar agendas por usuario en PostgreSQL y cachear consultas en Redis.</p>
      </div></details>
    </main><footer><span><span className="tiny-mark"/>TimeTuck</span><a className="made-by" href="https://portfolio.51.170.62.89.sslip.io" target="_blank" rel="noreferrer" aria-label="Made by DM · Landing page"><span>Made by</span><span className="made-by-mark" aria-hidden="true"><Sparkles /></span><strong>DM</strong></a></footer>
    {dialog === "new" && <NewItem day={day} zone={zone} close={() => setDialog(null)} save={async item => {
      await save(current => [...current,item], "Elemento añadido.");
      if (item.schedule) setPicked(dayKey(item.schedule.start,zone) === today ? "" : dayKey(item.schedule.start,zone));
      resetFilters();
    }} />}
    {(dialog==="demo" || dialog==="clear") && <Modal title={dialog==="demo"?"Cargar agenda demo":"Vaciar agenda"} close={() => setDialog(null)}>
      <p>{dialog==="demo"?"Se sustituirá la agenda actual por ejemplos a partir de hoy.":"Se quitarán todos los eventos y tareas de este navegador."}</p>
      {actionError && <p className="error" role="alert">{actionError}</p>}<div className="dialog-foot"><button className="secondary" onClick={() => setDialog(null)}>Cancelar</button>
        <button className="primary" onClick={replace}>{dialog==="demo"?"Cargar demo":"Vaciar agenda"}</button></div></Modal>}
  </>;
}
