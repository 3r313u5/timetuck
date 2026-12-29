"use client";
import { ArrowRight, Check, ChevronDown, Coffee, LockKeyhole, Plus, Undo2 } from "lucide-react";
import { addDays, dayKey, formatDay, localTime, wallTimeInstant, type CalendarItem } from "@/lib/calendar-model";
import type { Interval, PlanningSnapshot } from "@/lib/planning-model";
import type { ReorganizeOptions } from "@/lib/planning/reorganize-context";
import type { ReorganizationProposal, ReorganizationReceipt, ReorganizeRequest, TaskChoice, TaskPlan } from "@/lib/planning/reorganize-model";
import { sameDestination } from "@/lib/planning/reorganize";
import { dateText, deadlineText, minutesText } from "./planning-format";

type Candidate = ReorganizeOptions["tasks"][number];
type Change = (taskId: string, patch: Partial<TaskChoice>, permission?: boolean) => void;

// La selección se guarda por ID. Numerar solo los títulos repetidos permite
// reconocer la misma tarea en el selector y en sus tramos al cambiar el orden.
export function taskNames(tasks: Pick<CalendarItem, "id" | "title">[]) {
  const grouped = new Map<string, string[]>();
  const names = new Map<string, string>();
  for (const { id, title } of tasks) {
    const ids = grouped.get(title) ?? [];
    ids.push(id);
    grouped.set(title, ids);
  }
  for (const [title, ids] of grouped) {
    ids.sort().forEach((id, i) => names.set(id, ids.length > 1 ? title + " (" + (i + 1) + " de " + ids.length + ")" : title));
  }
  return names;
}

function dayLabel(day: string, today: string) {
  return day === today ? "Hoy" : formatDay(day, { weekday: "short", day: "numeric", month: "short" });
}

function hour(instant: string, zone: string) {
  const value = localTime(instant, zone);
  // Distinguir las dos apariciones de una misma hora en el cambio de otoño.
  try { wallTimeInstant(dayKey(instant, zone), value, zone); return value; }
  catch {
    return new Intl.DateTimeFormat("es-ES", {
      timeZone: zone, hour: "2-digit", minute: "2-digit", timeZoneName: "shortOffset",
    }).format(new Date(instant));
  }
}

function slot(row: Interval, day: string, zone: string) {
  const start = dayKey(row.start, zone);
  const end = dayKey(row.end, zone);
  const until = start === end ? hour(row.end, zone) : end === addDays(start, 1) && localTime(row.end, zone) === "00:00" ? "24:00"
    : dayLabel(end, day) + " " + hour(row.end, zone);
  return dayLabel(start, day) + " " + hour(row.start, zone) + "–" + until;
}

function duration(row: Interval) {
  return minutesText((Date.parse(row.end) - Date.parse(row.start)) / 60_000);
}

export function PlanTotals({ proposal, day, zone }: { proposal: ReorganizationProposal; day: string; zone: string }) {
  const sum = (key: "today" | "later" | "remaining") => proposal.tasks.reduce((n, row) => n + row[key], 0);
  const today = sum("today"), later = sum("later"), remaining = sum("remaining");
  return <section className="organize-totals" aria-label="Resumen de la propuesta" aria-live="polite" aria-atomic="true">
    <div className="organize-heading"><h3>Propuesta</h3><span>{minutesText(today + later + remaining)} de trabajo</span></div>
    <dl className={Math.max(today, later, remaining) >= 1_000 ? "large" : undefined}>
      <div><dt>Hoy</dt><dd>{minutesText(today)}</dd></div>
      <div><dt>Otros días</dt><dd>{minutesText(later)}</dd></div>
      <div className={remaining ? "pending" : ""}><dt>Por colocar</dt><dd>{minutesText(remaining)}</dd></div>
    </dl>
    {later > 0 && <ul className="organize-days">{proposal.days.slice(1).filter(d => d.minutes > 0).map(d =>
      <li key={d.day}>{dayLabel(d.day, day)} · {minutesText(d.minutes)}</li>)}</ul>}
    {proposal.pause && <p className="organize-pause"><Coffee />Pausa · {slot(proposal.pause, day, zone)} · {duration(proposal.pause)}</p>}
  </section>;
}

function PlanTask({ plan, title, option, choice, request, update }: {
  plan: TaskPlan; title: string; option: Candidate; choice: TaskChoice; request: ReorganizeRequest; update: Change;
}) {
  const { taskId } = plan;
  const { day, timeZone: zone } = request;
  return <article className="organize-task" aria-label={title}>
    <div className="organize-heading"><h3>{title}</h3>
      {request.priorityId === taskId && <span className="organize-priority">Prioridad</span>}
      <span>{minutesText(plan.pending + plan.released)}</span>
    </div>
    {(plan.deadline || plan.protectedMinutes > 0) && <p className="hint">
      {plan.deadline && deadlineText(option.task, option.task.deadlineZone ?? zone)}
      {plan.deadline && option.task.deadlineZone && option.task.deadlineZone !== zone && " · " + option.task.deadlineZone}
      {!!plan.protectedMinutes && (plan.deadline ? " · " : "") + minutesText(plan.protectedMinutes) + " protegidos"}
    </p>}
    {plan.origins.map(origin => {
      const id = origin.reservationId;
      const selected = choice.origins.find(o => o.reservationId === id);
      const unchanged = origin.before && origin.destinations.length === 1 && sameDestination(origin.before, origin.destinations[0]);
      const omit = () => update(taskId, id ? { origins: choice.origins.filter(o => o.reservationId !== id) } : { includePending: false });
      const releasing = id && !origin.destinations.length;
      return <div key={id ? "r:" + id : "saldo"} className="organize-origin">
        <div className="organize-before">
          <span>Antes · {origin.before ? slot(origin.before, day, zone) : "Sin hora"} · {minutesText(origin.minutes)}</span>
          {id && <button className="text-btn" onClick={omit} aria-label={"Proteger " + title + " " + slot(origin.before!, day, zone)}>Proteger</button>}
          {!id && choice.includePending && <button className="text-btn" onClick={omit} aria-label={"Excluir saldo de " + title}>Excluir</button>}
        </div>
        {selected?.unstarted && <p className="hint">Reserva recuperada como no iniciada.</p>}
        {origin.destinations.map(dest => <div key={dest.start} className="organize-destination">
          {unchanged ? <Check /> : <ArrowRight />}
          <span>{unchanged ? "Sin cambio" : slot(dest, day, zone)}</span><strong>{duration(dest)}</strong>
        </div>)}
        {!!origin.remaining && <p className="planning-warning"><strong>Por colocar · {minutesText(origin.remaining)}.</strong> {origin.reason}</p>}
        {releasing && <label className="planning-check">
          <input type="checkbox" checked={!!selected?.allowUnscheduled}
            onChange={event => update(taskId, { origins: choice.origins.map(o => o === selected
              ? { ...o, allowUnscheduled: event.target.checked } : o) }, true)} />
          <span>Autorizo dejar esta reserva sin hora. Sus minutos vuelven a la bandeja.</span>
        </label>}
      </div>;
    })}
    <div className="organize-flags">
      <label className="planning-check"><input type="checkbox" checked={choice.split} aria-label={"Permitir dividir " + title}
        onChange={event => update(taskId, { split: event.target.checked })} />Permitir dividir</label>
      {request.energy === "low" && <label className="planning-check">
        <input type="checkbox" checked={choice.startToday} aria-label={"Arrancar hoy con " + title}
          onChange={event => update(taskId, { startToday: event.target.checked })} />Arrancar hoy</label>}
    </div>
  </article>;
}

export function PlanTasks({ options, proposal, request, update, estimate, names }: {
  options: ReorganizeOptions; proposal: ReorganizationProposal | null; request: ReorganizeRequest;
  update: Change; estimate: (task: CalendarItem) => void; names: Map<string, string>;
}) {
  const { day, timeZone: zone } = options;
  const choices = new Map(request.tasks.map(choice => [choice.taskId, choice]));
  const candidates = new Map(options.tasks.map(option => [option.task.id, option]));
  const missed = options.tasks.flatMap(option => option.blocks.filter(block => block.past && !block.protection)
    .map(({ row }) => ({ task: option.task, row })));
  const unresolved = missed.filter(({ task, row }) => !choices.get(task.id)?.origins.some(origin => origin.reservationId === row.id));
  const available = options.tasks.flatMap(({ task, pending, reason, blocks }) => {
    if (reason) return [];
    const choice = choices.get(task.id);
    const rows = blocks.filter(b => !b.protection && !b.past && !choice?.origins.some(o => o.reservationId === b.row.id));
    const include = pending && !choice?.includePending ? <li key={"saldo:" + task.id}>
      <span>{names.get(task.id)} · {minutesText(pending)} sin hora</span>
      <button className="text-btn" onClick={() => update(task.id, { includePending: true })} aria-label={"Incluir saldo de " + names.get(task.id)}><Plus /> Incluir</button>
    </li> : null;
    return [
      ...(include ? [include] : []),
      ...rows.map(({ row }) => <li key={"r:" + row.id}><span>{names.get(task.id)} · {slot(row, day, zone)} · Protegida</span>
        <button className="text-btn" aria-label={"Incluir " + names.get(task.id) + " " + slot(row, day, zone)} onClick={() => update(task.id, {
          origins: [...(choice?.origins ?? []), { reservationId: row.id, unstarted: false, allowUnscheduled: false }],
        })}><Plus /> Incluir</button>
      </li>),
    ];
  });
  const unestimated = options.tasks.filter(option => option.reason === "Por estimar");
  const protectedRows = options.tasks.flatMap(({ task, forToday, reason, blocks, legacy }) => [
    ...(forToday && reason && reason !== "Por estimar" ? [<li key={"t:" + task.id}>{names.get(task.id)} · {reason}</li>] : []),
    ...(legacy && forToday ? [<li key={"h:" + task.id}>{names.get(task.id)} · Horario fijo · {duration({ start: task.schedule!.start, end: task.schedule!.end! })}</li>] : []),
    ...blocks.filter(block => block.protection && (forToday || choices.has(task.id))).map(({ row, protection }) =>
      <li key={"r:" + row.id}>{row.title} · {slot(row, day, zone)} · {protection}</li>),
  ]);
  for (const row of options.independent) {
    protectedRows.push(<li key={"r:" + row.id}>{row.title} · {slot(row, day, zone)} · Reserva independiente</li>);
  }
  return <>
    {!!missed.length && <section className="organize-missed" aria-label="Reservas pasadas">
      <h3>{unresolved.length ? "Por aclarar (" + unresolved.length + ")" : "Reservas recuperadas"}</h3>
      <p className="hint">Las reservas pasadas conservan su hora salvo que las recuperes.</p>
      {missed.map(({ task, row }) => {
        const origins = choices.get(task.id)?.origins ?? [];
        return <label className="planning-check" key={row.id}><input type="checkbox"
          checked={origins.some(origin => origin.reservationId === row.id)}
          onChange={event => update(task.id, { origins: event.target.checked
            ? [...origins, { reservationId: row.id, unstarted: true, allowUnscheduled: false }]
            : origins.filter(origin => origin.reservationId !== row.id) })} />
          <span><strong>{names.get(task.id)} · {slot(row, day, zone)}</strong><br />No la empecé, sigue pendiente entera.</span></label>;
      })}
    </section>}
    {proposal?.tasks.map(plan => <PlanTask key={plan.taskId} plan={plan} title={names.get(plan.taskId)!} choice={choices.get(plan.taskId)!}
      option={candidates.get(plan.taskId)!} {...{ request, update }} />)}
    {!!available.length && <details className="organize-details" open={!request.tasks.length || undefined}>
      <summary><Plus />Incluir más trabajo <span>({available.length})</span><ChevronDown /></summary>
      <ul className="organize-list">{available}</ul>
    </details>}
    {!!unestimated.length && <details className="organize-details" open={!request.tasks.length || undefined}>
      <summary>Por estimar <span>({unestimated.length})</span><ChevronDown /></summary>
      <p className="hint">Al estimar se cierra esta propuesta sin guardarla.</p>
      <ul className="organize-list">{unestimated.map(({ task }) => <li key={task.id}><span>{names.get(task.id)}</span>
        <button className="text-btn" aria-label={"Estimar " + names.get(task.id)} onClick={() => estimate(task)}>Estimar</button></li>)}</ul>
    </details>}
    {!!protectedRows.length && <details className="organize-details">
      <summary><LockKeyhole />Se mantienen <span>({protectedRows.length})</span><ChevronDown /></summary>
      <ul className="organize-list">{protectedRows}</ul>
    </details>}
  </>;
}

export function PlanResult({ receipt, snapshot, locate, undo, busy, blocked, clashes, now }: {
  receipt: ReorganizationReceipt; snapshot: PlanningSnapshot; locate: (instant: string, zone: string) => void;
  undo: () => void; busy: boolean; blocked: boolean; clashes: Set<string>; now: number;
}) {
  const { timeZone: zone, balances, changes } = receipt;
  const day = dayKey(now, zone);
  const active = receipt.action === "apply";
  const names = taskNames(balances.map(balance => balance.task));
  const added = changes.filter(change => !change.before && change.after.taskId).length;
  const restored = changes.filter(change => change.before).length;
  const inverse = [
    restored === 1 ? "Se restaura la reserva anterior." : restored > 1 ? "Se restauran " + restored + " reservas anteriores." : "",
    added === 1 ? "Se retira la nueva reserva." : added > 1 ? "Se retiran " + added + " reservas nuevas." : "",
  ].filter(Boolean).join(" ");
  const actual = new Map(snapshot.reservations.map(row => [row.id, row]));
  const laterEdits = changes.some(({ after }) => after.deletedAt ? actual.has(after.id) : actual.get(after.id)?.revision !== after.revision)
    || balances.some(({ task }) => snapshot.items.find(row => row.id === task.id)?.revision !== task.revision);
  const destinations = changes.filter(change => !change.after.deletedAt && actual.has(change.after.id))
    .sort((a, b) => Date.parse(a.after.start) - Date.parse(b.after.start));
  const first = destinations.find(change => !!change.after.taskId)?.after;
  return <div className="organize-result">
    <p className="hint">{dateText(receipt.at, zone)} · {zone}</p>
    <p role="status" tabIndex={-1} className="organize-saved"><Check />{active ? "Se guardó el plan completo." : "Se restauraron las reservas y los saldos anteriores."} Solo cambia TimeTuck.</p>
    {laterEdits && <p className="planning-warning">La agenda cambió después. Aquí ves el resultado guardado en ese momento.</p>}
    {destinations.some(change => clashes.has(change.after.id)) && <p className="planning-warning" role="status">
      Hay reservas que ahora coinciden con otro compromiso. Revisa los horarios en Semana.</p>}
    {balances.map(({ task, before, after }) => <article key={task.id} className="organize-task">
      <h3>{names.get(task.id)}</h3>
      {changes.filter(change => change.after.taskId === task.id).sort((a, b) => Date.parse(a.after.start) - Date.parse(b.after.start))
        .map(change => <p key={change.after.id}>
        {!change.before ? "Reserva nueva" : change.before.deletedAt ? "Sin hora" : slot(change.before, day, zone)} → {change.after.deletedAt
          ? active ? "Por colocar" : "Reserva retirada" : slot(change.after, day, zone) + " · " + duration(change.after)}</p>)}
      <p className="hint">Por colocar · {minutesText(before)} → {minutesText(after)}</p>
    </article>)}
    {changes.filter(change => !change.after.taskId).map(({ after }) =>
      <p className="organize-pause" key={after.id}><Coffee />{active ? "Pausa fija" : "Pausa retirada"} · {slot(after, day, zone)}</p>)}
    <button className="primary" disabled={blocked} onClick={() => locate(first ? actual.get(first.id)!.start : receipt.at, zone)}>Ver en Semana</button>
    {active && <div className="organize-inverse">
      <h3>Al deshacer</h3>
      <p>{inverse} {changes.some(change => !change.after.taskId) && "La pausa también se retira."}{" "}
        El saldo vuelve a {minutesText(balances.reduce((n, balance) => n + balance.before, 0))} en las tareas afectadas.</p>
      <button className="secondary" disabled={blocked} onClick={undo}><Undo2 />{busy ? "Comprobando…" : "Deshacer última reorganización"}</button>
    </div>}
  </div>;
}
