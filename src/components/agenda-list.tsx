"use client";
import { useState } from "react";
import { ArrowRight, CalendarArrowUp, CalendarDays, Check, ChevronRight, CircleCheck, Clock3, Focus, Layers, ListChecks, MoreHorizontal, PanelsTopLeft } from "lucide-react";
import { addDays, certaintyLabels, dayKey, formatDay, localTime, occursOn, validDay, type CalendarItem } from "@/lib/calendar-model";
import type { LifeCategory } from "@/lib/categories";
import { CategoryChip } from "./categories";

export type RowActions = { toggle: (id: string) => void; move: (id: string, target: string) => void; categorize: (id: string, categoryId: string | null) => void };
type ListProps = RowActions & { items: CalendarItem[]; categories: LifeCategory[]; remote: boolean; day: string; today: string; zone: string };
const shortDate = (day: string) => formatDay(day, { day: "numeric", month: "short" });
export const isTimed = (item: CalendarItem) => item.kind === "event" && !!item.schedule && !validDay(item.schedule.start);
export function AgendaList({ items, categories, remote, day, today, zone, toggle, move, categorize }: ListProps) {
  const sections = [
    { title:"Eventos con horario", cls:"lavender", icon: Clock3, items: items.filter(isTimed) },
    { title:"Todo el día / bloques", cls:"peach", icon: Layers, items: items.filter(i => i.kind === "event" && !isTimed(i)) },
    { title:"Tareas y vencimientos", cls:"mint", icon: ListChecks, items: items.filter(i => i.kind === "task") },
  ];
  return <div className="sections">{sections.map(section => <section key={section.title}>
    <div className={"section-head " + section.cls}><section.icon /><h3>{section.title}</h3><span className="count">{section.items.length}</span></div>
    {!section.items.length && <p className="empty-row">Sin elementos en esta sección.</p>}
    <div className="rows">{section.items.map((item, index) => <AgendaRow key={item.id} {...{ item, index, categories, remote, day, today, zone, move, toggle, categorize }} />)}</div>
  </section>)}</div>;
}
export function AgendaRow({ item, index, categories, remote, day, today, zone, toggle, move, categorize }: Omit<ListProps,"items"> & {item: CalendarItem; index: number}) {
  const [expanded, setExpanded] = useState(false);
  const s = item.schedule;
  const isTask = item.kind === "task";
  const date = s?.start && occursOn(item,day,zone) ? s.start : item.deadline;
  const timed = date && !validDay(date);
  const tone = isTask ? "mint" : !timed ? "peach" : ["lavender","sky","peach"][index % 3];
  const Icon = isTask ? ListChecks : !timed ? Layers : [Focus, PanelsTopLeft, CalendarDays][index % 3];
  const deadlineToday = item.deadline && dayKey(item.deadline, zone) === day;
  let label = isTask ? (deadlineToday ? "Vencimiento" : "Tarea") : timed ? "Evento" : "Todo el día";
  if (deadlineToday && item.deadline && !validDay(item.deadline) && date !== item.deadline) {
    label = "Vence a las " + localTime(item.deadline, zone);
  }
  if (!timed && s?.end && validDay(s.end)) {
    const last = s.endExclusive ? addDays(s.end, -1) : s.end;
    if (last !== s.start) label = shortDate(s.start) + " – " + shortDate(last);
  }
  const daySuffix = (instant: string) => dayKey(instant,zone) === day ? "" : " · " + shortDate(dayKey(instant,zone));
  const baseDay = dayKey(s?.start ?? item.deadline ?? day, s?.timeZone ?? zone);
  const tomorrow = addDays(today,1);
  const category = categories.find(c => c.id === item.categoryId);
  function reschedule(target: string) { move(item.id,target); setExpanded(false); }
  return <article className={"item " + tone + (item.status === "done" ? " done" : "")}>
    <div className="item-core">
      {timed && <div className="time-col"><strong>{localTime(date,zone)}{daySuffix(date)}</strong>
        {s?.end && !validDay(s.end) && <small>{localTime(s.end,zone)}{daySuffix(s.end)}</small>}</div>}
      {isTask ? <button className="task-check" aria-label={(item.status === "done" ? "Reabrir " : "Completar ") + item.title}
        aria-pressed={item.status === "done"} onClick={() => toggle(item.id)}>{item.status === "done" && <Check />}</button>
        : <span className="item-icon"><Icon /></span>}
      <div className="item-content"><strong className="item-title">{item.title}</strong>
        <div className="item-meta"><span>{label}</span><b>·</b><span className={"badge " + item.certainty}><i />{certaintyLabels[item.certainty]}</span><CategoryChip category={category} /></div></div>
      <div className="row-tools"><button className="direct-move" title="Reprogramar a mañana" aria-label={"Reprogramar a mañana: " + item.title} onClick={() => reschedule(tomorrow)}><CalendarArrowUp /></button>
        <button title="Opciones de fecha" aria-expanded={expanded} aria-label={"Opciones de fecha: " + item.title} onClick={() => setExpanded(!expanded)}><MoreHorizontal /></button></div>
    </div>
    {expanded && <div className="reschedule"><span>Reprogramar</span><button onClick={() => reschedule(tomorrow)}>Mañana <ArrowRight /></button>
      <button onClick={() => reschedule(addDays(baseDay,3))}>+3 días</button>
      <input type="date" aria-label={"Fecha concreta para " + item.title} defaultValue={baseDay} onChange={e => { if (validDay(e.target.value)) reschedule(e.target.value); }} />
      <select className="row-category" aria-label={"Categoría de " + item.title} value={category?.id ?? ""} onChange={e => { categorize(item.id, e.target.value || null); setExpanded(false); }}>
        <option value="">{remote ? "Categoría automática" : "Sin clasificar"}</option>{categories.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}</select></div>}
  </article>;
}
export function TaskProgress({ items, weekly }: {items: CalendarItem[]; weekly: boolean}) {
  const tasks = items.filter(i => i.kind === "task"), done = tasks.filter(i => i.status === "done").length;
  const percent = tasks.length ? Math.round(100 * done / tasks.length) : 0;
  return <section className="panel progress-panel"><div className="panel-cap"><CircleCheck />Progreso {weekly ? "semanal" : "del día"}</div>
    <div className="progress-summary"><strong>{done}<span> / {tasks.length}</span></strong><span>tareas hechas</span></div>
    <progress max={100} value={percent} aria-label="Tareas completadas" />
  </section>;
}
export function WeekHeading({ day, count, open }: { day: string; count: number; open: () => void }) {
  return <button className="week-heading" onClick={open}><strong>{formatDay(day,{weekday:"long",day:"numeric",month:"short"})}</strong>
    <span>{count} {count===1?"elemento":"elementos"} <ChevronRight /></span></button>;
}
