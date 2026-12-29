"use client";
import { useState } from "react";
import { ListChecks } from "lucide-react";
import { validDay, wallTimeInstant, ZONES, type CalendarItem } from "@/lib/calendar-model";
import { taskPendingMinutes } from "@/lib/planning";
import type { PlanningSnapshot } from "@/lib/planning-model";
import { Modal } from "./dialogs";
import { deadlineText, localDateTime, minutesText } from "./planning-format";
import { changeItem, errorText } from "./use-agenda";

export function TaskInbox({ snapshot, zone, edit, search, track }: {
  snapshot: PlanningSnapshot; zone: string; edit: (task: CalendarItem) => void; search: (id: string) => void; track: (task: CalendarItem) => void;
}) {
  const tasks = snapshot.items.filter(item => item.kind === "task" && item.status === "open")
    .map(task => {
      const { schedule } = task;
      const legacy = schedule?.end && !validDay(schedule.start) && !validDay(schedule.end)
        ? Math.max(0, Date.parse(schedule.end) - Date.parse(schedule.start)) : 0;
      const reserved = snapshot.reservations.reduce((total, row) => row.taskId === task.id && !row.deletedAt
        ? total + Date.parse(row.end) - Date.parse(row.start) : total, legacy) / 60_000;
      return { task, pending: taskPendingMinutes(snapshot, task), reserved };
    }).filter(row => row.pending === null || row.pending > 0);
  return <section className="panel planning-inbox" aria-label="Bandeja de planificación" data-week-keep-open>
    <div className="panel-cap"><ListChecks />Por planificar</div>
    {!tasks.length && <p className="hint">No quedan tareas por planificar.</p>}
    <ul className="inbox-list">{tasks.map(({ task, pending, reserved }) => <li key={task.id}>
      <strong>{task.title}</strong>
      <p className="hint">{deadlineText(task, zone)}</p>
      <p>{pending === null ? "Por estimar · " + minutesText(reserved) + " reservados" : "Por colocar · " + minutesText(pending) + " de " + minutesText(task.estimateMinutes!)}</p>
      <div className="planning-actions"><button className="text-btn" onClick={() => edit(task)}>{pending === null ? "Estimar" : "Editar tarea"}</button>
        <button className="text-btn" disabled={pending !== null && pending < 1} onClick={() => search(task.id)}>Buscar hueco</button>
        <button className="text-btn" onClick={() => track(task)}>Tiempo</button></div>
    </li>)}</ul>
  </section>;
}

export function TaskEstimateDialog({ task, zone, close }: { task: CalendarItem; zone: string; close: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const initialZone = task.deadlineZone ?? zone;
  const [deadlineZone, setZone] = useState(initialZone);
  const [precision, setPrecision] = useState(task.deadline ? validDay(task.deadline) ? "day" : "instant" : "none");
  const civil = task.deadline && !validDay(task.deadline) ? localDateTime(task.deadline, initialZone) : task.deadline ?? "";
  return <Modal title={"Planificar · " + task.title} close={close}><form className="form" onSubmit={async event => {
    event.preventDefault();
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    const estimate = String(fields.get("estimate") ?? "");
    const value = String(fields.get("deadline") ?? "");
    setBusy(true); setError("");
    try {
      const deadline = precision === "none" ? null : precision === "day" ? value
        : value === civil && deadlineZone === initialZone && task.deadline ? task.deadline
          : wallTimeInstant(value.slice(0, 10), value.slice(11, 16), deadlineZone);
      await changeItem(task.id, item => ({ ...item, estimateMinutes: estimate === "" ? null : Number(estimate), deadline,
        deadlineZone: deadline ? deadlineZone : null }));
      close();
    } catch (reason) { setError(errorText(reason)); }
    finally { setBusy(false); }
  }}>
    <label>Estimación (min)<input type="number" step={1} min={1} max={2147483647} name="estimate" defaultValue={task.estimateMinutes ?? ""} /></label>
    <label>Tipo de vencimiento<select value={precision} onChange={event => setPrecision(event.target.value)}><option value="none">Sin vencimiento</option>
      <option value="day">Al final de un día</option><option value="instant">A una hora concreta</option></select></label>
    {precision !== "none" && <>
      <label>Vencimiento<input name="deadline" key={precision} type={precision === "day" ? "date" : "datetime-local"} required
        defaultValue={precision === "day" ? civil.slice(0, 10) : civil.includes("T") ? civil : ""} /></label>
      <label>Zona del vencimiento<select value={deadlineZone} onChange={event => setZone(event.target.value)}>
        {[...new Set([...ZONES, initialZone])].map(value => <option key={value}>{value}</option>)}</select></label>
    </>}
    {error && <p className="error" role="alert">{error}</p>}
    <div className="dialog-foot"><button className="primary" disabled={busy}>Guardar tarea</button></div>
  </form></Modal>;
}
