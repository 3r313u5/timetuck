"use client";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Timer } from "lucide-react";
import { dayKey, weekStart } from "@/lib/calendar-model";
import type { LifeCategory } from "@/lib/categories";
import type { Measurement, TrackingCommand, WeeklyReport } from "@/lib/planning-model";
import { measuredMinutes, withReviewStatus } from "@/lib/tracking/measurements";
import { Modal } from "./dialogs";
import { deadlineText, minutesText, weekLabel } from "./planning-format";
import type { TrackingTarget } from "./reservation-card";
import { errorText, useClock } from "./use-agenda";
import { useCommandId, type PlanningClient } from "./use-planning";

type WithoutId<T> = T extends TrackingCommand ? Omit<T, "commandId"> : never;
type TrackingInput = WithoutId<TrackingCommand>;
export type TimeSelection = { measurementId: string } | { target: TrackingTarget };
const measurementLabel = { running: "En marcha", paused: "En pausa", finalized: "Finalizada" };

function subscribeSecond(notify: () => void) {
  const timer = window.setInterval(notify, 1000);
  return () => window.clearInterval(timer);
}
const currentSecond = () => Math.floor(Date.now() / 1000) * 1000;
const noClock = () => () => {};

function MeasurementTime({ measurement }: { measurement: Measurement }) {
  const now = useSyncExternalStore(measurement.state === "running" ? subscribeSecond : noClock, currentSecond, () => 0);
  const measured = measurement.acceptedMinutes ?? measuredMinutes(measurement, new Date(now));
  const seconds = Math.floor(measured * 60);
  const clock = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(value => String(value).padStart(2, "0")).join(":");
  return <span className="measurement-time">{measurement.acceptedMinutes == null ? clock : minutesText(measured)}</span>;
}

export function TrackingPanel({ measurements, error, open, retry }: {
  measurements: Measurement[] | null; error: string; open: (id: string) => void; retry: () => void;
}) {
  const measures = measurements ?? [];
  const now = useClock();
  const pending = measures.filter(m => m.state !== "finalized");
  const finalized = measures.filter(m => m.state === "finalized");
  return <section className="panel time-panel" aria-label="Tiempo dedicado" data-week-keep-open>
    <div className="panel-cap"><Timer />Tiempo dedicado</div>
    {error && <p className="error" role="alert">{error} <button className="text-btn" onClick={retry}>Reintentar</button></p>}
    {!pending.length && !error && <p className="hint">{measurements ? "Sin temporizadores abiertos." : "Cargando mediciones…"}</p>}
    {pending.map(measurement => <button className="time-entry" key={measurement.id} onClick={() => open(measurement.id)}>
      <span>{measurement.title}<small>{withReviewStatus(measurement, new Date(now ?? 0)).needsReview ? "Revisión pendiente" : measurementLabel[measurement.state]}</small></span><MeasurementTime {...{ measurement }} />
    </button>)}
    {finalized.length > 0 && <details><summary>Mediciones finalizadas ({finalized.length})</summary>
      {finalized.map(measurement => <button className="time-entry" key={measurement.id} onClick={() => open(measurement.id)}>
        <span>{measurement.title}<small>Corregir total</small></span><MeasurementTime {...{ measurement }} /></button>)}
    </details>}
  </section>;
}

export function TrackingDialog({ selection, measurements, client, refresh, close }: {
  selection: TimeSelection; measurements: Measurement[] | null; client: PlanningClient; refresh: () => Promise<void>; close: () => void;
}) {
  const [chosenId, setChosenId] = useState("measurementId" in selection ? selection.measurementId : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [edit, setEdit] = useState<{ action: "manual" | "finalize" | "correct"; minutes: string; day: string; revision?: number } | null>(null);
  const command = useCommandId();
  const clock = useClock();
  const target = "target" in selection ? selection.target : null;
  const list = measurements ?? [];
  const measurement = chosenId ? list.find(row => row.id === chosenId) : target && list.find(row =>
    target.reservationId ? row.reservationId === target.reservationId : !row.reservationId && row.taskId === target.taskId && row.state !== "finalized");
  const title = measurement?.title ?? target?.title ?? "Medición";
  const active = list.find(row => row.state === "running");
  const zone = measurement?.timeZone ?? target?.timeZone;
  const observation = measurement && withReviewStatus(measurement, new Date(clock ?? 0));
  const canEdit = !measurement || measurement.revision === edit?.revision;
  const contents = edit && (edit.action === "manual" && target ? { ...target, action: edit.action, minutes: Number(edit.minutes), day: edit.day } :
    measurement ? { action: edit.action === "manual" ? "finalize" : edit.action, measurementId: measurement.id,
      revision: edit.revision ?? measurement.revision, minutes: Number(edit.minutes), day: edit.day } as const : null);

  async function run(input: TrackingInput) {
    if (busy) return;
    setBusy(true); setError("");
    try {
      const updated = await client.measure({ ...input, commandId: command.id(input) });
      command.complete();
      setChosenId(updated.id);
      setEdit(null);
      await refresh();
    } catch (reason) { setError(errorText(reason)); await refresh(); }
    finally { setBusy(false); }
  }
  function showEditor(action: NonNullable<typeof edit>["action"]) {
    if (!zone) return;
    const now = new Date();
    const total = measurement ? measurement.acceptedMinutes ?? Math.round(measuredMinutes(measurement, now)) : null;
    setEdit({ action, minutes: total?.toString() ?? "", day: measurement?.attributionDay ?? dayKey(now, zone), revision: measurement?.revision });
  }
  return <Modal title={"Tiempo · " + title} close={close}>
    {measurement && <p><MeasurementTime {...{ measurement }} /> · {measurementLabel[measurement.state]}</p>}
    {observation?.needsReview && <p className="planning-warning">Revisa el total. La medición cruzó medianoche o el reloj cambió.</p>}
    {!measurements ? <p>La lista de mediciones no está disponible. <button className="text-btn" onClick={refresh}>Reintentar</button></p> : !edit &&
      <div className="planning-actions">
        {measurement && measurement.state !== "finalized" && <>
          <button className="secondary" disabled={busy} onClick={() => run({ action: measurement.state === "running" ? "pause" : "resume",
            measurementId: measurement.id, revision: measurement.revision })}>{measurement.state === "running" ? "Pausar" : "Reanudar"}</button>
          <button className="primary" disabled={busy} onClick={() => showEditor("finalize")}>Finalizar o ajustar</button>
        </>}
        {measurement?.state === "finalized" && <button className="primary" disabled={busy} onClick={() => showEditor("correct")}>Corregir total</button>}
        {!measurement && target && <>
          <button className="primary" disabled={busy} onClick={() => run({ ...target, action: "start" })}>Iniciar temporizador</button>
          <button className="secondary" disabled={busy} onClick={() => showEditor("manual")}>Registrar tiempo manual</button>
        </>}
      </div>}
    {active && active.id !== measurement?.id && measurement?.state !== "finalized" && <p className="hint">Al iniciar o reanudar, se pausará «{active.title}».</p>}
    {edit && contents && <form className="form" onSubmit={event => {
      event.preventDefault();
      if (canEdit) void run(contents);
    }}>
      {!canEdit && <p className="planning-warning">La medición cambió. Vuelve a abrir el formulario para revisar el total actualizado.</p>}
      <label>Total aceptado (min)<input required type="number" step={1} min={0} value={edit.minutes}
        onChange={event => setEdit({ ...edit, minutes: event.target.value })} /></label>
      {(!measurement || measuredMinutes(measurement, new Date(clock ?? 0)) === 0) && <label>Día de imputación ({zone})
        <input required type="date" value={edit.day} onChange={event => setEdit({ ...edit, day: event.target.value })} /></label>}
      <div className="dialog-foot"><button className="secondary" type="button" disabled={busy} onClick={() => setEdit(null)}>Volver</button>
        <button className="primary" disabled={busy || !canEdit}>Confirmar total</button></div>
    </form>}
    {error && <p className="error" role="alert">{error}</p>}
  </Modal>;
}

export function ReportDialog({ client, day, zone, categories, close }: {
  client: PlanningClient; day: string; zone: string; categories: LifeCategory[]; close: () => void;
}) {
  const [report, setReport] = useState<WeeklyReport | null>(null);
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    client.report(day, zone).then(value => { if (active) setReport(value); }, reason => { if (active) setError(errorText(reason)); });
    return () => { active = false; };
  }, [client, day, zone, attempt]);
  return <Modal title="Radiografía semanal" close={close} wide>
    <p>{weekLabel(weekStart(day))} · {zone}</p>
    {error && <p className="error" role="alert">{error} <button className="text-btn" onClick={() => { setError(""); retry(attempt + 1); }}>Reintentar</button></p>}
    {!error && !report && <p aria-busy="true">Cargando radiografía…</p>}
    {report && <div className="form">
      <table className="planning-report"><thead><tr><th>Ámbito</th><th>Reservado</th><th>Dedicado</th></tr></thead>
        <tbody>{report.categories.length ? report.categories.map(row => <tr key={row.categoryId ?? "none"}>
          <th scope="row">{categories.find(category => category.id === row.categoryId)?.label ?? (row.categoryId ? "Ámbito retirado" : "Sin ámbito")}</th>
          <td>{minutesText(row.reservedMinutes)}</td><td>{minutesText(row.trackedMinutes)}</td>
        </tr>) : <tr><th scope="row">Total</th><td>0 min</td><td>0 min</td></tr>}</tbody></table>
      <section><h3>Vencen esta semana y siguen sin bloque</h3>
        {report.unplannedDeadlines.length ? <ul>{report.unplannedDeadlines.map(task => <li key={task.id}>{task.title} · {deadlineText(task, zone)}</li>)}</ul> : <p>Ninguna tarea.</p>}
      </section>
      {report.unfinished.length > 0 && <section><h3>Mediciones pendientes de cierre</h3>
        <ul>{report.unfinished.map(row => <li key={row.id}>{row.title} · {row.needsReview ? "Requiere revisión" : measurementLabel[row.state]}</li>)}</ul>
      </section>}
    </div>}
  </Modal>;
}
