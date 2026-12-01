import { useState } from "react";
import { ChevronLeft, ChevronRight, CalendarDays } from "lucide-react";
import { addDays, formatDay, itemsForDay, weekStart, type CalendarItem } from "@/lib/calendar-model";

const weekdays = ["L", "M", "X", "J", "V", "S", "D"];
export function MonthCalendar({ day, today, zone, items, select }: {
  day: string; today: string; zone: string; items: CalendarItem[]; select: (date: string) => void;
}) {
  const [month, setMonth] = useState(day.slice(0,7) + "-01");
  const first = weekStart(month);
  const next = addDays(month, 32).slice(0,7) + "-01";
  const cells = Math.ceil((Date.parse(next) - Date.parse(first)) / 604800000) * 7;
  return <section className="panel month-panel" aria-label="Calendario mensual"><div className="panel-cap"><CalendarDays />Calendario</div>
    <div className="month-heading"><h2>{formatDay(month, {month:"long", year:"numeric"}).replace(" de ", " ")}</h2>
      <div className="arrows"><button aria-label="Mes anterior" onClick={() => setMonth(addDays(month,-1).slice(0,7)+"-01")}><ChevronLeft /></button>
      <button aria-label="Mes siguiente" onClick={() => setMonth(next)}><ChevronRight /></button></div></div>
    <div className="month-grid">{weekdays.map(d => <span className="weekday" key={d}>{d}</span>)}
      {Array.from({ length: cells }, (_,i) => {
        const date = addDays(first,i);
        const has = itemsForDay(items,date,zone).length > 0;
        return <button key={date} className={[date===day?"selected":"", date===today?"today":"", !date.startsWith(month.slice(0,7))?"outside":""].join(" ")}
          aria-pressed={date===day} aria-current={date===today?"date":undefined} aria-label={formatDay(date,{dateStyle:"full"}) + (has?", con actividad":"")}
          onClick={() => select(date)}>{Number(date.slice(8))}{has && <i />}</button>;
      })}</div>
    <div className="calendar-legend"><i /> Con actividad</div>
  </section>;
}
