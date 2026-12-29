"use client";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { CalendarDays, CheckSquare, Plus, X } from "lucide-react";
import { ZONES, certaintyLabels, validDay, wallTimeInstant } from "@/lib/calendar-model";
import type { CalendarItem, Certainty, Kind } from "@/lib/calendar-model";
import type { LifeCategory } from "@/lib/categories";
import { errorText } from "./use-agenda";

function cycleTab(event: KeyboardEvent<HTMLDialogElement>) {
  if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;
  const controls = [...event.currentTarget.querySelectorAll<HTMLElement>("button,input,select,textarea,summary,a[href],[tabindex]")]
    .filter(node => node.tabIndex >= 0 && !node.matches(":disabled") && node.getClientRects().length);
  const first = controls[0], last = controls.at(-1);
  if (first && last && event.target === (event.shiftKey ? first : last)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}

export function Modal({ title, children, close, wide, cycleFocus }: {
  title: string; children: ReactNode; close: () => void; wide?: boolean; cycleFocus?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    const trigger = document.activeElement;
    dialog.showModal();
    return () => { dialog.close(); if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus(); };
  }, []);
  return <dialog ref={ref} className={wide ? "roomy" : undefined} aria-labelledby="modal-title" onCancel={e => { e.preventDefault(); close(); }}
    onKeyDown={cycleFocus ? cycleTab : undefined}
    onClick={e => { if (e.target === e.currentTarget) close(); }}>
    <div className="dialog-inner"><div className="dialog-head"><h2 id="modal-title">{title}</h2>
      <button className="icon-btn" onClick={close} aria-label="Cerrar"><X /></button></div>{children}</div>
  </dialog>;
}
export function Switch({ checked, label, disabled, toggle }: { checked: boolean; label: string; disabled?: boolean; toggle: () => void }) {
  return <button type="button" role="switch" className="switch" aria-checked={checked} aria-label={label} disabled={disabled} onClick={toggle}><i /></button>;
}
// targets son los calendarios conectados en los que se puede escribir. Elegir uno crea el evento también allí.
export type ItemTarget = { id: string; label: string };
export function NewItem({ day, zone, categories, remote, targets = [], close, save }: {
  day: string; zone: string; categories: LifeCategory[]; remote: boolean; targets?: ItemTarget[]; close: () => void;
  save: (item: CalendarItem, sourceId: string | null) => Promise<void>;
}) {
  const [kind, setKind] = useState<Kind>("event");
  const [target, setTarget] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (saving) return;
    const form = new FormData(e.currentTarget);
    const field = (name: string) => String(form.get(name) ?? "").trim();
    try {
      const title = field("title"), date = field("date"), time = field("time"), timeZone = field("zone");
      if (!title) throw new Error("Escribe un título.");
      if (!validDay(date)) throw new Error("Elige una fecha válida.");
      const start = time ? wallTimeInstant(date, time, timeZone) : date;
      const item: CalendarItem = { id: crypto.randomUUID(), title, kind, status: "open", certainty: field("certainty") as Certainty,
        schedule: { precision: time ? "instant" : "day", timeZone, start, endExclusive: false } };
      if (kind === "task" && field("deadline")) { item.deadline = field("deadline"); item.deadlineZone = timeZone; }
      if (kind === "task" && field("estimate")) item.estimateMinutes = Number(field("estimate"));
      if (kind === "event" && !target) item.busy = form.get("busy") === "on";
      // Elegirla aquí cuenta como decisión manual: las reglas no la cambiarán.
      if (field("category")) { item.categoryId = field("category"); item.categoryLocked = true; }
      setSaving(true);
      await save(item, kind === "event" ? target || null : null);
      close();
    } catch (reason) { setError(errorText(reason)); setSaving(false); }
  }
  return <Modal title="Nuevo elemento" close={close}><form className="form" onSubmit={submit} onChange={() => setError("")}>
    <div className="seg wide" role="group" aria-label="Tipo de elemento">
      <button type="button" aria-pressed={kind === "event"} onClick={() => setKind("event")}><CalendarDays />Evento</button>
      <button type="button" aria-pressed={kind === "task"} onClick={() => setKind("task")}><CheckSquare />Tarea</button>
    </div>
    <label>Título<input name="title" autoFocus required maxLength={180} placeholder="¿Qué tienes en la agenda?" /></label>
    <div className="field-pair"><label>Fecha<input name="date" type="date" defaultValue={day} required /></label>
      <label>Hora (opcional)<input name="time" type="time" aria-describedby={error ? "form-error" : undefined} /></label></div>
    <label>Zona horaria<select name="zone" defaultValue={zone}>{ZONES.map(z => <option key={z}>{z}</option>)}</select></label>
    <div className="field-pair"><label>Certeza<select name="certainty">{Object.entries(certaintyLabels).map(([v,l]) => <option value={v} key={v}>{l}</option>)}</select></label>
      <label>Categoría<select name="category" defaultValue=""><option value="">{remote ? "Automática (reglas)" : "Sin clasificar"}</option>
        {categories.map(c => <option value={c.id} key={c.id}>{c.label}</option>)}</select></label></div>
    {kind === "task" && <div className="field-pair"><label>Vencimiento (opcional)<input type="date" name="deadline" /></label>
      <label>Estimación (min)<input type="number" step={1} min={1} max={2147483647} name="estimate" /></label></div>}
    {kind === "event" && !target && <label className="planning-check"><input type="checkbox" name="busy" defaultChecked />Cuenta como ocupado</label>}
    {kind === "event" && targets.length > 0 && <label>Guardar en<select name="target" value={target} onChange={event => setTarget(event.target.value)}>
      <option value="">Solo en TimeTuck</option>{targets.map(t => <option value={t.id} key={t.id}>{t.label}</option>)}</select></label>}
    {error && <p className="error" id="form-error" role="alert">{error}</p>}
    <div className="dialog-foot"><button type="button" onClick={close} className="secondary">Cancelar</button>
      <button className="primary" type="submit" disabled={saving}><Plus />Añadir {kind === "task" ? "tarea" : "evento"}</button></div>
  </form></Modal>;
}
