"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { LifeCategory } from "@/lib/categories";
import { taskPendingMinutes } from "@/lib/planning";
import type { ConfirmResult, DurationSuggestion, PlanProposal, PlanningSnapshot, SearchRequest } from "@/lib/planning-model";
import { Modal } from "./dialogs";
import { incompleteCoverage } from "./planning-coverage";
import { dateText, deadlineText, intervalText, minutesText } from "./planning-format";
import { WindowFields, ZoneSelect } from "./planning-preferences";
import { errorText } from "./use-agenda";
import { useCommandId, type PlanningClient, type PlanRequest } from "./use-planning";

type Preview = { request: PlanRequest; proposal: PlanProposal };
type LatePeriod = NonNullable<PlanProposal["lateSearches"]>[number];
const rowStatus = { aplicada: "Aplicada", obsoleta: "Cambió desde la vista previa", ocupada: "El destino está ocupado",
  vencida: "Fuera del vencimiento", dependencia: "El bloque del que dependía sigue en su sitio" };

function useSuggestion(client: PlanningClient, title: string, categoryId: string | null) {
  const [result, setResult] = useState<{ title: string; categoryId: string | null; suggestion?: DurationSuggestion | null; error?: string }>();
  useEffect(() => {
    if (!title.trim()) return;
    let active = true;
    const timeout = window.setTimeout(async () => {
      try {
        const suggestion = await client.suggestion(title.trim(), categoryId);
        if (active) setResult({ title, categoryId, suggestion });
      } catch (reason) {
        if (active) setResult({ title, categoryId, error: errorText(reason) });
      }
    }, 350);
    return () => { active = false; window.clearTimeout(timeout); };
  }, [client, title, categoryId]);
  return result?.title === title && result.categoryId === categoryId ? result : null;
}

function PlanTimes({ row, zone }: { row: Pick<ConfirmResult["rows"][number], "before" | "after">; zone: string }) {
  return <dl className="planning-times"><dt>Antes</dt><dd>{row.before ? intervalText(row.before, zone) : "Sin reserva"}</dd>
    <dt>Después</dt><dd>{row.after ? intervalText(row.after, zone) : "Sin reserva"}</dd></dl>;
}

export function PlanningDialog({ mode, day, initialTaskId, snapshot, categories, client, refresh, locate, compare, inline, close }: {
  mode: "search" | "replan"; day: string; initialTaskId?: string; snapshot: PlanningSnapshot; categories: LifeCategory[];
  client: PlanningClient; refresh: () => Promise<void>;
  locate: (instant: string, zone: string) => void; compare: (instant: string, zone: string) => void;
  inline: boolean; close: () => void;
}) {
  const [zone, setZone] = useState(snapshot.preferences.timeZone);
  const [date, setDate] = useState(day);
  const [duration, setDuration] = useState("");
  const [minimum, setMinimum] = useState(25);
  const [taskId, setTaskId] = useState(initialTaskId ?? "");
  const [taskIds, setTaskIds] = useState<string[]>(initialTaskId ? [initialTaskId] : []);
  const [title, setTitle] = useState("");
  const [categoryId, setCategory] = useState("");
  const [customWindows, setCustomWindows] = useState(false);
  const [windows, setWindows] = useState(snapshot.preferences.windows);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [acceptedLate, setAcceptedLate] = useState<string[]>([]);
  const [acceptCoverage, setAcceptCoverage] = useState(false);
  const [result, setResult] = useState<ConfirmResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const command = useCommandId();
  const inlineHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (inline) inlineHeading.current?.focus(); }, [inline]);
  const tasks = snapshot.items.filter(item => item.kind === "task" && item.status === "open" && taskPendingMinutes(snapshot, item) !== 0);
  const task = tasks.find(item => item.id === taskId);
  const pending = task ? taskPendingMinutes(snapshot, task) : null;
  const suggestion = useSuggestion(client, mode === "search" ? task?.title ?? title : "", task ? task.categoryId ?? null : categoryId || null);
  const displayZone = preview?.request.timeZone ?? zone;
  const allRows = [...(preview?.proposal.rows ?? []), ...(preview?.proposal.manualAlternatives ?? [])];
  const chosen = allRows.filter(row => selected.includes(row.id));
  const warnings = [...new Set([...(preview?.proposal.warnings ?? []), ...chosen.flatMap(row => row.warnings)])];
  const needsCoverage = chosen.some(row => incompleteCoverage(snapshot.sources, row.after).length > 0);

  async function run(operation: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError("");
    try { await operation(); } catch (reason) { setError(errorText(reason)); }
    finally { setBusy(false); }
  }
  async function search(request: PlanRequest) {
    await run(async () => {
      const proposal = await client.preview(request);
      setPreview({ request, proposal });
      setSelected(proposal.rows.map(row => row.id));
      setAcceptedLate([]);
      setAcceptCoverage(false);
      setResult(null);
      command.complete();
    });
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const base = { day: date, timeZone: zone, minimumMinutes: minimum, ...(customWindows ? { windows } : {}) };
    void search(mode === "search" ? { ...base, durationMinutes: Number(duration), taskId: taskId || null,
      ...(taskId ? {} : { title: title.trim(), categoryId: categoryId || null }) } : { ...base, taskIds });
  }
  function continueLate(period: LatePeriod) {
    if (!preview) return;
    const previous = preview.request;
    const reservation = snapshot.reservations.find(row => row.id === period.reservationId);
    const target = snapshot.items.find(item => item.id === period.taskId);
    const requested = reservation ? (Date.parse(reservation.end) - Date.parse(reservation.start)) / 60_000
      : "durationMinutes" in previous ? previous.durationMinutes : target ? taskPendingMinutes(snapshot, target) : null;
    const request: SearchRequest = {
      day: previous.day, timeZone: previous.timeZone, minimumMinutes: previous.minimumMinutes, windows: previous.windows,
      durationMinutes: Math.max(1, Math.ceil(requested ?? preview.proposal.remainingMinutes)),
      taskId: period.taskId, reservationId: period.reservationId ?? undefined, lateFrom: period.until,
    };
    void search(request);
  }
  function toggleRow(id: string) {
    const reservationId = allRows.find(row => row.id === id)?.reservationId;
    const sameReservation = reservationId ? allRows.filter(row => row.reservationId === reservationId).map(row => row.id) : [id];
    const unselect = selected.includes(id);
    setAcceptCoverage(false);
    setAcceptedLate(acceptedLate.filter(value => !sameReservation.includes(value)));
    setSelected([...selected.filter(value => !sameReservation.includes(value)), ...(unselect ? [] : [id])]);
  }
  async function confirm() {
    if (!preview || !chosen.length) return;
    const params = { request: preview.request, proposal: preview.proposal, selectedIds: selected,
      acceptedLateIds: acceptedLate, acceptIncompleteCoverage: acceptCoverage };
    await run(async () => {
      setResult(await client.confirm({ ...params, commandId: command.id(params) }));
      command.complete();
      await refresh();
    });
  }
  const heading = result ? "Resultado de la confirmación" : preview ? "Antes y después" : mode === "search" ? "Buscar hueco" : "Replanificar";
  const content = <>
    {!preview && <form className="form" onSubmit={submit}>
      <div className="field-pair"><label>Día<input type="date" required value={date} onChange={event => setDate(event.target.value)} /></label>
        <ZoneSelect {...{ zone, setZone }} /></div>
      {mode === "search" ? <>
        <label>Tarea<select value={taskId} onChange={event => { setTaskId(event.target.value); setDuration(""); }}>
          <option value="">Reserva independiente</option>{tasks.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select></label>
        {task ? <p className="hint">{deadlineText(task, zone)} · {pending == null ? "Por estimar" : minutesText(pending) + " pendientes"}
          {pending != null && pending >= 1 && <button className="text-btn" type="button" onClick={() => setDuration(String(Math.floor(pending)))}>Usar pendiente</button>}</p> :
          <div className="field-pair"><label>Título<input required maxLength={180} value={title} onChange={event => setTitle(event.target.value)} /></label>
            <label>Ámbito<select value={categoryId} onChange={event => setCategory(event.target.value)}><option value="">Sin ámbito</option>
              {categories.map(category => <option key={category.id} value={category.id}>{category.label}</option>)}</select></label></div>}
        <label>Duración (min)<input type="number" step={1} min={1} max={pending == null ? undefined : Math.floor(pending)}
          required value={duration} onChange={event => setDuration(event.target.value)} /></label>
        {suggestion?.suggestion && <p className="hint">Sugerencia de {minutesText(suggestion.suggestion.minutes)} ({suggestion.suggestion.samples} registros).
          <button type="button" className="text-btn" disabled={pending != null && suggestion.suggestion.minutes > pending}
            onClick={() => setDuration(String(suggestion.suggestion!.minutes))}>Usar duración sugerida</button></p>}
        {suggestion?.error && <p className="hint">Sugerencia no disponible. Puedes indicar la duración.</p>}
      </> : <fieldset className="planning-fieldset"><legend>Tareas por incluir</legend>
        {tasks.filter(item => (taskPendingMinutes(snapshot, item) ?? 0) > 0).map(item => <label className="planning-check" key={item.id}>
          <input type="checkbox" checked={taskIds.includes(item.id)} onChange={event => setTaskIds(event.target.checked ? [...taskIds, item.id] : taskIds.filter(id => id !== item.id))} />
          <span>{item.title} · {minutesText(taskPendingMinutes(snapshot, item)!)} pendientes · {deadlineText(item, zone)}</span>
        </label>)}
        <p className="hint">También se revisan los choques del día.</p>
      </fieldset>}
      <label>Mínimo por fragmento (min)<input required type="number" min={1} step={1} value={minimum || ""} onChange={event => setMinimum(Number(event.target.value))} /></label>
      <label className="planning-check"><input type="checkbox" checked={customWindows} onChange={event => setCustomWindows(event.target.checked)} />Ajustar franjas para esta búsqueda</label>
      {customWindows && <WindowFields {...{ windows, setWindows }} />}
      <div className="dialog-foot"><button className="primary" disabled={busy}>{busy ? "Buscando…" : mode === "search" ? "Buscar" : "Ver propuesta"}</button></div>
    </form>}
    {preview && !result && <div className="form">
      {!!preview.proposal.remainingMinutes && <p role="status">{minutesText(preview.proposal.remainingMinutes)} sin hueco en la primera propuesta.</p>}
      {preview.proposal.partialSearch && <p role="status">Búsqueda parcial. Hay movimientos que aún podrían encajar.</p>}
      {!allRows.length && <p>No hay cambios que confirmar para este periodo.</p>}
      {warnings.length > 0 && <ul className="planning-warnings">{warnings.map(warning => <li key={warning}>{warning}</li>)}</ul>}
      <div className="planning-proposals">{allRows.map(row => {
        const late = preview.proposal.manualAlternatives.some(option => option.id === row.id);
        const checked = selected.includes(row.id);
        const missing = row.dependsOn.filter(id => !selected.includes(id));
        return <article className="plan-row" key={row.id}>
          <label className="planning-check"><input type="checkbox" checked={checked} disabled={busy} onChange={() => toggleRow(row.id)} />
            <strong>{row.title} · {minutesText(row.minutes)}</strong></label>
          <PlanTimes {...{ row }} zone={displayZone} />
          {inline && <button className="text-btn" onClick={() => compare(row.after.start, displayZone)}>Mostrar destino de {row.title}</button>}
          {row.publication && <p className="hint">Al confirmar, el cambio se enviará a Google Calendar · {row.publication.calendarName}.</p>}
          {row.dependsOn.length > 0 && <p className="hint">{missing.length ? "Falta seleccionar" : "Depende de"} {row.dependsOn.map(id => allRows.find(option => option.id === id)?.title ?? "otra fila").join(", ")}.</p>}
          {late && <><p className="planning-warning">Alternativa manual · {minutesText(row.lateByMinutes)} después del vencimiento.</p>
            {checked && <label className="planning-check"><input type="checkbox" checked={acceptedLate.includes(row.id)} disabled={busy}
              onChange={event => setAcceptedLate(event.target.checked ? [...acceptedLate, row.id] : acceptedLate.filter(id => id !== row.id))} />Aceptar la demora de este bloque</label>}</>}
        </article>;
      })}</div>
      {preview.proposal.lateSearches?.map(period => {
        const target = snapshot.reservations.find(row => row.id === period.reservationId) ?? snapshot.items.find(item => item.id === period.taskId);
        return <div className="late-period" key={JSON.stringify(period)}><p className="hint">{target?.title ?? "Tarea"} · Búsqueda tardía hasta {dateText(period.until, displayZone)}.</p>
          <button type="button" className="secondary" disabled={busy} onClick={() => continueLate(period)}>Buscar en el siguiente periodo</button></div>;
      })}
      {needsCoverage && <label className="planning-check"><input type="checkbox" checked={acceptCoverage} disabled={busy}
        onChange={event => setAcceptCoverage(event.target.checked)} />Confirmar con los datos de calendario disponibles</label>}
      <div className="dialog-foot"><button className="secondary" disabled={busy} onClick={() => setPreview(null)}>Editar búsqueda</button>
        {!inline && allRows.length > 0 && <button className="secondary" disabled={busy} onClick={() => compare(allRows[0].after.start, displayZone)}>Comparar en el lienzo</button>}
        <button className="primary" disabled={busy || !chosen.length || (needsCoverage && !acceptCoverage)
          || chosen.some(row => preview.proposal.manualAlternatives.some(option => option.id === row.id) && !acceptedLate.includes(row.id))}
          onClick={confirm}>{busy ? "Comprobando…" : "Confirmar selección"}</button></div>
    </div>}
    {result && preview && <div className="form">
      <p role="status">{result.rows.filter(row => row.status === "aplicada").length} de {result.rows.length} cambios aplicados.</p>
      {result.rows.map(row => {
        const title = allRows.find(option => option.id === row.id)?.title ?? "Reserva";
        return <article className="plan-row" key={row.id}><strong>{title} · {rowStatus[row.status]}</strong>
          {(row.before || row.after) && <PlanTimes row={row} zone={displayZone} />}
          {row.remainingMinutes != null && <p>{minutesText(row.remainingMinutes)} pendientes</p>}
          {row.status === "aplicada" && row.after && <button className="text-btn" onClick={() => locate(row.after!.start, displayZone)}>Ver en el lienzo</button>}
          {row.alternatives.length > 0 && <><p>Alternativas disponibles al comprobar:</p><ul>{row.alternatives.map(option =>
            <li key={option.id}>{intervalText(option.after, displayZone)} · {minutesText(option.minutes)}
              {option.lateByMinutes > 0 && " · " + minutesText(option.lateByMinutes) + " de demora"}</li>)}</ul></>}
        </article>;
      })}
      <div className="dialog-foot">{result.rows.some(row => row.status !== "aplicada") &&
        <button className="secondary" disabled={busy} onClick={() => void search(preview.request)}>Revisar alternativas</button>}
        <button className="primary" onClick={close}>Cerrar</button></div>
    </div>}
    {error && <p className="error" role="alert">{error}</p>}
  </>;
  return inline ? <section className="panel canvas-proposal" aria-labelledby="canvas-proposal-title" data-week-keep-open>
    <div className="agenda-heading"><h3 id="canvas-proposal-title" ref={inlineHeading} tabIndex={-1}>{heading}</h3>
      <button className="text-btn" onClick={close}>Cerrar propuesta</button></div>
    {content}
  </section> : <Modal title={heading} close={close} wide>{content}</Modal>;
}
