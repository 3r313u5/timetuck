"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { BatteryMedium, ChevronDown, Clock3, Flag, ShieldCheck, SlidersHorizontal } from "lucide-react";
import { dayKey, formatDay, localTime, wallTimeInstant, type CalendarItem } from "@/lib/calendar-model";
import type { PlanningSnapshot } from "@/lib/planning-model";
import { hasReorganizationState, nextMinute, reorganizeOptions, type ReorganizeOptions } from "@/lib/planning/reorganize-context";
import { canonical } from "@/lib/planning/reorganize-input";
import { ReorganizationError } from "@/lib/planning/reorganize-model";
import type { ReorganizeCommand, ReorganizeRequest, TaskChoice } from "@/lib/planning/reorganize-model";
import { initialReorganization, reorganizeToday } from "@/lib/planning/reorganize";
import { Modal } from "./dialogs";
import { PlanResult, PlanTasks, PlanTotals, taskNames } from "./reorganize-preview";
import { errorText } from "./use-agenda";
import { type PlanningClient, useCommandId } from "./use-planning";

type Props = {
  snapshot: PlanningSnapshot; now: number; readError: string; initialResult: boolean; client: PlanningClient; clashes: Set<string>;
  reload: () => Promise<PlanningSnapshot | null>; close: () => void; estimate: (task: CalendarItem) => void;
  locate: (instant: string, timeZone: string) => void;
};
type Edit = (patch: Partial<ReorganizeRequest>, permission?: boolean) => void;
type Pending = { commandId: string; previousId: string | null; error: string };
const energies = { low: "Baja", medium: "Media", high: "Alta" };

function description(request: ReorganizeRequest) {
  if (request.energy === "high") return "Primero se intenta colocar todo lo que quepa hoy.";
  if (request.energy === "medium") return "Se prefieren bloques completos y se reparte la carga hasta el domingo.";
  const limit = request.todayLimit === null ? "" : "Máximo hoy " + request.todayLimit + " min. ";
  return limit + "Si permites dividir, pasos de hasta " + request.stepMinutes + " min. El resto, desde mañana.";
}

function Decisions({ options, request, time, edit, setTime, names }: {
  options: ReorganizeOptions; request: ReorganizeRequest; time: string; edit: Edit; setTime: (time: string) => void; names: Map<string, string>;
}) {
  const { energy, startMode, priorityId, tasks } = request;
  const selected = new Set(tasks.map(choice => choice.taskId));
  return <>
    <div className="organize-decisions">
      <fieldset><legend><Clock3 />Inicio</legend>
        <div className="seg wide">
          <button aria-pressed={startMode === "now"} onClick={() => edit({ startMode: "now" })}>
            Ahora · {dayKey(request.start, options.timeZone) === request.day ? localTime(request.start, options.timeZone) : "24:00"}
          </button>
          <button aria-pressed={startMode === "time"} onClick={() => edit({ startMode: "time" })}>Elegir hora</button>
        </div>
        {startMode === "time" && <input aria-label="Hora de inicio de hoy" type="time" value={time}
          onChange={event => setTime(event.target.value)} />}
      </fieldset>
      <fieldset><legend><BatteryMedium />Energía</legend>
        <div className="seg wide">{(Object.keys(energies) as (keyof typeof energies)[]).map(value =>
          <button key={value} aria-pressed={energy === value} onClick={() => {
            if (value !== energy) edit({ energy: value, breakMinutes: value === "low" ? 5 : 0, todayLimit: value === "low" ? 30 : null });
          }}>{energies[value]}</button>)}</div>
      </fieldset>
      <label><span><Flag />Prioridad</span>
        <select value={priorityId ?? ""} onChange={event => edit({ priorityId: event.target.value || null })}>
          <option value="">Por vencimiento</option>
          {options.tasks.filter(({ task }) => selected.has(task.id)).map(({ task }) =>
            <option key={task.id} value={task.id}>{names.get(task.id)}</option>)}
        </select>
      </label>
    </div>
    <p className="hint">{description(request)} Los plazos van primero.</p>
  </>;
}

function Adjustments({ request, options, edit, times, updateTime }: {
  request: ReorganizeRequest; options: ReorganizeOptions; edit: Edit; times: Map<string, string>; updateTime: (id: string, time: string) => void;
}) {
  const low = request.energy === "low";
  return <>
    <details className="organize-details">
      <summary><SlidersHorizontal />{low ? "Ajustar pasos, límite y pausa" : "Ajustar límite y mínimo"}<ChevronDown /></summary>
      <div className="organize-inputs">
        {low && <label>Paso corto (min)<input type="number" step={1} min={1} max={1560} value={request.stepMinutes || ""}
          onChange={event => edit({ stepMinutes: Number(event.target.value) })} /></label>}
        <label>Mínimo al dividir (min)<input type="number" step={1} min={1} max={1560} value={request.minimumMinutes || ""}
          onChange={event => edit({ minimumMinutes: Number(event.target.value) })} /></label>
        <label>Límite de hoy (min)<input type="number" step={1} min={0} max={1560} value={request.todayLimit ?? ""} placeholder="Sin límite"
          onChange={event => edit({ todayLimit: event.target.value === "" ? null : Number(event.target.value) })} /></label>
        {low && <label>Pausa (min)<input type="number" step={1} min={0} max={1560} value={request.breakMinutes || ""} placeholder="Sin pausa"
          onChange={event => edit({ breakMinutes: Number(event.target.value) })} /></label>}
      </div>
      <p className="hint">El límite cuenta solo el trabajo de esta propuesta. Déjalo vacío para usar toda la franja.</p>
    </details>
    {!!options.events.length && <details className="organize-details">
      <summary><Clock3 />Aclarar citas sin fin ({options.events.length})<ChevronDown /></summary>
      <p className="hint">Sin una hora de fin se protege hasta medianoche. La aclaración solo se usa en esta propuesta.</p>
      {options.events.map(item => <label key={item.id}>Fin de {item.title} · {formatDay(dayKey(item.schedule!.start, options.timeZone),
        { weekday: "short", day: "numeric" })} a las {localTime(item.schedule!.start, options.timeZone)}
        <input type="time" value={times.get(item.id) ?? ""} onChange={event => updateTime(item.id, event.target.value)} />
      </label>)}
    </details>}
  </>;
}

export function ReorganizeDialog({ snapshot, now, readError, initialResult, client, reload, close, estimate, locate, clashes }: Props) {
  const [base, setBase] = useState(snapshot);
  const [reviewedId, setReviewedId] = useState(initialResult ? snapshot.reorganization?.last?.commandId ?? null : null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState<Pending | null>(null);
  const [time, setTime] = useState("");
  const [times, setTimes] = useState(() => new Map<string, string>());
  const options = useMemo(() => reorganizeOptions(base, new Date(now)), [base, now]);
  const names = useMemo(() => taskNames(options.tasks.map(option => option.task)), [options]);
  const [draft, setDraft] = useState(() => initialReorganization(options, new Date(now)));
  const command = useCommandId();
  const inFlight = useRef(false);
  const feedback = useRef<HTMLDivElement>(null);
  const focusStart = useRef(false);
  const last = hasReorganizationState(snapshot) ? snapshot.reorganization.last : null;
  const changed = useMemo(() => base !== snapshot && canonical(base) !== canonical(snapshot), [base, snapshot]);
  const showResult = reviewedId !== null && !!last;
  const newResult = showResult && last.commandId !== reviewedId;
  const stale = !!readError || !hasReorganizationState(snapshot) || newResult || (!showResult && (changed || draft.day !== options.day));
  const start = nextMinute(new Date(now));
  const preview = useMemo(() => {
    if (showResult || stale) return null;
    try {
      const { day, timeZone } = draft;
      const request: ReorganizeRequest = {
        ...draft, start: draft.startMode === "now" ? start : wallTimeInstant(day, time, timeZone),
        eventEnds: options.events.filter(event => times.get(event.id)).map(event => ({
          itemId: event.id, end: wallTimeInstant(dayKey(event.schedule!.start, timeZone), times.get(event.id)!, timeZone),
        })),
      };
      return { request, proposal: reorganizeToday(base, request, new Date(now)), error: "" };
    } catch (reason) {
      return { error: errorText(reason), refresh: reason instanceof ReorganizationError && reason.status === 409 };
    }
  }, [base, draft, now, options.events, showResult, stale, start, time, times]);
  const proposal = preview?.proposal;
  useEffect(() => {
    if (busy || !feedback.current) return;
    const root = feedback.current.parentElement;
    const target = message || stale || pending ? feedback.current
      : showResult ? root?.querySelector<HTMLElement>(".organize-saved")
        : focusStart.current ? root?.querySelector<HTMLElement>(".organize-decisions button") : null;
    focusStart.current = false;
    if (target) {
      target.closest("dialog")?.scrollTo({ top: 0 });
      target.focus({ preventScroll: true });
    }
  }, [busy, message, showResult, stale, pending, last?.commandId]);

  function edit(patch: Partial<ReorganizeRequest>, permission = false) {
    if (patch.startMode === "time" && !time) setTime(localTime(start, options.timeZone));
    const next = { ...draft, ...patch };
    if (!permission) next.tasks = next.tasks.map(task => ({
      ...task, origins: task.origins.map(origin => ({ ...origin, allowUnscheduled: false })),
    }));
    setDraft(next);
    setMessage("");
  }

  function update(taskId: string, patch: Partial<TaskChoice>, permission = false) {
    const current = draft.tasks.find(choice => choice.taskId === taskId);
    const choice = { taskId, split: false, startToday: true, includePending: false, origins: [], ...current, ...patch };
    const tasks = draft.tasks.filter(task => task.taskId !== taskId);
    if (choice.includePending || choice.origins.length) tasks.push(choice);
    const priorityId = tasks.some(task => task.taskId === draft.priorityId) ? draft.priorityId : null;
    edit({ tasks, priorityId }, permission);
  }

  function restart(fresh: PlanningSnapshot) {
    const clock = new Date();
    focusStart.current = true;
    setBase(fresh);
    setDraft(initialReorganization(reorganizeOptions(fresh, clock), clock));
    setTimes(new Map());
    setTime("");
    setReviewedId(null);
    setPending(null);
    setMessage("");
    command.complete();
  }

  // Una respuesta perdida no informa de si hubo commit. Leer siempre la última
  // operación efectiva, incluso si el servidor devolvió un recibo de otro intento.
  async function check(attempt: Pending | null) {
    const fresh = await reload();
    if (!fresh || !hasReorganizationState(fresh)) {
      setPending(attempt);
      setMessage(attempt ? "No se ha podido comprobar el resultado. Recupera la conexión y compruébalo antes de repetir."
        : "No se ha podido actualizar la agenda. Vuelve a intentarlo.");
      return;
    }
    setPending(null);
    const latest = fresh.reorganization.last;
    if (!attempt) {
      if (reviewedId && latest) {
        setReviewedId(latest.commandId);
        setMessage("");
        command.complete();
      } else restart(fresh);
      return;
    }
    if (latest?.commandId === attempt.commandId || latest?.commandId !== (attempt.previousId ?? undefined)) {
      setReviewedId(latest?.commandId ?? null);
      setMessage(latest?.commandId === attempt.commandId ? "" : "Hubo otro cambio. Se muestra la última operación guardada.");
      command.complete();
      return;
    }
    setMessage(attempt.error || "Este envío no aparece en la agenda. Revisa la propuesta antes de volver a intentarlo.");
  }

  async function run(body?: Omit<Extract<ReorganizeCommand, { action: "apply" }>, "commandId">
    | Omit<Extract<ReorganizeCommand, { action: "undo" }>, "commandId">) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setMessage("");
    try {
      if (!body) return await check(pending);
      const commandId = command.id(body);
      let error = "";
      try { await client.reorganize({ ...body, commandId }); }
      catch (reason) { error = errorText(reason); }
      await check({ commandId, previousId: last?.commandId ?? null, error });
    } catch (reason) { setMessage(errorText(reason)); }
    finally { inFlight.current = false; setBusy(false); }
  }

  const blocked = busy || !!pending || stale;
  const alert = message || readError || (newResult ? "Se guardó otra operación. Revisa el último resultado antes de continuar."
    : stale ? "La agenda o el día han cambiado. Actualiza la propuesta y vuelve a elegir el trabajo." : "");
  const title = showResult ? last.action === "apply" ? "Reorganización aplicada" : "Reorganización deshecha" : "Reorganizar hoy";
  return <Modal title={title} close={() => { if (!inFlight.current) close(); }} wide cycleFocus>
    <div className="organize" aria-busy={busy}>
      <div ref={feedback} tabIndex={-1} className="organize-feedback">
        {alert && <p className="error" role="alert">{alert}</p>}
        {(stale || pending || (message && !showResult)) && <button className="secondary" disabled={busy} onClick={() => void run()}>
          {busy ? "Comprobando…" : pending ? "Comprobar resultado" : showResult ? "Revisar última operación" : "Actualizar propuesta"}</button>}
      </div>
      {showResult ? <>
        <PlanResult {...{ snapshot, locate, busy, blocked, clashes, now }} receipt={last}
          undo={() => void run({ action: "undo", operationId: last.commandId })} />
        <div className="dialog-foot"><button className="text-btn" disabled={blocked} onClick={() => restart(snapshot)}>Nueva propuesta</button>
          <button className="secondary" disabled={busy} onClick={close}>Cerrar</button></div>
      </> : <>
        <div className="organize-date"><span>{formatDay(options.day, { weekday: "long", day: "numeric", month: "long" })} · {options.timeZone}</span>
          <strong><ShieldCheck />Solo cambia TimeTuck</strong></div>
        <fieldset className="organize-body" disabled={blocked}>
          <Decisions {...{ options, time, edit, names }} request={{ ...draft, start }} setTime={value => { setTime(value); edit({}); }} />
          {preview?.error && <p role="alert" className="error">{preview.error}{" "}
            {preview.refresh && <button className="text-btn" onClick={() => void run()}>Actualizar propuesta</button>}
          </p>}
          {proposal && <PlanTotals proposal={proposal} day={options.day} zone={options.timeZone} />}
          {proposal?.problem && <p role="alert" className="planning-warning">{proposal.problem}{" "}
            <button className="text-btn" onClick={() => edit({ breakMinutes: 0 })}>Quitar pausa</button></p>}
          {!!proposal?.warnings.length && <ul className="planning-warnings" role="status">{proposal.warnings.map(value =>
            <li key={value}>{value}</li>)}</ul>}
          <Adjustments {...{ options, edit, times }} request={draft} updateTime={(id, value) => {
            setTimes(new Map(times).set(id, value)); edit({});
          }} />
          {proposal && !draft.tasks.length && <p className="hint">No hay trabajo seleccionado. Incluye una tarea con estimación o recupera una reserva sin iniciar.</p>}
          {!stale && <PlanTasks options={options} proposal={proposal ?? null} request={draft} {...{ update, estimate, names }} />}
          {proposal && !!draft.tasks.length && !proposal.changed && <p className="hint" role="status">No hay cambios que aplicar. Puedes ajustar la hora o la selección.</p>}
        </fieldset>
        <div className="organize-actions">
          {!!proposal?.needsPermission.length && <p role="status" className="planning-warning">Autoriza las reservas sin hora o pulsa «Proteger» para mantenerlas.</p>}
          <div className="dialog-foot">
            <button className="secondary" disabled={busy} onClick={close}>Cancelar</button>
            <button className="primary" disabled={blocked || !proposal?.changed || !!proposal?.problem || !!proposal?.needsPermission.length}
              onClick={() => {
                if (preview?.request && proposal) void run({ action: "apply", request: preview.request, proposal });
              }}>{busy ? "Comprobando…" : "Aplicar reorganización"}</button>
          </div>
        </div>
      </>}
    </div>
  </Modal>;
}
